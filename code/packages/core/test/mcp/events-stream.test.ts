import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Client as ClientV2, StreamableHTTPClientTransport as StreamableHTTPClientTransportV2 } from '@modelcontextprotocol/client';
import { EventsClientExtension, EventsError } from '@modelcontextprotocol/client/ext/events';
import {
  EVENTS_HEARTBEAT_NOTIFICATION,
  EVENTS_POLL_METHOD,
  PollEventsResultSchema,
} from '@modelcontextprotocol/core/ext/events';
import {
  createLazyMcpGatewayHandler,
  createMcpHandler,
  defineMcpEvent,
  type McpAuthContext,
  type McpEventContext,
  type McpEventOptions,
} from '../../src/mcp/index.js';

const ENDPOINT = 'http://localhost/api/mcp';

type Handler = (request: Request) => Promise<Response>;

interface RecordedFrame {
  text: string;
}

function handlerFetch(handler: Handler, token: string, frames?: RecordedFrame[]): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${token}`);
    const response = await handler(new Request(input, { ...init, headers }));
    if (!frames || !response.body) return response;

    const [branchForClient, branchForLog] = response.body.tee();
    const reader = branchForLog.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          frames.push({ text: decoder.decode(value, { stream: true }) });
        }
      } catch {
        // Stream aborted by client.
      }
    })();

    return new Response(branchForClient, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

async function connectV2(handler: Handler, token: string, frames?: RecordedFrame[]) {
  const events = new EventsClientExtension({ pollIntervalFloorMs: 10 });
  const client = new ClientV2(
    { name: 'events-stream-test-client', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' }, extensions: [events] },
  );
  const transport = new StreamableHTTPClientTransportV2(new URL(ENDPOINT), {
    fetch: handlerFetch(handler, token, frames),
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

function makeAuth(request: Request): McpAuthContext | null {
  switch (request.headers.get('authorization')) {
    case 'Bearer ops-a':
      return { subject: 'alice', scopes: ['events:ops'], authMethod: 'api_key', tenantId: 'tenant-a' };
    case 'Bearer ops-a-2':
      return { subject: 'alice-2', scopes: ['events:ops'], authMethod: 'api_key', tenantId: 'tenant-a' };
    default:
      return null;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('MCP Events stream options and resilience', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('applies checkIntervalMs so push events arrive at the configured interval', async () => {
    const store: Array<{ id: string; message: string }> = [];
    const eventOptions: McpEventOptions = { checkIntervalMs: 30 };
    const handler = createMcpHandler({
      name: 'events-stream-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      tools: [],
      eventOptions,
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string() }).strict(),
          scopes: ['events:ops'],
          check: (_ctx: McpEventContext, _args, cursor) => {
            const start = cursor === null ? store.length : Number(cursor);
            const slice = store.slice(start);
            return {
              events: slice.map((item) => ({ eventId: item.id, data: { message: item.message } })),
              cursor: String(start + slice.length),
            };
          },
        }),
      ],
    });

    vi.useFakeTimers();
    const client = await connectV2(handler, 'ops-a');
    try {
      const sub = await client.events.subscribe<{ message: string }>({
        name: 'ops.incident',
        arguments: { channel: 'alerts' },
        delivery: 'push',
      });
      const started = Date.now();
      store.push({ id: 'e1', message: 'fast-push' });

      const received: string[] = [];
      const consume = (async () => {
        for await (const ev of sub) {
          received.push(ev.data.message);
          if (received.length === 1) break;
        }
      })();
      await vi.advanceTimersByTimeAsync(35);
      await consume;
      const elapsedMs = Date.now() - started;

      expect(received).toEqual(['fast-push']);
      expect(elapsedMs).toBeLessThan(500);
      await sub.cancel();
    } finally {
      await client.close();
      vi.useRealTimers();
    }
  });

  it('applies heartbeatMs on push streams', async () => {
    const frames: RecordedFrame[] = [];
    const handler = createLazyMcpGatewayHandler({
      name: 'events-heartbeat-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      catalog: () => [],
      dispatch: () => ({}),
      eventOptions: { checkIntervalMs: 500, heartbeatMs: 40 },
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string() }).strict(),
          scopes: ['events:ops'],
          check: () => ({ events: [], cursor: '0' }),
        }),
      ],
    });

    const client = await connectV2(handler, 'ops-a', frames);
    try {
      const sub = await client.events.subscribe({
        name: 'ops.incident',
        arguments: { channel: 'alerts' },
        delivery: 'push',
      });
      await sleep(160);
      await sub.cancel();

      const allText = frames.map((f) => f.text).join('');
      expect(allText).toContain(EVENTS_HEARTBEAT_NOTIFICATION);
      expect(allText).toContain('"heartbeatMs":40');
    } finally {
      await client.close();
    }
  });

  it('applies pollSubscriptionTtlMs to cap nextPollMs and expire idle poll leases', async () => {
    const handler = createMcpHandler({
      name: 'events-poll-ttl-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      tools: [],
      eventOptions: { pollSubscriptionTtlMs: 80, maxSubscriptions: 1 },
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string() }).strict(),
          scopes: ['events:ops'],
          check: () => ({ events: [], cursor: '0', nextPollMs: 5_000 }),
        }),
      ],
    });

    const client1 = await connectV2(handler, 'ops-a');
    const client2 = await connectV2(handler, 'ops-a-2');
    try {
      const poll1 = await client1.client.request(
        {
          method: EVENTS_POLL_METHOD,
          params: { name: 'ops.incident', arguments: { channel: 'alerts' } },
        },
        PollEventsResultSchema,
      );
      expect(poll1.nextPollMs).toBeLessThanOrEqual(40);

      // Wait for pollSubscriptionTtlMs (80ms) to expire client1's lease, freeing the single slot.
      await sleep(120);

      const poll2 = await client2.client.request(
        {
          method: EVENTS_POLL_METHOD,
          params: { name: 'ops.incident', arguments: { channel: 'alerts' } },
        },
        PollEventsResultSchema,
      );
      expect(poll2.nextPollMs).toBeLessThanOrEqual(40);
    } finally {
      await client1.close();
      await client2.close();
    }
  });

  it('enforces maxSubscriptions and returns the library resourceExhausted error when reached', async () => {
    const handler = createMcpHandler({
      name: 'events-limit-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      tools: [],
      eventOptions: { checkIntervalMs: 100, maxSubscriptions: 1 },
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string() }).strict(),
          scopes: ['events:ops'],
          check: () => ({ events: [], cursor: '0' }),
        }),
      ],
    });

    const client1 = await connectV2(handler, 'ops-a');
    const client2 = await connectV2(handler, 'ops-a-2');
    try {
      const sub1 = await client1.events.subscribe({
        name: 'ops.incident',
        arguments: { channel: 'alerts' },
        delivery: 'push',
      });

      await expect(
        client2.events.subscribe({
          name: 'ops.incident',
          arguments: { channel: 'alerts' },
          delivery: 'push',
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          (err instanceof EventsError && err.kind === 'resourceExhausted')
          || EventsError.fromProtocolError(err as never)?.kind === 'resourceExhausted',
      );

      await sub1.cancel();
    } finally {
      await client1.close();
      await client2.close();
    }
  });

  it('logs a failing check, retries at the next interval, never leaks error text, then delivers the event', async () => {
    const logger = { error: vi.fn() };
    const frames: RecordedFrame[] = [];
    const secretText = 'db-password-leak-internal-error';
    let attempts = 0;

    const handler = createMcpHandler({
      name: 'events-retry-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      logger,
      tools: [],
      eventOptions: { checkIntervalMs: 30 },
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string() }).strict(),
          scopes: ['events:ops'],
          check: () => {
            attempts += 1;
            if (attempts <= 2) {
              throw new Error(secretText);
            }
            return {
              events: [{ eventId: 'evt-3', data: { message: 'recovered' } }],
              cursor: '1',
            };
          },
        }),
      ],
    });

    const client = await connectV2(handler, 'ops-a', frames);
    try {
      const sub = await client.events.subscribe<{ message: string }>({
        name: 'ops.incident',
        arguments: { channel: 'alerts' },
        delivery: 'push',
      });

      const received: string[] = [];
      for await (const ev of sub) {
        received.push(ev.data.message);
        if (received.length === 1) break;
      }
      await sub.cancel();

      expect(attempts).toBeGreaterThanOrEqual(3);
      expect(received).toEqual(['recovered']);
      expect(logger.error).toHaveBeenCalledTimes(2);
      const allFrames = frames.map((f) => f.text).join('');
      expect(allFrames).not.toContain(secretText);
    } finally {
      await client.close();
    }
  });

  it('clears all stream timers and stops checking when the client goes away', async () => {
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;

    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const handle = realSetTimeout(() => {
        activeTimers.delete(handle);
        fn(...args);
      }, delay);
      activeTimers.add(handle);
      return handle;
    }) as typeof setTimeout);

    vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined) activeTimers.delete(handle);
      return realClearTimeout(handle);
    }) as typeof clearTimeout);

    let checkCount = 0;
    const handler = createMcpHandler({
      name: 'events-cleanup-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      tools: [],
      eventOptions: { checkIntervalMs: 30, heartbeatMs: 40 },
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string() }).strict(),
          scopes: ['events:ops'],
          check: () => {
            checkCount += 1;
            return { events: [], cursor: '0' };
          },
        }),
      ],
    });

    const client = await connectV2(handler, 'ops-a');
    const sub = await client.events.subscribe({
      name: 'ops.incident',
      arguments: { channel: 'alerts' },
      delivery: 'push',
    });

    await sleep(70);
    expect(checkCount).toBeGreaterThanOrEqual(1);

    // Simulate client going away abruptly.
    await sub.cancel().catch(() => {});
    await client.close();

    const countAtClose = checkCount;
    await sleep(120);

    expect(checkCount).toBe(countAtClose);
    expect(activeTimers.size).toBe(0);
  });

  it('stops a stream when the client goes away after a garbage collection', async () => {
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    let checkCount = 0;
    const handler = createMcpHandler({
      name: 'events-gc-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      tools: [],
      eventOptions: { checkIntervalMs: 20, heartbeatMs: 40 },
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({}).strict(),
          payloadSchema: z.object({}).strict(),
          scopes: ['events:ops'],
          check: () => {
            checkCount += 1;
            return { events: [], cursor: '0' };
          },
        }),
      ],
    });
    const client = await connectV2(handler, 'ops-a');
    const sub = await client.events.subscribe({ name: 'ops.incident', arguments: {}, delivery: 'push' });
    await vi.waitFor(() => expect(checkCount).toBeGreaterThanOrEqual(1));
    for (let i = 0; i < 4; i += 1) {
      collect();
      await sleep(10);
    }

    await sub.cancel().catch(() => {});
    await client.close();
    await sleep(100);
    const countAfterClose = checkCount;
    await sleep(200);
    expect(checkCount).toBe(countAfterClose);
  });

  it('raw events/poll with a failing check answers an error with Event check failed, not a result', async () => {
    const logger = { error: vi.fn() };
    const secretText = 'raw-poll-secret-db-error';
    const handler = createMcpHandler({
      name: 'events-raw-poll-error-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      logger,
      tools: [],
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string() }).strict(),
          scopes: ['events:ops'],
          check: () => {
            throw new Error(secretText);
          },
        }),
      ],
    });

    const client = await connectV2(handler, 'ops-a');
    try {
      let caught: unknown;
      try {
        await client.client.request(
          {
            method: EVENTS_POLL_METHOD,
            params: { name: 'ops.incident', arguments: { channel: 'alerts' } },
          },
          PollEventsResultSchema,
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain('Event check failed');
      expect((caught as Error).message).not.toContain(secretText);
      expect(logger.error).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
  });

  it('retries poll delivery with nextPollMs: 60 when check fails twice, then delivers the event', async () => {
    const logger = { error: vi.fn() };
    const frames: RecordedFrame[] = [];
    const secretText = 'poll-retry-secret-error';
    let attempts = 0;

    const handler = createMcpHandler({
      name: 'events-poll-retry-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      logger,
      tools: [],
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string() }).strict(),
          scopes: ['events:ops'],
          check: (_ctx, _args, cursor) => {
            attempts += 1;
            if (attempts <= 2) {
              throw new Error(secretText);
            }
            if (cursor === null) {
              return { events: [], cursor: '0', nextPollMs: 60 };
            }
            return {
              events: [{ eventId: 'evt-poll-3', data: { message: 'poll-recovered' } }],
              cursor: '1',
              nextPollMs: 60,
            };
          },
        }),
      ],
    });

    const client = await connectV2(handler, 'ops-a', frames);
    try {
      const sub = await client.events.subscribe<{ message: string }>({
        name: 'ops.incident',
        arguments: { channel: 'alerts' },
        delivery: 'poll',
      });

      const received: string[] = [];
      for await (const ev of sub) {
        received.push(ev.data.message);
        if (received.length === 1) break;
      }
      await sub.cancel();

      expect(attempts).toBeGreaterThanOrEqual(3);
      expect(received).toEqual(['poll-recovered']);
      expect(logger.error).toHaveBeenCalledTimes(2);
      const allFrames = frames.map((f) => f.text).join('');
      expect(allFrames).toContain('Event check failed');
      expect(allFrames).not.toContain(secretText);
    } finally {
      await client.close();
    }
  });

  it('a throwing logger does not change the Event check failed answer', async () => {
    const loggerSecret = 'logger-boom-secret-text';
    const checkSecret = 'check-boom-secret-text';
    const logger = {
      error: () => {
        throw new Error(loggerSecret);
      },
    };

    const handler = createMcpHandler({
      name: 'events-throwing-logger-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      logger,
      tools: [],
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string() }).strict(),
          scopes: ['events:ops'],
          check: () => {
            throw new Error(checkSecret);
          },
        }),
      ],
    });

    const client = await connectV2(handler, 'ops-a');
    try {
      let caught: unknown;
      try {
        await client.client.request(
          {
            method: EVENTS_POLL_METHOD,
            params: { name: 'ops.incident', arguments: { channel: 'alerts' } },
          },
          PollEventsResultSchema,
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain('Event check failed');
      expect((caught as Error).message).not.toContain(loggerSecret);
      expect((caught as Error).message).not.toContain(checkSecret);
    } finally {
      await client.close();
    }
  });
});
