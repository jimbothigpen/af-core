import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createInMemoryCursorStore,
  createMcpHandler,
  defineMcpEvent,
  subscribeMcpEvents,
  type McpAuthContext,
  type McpEventCursorStore,
} from '../../src/mcp/index.js';

type Handler = (request: Request) => Promise<Response>;

async function readBody(req: http.IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function startHttpServer(handlerRef: { current: Handler }): Promise<{
  url: string;
  cutConnections: () => void;
  close: () => Promise<void>;
}> {
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer(async (req, res) => {
    const addr = server.address() as { port: number };
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${addr.port}`).toString();
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const v of value) headers.append(key, v);
      } else {
        headers.set(key, value);
      }
    }
    const method = req.method ?? 'GET';
    const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req);
    const webRequest = new Request(url, {
      method,
      headers,
      body: body as BodyInit | undefined,
    });
    const webResponse = await handlerRef.current(webRequest);
    res.statusCode = webResponse.status;
    webResponse.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });
    if (!webResponse.body) {
      res.end();
      return;
    }
    res.flushHeaders();
    const reader = webResponse.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (res.writableEnded || res.destroyed) break;
        res.write(value);
      }
    } catch {
      // Stream closed by client or server.
    } finally {
      if (!res.writableEnded) res.end();
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/api/mcp`,
    cutConnections: () => {
      for (const s of sockets) s.destroy();
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeEventHandler(options: {
  store: Array<{ id: string; message: string }>;
  validTokens: () => Set<string>;
  checkIntervalMs?: number;
  truncatedAfter?: number;
}) {
  return createMcpHandler({
    name: 'event-client-test-svc',
    version: '1.0.0',
    authenticate: (req): McpAuthContext | null => {
      const auth = req.headers.get('authorization');
      if (!auth?.startsWith('Bearer ')) return null;
      const token = auth.slice('Bearer '.length);
      if (!options.validTokens().has(token)) return null;
      return { subject: 'svc-a', scopes: ['events:ops'], authMethod: 'api_key', tenantId: 't1' };
    },
    tools: [],
    eventOptions: { checkIntervalMs: options.checkIntervalMs ?? 20 },
    events: [
      defineMcpEvent({
        name: 'ops.incident',
        description: 'Operational incident',
        inputSchema: z.object({ channel: z.string() }).strict(),
        payloadSchema: z.object({ message: z.string() }).strict(),
        scopes: ['events:ops'],
        check: (_ctx, _args, cursor) => {
          const start = cursor === null ? 0 : Number(cursor);
          if (options.truncatedAfter !== undefined && start < options.truncatedAfter && options.store.length > options.truncatedAfter) {
            const slice = options.store.slice(options.truncatedAfter);
            return {
              events: slice.map((item) => ({ eventId: item.id, data: { message: item.message } })),
              cursor: String(options.store.length),
              truncated: true,
            };
          }
          const slice = options.store.slice(start);
          return {
            events: slice.map((item) => ({ eventId: item.id, data: { message: item.message } })),
            cursor: String(start + slice.length),
            nextPollMs: 20,
          };
        },
      }),
    ],
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('subscribeMcpEvents', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
    vi.restoreAllMocks();
  });

  it('keeps a standalone process alive during reconnect backoff', async () => {
    const server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));

    const moduleUrl = new URL('../../src/mcp/eventClient.ts', import.meta.url).href;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', `
      import { subscribeMcpEvents } from ${JSON.stringify(moduleUrl)};
      await subscribeMcpEvents({
        url: 'http://127.0.0.1:${port}/api/mcp',
        event: 'ops.incident',
        initialBackoffMs: 4000,
        onEvent: () => {},
        onError: () => process.stdout.write('reconnecting\\n'),
      });
    `], { stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    try {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      expect(stdout, stderr).toContain('reconnecting');
      expect(child.exitCode, stderr).toBeNull();
      expect(child.signalCode).toBeNull();
    } finally {
      child.kill('SIGKILL');
      await closed;
    }
  });

  it('reconnects with growing waits when the server is away for a while', async () => {
    const store = [{ id: 'e1', message: 'before-outage' }];
    const tokens = new Set(['k1']);
    let serverDown = true;
    const realHandler = makeEventHandler({ store, validTokens: () => tokens });
    const handlerRef: { current: Handler } = {
      current: async (req) => {
        if (serverDown) return new Response('unavailable', { status: 503 });
        return realHandler(req);
      },
    };
    const srv = await startHttpServer(handlerRef);
    cleanups.push(srv.close);

    const ac = new AbortController();
    const received: string[] = [];
    const errors: unknown[] = [];

    const done = subscribeMcpEvents<{ message: string }>({
      url: srv.url,
      headers: { authorization: 'Bearer k1' },
      event: 'ops.incident',
      args: { channel: 'alerts' },
      cursorStore: createInMemoryCursorStore('0'),
      initialBackoffMs: 20,
      maxBackoffMs: 80,
      onEvent: (ev) => {
        received.push(ev.data.message);
      },
      onError: (err) => {
        errors.push(err);
      },
      signal: ac.signal,
    });

    await waitFor(() => errors.length >= 2);
    serverDown = false;
    await waitFor(() => received.includes('before-outage'));

    // Cut the server mid-stream, push a new event, then bring it back.
    serverDown = true;
    store.push({ id: 'e2', message: 'after-outage' });
    const errorsBeforeCut = errors.length;
    // Force a new handler instance to simulate server restart (lost session).
    const restartedHandler = makeEventHandler({ store, validTokens: () => tokens });
    handlerRef.current = async (req) => {
      if (serverDown) return new Response('unavailable', { status: 503 });
      return restartedHandler(req);
    };
    srv.cutConnections();
    await waitFor(() => errors.length > errorsBeforeCut);
    serverDown = false;

    await waitFor(() => received.includes('after-outage'));
    ac.abort();
    await done;

    expect(received).toEqual(['before-outage', 'after-outage']);
  });

  it('awaits onEvent, saves cursor only after success, and skips already-seen event ids', async () => {
    const store = [
      { id: 'e1', message: 'first' },
      { id: 'e2', message: 'second' },
    ];
    const tokens = new Set(['k1']);
    const handlerRef = { current: makeEventHandler({ store, validTokens: () => tokens }) };
    const srv = await startHttpServer(handlerRef);
    cleanups.push(srv.close);

    let savedCursor: string | null = '0';
    const setCalls: Array<string | null> = [];
    const cursorStore: McpEventCursorStore = {
      get: () => savedCursor,
      set: (c) => {
        savedCursor = c;
        setCalls.push(c);
      },
    };

    const ac = new AbortController();
    const seenMessages: string[] = [];
    const errors: unknown[] = [];
    let failOnce = true;

    const done = subscribeMcpEvents<{ message: string }>({
      url: srv.url,
      headers: { authorization: 'Bearer k1' },
      event: 'ops.incident',
      args: { channel: 'alerts' },
      cursorStore,
      initialBackoffMs: 20,
      maxBackoffMs: 50,
      onEvent: async (ev) => {
        if (ev.eventId === 'e2' && failOnce) {
          failOnce = false;
          throw new Error('transient handler failure');
        }
        seenMessages.push(ev.data.message);
      },
      onError: (err) => {
        errors.push(err);
      },
      signal: ac.signal,
    });

    await waitFor(() => seenMessages.includes('second'));
    ac.abort();
    await done;

    expect(errors.length).toBeGreaterThanOrEqual(1);
    // e1 succeeded before e2 threw, so e1 was skipped on replay; e2 was retried and succeeded once.
    expect(seenMessages).toEqual(['first', 'second']);
    expect(savedCursor).toBe('2');
    expect(setCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('calls headers() on reconnect so a renewed key is used', async () => {
    const store = [{ id: 'e1', message: 'with-old-key' }];
    let activeKey = 'old-key';
    const handlerRef = {
      current: makeEventHandler({
        store,
        validTokens: () => new Set([activeKey]),
      }),
    };
    const srv = await startHttpServer(handlerRef);
    cleanups.push(srv.close);

    let clientKey = 'old-key';
    let headerCalls = 0;
    const ac = new AbortController();
    const received: string[] = [];
    const errors: unknown[] = [];

    const done = subscribeMcpEvents<{ message: string }>({
      url: srv.url,
      headers: () => {
        headerCalls += 1;
        return { authorization: `Bearer ${clientKey}` };
      },
      event: 'ops.incident',
      args: { channel: 'alerts' },
      cursorStore: createInMemoryCursorStore('0'),
      initialBackoffMs: 20,
      maxBackoffMs: 50,
      onEvent: (ev) => {
        received.push(ev.data.message);
      },
      onError: (err) => {
        errors.push(err);
      },
      signal: ac.signal,
    });

    await waitFor(() => received.includes('with-old-key'));

    // Rotate key on server, then renew key in client provider.
    activeKey = 'new-key';
    store.push({ id: 'e2', message: 'with-new-key' });
    // Trigger an auth failure on a fresh request by restarting handler with new key and cutting the stream.
    handlerRef.current = makeEventHandler({
      store,
      validTokens: () => new Set([activeKey]),
    });
    srv.cutConnections();
    await waitFor(() => errors.length >= 1);
    clientKey = 'new-key';

    await waitFor(() => received.includes('with-new-key'));
    ac.abort();
    await done;

    expect(headerCalls).toBeGreaterThan(1);
    expect(received).toEqual(['with-old-key', 'with-new-key']);
  });

  it('reports a gap via onGap when events were truncated', async () => {
    const store = [
      { id: 'e1', message: 'old-1' },
      { id: 'e2', message: 'old-2' },
      { id: 'e3', message: 'kept-3' },
    ];
    const tokens = new Set(['k1']);
    const handlerRef = {
      current: makeEventHandler({
        store,
        validTokens: () => tokens,
        truncatedAfter: 2,
      }),
    };
    const srv = await startHttpServer(handlerRef);
    cleanups.push(srv.close);

    let savedCursor: string | null = '0';
    const gaps: Array<string | null> = [];
    const received: string[] = [];
    const ac = new AbortController();

    const done = subscribeMcpEvents<{ message: string }>({
      url: srv.url,
      headers: { authorization: 'Bearer k1' },
      event: 'ops.incident',
      args: { channel: 'alerts' },
      cursorStore: {
        get: () => savedCursor,
        set: (c) => {
          savedCursor = c;
        },
      },
      initialBackoffMs: 20,
      pollIntervalFloorMs: 10,
      onEvent: (ev) => {
        received.push(ev.data.message);
      },
      onGap: (cursor) => {
        gaps.push(cursor);
      },
      signal: ac.signal,
    });

    await waitFor(() => gaps.length >= 1 && received.includes('kept-3'));
    ac.abort();
    await done;

    expect(gaps.length).toBeGreaterThanOrEqual(1);
    expect(received).toEqual(['kept-3']);
  });

  it('falls back to poll when push is refused', async () => {
    const store = [{ id: 'e1', message: 'polled-event' }];
    const tokens = new Set(['k1']);
    const realHandler = makeEventHandler({ store, validTokens: () => tokens });
    let streamAttempts = 0;

    const handlerRef: { current: Handler } = {
      current: async (req) => {
        if (req.method === 'POST') {
          const cloned = req.clone();
          const body = await cloned.json().catch(() => null) as { id?: unknown; method?: string } | null;
          if (body?.method === 'events/stream') {
            streamAttempts += 1;
            return Response.json(
              {
                jsonrpc: '2.0',
                id: body.id ?? null,
                error: { code: -32000, message: 'Push refused' },
              },
              { status: 500 },
            );
          }
        }
        return realHandler(req);
      },
    };
    const srv = await startHttpServer(handlerRef);
    cleanups.push(srv.close);

    const ac = new AbortController();
    const received: string[] = [];

    const done = subscribeMcpEvents<{ message: string }>({
      url: srv.url,
      headers: { authorization: 'Bearer k1' },
      event: 'ops.incident',
      args: { channel: 'alerts' },
      cursorStore: createInMemoryCursorStore('0'),
      initialBackoffMs: 20,
      pollIntervalFloorMs: 10,
      onEvent: (ev) => {
        received.push(ev.data.message);
      },
      signal: ac.signal,
    });

    await waitFor(() => received.includes('polled-event'));
    ac.abort();
    await done;

    expect(streamAttempts).toBeGreaterThanOrEqual(1);
    expect(received).toEqual(['polled-event']);
  });

  it('abort ends everything cleanly and stops further requests', async () => {
    const store = [{ id: 'e1', message: 'before-abort' }];
    const tokens = new Set(['k1']);
    const realHandler = makeEventHandler({ store, validTokens: () => tokens });
    let requestCount = 0;
    const handlerRef: { current: Handler } = {
      current: async (req) => {
        requestCount += 1;
        return realHandler(req);
      },
    };
    const srv = await startHttpServer(handlerRef);
    cleanups.push(srv.close);

    const ac = new AbortController();
    const received: string[] = [];

    const done = subscribeMcpEvents<{ message: string }>({
      url: srv.url,
      headers: { authorization: 'Bearer k1' },
      event: 'ops.incident',
      args: { channel: 'alerts' },
      cursorStore: createInMemoryCursorStore('0'),
      initialBackoffMs: 20,
      pollIntervalFloorMs: 10,
      onEvent: (ev) => {
        received.push(ev.data.message);
      },
      signal: ac.signal,
    });

    await waitFor(() => received.includes('before-abort'));
    ac.abort();
    await done;

    const countAfterAbort = requestCount;
    store.push({ id: 'e2', message: 'after-abort' });
    await new Promise((r) => setTimeout(r, 80));

    expect(requestCount).toBe(countAfterAbort);
    expect(received).toEqual(['before-abort']);
  });
});
