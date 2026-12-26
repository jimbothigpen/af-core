import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Client as ClientV2, StreamableHTTPClientTransport as StreamableHTTPClientTransportV2 } from '@modelcontextprotocol/client';
import { EventsClientExtension, EventsError } from '@modelcontextprotocol/client/ext/events';
import {
  EVENTS_POLL_METHOD,
  PollEventsResultSchema,
} from '@modelcontextprotocol/core/ext/events';
import { Client as ClientV1 } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as StreamableHTTPClientTransportV1 } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  createLazyMcpGatewayHandler,
  createMcpHandler,
  defineMcpEvent,
  type McpAuthContext,
  type McpEventContext,
  type McpToolAuditEvent,
} from '../../src/mcp/index.js';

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
    { name: 'events-test-client', version: '1.0.0' },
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

interface StoredEvent {
  id: string;
  tenantId: string;
  channel: string;
  message: string;
}

function makeCursorCheck(store: StoredEvent[], seenContexts: McpEventContext[] = []) {
  return (ctx: McpEventContext, args: { channel: string }, cursor: string | null) => {
    seenContexts.push(ctx);
    const matching = store.filter(
      (item) => item.tenantId === ctx.tenantId && item.channel === args.channel,
    );
    const startIndex = cursor === null ? matching.length : Number(cursor);
    const maxEvents = ctx.maxEvents ?? 100;
    const slice = matching.slice(startIndex, startIndex + maxEvents);
    const nextIndex = startIndex + slice.length;
    return {
      events: slice.map((item) => ({
        eventId: item.id,
        data: { message: item.message, tenantId: item.tenantId },
      })),
      cursor: String(nextIndex),
      nextPollMs: 10,
      hasMore: nextIndex < matching.length,
    };
  };
}

function makeAuth(request: Request): McpAuthContext | null {
  switch (request.headers.get('authorization')) {
    case 'Bearer ops-a':
      return { subject: 'alice', scopes: ['events:ops'], authMethod: 'api_key', tenantId: 'tenant-a' };
    case 'Bearer ops-b':
      return { subject: 'bob', scopes: ['events:ops'], authMethod: 'api_key', tenantId: 'tenant-b' };
    case 'Bearer all-a':
      return { subject: 'admin-a', scopes: ['events:ops', 'events:billing'], authMethod: 'api_key', tenantId: 'tenant-a' };
    case 'Bearer none':
      return { subject: 'viewer', scopes: [], authMethod: 'api_key', tenantId: 'tenant-a' };
    case 'Bearer anon':
      return { scopes: ['events:ops', 'events:billing'], authMethod: 'api_key', tenantId: 'tenant-a' };
    default:
      return null;
  }
}

