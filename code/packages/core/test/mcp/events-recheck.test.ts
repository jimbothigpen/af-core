import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Client as ClientV2, StreamableHTTPClientTransport as StreamableHTTPClientTransportV2 } from '@modelcontextprotocol/client';
import { EventsClientExtension, EventsError } from '@modelcontextprotocol/client/ext/events';
import {
  createMcpHandler,
  defineMcpEvent,
  type McpAuthContext,
  type McpAuthRejection,
  type McpEventContext,
  type McpEventOptions,
  type McpToolAuditEvent,
} from '../../src/mcp/index.js';

const ENDPOINT = 'http://localhost/api/mcp';

type Handler = (request: Request) => Promise<Response>;

function handlerFetch(handler: Handler, token: string, header = 'authorization'): typeof fetch {
  return (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const headers = new Headers(request.headers);
    headers.set(header, header === 'authorization' ? `Bearer ${token}` : token);
    return handler(new Request(request, { headers }));
  };
}

async function connectV2(handler: Handler, token: string, header = 'authorization') {
  const events = new EventsClientExtension({ pollIntervalFloorMs: 10 });
  const client = new ClientV2(
    { name: 'events-recheck-test-client', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' }, extensions: [events] },
  );
  const transport = new StreamableHTTPClientTransportV2(new URL(ENDPOINT), {
    fetch: handlerFetch(handler, token, header),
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

function isForbiddenEventsError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof EventsError) return err.kind === 'forbidden';
  return EventsError.fromProtocolError(err as never)?.kind === 'forbidden';
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function makeOpsEvent(store: Array<{ id: string; message: string }>) {
  return defineMcpEvent({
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
  });
}

describe('MCP Events periodic auth recheck (recheckAuthMs)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('validates recheckAuthMs as a non-negative integer', () => {
    expect(() =>
      createMcpHandler({
        name: 'events-recheck-invalid',
        version: '1.0.0',
        authenticate: () => null,
        tools: [],
        eventOptions: { recheckAuthMs: -1 } as McpEventOptions,
        events: [makeOpsEvent([])],
      }),
    ).toThrow(RangeError);
  });

  it('ends an open stream with EventsError forbidden and audits when the key is revoked', async () => {
    const store: Array<{ id: string; message: string }> = [];
    const auditEvents: McpToolAuditEvent[] = [];
    const seenAuthHeaders: Array<string | null> = [];
    let revoked = false;

    const authenticate = vi.fn((request: Request): McpAuthContext | McpAuthRejection | null => {
      seenAuthHeaders.push(request.headers.get('authorization'));
      if (request.headers.get('authorization') !== 'Bearer ops-a') return null;
      if (revoked) return null;
      return { subject: 'alice', scopes: ['events:ops'], authMethod: 'api_key', tenantId: 'tenant-a' };
    });

    const eventOptions: McpEventOptions = { checkIntervalMs: 15, recheckAuthMs: 40 };
    const handler = createMcpHandler({
      name: 'events-recheck-revoke',
      version: '1.0.0',
      authenticate,
      tools: [],
      eventOptions,
      onAudit: async (event) => {
        auditEvents.push(event);
      },
      events: [makeOpsEvent(store)],
    });

    const client = await connectV2(handler, 'ops-a');
    try {
      const sub = await client.events.subscribe<{ message: string }>({
        name: 'ops.incident',
        arguments: { channel: 'alerts' },
        delivery: 'push',
      });
      store.push({ id: 'e1', message: 'before-revoke' });

      const received: string[] = [];
      let streamError: unknown;
      try {
        for await (const ev of sub) {
          received.push(ev.data.message);
          if (received.length === 1) {
            revoked = true;
            await sleep(60);
            store.push({ id: 'e2', message: 'after-revoke' });
          }
        }
      } catch (err) {
        streamError = err;
      }

      expect(received).toEqual(['before-revoke']);
      expect(isForbiddenEventsError(streamError)).toBe(true);
      expect(seenAuthHeaders.every((h) => h === 'Bearer ops-a')).toBe(true);
      expect(auditEvents.some((e) => e.tool === 'ops.incident' && !e.ok && e.subject === 'alice')).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('ends an open stream with EventsError forbidden and audits when the required scope is removed', async () => {
    const store: Array<{ id: string; message: string }> = [];
    const auditEvents: McpToolAuditEvent[] = [];
    let currentScopes = ['events:ops'];

    const authenticate = vi.fn((request: Request): McpAuthContext | null => {
      if (request.headers.get('authorization') !== 'Bearer ops-a') return null;
      return { subject: 'alice', scopes: currentScopes, authMethod: 'api_key', tenantId: 'tenant-a' };
    });

    const handler = createMcpHandler({
      name: 'events-recheck-scope',
      version: '1.0.0',
      authenticate,
      tools: [],
      eventOptions: { checkIntervalMs: 15, recheckAuthMs: 40 },
      onAudit: async (event) => {
        auditEvents.push(event);
      },
      events: [makeOpsEvent(store)],
    });

    const client = await connectV2(handler, 'ops-a');
    try {
      const sub = await client.events.subscribe<{ message: string }>({
        name: 'ops.incident',
        arguments: { channel: 'alerts' },
        delivery: 'push',
      });
      store.push({ id: 'e1', message: 'with-scope' });

      const received: string[] = [];
      let streamError: unknown;
      try {
        for await (const ev of sub) {
          received.push(ev.data.message);
          if (received.length === 1) {
            currentScopes = ['events:billing'];
            await sleep(60);
            store.push({ id: 'e2', message: 'without-scope' });
          }
        }
      } catch (err) {
        streamError = err;
      }

      expect(received).toEqual(['with-scope']);
      expect(isForbiddenEventsError(streamError)).toBe(true);
      expect(
        auditEvents.some(
          (e) =>
            e.tool === 'ops.incident'
            && !e.ok
            && e.subject === 'alice'
            && e.error?.includes('events:ops'),
        ),
      ).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('keeps the stream open and logs when authenticate throws, then retries at the next interval', async () => {
    const store: Array<{ id: string; message: string }> = [];
    const logger = { error: vi.fn() };
    let outageRemaining = 0;

    const authenticate = vi.fn((request: Request): McpAuthContext | null => {
      if (request.headers.get('authorization') !== 'Bearer ops-a') return null;
      if (outageRemaining > 0) {
        outageRemaining -= 1;
        throw new Error('key service unavailable');
      }
      return { subject: 'alice', scopes: ['events:ops'], authMethod: 'api_key', tenantId: 'tenant-a' };
    });

    const handler = createMcpHandler({
      name: 'events-recheck-outage',
      version: '1.0.0',
      authenticate,
      logger,
      tools: [],
      eventOptions: { checkIntervalMs: 15, recheckAuthMs: 35 },
      events: [makeOpsEvent(store)],
    });

    const client = await connectV2(handler, 'ops-a');
    try {
      const sub = await client.events.subscribe<{ message: string }>({
        name: 'ops.incident',
        arguments: { channel: 'alerts' },
        delivery: 'push',
      });
      store.push({ id: 'e1', message: 'initial' });

      const received: string[] = [];
      for await (const ev of sub) {
        received.push(ev.data.message);
        if (received.length === 1) {
          outageRemaining = 2;
          // Wait through two recheck intervals while key service is away, then recover.
          await sleep(120);
          store.push({ id: 'e2', message: 'after-recovery' });
        } else if (received.length === 2) {
          break;
        }
      }
      await sub.cancel();

      expect(received).toEqual(['initial', 'after-recovery']);
      expect(logger.error).toHaveBeenCalledTimes(2);
    } finally {
      await client.close();
    }
  });

  it.each([503, 429])('keeps the stream open and logs reject status %i, then ends on 401', async (status) => {
    const store: Array<{ id: string; message: string }> = [];
    const auditEvents: McpToolAuditEvent[] = [];
    const logger = { error: vi.fn() };
    let rejection: number | undefined;
    let rechecks = 0;
    const handler = createMcpHandler({
      name: 'events-recheck-rejection',
      version: '1.0.0',
      authenticate: (): McpAuthContext | McpAuthRejection => {
        if (rejection !== undefined) {
          rechecks += 1;
          return { reject: { status: rejection } };
        }
        return { subject: 'alice', scopes: ['events:ops'], tenantId: 'tenant-a' };
      },
      logger,
      tools: [],
      eventOptions: { checkIntervalMs: 15, recheckAuthMs: 35 },
      onAudit: async (event) => { auditEvents.push(event); },
      events: [makeOpsEvent(store)],
    });
    const client = await connectV2(handler, 'ops-a');
    try {
      const sub = await client.events.subscribe<{ message: string }>({
        name: 'ops.incident', arguments: { channel: 'alerts' }, delivery: 'push',
      });
      const received: string[] = [];
      let streamError: unknown;
      const reader = (async () => {
        try {
          for await (const ev of sub) received.push(ev.data.message);
        } catch (err) {
          streamError = err;
        }
      })();
      try {
        rejection = status;
        await vi.waitFor(() => expect(rechecks).toBeGreaterThanOrEqual(2));
        store.push({ id: 'e1', message: 'during-outage' });
        await vi.waitFor(() => expect(received).toEqual(['during-outage']));
        expect(streamError).toBeUndefined();
        expect(logger.error).toHaveBeenCalledWith('MCP event auth recheck failed', expect.objectContaining({
          event: 'ops.incident', tenantId: 'tenant-a', subscriptionId: expect.any(String),
        }));
        expect(logger.error.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(auditEvents).toEqual([]);
        rejection = undefined;
        store.push({ id: 'e2', message: 'after-recovery' });
        await vi.waitFor(() => expect(received).toEqual(['during-outage', 'after-recovery']));
        rejection = 401;
        await vi.waitFor(() => expect(isForbiddenEventsError(streamError)).toBe(true));
        expect(auditEvents.some((e) => e.tool === 'ops.incident' && !e.ok && e.subject === 'alice')).toBe(true);
      } finally {
        await sub.cancel();
        await reader;
      }
    } finally {
      await client.close();
    }
  });

  it('keeps an x-api-key stream connected over two rechecks', async () => {
    const store: Array<{ id: string; message: string }> = [];
    const seenKeys: Array<string | null> = [];
    const handler = createMcpHandler({
      name: 'events-recheck-api-key',
      version: '1.0.0',
      authenticate: (request): McpAuthContext | null => {
        const key = request.headers.get('x-api-key');
        seenKeys.push(key);
        return key === 'ops-a' ? { subject: 'alice', scopes: ['events:ops'] } : null;
      },
      tools: [],
      eventOptions: { checkIntervalMs: 15, recheckAuthMs: 35 },
      events: [makeOpsEvent(store)],
    });
    const client = await connectV2(handler, 'ops-a', 'x-api-key');
    try {
      const sub = await client.events.subscribe<{ message: string }>({
        name: 'ops.incident', arguments: { channel: 'alerts' }, delivery: 'push',
      });
      seenKeys.length = 0;
      const received: string[] = [];
      let streamError: unknown;
      const reader = (async () => {
        try {
          for await (const ev of sub) received.push(ev.data.message);
        } catch (err) {
          streamError = err;
        }
      })();
      try {
        await vi.waitFor(() => expect(seenKeys.length).toBeGreaterThanOrEqual(2));
        store.push({ id: 'e1', message: 'still-open' });
        await vi.waitFor(() => expect(received).toEqual(['still-open']));
        expect(seenKeys.every((key) => key === 'ops-a')).toBe(true);
        expect(streamError).toBeUndefined();
      } finally {
        await sub.cancel();
        await reader;
      }
    } finally {
      await client.close();
    }
  });

  it('ends the stream and audits its original owner when the subject changes', async () => {
    const auditEvents: McpToolAuditEvent[] = [];
    let subject = 'alice';
    const handler = createMcpHandler({
      name: 'events-recheck-subject',
      version: '1.0.0',
      authenticate: () => ({ subject, scopes: ['events:ops'], tenantId: 'tenant-a' }),
      tools: [],
      eventOptions: { checkIntervalMs: 15, recheckAuthMs: 35 },
      onAudit: async (event) => { auditEvents.push(event); },
      events: [makeOpsEvent([])],
    });
    const client = await connectV2(handler, 'ops-a');
    try {
      const sub = await client.events.subscribe<{ message: string }>({
        name: 'ops.incident', arguments: { channel: 'alerts' }, delivery: 'push',
      });
      let streamError: unknown;
      const reader = (async () => {
        try {
          for await (const ev of sub) expect(ev).toBeUndefined();
        } catch (err) {
          streamError = err;
        }
      })();
      try {
        subject = 'bob';
        await vi.waitFor(() => expect(isForbiddenEventsError(streamError)).toBe(true));
        expect(auditEvents).toContainEqual(expect.objectContaining({
          tool: 'ops.incident', subject: 'alice', tenantId: 'tenant-a', ok: false,
          error: 'Subscription owner changed',
        }));
      } finally {
        await sub.cancel();
        await reader;
      }
    } finally {
      await client.close();
    }
  });

  it('keeps a valid stream open over three recheck intervals', async () => {
    const store: Array<{ id: string; message: string }> = [];
    let recheckCount = 0;

    const authenticate = vi.fn((request: Request): McpAuthContext | null => {
      if (request.headers.get('authorization') !== 'Bearer ops-a') return null;
      recheckCount += 1;
      return { subject: 'alice', scopes: ['events:ops'], authMethod: 'api_key', tenantId: 'tenant-a' };
    });

    const handler = createMcpHandler({
      name: 'events-recheck-valid',
      version: '1.0.0',
      authenticate,
      tools: [],
      eventOptions: { checkIntervalMs: 15, recheckAuthMs: 30 },
      events: [makeOpsEvent(store)],
    });

    const client = await connectV2(handler, 'ops-a');
    try {
      const sub = await client.events.subscribe<{ message: string }>({
        name: 'ops.incident',
        arguments: { channel: 'alerts' },
        delivery: 'push',
      });
      recheckCount = 0;
      store.push({ id: 'e1', message: 'first' });

      const received: string[] = [];
      for await (const ev of sub) {
        received.push(ev.data.message);
        if (received.length === 1) {
          // Wait long enough for at least 3 rechecks (3 * 30ms = 90ms).
          await sleep(130);
          store.push({ id: 'e2', message: 'still-open' });
        } else if (received.length === 2) {
          break;
        }
      }
      await sub.cancel();

      expect(received).toEqual(['first', 'still-open']);
      expect(recheckCount).toBeGreaterThanOrEqual(3);
    } finally {
      await client.close();
    }
  });
});
