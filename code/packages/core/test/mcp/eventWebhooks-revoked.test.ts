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
import { coreMigrations, createDbClient, runAdvisoryMigrations } from '../../src/db/index.js';
import {
  createMcpHandler,
  createSqlWebhookSubscriptionStore,
  defineMcpEvent,
  type McpAuthContext,
  type McpEventContext,
  type McpEventOptions,
  type McpToolAuditEvent,
  type SqlWebhookSubscriptionRecord,
  type SqlWebhookSubscriptionStore,
} from '../../src/mcp/index.js';
import { createSqlSecretStore } from '../../src/secrets/index.js';
import {
  apiKeyAuthToMcp,
  authenticateApiKey,
  createAfKeysClient,
  createAfKeysWebhookAllowedCheck,
} from '../../src/auth/index.js';
import { fakeAfKeys } from '../../src/testing/afKeys.js';

const ENDPOINT = 'http://localhost/api/mcp';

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
    { name: 'webhook-revoked-test-client', version: '1.0.0' },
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

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(20);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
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
  handler: (req: Request) => Promise<Response> | Response,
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
      const response = await handler(request);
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

describe('MCP Events webhooks revocation and keyId enforcement', () => {
  const cleanups: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await Promise.resolve(fn()).catch(() => {});
    }
  });

  async function createSharedStore(): Promise<SqlWebhookSubscriptionStore> {
    const db = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' });
    cleanups.push(() => db.close());
    await runAdvisoryMigrations(db, { migrations: coreMigrations });
    const encryptionKey = randomBytes(32).toString('base64');
    const secrets = createSqlSecretStore(db, { key: encryptionKey });
    return createSqlWebhookSubscriptionStore({ client: db, secrets });
  }

  it('throws at createMcpHandler startup when webhooks are enabled without isStillAllowed', async () => {
    const store = await createSharedStore();
    expect(() =>
      createMcpHandler({
        name: 'webhooks-missing-check',
        version: '1.0.0',
        authenticate: () => ({ subject: 'user-1', tenantId: 't1', scopes: ['events:read'], keyId: 'k1' }),
        tools: [],
        events: [makeOrderEvent([])],
        eventOptions: {
          webhooks: {
            store,
          } as unknown as NonNullable<McpEventOptions['webhooks']>,
        },
      }),
    ).toThrow(/isStillAllowed/);
  });

  it('stops delivering, deletes subscription, and audits when key is revoked between two events', async () => {
    const store = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const delivered: Array<{ orderId: string }> = [];
    const auditEvents: McpToolAuditEvent[] = [];
    const checkedParams: Array<{ tenantId: string; subject: string; keyId?: string; event: string }> = [];
    let keyRevoked = false;
    const tracker = makeSecretTracker();

    const receiver = await startLocalReceiver(async (req) => {
      const verified = await verifyWebhookRequest(req, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        delivered.push(verified.event.data as { orderId: string });
      }
      return new Response(null, { status: 204 });
    });
    cleanups.push(() => receiver.close());

    const handler = createMcpHandler({
      name: 'webhooks-key-revoked',
      version: '1.0.0',
      authenticate: (): McpAuthContext => ({
        subject: 'user-1',
        tenantId: 'tenant-a',
        scopes: ['events:read'],
        authMethod: 'api_key',
        keyId: 'key-123',
      }),
      tools: [],
      events: [makeOrderEvent(eventStore)],
      onAudit: (ev) => {
        auditEvents.push(ev);
      },
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          trustedOrigins: [receiver.origin],
          isStillAllowed: (ctx) => {
            checkedParams.push(ctx);
            return !keyRevoked;
          },
        },
      },
    });

    const conn = await connectV2(handler, 'tok-1');
    cleanups.push(() => conn.close());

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
      ).catch(() => {}),
    );
    tracker.bindSubscription(sub.id, secret);

    const savedBefore = (await store.get(sub.id)) as SqlWebhookSubscriptionRecord | undefined;
    expect(savedBefore?.tenantId).toBe('tenant-a');
    expect(savedBefore?.subject).toBe('user-1');
    expect(savedBefore?.keyId).toBe('key-123');

    eventStore.push({ id: 'ev-1', tenantId: 'tenant-a', orderId: 'ord-1' });
    await waitFor(() => delivered.length === 1);
    expect(delivered[0]).toEqual({ orderId: 'ord-1', tenantId: 'tenant-a' });
    expect(checkedParams).toContainEqual({
      tenantId: 'tenant-a',
      subject: 'user-1',
      keyId: 'key-123',
      event: 'order.created',
    });

    // Revoke the key between two events.
    keyRevoked = true;
    eventStore.push({ id: 'ev-2', tenantId: 'tenant-a', orderId: 'ord-2' });

    await waitFor(async () => (await store.get(sub.id)) === undefined);
    await waitFor(() => auditEvents.some((e) => !e.ok && e.tool === 'order.created'));

    // Emit a third event; nothing else is delivered and isStillAllowed is not called again.
    const checksAfterRevoke = checkedParams.length;
    eventStore.push({ id: 'ev-3', tenantId: 'tenant-a', orderId: 'ord-3' });
    await sleep(120);

    expect(delivered).toHaveLength(1);
    expect(checkedParams).toHaveLength(checksAfterRevoke);
    const denialAudit = auditEvents.find((e) => !e.ok && e.tool === 'order.created');
    expect(denialAudit).toMatchObject({
      tool: 'order.created',
      subject: 'user-1',
      tenantId: 'tenant-a',
      ok: false,
    });
  });

  it('stops delivering, deletes subscription, and audits when key loses required scope', async () => {
    const store = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const delivered: Array<{ orderId: string }> = [];
    const auditEvents: McpToolAuditEvent[] = [];
    const keyScopes = new Map<string, string[]>([['key-scoped', ['events:read']]]);
    const tracker = makeSecretTracker();

    const receiver = await startLocalReceiver(async (req) => {
      const verified = await verifyWebhookRequest(req, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        delivered.push(verified.event.data as { orderId: string });
      }
      return new Response(null, { status: 204 });
    });
    cleanups.push(() => receiver.close());

    const handler = createMcpHandler({
      name: 'webhooks-scope-lost',
      version: '1.0.0',
      authenticate: (): McpAuthContext => ({
        subject: 'user-2',
        tenantId: 'tenant-b',
        scopes: keyScopes.get('key-scoped') ?? [],
        authMethod: 'api_key',
        keyId: 'key-scoped',
      }),
      tools: [],
      events: [makeOrderEvent(eventStore)],
      onAudit: (ev) => {
        auditEvents.push(ev);
      },
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          trustedOrigins: [receiver.origin],
          isStillAllowed: ({ keyId }) => {
            if (!keyId) return false;
            return (keyScopes.get(keyId) ?? []).includes('events:read');
          },
        },
      },
    });

    const conn = await connectV2(handler, 'tok-2');
    cleanups.push(() => conn.close());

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
    tracker.bindSubscription(sub.id, secret);

    eventStore.push({ id: 'ev-1', tenantId: 'tenant-b', orderId: 'ord-1' });
    await waitFor(() => delivered.length === 1);

    // Key loses 'events:read' scope.
    keyScopes.set('key-scoped', ['tools:read']);
    eventStore.push({ id: 'ev-2', tenantId: 'tenant-b', orderId: 'ord-2' });

    await waitFor(async () => (await store.get(sub.id)) === undefined);
    await waitFor(() => auditEvents.some((e) => !e.ok && e.tool === 'order.created'));
    await sleep(100);
    expect(delivered).toHaveLength(1);
  });

  it('sends nothing and retries delivery later when isStillAllowed throws once', async () => {
    const store = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const delivered: Array<{ orderId: string }> = [];
    const auditEvents: McpToolAuditEvent[] = [];
    let attempts = 0;
    const tracker = makeSecretTracker();

    const receiver = await startLocalReceiver(async (req) => {
      const verified = await verifyWebhookRequest(req, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        delivered.push(verified.event.data as { orderId: string });
      }
      return new Response(null, { status: 204 });
    });
    cleanups.push(() => receiver.close());

    const handler = createMcpHandler({
      name: 'webhooks-throws-once',
      version: '1.0.0',
      authenticate: (): McpAuthContext => ({
        subject: 'user-3',
        tenantId: 'tenant-c',
        scopes: ['events:read'],
        authMethod: 'api_key',
        keyId: 'key-flaky',
      }),
      tools: [],
      events: [makeOrderEvent(eventStore)],
      onAudit: (ev) => {
        auditEvents.push(ev);
      },
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          trustedOrigins: [receiver.origin],
          isStillAllowed: () => {
            attempts += 1;
            if (attempts === 1) {
              throw new Error('temporary auth store outage');
            }
            return true;
          },
        },
      },
    });

    const conn = await connectV2(handler, 'tok-3');
    cleanups.push(() => conn.close());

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
    tracker.bindSubscription(sub.id, secret);

    eventStore.push({ id: 'ev-1', tenantId: 'tenant-c', orderId: 'ord-retry-ok' });

    // First attempt throws; SDK retries later and delivers on the second attempt.
    await waitFor(() => delivered.length === 1, 10_000);
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(delivered[0]).toEqual({ orderId: 'ord-retry-ok', tenantId: 'tenant-c' });
    expect(await store.get(sub.id)).toBeDefined();
    expect(auditEvents.filter((e) => !e.ok)).toHaveLength(0);
  }, 15_000);

  it('delivers after renewal by a sign-in without keyId when the old key is revoked', async () => {
    const store = await createSharedStore();
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const delivered: unknown[] = [];
    const checkedKeyIds: Array<string | undefined> = [];
    const tracker = makeSecretTracker();
    let keyId: string | undefined = 'key-saved';
    let keyRevoked = false;

    const receiver = await startLocalReceiver(async (req) => {
      const verified = await verifyWebhookRequest(req, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') delivered.push(verified.event.data);
      return new Response(null, { status: 204 });
    });
    cleanups.push(() => receiver.close());

    const handler = createMcpHandler({
      name: 'webhooks-keyless-renewal',
      version: '1.0.0',
      authenticate: (): McpAuthContext => ({
        subject: 'user-r',
        tenantId: 'tenant-r',
        scopes: ['events:read'],
        authMethod: keyId ? 'api_key' : 'jwt',
        ...(keyId ? { keyId } : {}),
      }),
      tools: [],
      events: [makeOrderEvent(eventStore)],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          trustedOrigins: [receiver.origin],
          isStillAllowed: ({ keyId: savedKeyId }) => {
            checkedKeyIds.push(savedKeyId);
            return savedKeyId !== 'key-saved' || !keyRevoked;
          },
        },
      },
    });
    const conn = await connectV2(handler, 'tok-key');
    cleanups.push(() => conn.close());
    const secret = generateWebhookSecret();
    tracker.addPending(secret);
    const params = {
      name: 'order.created',
      arguments: {},
      delivery: { mode: 'webhook', url: receiver.url, secret },
    };
    const sub = await conn.client.request(
      { method: 'events/subscribe', params } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    tracker.bindSubscription(sub.id, secret);
    expect((await store.get(sub.id) as SqlWebhookSubscriptionRecord)?.keyId).toBe('key-saved');

    keyId = undefined;
    const signIn = await connectV2(handler, 'tok-sign-in');
    cleanups.push(() => signIn.close());
    const renewed = await signIn.client.request(
      { method: 'events/subscribe', params: { ...params, cursor: '0' } } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    cleanups.push(() => signIn.client.request(
      {
        method: 'events/unsubscribe',
        params: { name: 'order.created', arguments: {}, delivery: { mode: 'webhook', url: receiver.url } },
      } as never,
      z.any(),
    ));
    expect(renewed.id).toBe(sub.id);
    keyRevoked = true;
    eventStore.push({ id: 'ev-renewed', tenantId: 'tenant-r', orderId: 'ord-renewed' });
    await waitFor(() => delivered.length === 1);
    expect(delivered).toEqual([{ orderId: 'ord-renewed', tenantId: 'tenant-r' }]);
    expect(checkedKeyIds).toContain(undefined);
    const saved = await store.get(sub.id) as SqlWebhookSubscriptionRecord | undefined;
    expect(saved).toBeDefined();
    expect(saved?.keyId == null).toBe(true);
    expect(saved?.tenantId).toBe('tenant-r');
    expect(saved?.subject).toBe('user-r');
  });

  it('sends kind terminated to the receiver when check() throws EventsError forbidden', async () => {
    const store = await createSharedStore();
    const tracker = makeSecretTracker();
    const receivedKinds: string[] = [];
    let forbidden = false;
    const receiver = await startLocalReceiver(async (req) => {
      const verified = await verifyWebhookRequest(req, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      receivedKinds.push(verified.kind);
      return new Response(null, { status: 204 });
    });
    cleanups.push(() => receiver.close());
    const handler = createMcpHandler({
      name: 'webhooks-check-forbidden',
      version: '1.0.0',
      authenticate: () => ({ subject: 'user-f', tenantId: 'tenant-f', scopes: ['events:read'] }),
      tools: [],
      events: [defineMcpEvent({
        name: 'order.created',
        description: 'Order created',
        inputSchema: z.object({}).strict(),
        payloadSchema: z.object({ orderId: z.string() }).strict(),
        scopes: ['events:read'],
        check: () => {
          if (forbidden) throw new EventsError('forbidden', 'Key revoked');
          return { events: [], cursor: '0' };
        },
      })],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          trustedOrigins: [receiver.origin],
          isStillAllowed: () => true,
        },
      },
    });
    const conn = await connectV2(handler, 'tok-forbidden');
    cleanups.push(() => conn.close());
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
    tracker.bindSubscription(sub.id, secret);
    forbidden = true;
    await waitFor(() => receivedKinds.includes('terminated'));
    expect(receivedKinds).toEqual(['terminated']);
    await waitFor(async () => (await store.get(sub.id)) === undefined);
  });

  it('rechecks af_live_* subscriber by keyId via af-keys and deletes subscription on revocation', async () => {
    const store = await createSharedStore();
    const fake = fakeAfKeys();
    const afKeys = createAfKeysClient({
      url: fake.url,
      introspectToken: fake.introspectToken,
      service: 'af-task',
      ttlMs: 0,
      staleIfErrorMs: 0,
      fetch: fake.fetch,
    });
    const token = fake.issueKey({
      keyId: 'af-key-webhook-1',
      subject: 'agent-webhook-1',
      tenantId: 'tenant-af',
      grants: ['events:read'],
      scopes: ['events:read'],
    });
    const eventStore: Array<{ id: string; tenantId: string; orderId: string }> = [];
    const delivered: Array<{ orderId: string }> = [];
    const auditEvents: McpToolAuditEvent[] = [];
    const tracker = makeSecretTracker();

    const receiver = await startLocalReceiver(async (req) => {
      const verified = await verifyWebhookRequest(req, tracker.secrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        return verified.response;
      }
      if (verified.kind === 'event') {
        delivered.push(verified.event.data as { orderId: string });
      }
      return new Response(null, { status: 204 });
    });
    cleanups.push(() => receiver.close());

    const handler = createMcpHandler({
      name: 'webhooks-af-keys-revoked',
      version: '1.0.0',
      authenticate: async (request) => {
        const result = await authenticateApiKey(request, {
          service: 'af-task',
          afKeys,
        });
        return apiKeyAuthToMcp(result);
      },
      tools: [],
      events: [makeOrderEvent(eventStore)],
      onAudit: (ev) => {
        auditEvents.push(ev);
      },
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store,
          trustedOrigins: [receiver.origin],
          isStillAllowed: createAfKeysWebhookAllowedCheck(afKeys, {
            requiredScopes: ['events:read'],
          }),
        },
      },
    });

    const conn = await connectV2(handler, token);
    cleanups.push(() => conn.close());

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
    tracker.bindSubscription(sub.id, secret);

    const saved = (await store.get(sub.id)) as SqlWebhookSubscriptionRecord | undefined;
    expect(saved?.keyId).toBe('af-key-webhook-1');

    eventStore.push({ id: 'ev-af-1', tenantId: 'tenant-af', orderId: 'ord-af-1' });
    await waitFor(() => delivered.length === 1);
    expect(delivered[0]).toEqual({ orderId: 'ord-af-1', tenantId: 'tenant-af' });

    fake.revokeKeyById('af-key-webhook-1');
    eventStore.push({ id: 'ev-af-2', tenantId: 'tenant-af', orderId: 'ord-af-2' });

    await waitFor(async () => (await store.get(sub.id)) === undefined);
    await waitFor(() => auditEvents.some((e) => !e.ok && e.tool === 'order.created'));
    expect(delivered).toHaveLength(1);
  });
});
