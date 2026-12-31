import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  Client as ClientV2,
  StreamableHTTPClientTransport as StreamableHTTPClientTransportV2,
} from '@modelcontextprotocol/client';
import {
  EventsClientExtension,
  EventsError,
  generateWebhookSecret,
  verifyWebhookRequest,
  type WebhookSecrets,
} from '@modelcontextprotocol/client/ext/events';
import {
  WEBHOOK_SUBSCRIPTION_ID_HEADER,
  type WebhookSender,
} from '@modelcontextprotocol/server/ext/events';
import { coreMigrations, createDbClient, runAdvisoryMigrations, type DbClient } from '../../src/db/index.js';
import {
  createMcpHandler,
  createSqlWebhookSubscriptionStore,
  defineMcpEvent,
  type McpAuthContext,
  type McpEventContext,
  type McpEventOptions,
  type SqlWebhookSubscriptionRecord,
  type SqlWebhookSubscriptionStore,
} from '../../src/mcp/index.js';
import { createSqlSecretStore } from '../../src/secrets/index.js';

const ENDPOINT = 'http://localhost/api/mcp';

const capturedWebhookSenders = vi.hoisted(() => [] as WebhookSender[]);
vi.mock('@modelcontextprotocol/server/ext/events', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@modelcontextprotocol/server/ext/events')>();
  return {
    ...actual,
    EventsExtension: class extends actual.EventsExtension {
      constructor(options: ConstructorParameters<typeof actual.EventsExtension>[0]) {
        super(options);
        if (options?.webhookSender) {
          capturedWebhookSenders.push(options.webhookSender);
        }
      }
    },
  };
});

type Handler = (request: Request) => Promise<Response>;

function handlerFetch(handler: Handler, token: string): typeof fetch {
  return (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const headers = new Headers(request.headers);
    headers.set('authorization', `Bearer ${token}`);
    return handler(new Request(request, { headers }));
  };
}

