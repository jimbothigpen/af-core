import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  coreMigrations,
  createDbClient,
  runAdvisoryMigrations,
  withTransaction,
  type DbClient,
} from '../../src/db/index.js';
import {
  createFileCursorStore,
  createMcpHandler,
  createSqlCursorStore,
  defineMcpEvent,
  subscribeMcpEvents,
  type McpAuthContext,
} from '../../src/mcp/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

type Handler = (request: Request) => Promise<Response>;

async function readBody(req: http.IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function startHttpServer(handler: Handler): Promise<{
  url: string;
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
    const webResponse = await handler(webRequest);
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
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeEventHandler(
  store: Array<{ id: string; message: string }>,
  onCheck?: (cursor: string | null) => void,
) {
  return createMcpHandler({
    name: 'cursor-store-test-svc',
    version: '1.0.0',
    authenticate: (req): McpAuthContext | null => {
      if (req.headers.get('authorization') !== 'Bearer valid-token') return null;
      return { subject: 'svc-a', scopes: ['events:ops'], authMethod: 'api_key', tenantId: 't1' };
    },
    tools: [],
    eventOptions: { checkIntervalMs: 20 },
    events: [
      defineMcpEvent({
        name: 'ops.incident',
        description: 'Operational incident',
        inputSchema: z.object({ channel: z.string() }).strict(),
        payloadSchema: z.object({ message: z.string() }).strict(),
        scopes: ['events:ops'],
        check: (_ctx, _args, cursor) => {
          onCheck?.(cursor);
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
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('createFileCursorStore', () => {
  const tempDirs: string[] = [];
  const servers: Array<{ close: () => Promise<void> }> = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'af-cursor-file-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('returns null when the cursor file does not exist yet', async () => {
    const dir = makeTempDir();
    const onError = vi.fn();
    const store = createFileCursorStore({ path: join(dir, 'cursor.json'), onError });

    expect(await store.get()).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it('writes atomically with mode 0600 and leaves no temp files behind', async () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'nested', 'cursor.json');
    const store = createFileCursorStore({ path: filePath });

    await store.set('cur-1');
    expect(await store.get()).toBe('cur-1');
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, 'nested'))).toEqual(['cursor.json']);

    await store.set('cur-2');
    expect(await store.get()).toBe('cur-2');
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, 'nested'))).toEqual(['cursor.json']);
    expect(readFileSync(filePath, 'utf8')).toContain('cur-2');

    await store.set(null);
    expect(await store.get()).toBeNull();
  });

  it('reports a damaged file through onError and treats it as no cursor', async () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'cursor.json');
    const errors: unknown[] = [];
    const store = createFileCursorStore({
      path: filePath,
      onError: (err) => errors.push(err),
    });

    writeFileSync(filePath, '{not valid json', { mode: 0o600 });
    expect(await store.get()).toBeNull();
    expect(errors).toHaveLength(1);

    writeFileSync(filePath, '{"cursor":123}', { mode: 0o600 });
    expect(await store.get()).toBeNull();
    expect(errors).toHaveLength(2);

    // Even if onError throws, get() still resolves to null.
    const throwingStore = createFileCursorStore({
      path: filePath,
      onError: () => {
        throw new Error('logger failed');
      },
    });
    expect(await throwingStore.get()).toBeNull();

    // Subsequent set() recovers the file cleanly.
    await store.set('recovered-1');
    expect(await store.get()).toBe('recovered-1');
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
  });

  it('rejects without calling onError when the cursor path cannot be read', async () => {
    const dir = makeTempDir();
    const onError = vi.fn();
    const store = createFileCursorStore({ path: dir, onError });

    await expect(store.get()).rejects.toMatchObject({ code: 'EISDIR' });
    expect(onError).not.toHaveBeenCalled();
  });

  it('resumes subscribeMcpEvents across stop and start without losing or duplicating events', async () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'sub.cursor.json');
    const eventStore: Array<{ id: string; message: string }> = [];
    let subscribed = false;
    const srv = await startHttpServer(makeEventHandler(eventStore, () => {
      subscribed = true;
    }));
    servers.push(srv);

    const seen1: string[] = [];
    const errors1: unknown[] = [];
    const ac1 = new AbortController();
    const run1 = subscribeMcpEvents<{ message: string }>({
      url: srv.url,
      headers: { authorization: 'Bearer valid-token' },
      event: 'ops.incident',
      args: { channel: 'prod' },
      cursorStore: createFileCursorStore({ path: filePath }),
      onEvent: (ev) => {
        seen1.push(ev.data.message);
      },
      onError: (err) => {
        errors1.push(err);
      },
      signal: ac1.signal,
    });

    await waitFor(() => subscribed);
    eventStore.push({ id: 'e-1', message: 'first' });
    eventStore.push({ id: 'e-2', message: 'second' });
    await waitFor(() => seen1.length === 2);
    expect(errors1).toEqual([]);
    ac1.abort();
    await run1;
    expect(seen1).toEqual(['first', 'second']);

    // Add more events while the subscriber is stopped.
    eventStore.push({ id: 'e-3', message: 'third' });
    eventStore.push({ id: 'e-4', message: 'fourth' });

    const seen2: string[] = [];
    const ac2 = new AbortController();
    const run2 = subscribeMcpEvents<{ message: string }>({
      url: srv.url,
      headers: { authorization: 'Bearer valid-token' },
      event: 'ops.incident',
      args: { channel: 'prod' },
      cursorStore: createFileCursorStore({ path: filePath }),
      onEvent: (ev) => {
        seen2.push(ev.data.message);
      },
      signal: ac2.signal,
    });

    await waitFor(() => seen2.length === 2);
    ac2.abort();
    await run2;
    expect(seen2).toEqual(['third', 'fourth']);
  });
});