describe('MCP Events (SEP-3415)', () => {
  it('validates defineMcpEvent names and check-only definitions', () => {
    const payloadSchema = z.object({ message: z.string() }).strict();
    expect(() =>
      defineMcpEvent({
        name: 'Thing.happened',
        description: 'Uppercase rejected',
        payloadSchema,
        check: () => ({ events: [], cursor: '0' }),
      }),
    ).toThrow();

    expect(() =>
      defineMcpEvent({
        name: 'happened',
        description: 'Single word rejected',
        payloadSchema,
        check: () => ({ events: [], cursor: '0' }),
      }),
    ).toThrow();

    expect(() =>
      defineMcpEvent({
        name: 'thing.happened',
        description: 'emitOnly rejected',
        payloadSchema,
        emitOnly: true,
      } as unknown as Parameters<typeof defineMcpEvent>[0]),
    ).toThrow();
  });

  it('lists only events the caller may subscribe to', async () => {
    const store: StoredEvent[] = [];
    const handler = createMcpHandler({
      name: 'events-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      tools: [],
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string(), tenantId: z.string() }).strict(),
          scopes: ['events:ops'],
          check: makeCursorCheck(store),
        }),
        defineMcpEvent({
          name: 'billing.invoice',
          description: 'Billing invoice',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string(), tenantId: z.string() }).strict(),
          scopes: ['events:billing'],
          check: makeCursorCheck(store),
        }),
      ],
    });

    const opsClient = await connectV2(handler, 'ops-a');
    try {
      expect(opsClient.events.supported).toBe(true);
      const list = await opsClient.events.list();
      expect(list.events.map((e) => e.name)).toEqual(['ops.incident']);
    } finally {
      await opsClient.close();
    }

    const allClient = await connectV2(handler, 'all-a');
    try {
      const list = await allClient.events.list();
      expect(list.events.map((e) => e.name)).toEqual(['ops.incident', 'billing.invoice']);
    } finally {
      await allClient.close();
    }

    const anonClient = await connectV2(handler, 'anon');
    try {
      const list = await anonClient.events.list();
      expect(list.events).toEqual([]);
    } finally {
      await anonClient.close();
    }
  });

  it('polls events and resumes with a cursor without loss or duplicates', async () => {
    const store: StoredEvent[] = [];
    const handler = createMcpHandler({
      name: 'events-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      tools: [],
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string(), tenantId: z.string() }).strict(),
          scopes: ['events:ops'],
          check: makeCursorCheck(store),
        }),
      ],
    });

    const first = await connectV2(handler, 'ops-a');
    let savedCursor: string | null = null;
    try {
      const sub = await first.events.subscribe<{ message: string; tenantId: string }>({
        name: 'ops.incident',
        arguments: { channel: 'alerts' },
        delivery: 'poll',
      });
      store.push({ id: 'evt-1', tenantId: 'tenant-a', channel: 'alerts', message: 'first' });
      store.push({ id: 'evt-2', tenantId: 'tenant-a', channel: 'alerts', message: 'second' });

      const received: string[] = [];
      const iter = sub[Symbol.asyncIterator]();
      const firstEv = await iter.next();
      if (!firstEv.done) received.push(firstEv.value.data.message);
      const secondEv = await iter.next();
      if (!secondEv.done) received.push(secondEv.value.data.message);
      // Asking for the next event marks 'second' as finished and advances sub.cursor.
      const pendingNext = iter.next();
      savedCursor = sub.cursor;
      expect(received).toEqual(['first', 'second']);
      expect(savedCursor).toBeTruthy();
      await sub.cancel();
      await pendingNext;
    } finally {
      await first.close();
    }

    // Emit another event while disconnected, then resume from savedCursor.
    store.push({ id: 'evt-3', tenantId: 'tenant-a', channel: 'alerts', message: 'third' });

    const second = await connectV2(handler, 'ops-a');
    try {
      const sub = await second.events.subscribe<{ message: string; tenantId: string }>({
        name: 'ops.incident',
        arguments: { channel: 'alerts' },
        delivery: 'poll',
        cursor: savedCursor,
      });
      const resumed: string[] = [];
      for await (const ev of sub) {
        resumed.push(ev.data.message);
        if (resumed.length === 1) break;
      }
      expect(resumed).toEqual(['third']);
      await sub.cancel();
    } finally {
      await second.close();
    }
  });

  it('delivers an event by push', async () => {
    const store: StoredEvent[] = [];
    const handler = createMcpHandler({
      name: 'events-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      tools: [],
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string(), tenantId: z.string() }).strict(),
          scopes: ['events:ops'],
          check: makeCursorCheck(store),
        }),
      ],
    });

    const client = await connectV2(handler, 'ops-a');
    try {
      const sub = await client.events.subscribe<{ message: string; tenantId: string }>({
        name: 'ops.incident',
        arguments: { channel: 'push-chan' },
        delivery: 'push',
      });
      expect(sub.deliveryMode).toBe('push');
      store.push({ id: 'push-1', tenantId: 'tenant-a', channel: 'push-chan', message: 'pushed' });
      const received: string[] = [];
      for await (const ev of sub) {
        received.push(ev.data.message);
        if (received.length === 1) break;
      }
      expect(received).toEqual(['pushed']);
      await sub.cancel();
    } finally {
      await client.close();
    }
  });

  it('isolates two tenants subscribing with identical arguments', async () => {
    const store: StoredEvent[] = [];
    const seenContexts: McpEventContext[] = [];
    const handler = createLazyMcpGatewayHandler({
      name: 'events-lazy-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      catalog: () => [],
      dispatch: () => ({}),
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string(), tenantId: z.string() }).strict(),
          scopes: ['events:ops'],
          check: makeCursorCheck(store, seenContexts),
        }),
      ],
    });

    const clientA = await connectV2(handler, 'ops-a');
    const clientB = await connectV2(handler, 'ops-b');
    try {
      const subA = await clientA.events.subscribe<{ message: string; tenantId: string }>({
        name: 'ops.incident',
        arguments: { channel: 'shared' },
        delivery: 'poll',
      });
      const subB = await clientB.events.subscribe<{ message: string; tenantId: string }>({
        name: 'ops.incident',
        arguments: { channel: 'shared' },
        delivery: 'poll',
      });

      store.push({ id: 'a-1', tenantId: 'tenant-a', channel: 'shared', message: 'only-a' });
      store.push({ id: 'b-1', tenantId: 'tenant-b', channel: 'shared', message: 'only-b' });

      const gotA: Array<{ message: string; tenantId: string }> = [];
      for await (const ev of subA) {
        gotA.push(ev.data);
        if (gotA.length === 1) break;
      }

      const gotB: Array<{ message: string; tenantId: string }> = [];
      for await (const ev of subB) {
        gotB.push(ev.data);
        if (gotB.length === 1) break;
      }

      expect(gotA).toEqual([{ message: 'only-a', tenantId: 'tenant-a' }]);
      expect(gotB).toEqual([{ message: 'only-b', tenantId: 'tenant-b' }]);
      expect(seenContexts.some((c) => c.tenantId === 'tenant-a' && c.auth.subject === 'alice')).toBe(true);
      expect(seenContexts.some((c) => c.tenantId === 'tenant-b' && c.auth.subject === 'bob')).toBe(true);
      await subA.cancel();
      await subB.cancel();
    } finally {
      await clientA.close();
      await clientB.close();
    }
  });

  it('refuses missing scope or missing subject with EventsError forbidden and audits', async () => {
    const audit: McpToolAuditEvent[] = [];
    const store: StoredEvent[] = [];
    const handler = createMcpHandler({
      name: 'events-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      tools: [],
      onAudit: (event) => {
        audit.push(event);
      },
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string(), tenantId: z.string() }).strict(),
          scopes: ['events:ops'],
          check: makeCursorCheck(store),
        }),
      ],
    });

    const noScopeClient = await connectV2(handler, 'none');
    try {
      expect((await noScopeClient.events.list()).events).toEqual([]);
      await expect(
        noScopeClient.client.request(
          {
            method: EVENTS_POLL_METHOD,
            params: { name: 'ops.incident', arguments: { channel: 'alerts' } },
          },
          PollEventsResultSchema,
        ),
      ).rejects.toSatisfy((err: unknown) => EventsError.fromProtocolError(err as never)?.kind === 'forbidden');
    } finally {
      await noScopeClient.close();
    }

    const anonClient = await connectV2(handler, 'anon');
    try {
      expect((await anonClient.events.list()).events).toEqual([]);
      await expect(
        anonClient.client.request(
          {
            method: EVENTS_POLL_METHOD,
            params: { name: 'ops.incident', arguments: { channel: 'alerts' } },
          },
          PollEventsResultSchema,
        ),
      ).rejects.toSatisfy((err: unknown) => EventsError.fromProtocolError(err as never)?.kind === 'forbidden');
    } finally {
      await anonClient.close();
    }

    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject({
      tool: 'ops.incident',
      subject: 'viewer',
      tenantId: 'tenant-a',
      ok: false,
    });
    expect(audit[1]).toMatchObject({
      tool: 'ops.incident',
      tenantId: 'tenant-a',
      ok: false,
    });
  });

  it('refuses a weak key after a full key for the same subject/tenant and audits once', async () => {
    const audit: McpToolAuditEvent[] = [];
    const store: StoredEvent[] = [];
    const handler = createMcpHandler({
      name: 'events-svc',
      version: '1.0.0',
      authenticate: (request) => {
        switch (request.headers.get('authorization')) {
          case 'Bearer alice-full':
            return { subject: 'alice', scopes: ['events:ops'], authMethod: 'api_key', tenantId: 'tenant-a' };
          case 'Bearer alice-weak':
            return { subject: 'alice', scopes: [], authMethod: 'api_key', tenantId: 'tenant-a' };
          default:
            return null;
        }
      },
      tools: [],
      onAudit: (event) => {
        audit.push(event);
      },
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string(), tenantId: z.string() }).strict(),
          scopes: ['events:ops'],
          check: makeCursorCheck(store),
        }),
      ],
    });

    const fullClient = await connectV2(handler, 'alice-full');
    const weakClient = await connectV2(handler, 'alice-weak');
    try {
      const firstPoll = await fullClient.client.request(
        {
          method: EVENTS_POLL_METHOD,
          params: { name: 'ops.incident', arguments: { channel: 'alerts' } },
        },
        PollEventsResultSchema,
      );

      await expect(
        weakClient.client.request(
          {
            method: EVENTS_POLL_METHOD,
            params: {
              name: 'ops.incident',
              arguments: { channel: 'alerts' },
              cursor: firstPoll.cursor,
            },
          },
          PollEventsResultSchema,
        ),
      ).rejects.toSatisfy((err: unknown) => EventsError.fromProtocolError(err as never)?.kind === 'forbidden');
    } finally {
      await fullClient.close();
      await weakClient.close();
    }

    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      tool: 'ops.incident',
      subject: 'alice',
      tenantId: 'tenant-a',
      ok: false,
    });
  });

  it('ends a poll subscription with forbidden when scope is lost between two polls', async () => {
    const store: StoredEvent[] = [];
    let currentScopes: string[] = ['events:ops'];
    const handler = createMcpHandler({
      name: 'events-svc',
      version: '1.0.0',
      authenticate: () => ({
        subject: 'alice',
        scopes: currentScopes,
        authMethod: 'api_key',
        tenantId: 'tenant-a',
      }),
      tools: [],
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string(), tenantId: z.string() }).strict(),
          scopes: ['events:ops'],
          check: makeCursorCheck(store),
        }),
      ],
    });

    const client = await connectV2(handler, 'dynamic');
    try {
      const sub = await client.events.subscribe<{ message: string; tenantId: string }>({
        name: 'ops.incident',
        arguments: { channel: 'alerts' },
        delivery: 'poll',
      });
      store.push({ id: 'evt-1', tenantId: 'tenant-a', channel: 'alerts', message: 'first' });

      const iter = sub[Symbol.asyncIterator]();
      const firstEv = await iter.next();
      expect(firstEv.done).toBe(false);

      // Revoke scope before the next poll.
      currentScopes = [];
      await expect(iter.next()).rejects.toSatisfy(
        (err: unknown) =>
          (err instanceof EventsError && err.kind === 'forbidden')
          || EventsError.fromProtocolError(err as never)?.kind === 'forbidden',
      );
    } finally {
      await client.close();
    }
  });

  it('passes the present request scopes to check during poll', async () => {
    const store: StoredEvent[] = [];
    const seenScopes: string[][] = [];
    let currentScopes: string[] = ['events:ops', 'events:extra'];
    const handler = createMcpHandler({
      name: 'events-svc',
      version: '1.0.0',
      authenticate: () => ({
        subject: 'alice',
        scopes: currentScopes,
        authMethod: 'api_key',
        tenantId: 'tenant-a',
      }),
      tools: [],
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string(), tenantId: z.string() }).strict(),
          scopes: ['events:ops'],
          check: (ctx, args, cursor) => {
            seenScopes.push([...ctx.auth.scopes]);
            return makeCursorCheck(store)(ctx, args as { channel: string }, cursor);
          },
        }),
      ],
    });

    const client = await connectV2(handler, 'dynamic');
    try {
      const firstPoll = await client.client.request(
        {
          method: EVENTS_POLL_METHOD,
          params: { name: 'ops.incident', arguments: { channel: 'alerts' } },
        },
        PollEventsResultSchema,
      );

      currentScopes = ['events:ops'];
      await client.client.request(
        {
          method: EVENTS_POLL_METHOD,
          params: {
            name: 'ops.incident',
            arguments: { channel: 'alerts' },
            cursor: firstPoll.cursor,
          },
        },
        PollEventsResultSchema,
      );
    } finally {
      await client.close();
    }

    expect(seenScopes).toEqual([
      ['events:ops', 'events:extra'],
      ['events:ops'],
    ]);
  });

  it('keeps 1.x clients working as before and exposes no events', async () => {
    const store: StoredEvent[] = [];
    const handler = createMcpHandler({
      name: 'events-svc',
      version: '1.0.0',
      authenticate: makeAuth,
      tools: [
        {
          name: 'ping_tool',
          description: 'Ping',
          inputSchema: z.object({}).strict(),
          annotations: { readOnlyHint: true, destructiveHint: false },
          handler: () => ({ ok: true }),
        },
      ],
      events: [
        defineMcpEvent({
          name: 'ops.incident',
          description: 'Operational incident',
          inputSchema: z.object({ channel: z.string() }).strict(),
          payloadSchema: z.object({ message: z.string(), tenantId: z.string() }).strict(),
          scopes: ['events:ops'],
          check: makeCursorCheck(store),
        }),
      ],
    });

    const client = new ClientV1({ name: 'v1-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransportV1(new URL(ENDPOINT), {
      fetch: handlerFetch(handler, 'ops-a'),
    });
    await client.connect(transport);
    try {
      const capabilities = client.getServerCapabilities() as Record<string, unknown> | undefined;
      expect(capabilities?.extensions).toBeUndefined();
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toEqual(['ping_tool']);
      const result = await client.callTool({ name: 'ping_tool', arguments: {} });
      expect(result.isError).not.toBe(true);
    } finally {
      await client.close();
    }
  });
});