async function connectV2(handler: Handler, token: string) {
  const events = new EventsClientExtension({ pollIntervalFloorMs: 10 });
  const client = new ClientV2(
    { name: 'webhook-test-client', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' }, extensions: [events] },
  );
  const transport = new StreamableHTTPClientTransportV2(new URL(ENDPOINT), {
    fetch: handlerFetch(handler, token),
  });
  await client.connect(transport);
  return {
    client,
    events,
    close: async () => {
      await transport.terminateSession?.().catch(() => {});
      await client.close();
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(20);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function makeAuth(subject: string, tenantId: string, scopes = ['events:read']): McpAuthContext {
  return { subject, tenantId, scopes, authMethod: 'api_key' };
}

function makeOrderEvent(store: Array<{ id: string; tenantId: string; orderId: string }>) {
  return defineMcpEvent({
    name: 'order.created',
    description: 'Order created',
    inputSchema: z.object({}).strict(),
    payloadSchema: z.object({ orderId: z.string(), tenantId: z.string() }).strict(),
    scopes: ['events:read'],
    check: (ctx: McpEventContext, _args, cursor) => {
      const tenantEvents = store.filter((e) => e.tenantId === ctx.tenantId);
      const start = cursor === null ? tenantEvents.length : Number(cursor);
      const slice = tenantEvents.slice(start);
      return {
        events: slice.map((item) => ({
          eventId: item.id,
          data: { orderId: item.orderId, tenantId: item.tenantId },
        })),
        cursor: String(start + slice.length),
      };
    },
  });
}

async function readNodeRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function sendFetchResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  const buf = Buffer.from(await response.arrayBuffer());
  res.end(buf);
}

interface LocalReceiver {
  origin: string;
  url: string;
  close: () => Promise<void>;
}

async function startLocalReceiver(
  handler: (req: Request, rawHeaders: IncomingMessage['headers']) => Promise<Response> | Response,
): Promise<LocalReceiver> {
  const server = createServer(async (req, res) => {
    try {
      const body = await readNodeRequestBody(req);
      const address = server.address();
      if (!address || typeof address === 'string') {
        res.statusCode = 500;
        res.end();
        return;
      }
      const origin = `http://127.0.0.1:${address.port}`;
      const url = `${origin}${req.url ?? '/'}`;
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) {
          for (const v of value) headers.append(key, v);
        } else if (value !== undefined) {
          headers.set(key, value);
        }
      }
      const request = new Request(url, {
        method: req.method ?? 'POST',
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : new Uint8Array(body),
      });
      const response = await handler(request, req.headers);
      await sendFetchResponse(res, response);
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err));
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local receiver');
  }
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    url: `${origin}/webhook`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function makeSecretTracker(): {
  secrets: WebhookSecrets;
  addPending: (secret: string) => void;
  bindSubscription: (id: string, secret: string) => void;
} {
  const pending = new Set<string>();
  const byId = new Map<string, string[]>();
  return {
    addPending: (secret) => pending.add(secret),
    bindSubscription: (id, secret) => {
      pending.delete(secret);
      byId.set(id, [secret]);
    },
    secrets: {
      forSubscription: (id) => byId.get(id),
      pending: () => [...pending],
    },
  };
}

describe('MCP Events webhooks (SEP-3415)', () => {
  const cleanups: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await Promise.resolve(fn()).catch(() => {});
    }
  });

  async function createSharedStore(): Promise<{
    db: DbClient;
    store: SqlWebhookSubscriptionStore;
    encryptionKey: string;
  }> {
    const db = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' });
    cleanups.push(() => db.close());
    await runAdvisoryMigrations(db, { migrations: coreMigrations });
    const encryptionKey = randomBytes(32).toString('base64');
    const secrets = createSqlSecretStore(db, { key: encryptionKey });
    const store = createSqlWebhookSubscriptionStore({ client: db, secrets });
    return { db, store, encryptionKey };
  }

  function createResumingHandler(store: SqlWebhookSubscriptionStore, ttlMs = 60_000) {
    return createMcpHandler({
      name: 'webhooks-close',
      version: '1.0.0',
      authenticate: () => null,
      tools: [],
      eventOptions: { webhooks: { store, ttlMs, isStillAllowed: () => true } },
      events: [makeOrderEvent([])],
    });
  }

  it('close() before the first resume round keeps both timers from starting one', async () => {
    const { store } = await createSharedStore();
    const list = vi.spyOn(store, 'listByName');
    const handler = createResumingHandler(store, 200);

    await handler.close();
    await sleep(350);

    expect(list).not.toHaveBeenCalled();
  });

  it('close() stops the scheduled resume rounds', async () => {
    const { store } = await createSharedStore();
    const list = vi.spyOn(store, 'listByName');
    const handler = createResumingHandler(store, 200);
    await waitFor(() => list.mock.calls.length >= 2);

    await handler.close();
    const calls = list.mock.calls.length;
    await sleep(350);

    expect(list).toHaveBeenCalledTimes(calls);
  });

  it('every close() call waits for the running resume round', async () => {
    const { store } = await createSharedStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    const list = vi.spyOn(store, 'listByName').mockImplementation(async function* () {
      entered = true;
      await gate;
    });
    const handler = createResumingHandler(store, 200);
    await waitFor(() => entered);

    let settled = 0;
    const first = handler.close().then(() => settled++);
    const second = handler.close().then(() => settled++);
    // Long enough for the interval to fire while the round is still running.
    await sleep(120);
    expect(settled).toBe(0);

    release();
    await Promise.all([first, second]);
    await handler.close();
    await sleep(120);

    expect(list).toHaveBeenCalledTimes(1);
  });

  it('close() resolves after a resume round that fails', async () => {
    const { store } = await createSharedStore();
    let fail!: (error: Error) => void;
    const gate = new Promise<void>((_, reject) => {
      fail = reject;
    });
    let entered = false;
    vi.spyOn(store, 'listByName').mockImplementation(async function* () {
      entered = true;
      await gate;
    });
    const handler = createResumingHandler(store);
    await waitFor(() => entered);

    const closed = handler.close();
    fail(new Error('store away'));

    await expect(closed).resolves.toBeUndefined();
  });

  it('close() resolves without events, and the handler still answers requests', async () => {
    const handler = createMcpHandler({
      name: 'webhooks-close-plain',
      version: '1.0.0',
      authenticate: () => null,
      tools: [],
    });

    await handler.close();
    await handler.close();

    const response = await handler(new Request(ENDPOINT, { method: 'POST' }));
    expect(response.status).toBe(401);
  });

  it('offers no webhook delivery while eventOptions.webhooks is off', async () => {
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const handler = createMcpHandler({
      name: 'webhooks-off',
      version: '1.0.0',
      authenticate: () => makeAuth('alice', 'tenant-a'),
      tools: [],
      eventOptions: { checkIntervalMs: 20 },
      events: [makeOrderEvent(eventStore)],
    });

    const conn = await connectV2(handler, 'tok');
    cleanups.push(conn.close);

    await expect(
      conn.client.request(
        {
          method: 'events/subscribe',
          params: {
            name: 'order.created',
            arguments: {},
            delivery: {
              mode: 'webhook',
              url: 'https://hooks.example.com/mcp',
              secret: generateWebhookSecret(),
            },
          },
        } as never,
        z.any(),
      ),
    ).rejects.toThrow();
  });

  it('performs endpoint check, verifies Standard Webhooks signature, and delivers events to a local trusted receiver', async () => {
    const { store } = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const tracker = makeSecretTracker();
    const seenKinds: string[] = [];
    const deliveredEvents: Array<{ subscriptionId: string; payload: unknown }> = [];
    let sawSignatureHeader = false;

    const receiver = await startLocalReceiver(async (request) => {
      if (request.headers.get('webhook-signature')) {
        sawSignatureHeader = true;
      }
      const verified = await verifyWebhookRequest(request, tracker.secrets);
      seenKinds.push(verified.kind);
      if (verified.kind === 'verification') {
        return verified.response;
      }
      if (verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        deliveredEvents.push({
          subscriptionId: verified.subscriptionId,
          payload: verified.event.data,
        });
      }
      return new Response(null, { status: 200 });
    });
    cleanups.push(receiver.close);

    const handler = createMcpHandler({
      name: 'webhooks-basic',
      version: '1.0.0',
      authenticate: () => makeAuth('alice', 'tenant-a'),
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          isStillAllowed: () => true,
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    const conn = await connectV2(handler, 'tok');
    cleanups.push(conn.close);

    const secret = generateWebhookSecret();
    tracker.addPending(secret);

    const subResult = await conn.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: {
            mode: 'webhook',
            url: receiver.url,
            secret,
          },
        },
      } as never,
      z.object({ id: z.string(), refreshBefore: z.string() }).passthrough(),
    );
    cleanups.push(() =>
      conn.client.request(
        {
          method: 'events/unsubscribe',
          params: { name: 'order.created', arguments: {}, delivery: { mode: 'webhook', url: receiver.url } },
        } as never,
        z.any(),
      ),
    );

    tracker.bindSubscription(subResult.id, secret);
    expect(seenKinds).toContain('verification');
    expect(sawSignatureHeader).toBe(true);

    // Saved record has tenantId and subject taken from principal
    const saved = (await store.get(subResult.id)) as SqlWebhookSubscriptionRecord | undefined;
    expect(saved?.tenantId).toBe('tenant-a');
    expect(saved?.subject).toBe('alice');

    eventStore.push({ id: 'evt-1', tenantId: 'tenant-a', orderId: 'ord-101' });

    await waitFor(() => deliveredEvents.length === 1);
    expect(deliveredEvents[0]).toEqual({
      subscriptionId: subResult.id,
      payload: { orderId: 'ord-101', tenantId: 'tenant-a' },
    });
  });

  it('retries webhook delivery after a 500 response from the receiver', { timeout: 15_000 }, async () => {
    const { store } = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const tracker = makeSecretTracker();
    let eventAttempts = 0;
    const webhookIds: string[] = [];
    const deliveredEvents: Array<unknown> = [];

    const receiver = await startLocalReceiver(async (request) => {
      const verified = await verifyWebhookRequest(request, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        eventAttempts += 1;
        webhookIds.push(verified.webhookId);
        if (eventAttempts === 1) {
          return new Response('temporary error', { status: 500 });
        }
        deliveredEvents.push(verified.event.data);
      }
      return new Response(null, { status: 200 });
    });
    cleanups.push(receiver.close);

    const handler = createMcpHandler({
      name: 'webhooks-retry',
      version: '1.0.0',
      authenticate: () => makeAuth('alice', 'tenant-a'),
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          isStillAllowed: () => true,
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    const conn = await connectV2(handler, 'tok');
    cleanups.push(conn.close);

    const secret = generateWebhookSecret();
    tracker.addPending(secret);

    const subResult = await conn.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiver.url, secret },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    cleanups.push(() =>
      conn.client.request(
        {
          method: 'events/unsubscribe',
          params: { name: 'order.created', arguments: {}, delivery: { mode: 'webhook', url: receiver.url } },
        } as never,
        z.any(),
      ),
    );
    tracker.bindSubscription(subResult.id, secret);

    eventStore.push({ id: 'evt-retry-1', tenantId: 'tenant-a', orderId: 'ord-retry' });

    await waitFor(() => deliveredEvents.length === 1, 10_000);
    expect(eventAttempts).toBe(2);
    expect(webhookIds[0]).toBe(webhookIds[1]);
    expect(deliveredEvents[0]).toEqual({ orderId: 'ord-retry', tenantId: 'tenant-a' });
  });

  it('stops delivering after subscription ttlMs expires', async () => {
    const { store } = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const tracker = makeSecretTracker();
    const deliveredEvents: Array<unknown> = [];

    const receiver = await startLocalReceiver(async (request) => {
      const verified = await verifyWebhookRequest(request, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        deliveredEvents.push(verified.event.data);
      }
      return new Response(null, { status: 200 });
    });
    cleanups.push(receiver.close);

    const handler = createMcpHandler({
      name: 'webhooks-expiry',
      version: '1.0.0',
      authenticate: () => makeAuth('alice', 'tenant-a'),
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          isStillAllowed: () => true,
          ttlMs: 120,
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    const conn = await connectV2(handler, 'tok');
    cleanups.push(conn.close);

    const secret = generateWebhookSecret();
    tracker.addPending(secret);

    const subResult = await conn.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiver.url, secret },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    tracker.bindSubscription(subResult.id, secret);

    expect(await store.get(subResult.id)).toBeDefined();
    await sleep(200);

    eventStore.push({ id: 'evt-after-expiry', tenantId: 'tenant-a', orderId: 'ord-expired' });
    await sleep(120);

    expect(deliveredEvents).toHaveLength(0);
    expect(await store.get(subResult.id)).toBeUndefined();
  });

  it('stops delivering and removes subscription on events/unsubscribe', async () => {
    const { store } = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const tracker = makeSecretTracker();
    const deliveredEvents: Array<unknown> = [];

    const receiver = await startLocalReceiver(async (request) => {
      const verified = await verifyWebhookRequest(request, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        deliveredEvents.push(verified.event.data);
      }
      return new Response(null, { status: 200 });
    });
    cleanups.push(receiver.close);

    const handler = createMcpHandler({
      name: 'webhooks-unsub',
      version: '1.0.0',
      authenticate: () => makeAuth('alice', 'tenant-a'),
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          isStillAllowed: () => true,
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    const conn = await connectV2(handler, 'tok');
    cleanups.push(conn.close);

    const secret = generateWebhookSecret();
    tracker.addPending(secret);

    const subResult = await conn.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiver.url, secret },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    tracker.bindSubscription(subResult.id, secret);

    eventStore.push({ id: 'evt-1', tenantId: 'tenant-a', orderId: 'ord-1' });
    await waitFor(() => deliveredEvents.length === 1);

    await conn.client.request(
      {
        method: 'events/unsubscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiver.url },
        },
      } as never,
      z.any(),
    );

    expect(await store.get(subResult.id)).toBeUndefined();

    eventStore.push({ id: 'evt-2', tenantId: 'tenant-a', orderId: 'ord-2' });
    await sleep(100);
    expect(deliveredEvents).toHaveLength(1);
  });

  it('delivers from a second process sharing the subscription store', async () => {
    const { store } = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const tracker = makeSecretTracker();
    const deliveredEvents: Array<{ subscriptionId: string; data: unknown }> = [];

    const receiver = await startLocalReceiver(async (request) => {
      const verified = await verifyWebhookRequest(request, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        deliveredEvents.push({
          subscriptionId: verified.subscriptionId,
          data: verified.event.data,
        });
      }
      return new Response(null, { status: 200 });
    });
    cleanups.push(receiver.close);

    const makeHandler = (checkIntervalMs: number) =>
      createMcpHandler({
        name: 'webhooks-second-proc',
        version: '1.0.0',
        authenticate: () => makeAuth('alice', 'tenant-a'),
        tools: [],
        eventOptions: {
          checkIntervalMs,
          webhooks: {
            store,
            isStillAllowed: () => true,
            trustedOrigins: [receiver.origin],
          },
        },
        events: [makeOrderEvent(eventStore)],
      });

    // Process 1 creates the subscription (slow check interval so process 2 delivers)
    const handler1 = makeHandler(60_000);
    const conn1 = await connectV2(handler1, 'tok');
    cleanups.push(conn1.close);

    const secret = generateWebhookSecret();
    tracker.addPending(secret);

    const sub1 = await conn1.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiver.url, secret },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    tracker.bindSubscription(sub1.id, secret);

    // Process 2 shares the store and refreshes the subscription
    const handler2 = makeHandler(25);
    const conn2 = await connectV2(handler2, 'tok');
    cleanups.push(conn2.close);

    const sub2 = await conn2.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          cursor: '0',
          delivery: { mode: 'webhook', url: receiver.url, secret },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    cleanups.push(() =>
      conn2.client.request(
        {
          method: 'events/unsubscribe',
          params: { name: 'order.created', arguments: {}, delivery: { mode: 'webhook', url: receiver.url } },
        } as never,
        z.any(),
      ),
    );
    expect(sub2.id).toBe(sub1.id);

    eventStore.push({ id: 'evt-p2', tenantId: 'tenant-a', orderId: 'ord-p2' });
    await waitFor(() => deliveredEvents.length === 1);
    expect(deliveredEvents[0]).toEqual({
      subscriptionId: sub1.id,
      data: { orderId: 'ord-p2', tenantId: 'tenant-a' },
    });
  });

  it.each(['concurrent', 'retry', 'expired claim'] as const)(
    'delivers each event once across handlers: %s',
    { timeout: 20_000 },
    async (scenario) => {
      const { store } = await createSharedStore();
      const claim = vi.spyOn(store, 'claimDelivery');
      const complete = vi.spyOn(store, 'completeDelivery');
      const release = vi.spyOn(store, 'releaseDelivery');
      const startCursor = vi.spyOn(store, 'setStartCursor');
      const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
      const tracker = makeSecretTracker();
      const accepted: string[] = [];
      let attempts = 0;
      let expiredAt = 0;
      const receiver = await startLocalReceiver(async (request) => {
        const verified = await verifyWebhookRequest(request, tracker.secrets);
        if (verified.kind === 'verification' || verified.kind === 'rejected') return verified.response;
        if (verified.kind === 'event') {
          attempts += 1;
          if (scenario === 'retry' && attempts === 1) return new Response(null, { status: 500 });
          if (scenario === 'expired claim') expect(Date.now()).toBeGreaterThanOrEqual(expiredAt);
          accepted.push(verified.event.eventId);
        }
        return new Response(null, { status: 200 });
      });
      cleanups.push(receiver.close);
      const makeHandler = (checkIntervalMs: number) => createMcpHandler({
        name: 'webhooks-shared-claims',
        version: '1.0.0',
        authenticate: () => makeAuth('alice', 'tenant-a'),
        tools: [],
        events: [makeOrderEvent(eventStore)],
        eventOptions: {
          checkIntervalMs,
          webhooks: { store, isStillAllowed: () => true, trustedOrigins: [receiver.origin] },
        },
      });
      const a = await connectV2(makeHandler(scenario === 'expired claim' ? 60_000 : 20), 'tok');
      cleanups.push(a.close);
      const b = await connectV2(makeHandler(20), 'tok');
      cleanups.push(b.close);
      const secret = generateWebhookSecret();
      tracker.addPending(secret);
      const params = {
        name: 'order.created', arguments: {}, cursor: '0',
        delivery: { mode: 'webhook', url: receiver.url, secret },
      };
      const sub = await a.client.request({ method: 'events/subscribe', params } as never, z.any());
      tracker.bindSubscription(sub.id, secret);
      const renewed = await b.client.request({ method: 'events/subscribe', params } as never, z.any());
      cleanups.push(async () => {
        for (const conn of [a, b]) {
          await conn.client.request({ method: 'events/unsubscribe', params } as never, z.any()).catch(() => {});
        }
      });
      expect(renewed.id).toBe(sub.id);
      if (scenario === 'expired claim') {
        expiredAt = Date.now() + 200;
        expect(await store.claimDelivery(sub.id, 'shared-0', '1', 'departed-handler', 200)).toBe('claimed');
      }
      const count = scenario === 'concurrent' ? 20 : 1;
      for (let i = 0; i < count; i += 1) {
        eventStore.push({ id: `shared-${i}`, tenantId: 'tenant-a', orderId: `order-${i}` });
      }
      await waitFor(() => accepted.length >= count, 15_000);
      await sleep(1500);
      expect(accepted.sort()).toEqual(eventStore.map((event) => event.id).sort());
      expect(startCursor).toHaveBeenCalledWith(sub.id, '0');
      expect(claim.mock.calls.some((args) => args[3] !== 'departed-handler' && args[4] === 60_000)).toBe(true);
      expect(complete).toHaveBeenCalledTimes(count);
      if (scenario === 'expired claim') expect(attempts).toBe(1);
      if (scenario === 'retry') {
        expect(attempts).toBe(2);
        expect(release).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each(['at once', 'after a failed takeover', 'with a new key after the old one was revoked'] as const)(
    'delivers what happened before a renewal without a cursor at another process: %s',
    async (scenario) => {
      const { store } = await createSharedStore();
      const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
      const tracker = makeSecretTracker();
      const accepted: string[] = [];
      const errors: string[] = [];
      let unavailable = scenario === 'after a failed takeover';
      const receiver = await startLocalReceiver(async (request) => {
        const verified = await verifyWebhookRequest(request, tracker.secrets);
        if (verified.kind === 'verification' || verified.kind === 'rejected') return verified.response;
        if (verified.kind === 'event') accepted.push(verified.event.eventId);
        return new Response(null, { status: 200 });
      });
      cleanups.push(receiver.close);
      const newKey = scenario === 'with a new key after the old one was revoked';
      const connect = async (checkIntervalMs: number, keyId: string, isStillAllowed: (keyId?: string) => boolean) => {
        const conn = await connectV2(createMcpHandler({
          name: 'webhooks-renewal-takeover',
          version: '1.0.0',
          logger: { error: (message: string) => void errors.push(message) } as never,
          authenticate: () => ({ ...makeAuth('alice', 'tenant-a'), keyId }),
          tools: [],
          events: [makeOrderEvent(eventStore)],
          eventOptions: {
            checkIntervalMs,
            // Without the takeover rounds only the renewal can bring the events back.
            webhooks: {
              store, resume: false, isStillAllowed: (info) => isStillAllowed(info.keyId), trustedOrigins: [receiver.origin],
            },
          },
        }), 'tok');
        cleanups.push(conn.close);
        return conn;
      };
      const secret = generateWebhookSecret();
      tracker.addPending(secret);
      const params = {
        name: 'order.created', arguments: {}, delivery: { mode: 'webhook', url: receiver.url, secret },
      };
      // The first process never looks for events again, as if it had died.
      const a = await connect(60_000, 'key-1', () => true);
      const sub = await a.client.request({ method: 'events/subscribe', params } as never, z.any());
      tracker.bindSubscription(sub.id, secret);
      for (const id of ['gap-1', 'gap-2']) eventStore.push({ id, tenantId: 'tenant-a', orderId: id });

      const b = await connect(20, newKey ? 'key-2' : 'key-1', (keyId) => {
        if (unavailable) throw new Error('permission service away');
        return keyId === (newKey ? 'key-2' : 'key-1');
      });
      const renew = () => b.client.request({ method: 'events/subscribe', params } as never, z.any());
      if (unavailable) {
        await expect(renew()).rejects.toThrow();
        expect(errors).toContain('MCP webhook resume isStillAllowed failed');
        expect(await store.get(sub.id)).toBeDefined();
        unavailable = false;
      }
      const renewed = await renew();
      cleanups.push(() => b.client.request({ method: 'events/unsubscribe', params } as never, z.any()));
      expect(renewed.id).toBe(sub.id);
      eventStore.push({ id: 'after', tenantId: 'tenant-a', orderId: 'after' });
      await waitFor(() => accepted.length >= 3);
      await sleep(200);
      expect(accepted.sort()).toEqual(['after', 'gap-1', 'gap-2']);
    },
  );

  it('refuses private addresses when trustedOrigins is not configured', async () => {
    const { store } = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const receiver = await startLocalReceiver(() => new Response(null, { status: 200 }));
    cleanups.push(receiver.close);

    const handler = createMcpHandler({
      name: 'webhooks-no-trusted',
      version: '1.0.0',
      authenticate: () => makeAuth('alice', 'tenant-a'),
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          isStillAllowed: () => true,
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    const conn = await connectV2(handler, 'tok');
    cleanups.push(conn.close);

    // http://127.0.0.1 is refused without trustedOrigins
    await expect(
      conn.client.request(
        {
          method: 'events/subscribe',
          params: {
            name: 'order.created',
            arguments: {},
            delivery: {
              mode: 'webhook',
              url: receiver.url,
              secret: generateWebhookSecret(),
            },
          },
        } as never,
        z.any(),
      ),
    ).rejects.toThrow();

    // https://127.0.0.1 is also refused by nodeWebhookSender (private address)
    await expect(
      conn.client.request(
        {
          method: 'events/subscribe',
          params: {
            name: 'order.created',
            arguments: {},
            delivery: {
              mode: 'webhook',
              url: 'https://127.0.0.1:65432/webhook',
              secret: generateWebhookSecret(),
            },
          },
        } as never,
        z.any(),
      ),
    ).rejects.toThrow();
  });

  it('prunes expired subscriptions at most once per hour on delivery, never at startup, and logs faults', async () => {
    const { store } = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const tracker = makeSecretTracker();
    const deliveredEvents: Array<unknown> = [];
    const loggedErrors: Array<{ message: string; context?: Record<string, unknown> }> = [];

    const receiver = await startLocalReceiver(async (request) => {
      const verified = await verifyWebhookRequest(request, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        deliveredEvents.push(verified.event.data);
      }
      return new Response(null, { status: 200 });
    });
    cleanups.push(receiver.close);

    let failPrune = false;
    const pruneCalls: number[] = [];
    const origPrune = store.pruneExpired.bind(store);
    store.pruneExpired = async (beforeMs?: number) => {
      pruneCalls.push(beforeMs ?? -1);
      if (failPrune) {
        throw new Error('prune failed');
      }
      return origPrune(beforeMs);
    };

    const handler = createMcpHandler({
      name: 'webhooks-prune',
      version: '1.0.0',
      authenticate: () => makeAuth('alice', 'tenant-a'),
      tools: [],
      logger: {
        error: (message, context) => {
          loggedErrors.push({ message, context });
        },
      },
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          isStillAllowed: () => true,
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    // Never called at process start
    expect(pruneCalls).toHaveLength(0);

    const conn = await connectV2(handler, 'tok');
    cleanups.push(conn.close);

    const secret = generateWebhookSecret();
    tracker.addPending(secret);

    const sub = await conn.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiver.url, secret },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    cleanups.push(() =>
      conn.client.request(
        {
          method: 'events/unsubscribe',
          params: { name: 'order.created', arguments: {}, delivery: { mode: 'webhook', url: receiver.url } },
        } as never,
        z.any(),
      ),
    );
    tracker.bindSubscription(sub.id, secret);

    // Still not called before any delivery
    expect(pruneCalls).toHaveLength(0);

    // First delivery triggers pruneExpired(now - 1 hour)
    const beforeDelivery = Date.now();
    eventStore.push({ id: 'evt-p1', tenantId: 'tenant-a', orderId: 'ord-p1' });
    await waitFor(() => deliveredEvents.length === 1 && pruneCalls.length === 1);

    const oneHourMs = 3_600_000;
    expect(pruneCalls[0]).toBeGreaterThanOrEqual(beforeDelivery - oneHourMs - 100);
    expect(pruneCalls[0]).toBeLessThanOrEqual(Date.now() - oneHourMs + 100);

    // Second delivery within 1 hour does not trigger pruneExpired again
    eventStore.push({ id: 'evt-p2', tenantId: 'tenant-a', orderId: 'ord-p2' });
    await waitFor(() => deliveredEvents.length === 2);
    await sleep(50);
    expect(pruneCalls).toHaveLength(1);

    // Fault in pruneExpired is only logged and does not break delivery
    const handlerFail = createMcpHandler({
      name: 'webhooks-prune-fault',
      version: '1.0.0',
      authenticate: () => makeAuth('alice', 'tenant-a'),
      tools: [],
      logger: {
        error: (message, context) => {
          loggedErrors.push({ message, context });
        },
      },
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          isStillAllowed: () => true,
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });
    const connFail = await connectV2(handlerFail, 'tok');
    cleanups.push(connFail.close);

    failPrune = true;
    const secret2 = generateWebhookSecret();
    tracker.addPending(secret2);
    const sub2 = await connFail.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: `${receiver.url}/2`, secret: secret2 },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    cleanups.push(() =>
      connFail.client.request(
        {
          method: 'events/unsubscribe',
          params: { name: 'order.created', arguments: {}, delivery: { mode: 'webhook', url: `${receiver.url}/2` } },
        } as never,
        z.any(),
      ),
    );
    tracker.bindSubscription(sub2.id, secret2);

    eventStore.push({ id: 'evt-p3', tenantId: 'tenant-a', orderId: 'ord-p3' });
    await waitFor(() => loggedErrors.length > 0 && deliveredEvents.length >= 3);
    expect(loggedErrors.some((e) => e.message.toLowerCase().includes('prune'))).toBe(true);
  });

  it('keeps tenant separation in one shared webhook store', async () => {
    const { store } = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const tracker = makeSecretTracker();
    const deliveredBySub = new Map<string, unknown[]>();

    const receiver = await startLocalReceiver(async (request) => {
      const verified = await verifyWebhookRequest(request, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        const list = deliveredBySub.get(verified.subscriptionId) ?? [];
        list.push(verified.event.data);
        deliveredBySub.set(verified.subscriptionId, list);
      }
      return new Response(null, { status: 200 });
    });
    cleanups.push(receiver.close);

    const handler = createMcpHandler({
      name: 'webhooks-tenants',
      version: '1.0.0',
      authenticate: (req) => {
        const auth = req.headers.get('authorization');
        if (auth === 'Bearer tok-a') return makeAuth('alice', 'tenant-a');
        if (auth === 'Bearer tok-b') return makeAuth('bob', 'tenant-b');
        return null;
      },
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          isStillAllowed: () => true,
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    const connA = await connectV2(handler, 'tok-a');
    cleanups.push(connA.close);
    const connB = await connectV2(handler, 'tok-b');
    cleanups.push(connB.close);

    const secretA = generateWebhookSecret();
    const secretB = generateWebhookSecret();
    tracker.addPending(secretA);
    tracker.addPending(secretB);

    const subA = await connA.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiver.url, secret: secretA },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    cleanups.push(() =>
      connA.client.request(
        {
          method: 'events/unsubscribe',
          params: { name: 'order.created', arguments: {}, delivery: { mode: 'webhook', url: receiver.url } },
        } as never,
        z.any(),
      ),
    );
    tracker.bindSubscription(subA.id, secretA);

    const subB = await connB.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiver.url, secret: secretB },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    cleanups.push(() =>
      connB.client.request(
        {
          method: 'events/unsubscribe',
          params: { name: 'order.created', arguments: {}, delivery: { mode: 'webhook', url: receiver.url } },
        } as never,
        z.any(),
      ),
    );
    tracker.bindSubscription(subB.id, secretB);

    expect(subA.id).not.toBe(subB.id);
    expect(((await store.get(subA.id)) as SqlWebhookSubscriptionRecord | undefined)?.tenantId).toBe('tenant-a');
    expect(((await store.get(subB.id)) as SqlWebhookSubscriptionRecord | undefined)?.tenantId).toBe('tenant-b');

    eventStore.push({ id: 'evt-a', tenantId: 'tenant-a', orderId: 'ord-a' });
    eventStore.push({ id: 'evt-b', tenantId: 'tenant-b', orderId: 'ord-b' });

    await waitFor(
      () => (deliveredBySub.get(subA.id)?.length ?? 0) === 1 && (deliveredBySub.get(subB.id)?.length ?? 0) === 1,
    );
    expect(deliveredBySub.get(subA.id)).toEqual([{ orderId: 'ord-a', tenantId: 'tenant-a' }]);
    expect(deliveredBySub.get(subB.id)).toEqual([{ orderId: 'ord-b', tenantId: 'tenant-b' }]);
  });

  it('passes scopes and authMethod to check() in a second process after renewal', async () => {
    const { store } = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const tracker = makeSecretTracker();
    const deliveredEvents: unknown[] = [];
    const seenAuths: Array<{ scopes: readonly string[]; authMethod: string | undefined }> = [];

    const receiver = await startLocalReceiver(async (request) => {
      const verified = await verifyWebhookRequest(request, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        deliveredEvents.push(verified.event.data);
      }
      return new Response(null, { status: 200 });
    });
    cleanups.push(receiver.close);

    const makeAuthEvent = (recordAuth: boolean) =>
      defineMcpEvent({
        name: 'order.created',
        description: 'Order created',
        inputSchema: z.object({}).strict(),
        payloadSchema: z.object({ orderId: z.string(), tenantId: z.string() }).strict(),
        scopes: ['events:read'],
        check: (ctx: McpEventContext, _args, cursor) => {
          if (recordAuth) {
            seenAuths.push({ scopes: [...ctx.auth.scopes], authMethod: ctx.auth.authMethod });
          }
          const tenantEvents = eventStore.filter((e) => e.tenantId === ctx.tenantId);
          const start = cursor === null ? tenantEvents.length : Number(cursor);
          const slice = tenantEvents.slice(start);
          return {
            events: slice.map((item) => ({
              eventId: item.id,
              data: { orderId: item.orderId, tenantId: item.tenantId },
            })),
            cursor: String(start + slice.length),
          };
        },
      });

    const makeHandler = (checkIntervalMs: number, recordAuth: boolean) =>
      createMcpHandler({
        name: 'webhooks-renewal-proc2',
        version: '1.0.0',
        authenticate: () => makeAuth('alice', 'tenant-a', ['events:read', 'orders:extra']),
        tools: [],
        eventOptions: {
          checkIntervalMs,
          webhooks: {
            store,
            isStillAllowed: () => true,
            trustedOrigins: [receiver.origin],
          },
        },
        events: [makeAuthEvent(recordAuth)],
      });

    // Process 1 creates the subscription
    const handler1 = makeHandler(60_000, false);
    const conn1 = await connectV2(handler1, 'tok');
    cleanups.push(conn1.close);

    const secret = generateWebhookSecret();
    tracker.addPending(secret);

    const sub1 = await conn1.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiver.url, secret },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    tracker.bindSubscription(sub1.id, secret);

    // Process 2 renews the subscription and runs check()
    const handler2 = makeHandler(25, true);
    const conn2 = await connectV2(handler2, 'tok');
    cleanups.push(conn2.close);

    const sub2 = await conn2.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          cursor: '0',
          delivery: { mode: 'webhook', url: receiver.url, secret },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    cleanups.push(() =>
      conn2.client.request(
        {
          method: 'events/unsubscribe',
          params: { name: 'order.created', arguments: {}, delivery: { mode: 'webhook', url: receiver.url } },
        } as never,
        z.any(),
      ),
    );
    expect(sub2.id).toBe(sub1.id);

    eventStore.push({ id: 'evt-r1', tenantId: 'tenant-a', orderId: 'ord-r1' });
    await waitFor(() => deliveredEvents.length === 1 && seenAuths.length >= 1);
    expect(seenAuths[0]).toEqual({
      scopes: ['events:read', 'orders:extra'],
      authMethod: 'api_key',
    });
  });

  it('updates scopes seen by check() after renewal with fewer scopes in the same process', async () => {
    const { store } = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const tracker = makeSecretTracker();
    const deliveredEvents: unknown[] = [];
    const seenScopes: string[][] = [];

    const receiver = await startLocalReceiver(async (request) => {
      const verified = await verifyWebhookRequest(request, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        deliveredEvents.push(verified.event.data);
      }
      return new Response(null, { status: 200 });
    });
    cleanups.push(receiver.close);

    let currentScopes = ['events:read', 'orders:extra'];
    const handler = createMcpHandler({
      name: 'webhooks-renewal-fewer-scopes',
      version: '1.0.0',
      authenticate: () => makeAuth('alice', 'tenant-a', currentScopes),
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          isStillAllowed: () => true,
          trustedOrigins: [receiver.origin],
        },
      },
      events: [
        defineMcpEvent({
          name: 'order.created',
          description: 'Order created',
          inputSchema: z.object({}).strict(),
          payloadSchema: z.object({ orderId: z.string(), tenantId: z.string() }).strict(),
          scopes: ['events:read'],
          check: (ctx: McpEventContext, _args, cursor) => {
            const tenantEvents = eventStore.filter((e) => e.tenantId === ctx.tenantId);
            const start = cursor === null ? tenantEvents.length : Number(cursor);
            const slice = tenantEvents.slice(start);
            if (slice.length > 0) {
              seenScopes.push([...ctx.auth.scopes]);
            }
            return {
              events: slice.map((item) => ({
                eventId: item.id,
                data: { orderId: item.orderId, tenantId: item.tenantId },
              })),
              cursor: String(start + slice.length),
            };
          },
        }),
      ],
    });

    const conn = await connectV2(handler, 'tok');
    cleanups.push(conn.close);

    const secret = generateWebhookSecret();
    tracker.addPending(secret);

    const sub1 = await conn.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiver.url, secret },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    cleanups.push(() =>
      conn.client.request(
        {
          method: 'events/unsubscribe',
          params: { name: 'order.created', arguments: {}, delivery: { mode: 'webhook', url: receiver.url } },
        } as never,
        z.any(),
      ),
    );
    tracker.bindSubscription(sub1.id, secret);

    eventStore.push({ id: 'evt-s1', tenantId: 'tenant-a', orderId: 'ord-s1' });
    await waitFor(() => deliveredEvents.length === 1);
    expect(seenScopes[0]).toEqual(['events:read', 'orders:extra']);

    // Renew with fewer scopes in the same process
    currentScopes = ['events:read'];
    const sub2 = await conn.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiver.url, secret },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    expect(sub2.id).toBe(sub1.id);

    eventStore.push({ id: 'evt-s2', tenantId: 'tenant-a', orderId: 'ord-s2' });
    await waitFor(() => deliveredEvents.length === 2);
    expect(seenScopes[1]).toEqual(['events:read']);
  });

  it('returns neutral text and logs the cause when store.get throws', async () => {
    const { store } = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const loggedErrors: Array<{ message: string; context: Record<string, unknown> | undefined }> = [];

    const receiver = await startLocalReceiver(() => new Response(null, { status: 200 }));
    cleanups.push(receiver.close);

    const faultyStore: SqlWebhookSubscriptionStore = {
      ...store,
      get: async () => {
        throw new Error('database connection refused at db.example.test:5432');
      },
      put: (record) => store.put(record),
      delete: (id) => store.delete(id),
      listByName: (name) => store.listByName(name),
      pruneExpired: (beforeMs) => store.pruneExpired(beforeMs),
    };

    const handler = createMcpHandler({
      name: 'webhooks-store-get-error',
      version: '1.0.0',
      authenticate: () => makeAuth('alice', 'tenant-a'),
      tools: [],
      logger: {
        error: (message, context) => {
          loggedErrors.push({ message, context });
        },
      },
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store: faultyStore,
          isStillAllowed: () => true,
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    const conn = await connectV2(handler, 'tok');
    cleanups.push(conn.close);

    let caughtError: unknown;
    try {
      await conn.client.request(
        {
          method: 'events/subscribe',
          params: {
            name: 'order.created',
            arguments: {},
            delivery: {
              mode: 'webhook',
              url: receiver.url,
              secret: generateWebhookSecret(),
            },
          },
        } as never,
        z.any(),
      );
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(Error);
    const errorMessage = (caughtError as Error).message;
    expect(errorMessage).toContain('Webhook subscriptions are unavailable');
    expect(errorMessage).not.toContain('db.example.test');
    expect(errorMessage).not.toContain('database connection refused');

    expect(loggedErrors.length).toBeGreaterThan(0);
    expect(JSON.stringify(loggedErrors)).toContain('database connection refused at db.example.test:5432');
  });

  it('falls through on unreadable webhook bodies, and a store fault after delivery is no failed delivery', async () => {
    const { store } = await createSharedStore();
    const claim = vi.spyOn(store, 'claimDelivery');
    const receivedBodies: string[] = [];
    const receiver = await startLocalReceiver(async (request) => {
      receivedBodies.push(await request.text());
      return new Response(null, { status: 200 });
    });
    cleanups.push(receiver.close);

    const subscriptionId = 'sub-malformed-body-test';
    await store.put({
      id: subscriptionId,
      principal: JSON.stringify(['tenant-a', 'alice']),
      name: 'order.created',
      arguments: {},
      url: receiver.url,
      secret: generateWebhookSecret(),
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    const senderCountBefore = capturedWebhookSenders.length;
    createMcpHandler({
      name: 'webhooks-malformed-body',
      version: '1.0.0',
      authenticate: () => makeAuth('alice', 'tenant-a'),
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          isStillAllowed: () => true,
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent([])],
    });
    expect(capturedWebhookSenders.length).toBeGreaterThan(senderCountBefore);
    const sender = capturedWebhookSenders.at(-1)!;

    const malformedBodies = ['', '{"eventId":', 'not-json', 'null'];
    for (const body of malformedBodies) {
      const outcome = await sender({
        url: receiver.url,
        headers: { [WEBHOOK_SUBSCRIPTION_ID_HEADER]: subscriptionId },
        body,
        trusted: true,
        signal: AbortSignal.timeout(5_000),
      });
      expect(outcome).toMatchObject({ status: 200 });
    }

    expect(claim).not.toHaveBeenCalled();
    expect(receivedBodies).toEqual(malformedBodies);

    // The event arrived: a store fault afterwards must not make the library send it again.
    vi.spyOn(store, 'completeDelivery').mockRejectedValueOnce(new Error('store away'));
    const outcome = await sender({
      url: receiver.url,
      headers: { [WEBHOOK_SUBSCRIPTION_ID_HEADER]: subscriptionId },
      body: '{"eventId":"e1","cursor":"1"}',
      trusted: true,
      signal: AbortSignal.timeout(5_000),
    });
    expect(outcome).toMatchObject({ status: 200 });
  });

  it('resumes stored subscriptions on a new handler without an outside request and keeps expiresAt unchanged', async () => {
    const { store } = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const tracker = makeSecretTracker();
    const deliveredEvents: Array<{ orderId: string; tenantId: string }> = [];

    const receiver = await startLocalReceiver(async (request) => {
      const verified = await verifyWebhookRequest(request, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        deliveredEvents.push(verified.event.data as { orderId: string; tenantId: string });
      }
      return new Response(null, { status: 200 });
    });
    cleanups.push(receiver.close);

    let stoppedA = false;
    const handlerA = createMcpHandler({
      name: 'webhooks-resume-a',
      version: '1.0.0',
      authenticate: () => ({ ...makeAuth('alice', 'tenant-a'), keyId: 'key-1' }),
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          ttlMs: 60_000,
          isStillAllowed: () => {
            if (stoppedA) throw new Error('handler A stopped');
            return true;
          },
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    const connA = await connectV2(handlerA, 'tok');
    cleanups.push(connA.close);

    const secret = generateWebhookSecret();
    tracker.addPending(secret);

    const sub = await connA.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiver.url, secret },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    tracker.bindSubscription(sub.id, secret);

    const storedBefore = await store.get(sub.id);
    expect(storedBefore).toBeDefined();
    const initialExpiresAt = storedBefore!.expiresAt;

    // Stop handler A and write an event during the outage
    stoppedA = true;
    eventStore.push({ id: 'evt-outage-1', tenantId: 'tenant-a', orderId: 'ord-outage-1' });

    // Create handler B on the same database; no external request is sent to handler B
    createMcpHandler({
      name: 'webhooks-resume-b',
      version: '1.0.0',
      authenticate: () => null,
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          ttlMs: 60_000,
          isStillAllowed: () => true,
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    await waitFor(() => deliveredEvents.length === 1, 2_000);
    expect(deliveredEvents[0]).toEqual({ orderId: 'ord-outage-1', tenantId: 'tenant-a' });

    // A later event is also delivered once
    eventStore.push({ id: 'evt-later-2', tenantId: 'tenant-a', orderId: 'ord-later-2' });
    await waitFor(() => deliveredEvents.length === 2, 2_000);
    await sleep(150);
    expect(deliveredEvents).toEqual([
      { orderId: 'ord-outage-1', tenantId: 'tenant-a' },
      { orderId: 'ord-later-2', tenantId: 'tenant-a' },
    ]);

    const storedAfter = await store.get(sub.id);
    expect(storedAfter?.expiresAt).toBe(initialExpiresAt);
  });

  it('deletes a revoked subscription during resume and sends nothing', async () => {
    const { store } = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const tracker = makeSecretTracker();
    const deliveredEvents: unknown[] = [];

    const receiver = await startLocalReceiver(async (request) => {
      const verified = await verifyWebhookRequest(request, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        deliveredEvents.push(verified.event.data);
      }
      return new Response(null, { status: 200 });
    });
    cleanups.push(receiver.close);

    let stoppedA = false;
    const handlerA = createMcpHandler({
      name: 'webhooks-revoked-a',
      version: '1.0.0',
      authenticate: () => ({ ...makeAuth('alice', 'tenant-a'), keyId: 'key-revoked' }),
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          ttlMs: 60_000,
          isStillAllowed: () => {
            if (stoppedA) throw new Error('handler A stopped');
            return true;
          },
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    const connA = await connectV2(handlerA, 'tok');
    cleanups.push(connA.close);

    const secret = generateWebhookSecret();
    tracker.addPending(secret);

    const sub = await connA.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiver.url, secret },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    tracker.bindSubscription(sub.id, secret);

    stoppedA = true;
    eventStore.push({ id: 'evt-rev-1', tenantId: 'tenant-a', orderId: 'ord-rev-1' });

    createMcpHandler({
      name: 'webhooks-revoked-b',
      version: '1.0.0',
      authenticate: () => null,
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          ttlMs: 60_000,
          isStillAllowed: ({ keyId }) => keyId !== 'key-revoked',
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    await waitFor(async () => (await store.get(sub.id)) === undefined, 2_000);
    await sleep(200);
    expect(deliveredEvents).toHaveLength(0);
  });

  it('does not bring back a subscription that ends during its takeover, and logs it', async () => {
    const { store } = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const tracker = makeSecretTracker();
    const deliveredEvents: unknown[] = [];

    const receiver = await startLocalReceiver(async (request) => {
      const verified = await verifyWebhookRequest(request, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        deliveredEvents.push(verified.event.data);
      }
      return new Response(null, { status: 200 });
    });
    cleanups.push(receiver.close);

    const errors: string[] = [];
    let stoppedA = false;
    const handlerA = createMcpHandler({
      name: 'webhooks-ends-a',
      version: '1.0.0',
      authenticate: () => ({ ...makeAuth('alice', 'tenant-a'), keyId: 'key-ends' }),
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          ttlMs: 60_000,
          isStillAllowed: () => {
            if (stoppedA) throw new Error('handler A stopped');
            return true;
          },
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    const connA = await connectV2(handlerA, 'tok');
    cleanups.push(connA.close);

    const secret = generateWebhookSecret();
    tracker.addPending(secret);

    const sub = await connA.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiver.url, secret },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    tracker.bindSubscription(sub.id, secret);

    stoppedA = true;
    eventStore.push({ id: 'evt-rev-1', tenantId: 'tenant-a', orderId: 'ord-rev-1' });

    createMcpHandler({
      name: 'webhooks-ends-b',
      version: '1.0.0',
      logger: { error: (message: string) => void errors.push(message) } as never,
      authenticate: () => null,
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          ttlMs: 60_000,
          isStillAllowed: async () => {
            await store.delete(sub.id); // the owner ends it just now
            return true;
          },
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    await waitFor(() => errors.includes('MCP webhook resume failed'), 2_000);
    expect(await store.get(sub.id)).toBeUndefined();
    expect(deliveredEvents).toHaveLength(0);
  });

  it('does not resume stored subscriptions when webhooks.resume is false', async () => {
    const { store } = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const tracker = makeSecretTracker();
    const deliveredEvents: unknown[] = [];

    const receiver = await startLocalReceiver(async (request) => {
      const verified = await verifyWebhookRequest(request, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        deliveredEvents.push(verified.event.data);
      }
      return new Response(null, { status: 200 });
    });
    cleanups.push(receiver.close);

    let stoppedA = false;
    const handlerA = createMcpHandler({
      name: 'webhooks-no-resume-a',
      version: '1.0.0',
      authenticate: () => makeAuth('alice', 'tenant-a'),
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          ttlMs: 60_000,
          isStillAllowed: () => {
            if (stoppedA) throw new Error('handler A stopped');
            return true;
          },
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    const connA = await connectV2(handlerA, 'tok');
    cleanups.push(connA.close);

    const secret = generateWebhookSecret();
    tracker.addPending(secret);

    const sub = await connA.client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'order.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiver.url, secret },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    tracker.bindSubscription(sub.id, secret);

    stoppedA = true;
    eventStore.push({ id: 'evt-nr-1', tenantId: 'tenant-a', orderId: 'ord-nr-1' });

    createMcpHandler({
      name: 'webhooks-no-resume-b',
      version: '1.0.0',
      authenticate: () => null,
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          ttlMs: 60_000,
          resume: false,
          isStillAllowed: () => true,
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent(eventStore)],
    });

    await sleep(300);
    expect(deliveredEvents).toHaveLength(0);
    expect(await store.get(sub.id)).toBeDefined();
  });

  it('prevents an outside request from claiming the internal identity', async () => {
    const { store } = await createSharedStore();
    const receiver = await startLocalReceiver(() => new Response(null, { status: 200 }));
    cleanups.push(receiver.close);

    const handler = createMcpHandler({
      name: 'webhooks-outside-identity',
      version: '1.0.0',
      authenticate: () => null,
      rateLimit: { limit: 1, windowMs: 60_000 },
      tools: [],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          isStillAllowed: () => true,
          trustedOrigins: [receiver.origin],
        },
      },
      events: [makeOrderEvent([])],
    });

    const response = await handler(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'ext-1',
          method: 'events/subscribe',
          params: {
            name: 'order.created',
            arguments: {},
            delivery: {
              mode: 'webhook',
              url: receiver.url,
              secret: generateWebhookSecret(),
            },
          },
        }),
      }),
    );

    expect(response.status).toBe(401);
  });
});