function runSqlCursorStoreTests(
  label: 'sqlite' | 'postgres',
  setup: () => Promise<{
    client: DbClient;
    cleanup: () => Promise<void>;
  }>,
) {
  describe(`createSqlCursorStore (${label})`, () => {
    let client: DbClient;
    let cleanup: () => Promise<void>;
    const servers: Array<{ close: () => Promise<void> }> = [];

    beforeEach(async () => {
      const env = await setup();
      client = env.client;
      cleanup = env.cleanup;
      await runAdvisoryMigrations(client, { migrations: coreMigrations });
    });

    afterEach(async () => {
      while (servers.length > 0) {
        await servers.pop()!.close();
      }
      await cleanup();
    });

    it('rejects empty cursor store names', () => {
      expect(() => createSqlCursorStore({ client, name: '' })).toThrow(/name/i);
      expect(() => createSqlCursorStore({ client, name: '   ' })).toThrow(/name/i);
    });

    it('isolates cursors by name and by tenantId', async () => {
      const aDefault = createSqlCursorStore({ client, name: 'sub-a' });
      const bDefault = createSqlCursorStore({ client, name: 'sub-b' });
      const aTenant2 = createSqlCursorStore({ client, name: 'sub-a', tenantId: 'tenant-2' });

      expect(await aDefault.get()).toBeNull();
      expect(await bDefault.get()).toBeNull();
      expect(await aTenant2.get()).toBeNull();

      await aDefault.set('cursor-a-default');
      await bDefault.set('cursor-b-default');
      await aTenant2.set('cursor-a-t2');

      expect(await aDefault.get()).toBe('cursor-a-default');
      expect(await bDefault.get()).toBe('cursor-b-default');
      expect(await aTenant2.get()).toBe('cursor-a-t2');

      // Updating one does not affect the others; setting null clears only that key.
      await aDefault.set(null);
      expect(await aDefault.get()).toBeNull();
      expect(await bDefault.get()).toBe('cursor-b-default');
      expect(await aTenant2.get()).toBe('cursor-a-t2');
    });

    it('keeps a stored cursor when a concurrent transaction rolls back', async () => {
      const store = createSqlCursorStore({ client, name: 'concurrent-sub', tenantId: 't1' });
      let started!: () => void;
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const transaction = withTransaction(client, async () => {
        started();
        await gate;
        throw new Error('abort');
      });
      const failed = expect(transaction).rejects.toThrow('abort');
      await ready;

      let saved = false;
      const write = Promise.resolve().then(async () => {
        await store.set('cursor-survives');
        saved = true;
      });
      void write.catch(() => {});

      try {
        if (label === 'sqlite') {
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(saved).toBe(false);
        }
      } finally {
        release();
        await failed;
      }

      await write;
      expect(await store.get()).toBe('cursor-survives');
    });

    it('resumes subscribeMcpEvents across stop and start without losing or duplicating events', async () => {
      const eventStore: Array<{ id: string; message: string }> = [];
      let subscribed = false;
      const srv = await startHttpServer(makeEventHandler(eventStore, () => {
        subscribed = true;
      }));
      servers.push(srv);

      const seen1: string[] = [];
      const errors1: unknown[] = [];
      const ac1 = new AbortController();
      const run1 = subscribeMcpEvents<{ message: string }>({
        url: srv.url,
        headers: { authorization: 'Bearer valid-token' },
        event: 'ops.incident',
        args: { channel: 'prod' },
        cursorStore: createSqlCursorStore({ client, name: 'worker-1', tenantId: 't1' }),
        onEvent: (ev) => {
          seen1.push(ev.data.message);
        },
        onError: (err) => {
          errors1.push(err);
        },
        signal: ac1.signal,
      });

      await waitFor(() => subscribed);
      eventStore.push({ id: 'e-1', message: 'alpha' });
      eventStore.push({ id: 'e-2', message: 'beta' });
      await waitFor(() => seen1.length === 2);
      expect(errors1).toEqual([]);
      ac1.abort();
      await run1;
      expect(seen1).toEqual(['alpha', 'beta']);

      eventStore.push({ id: 'e-3', message: 'gamma' });
      eventStore.push({ id: 'e-4', message: 'delta' });

      const seen2: string[] = [];
      const ac2 = new AbortController();
      const run2 = subscribeMcpEvents<{ message: string }>({
        url: srv.url,
        headers: { authorization: 'Bearer valid-token' },
        event: 'ops.incident',
        args: { channel: 'prod' },
        cursorStore: createSqlCursorStore({ client, name: 'worker-1', tenantId: 't1' }),
        onEvent: (ev) => {
          seen2.push(ev.data.message);
        },
        signal: ac2.signal,
      });

      await waitFor(() => seen2.length === 2);
      ac2.abort();
      await run2;
      expect(seen2).toEqual(['gamma', 'delta']);
    });
  });
}

runSqlCursorStoreTests('sqlite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-cursor-sqlite-'));
  const client = await createDbClient({
    backend: 'sqlite',
    sqlitePath: join(dir, 'test.sqlite'),
  });
  return {
    client,
    cleanup: async () => {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
});

const pgBaseUrl = getTestDatabaseUrl();
if (!pgBaseUrl) {
  logPgSkip('createSqlCursorStore (postgres)');
} else {
  describe('postgres cursor store', () => {
    let schema: PgTestSchema;

    beforeAll(async () => {
      schema = await createPgTestSchema(pgBaseUrl, 'mcp_cursor_store');
    });

    afterAll(async () => {
      await schema.drop();
    });

    runSqlCursorStoreTests('postgres', async () => {
      await schema.reset();
      const client = await schema.createClient();
      return {
        client,
        cleanup: async () => {
          await client.close();
        },
      };
    });
  });
}
