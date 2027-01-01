import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createGuardedCache } from '../../src/cache/index.js';

function hasRedisServer(): boolean {
  try {
    execFileSync('redis-server', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on('error', reject);
  });
}

async function startRedisServer(port: number): Promise<ChildProcess> {
  const proc = spawn(
    'redis-server',
    ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'],
    { stdio: 'ignore' },
  );
  const probe = new Redis({ host: '127.0.0.1', port, lazyConnect: true, maxRetriesPerRequest: 1 });
  probe.on('error', () => undefined);
  try {
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const attempt = async () => {
        try {
          if (probe.status === 'wait') await probe.connect();
          await probe.ping();
          resolve();
        } catch (err) {
          if (Date.now() >= deadline) {
            reject(err);
            return;
          }
          setTimeout(() => void attempt(), 50);
        }
      };
      void attempt();
    });
  } finally {
    probe.disconnect();
  }
  return proc;
}

async function stopRedisServer(proc: ChildProcess | undefined): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    proc.once('exit', () => resolve());
    proc.kill('SIGTERM');
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }, 2000).unref();
  });
}

interface FakeRedisOptions {
  hang?: boolean;
  fail?: boolean;
  failOn?: Set<string>;
}

describe('guarded cache with a port-only standalone config', () => {
  it('uses Redis on localhost at that port', async () => {
    const connect = vi.fn(async () => null);
    const cache = createGuardedCache({ keyPrefix: 'af:test:port:', redisConfig: { backend: 'standalone', port: 6380 }, connect });
    expect(cache.enabled).toBe(true);
    await cache.get('key');
    expect(connect).toHaveBeenCalledTimes(1);
    await cache.close();
  });
});

function makeFakeRedis(opts: FakeRedisOptions = {}) {
  const store = new Map<string, string>();
  const ttls = new Map<string, number>();
  let calls = 0;

  const maybeFail = async (op: string) => {
    calls += 1;
    if (opts.hang) return new Promise<never>(() => {});
    if (opts.fail || opts.failOn?.has(op)) throw new Error(`redis ${op} failed`);
  };

  const client = {
    async get(key: string) {
      await maybeFail('get');
      return store.get(key) ?? null;
    },
    async set(key: string, value: string, mode?: string, ttl?: number) {
      await maybeFail('set');
      store.set(key, value);
      if (mode === 'EX' && typeof ttl === 'number') ttls.set(key, ttl * 1000);
      return 'OK';
    },
    async del(...keys: string[]) {
      await maybeFail('del');
      let removed = 0;
      for (const k of keys) {
        if (store.delete(k)) removed += 1;
      }
      return removed;
    },
    async ping() {
      await maybeFail('ping');
      return 'PONG';
    },
    async quit() {
      return 'OK';
    },
    disconnect() {},
    multi() {
      const ops: Array<() => unknown> = [];
      const chain = {
        set(key: string, value: string, _px: string, ms: number, _nx: string) {
          ops.push(() => {
            if (!store.has(key)) {
              store.set(key, value);
              ttls.set(key, ms);
              return 'OK';
            }
            return null;
          });
          return chain;
        },
        incr(key: string) {
          ops.push(() => {
            const next = Number(store.get(key) ?? '0') + 1;
            store.set(key, String(next));
            return next;
          });
          return chain;
        },
        pttl(key: string) {
          ops.push(() => ttls.get(key) ?? -1);
          return chain;
        },
        async exec() {
          await maybeFail('multi');
          return ops.map((fn) => [null, fn()] as [null, unknown]);
        },
      };
      return chain;
    },
  };

  return {
    client: client as unknown as Redis,
    store,
    ttls,
    getCalls: () => calls,
  };
}

describe('createGuardedCache (unit)', () => {
  it('refuses an empty or global af: keyPrefix', () => {
    expect(() => createGuardedCache({ keyPrefix: '' })).toThrow(/keyPrefix/);
    expect(() => createGuardedCache({ keyPrefix: '   ' })).toThrow(/keyPrefix/);
    expect(() => createGuardedCache({ keyPrefix: 'af:' })).toThrow(/keyPrefix/);
  });

  it('is disabled and never connects when no Redis config or URL is given', async () => {
    let connects = 0;
    const cache = createGuardedCache({
      keyPrefix: 'svc:',
      connect: async () => {
        connects += 1;
        return makeFakeRedis().client;
      },
    });
    expect(cache.enabled).toBe(false);
    expect(await cache.get('k1')).toBeNull();
    await expect(cache.set('k1', { a: 1 }, 30)).resolves.toBeUndefined();
    await expect(cache.del('k1')).resolves.toBeUndefined();
    expect(await cache.countInWindow('c1', 5000)).toBeNull();
    expect((await cache.probe()).ok).toBe(false);
    await cache.close();
    expect(connects).toBe(0);
  });

  it('supports get, set, del with keyPrefix and JSON serialization', async () => {
    const fake = makeFakeRedis();
    const cache = createGuardedCache({
      redisUrl: 'redis://127.0.0.1:6379',
      keyPrefix: 'svc:',
      connect: async () => fake.client,
    });
    expect(cache.enabled).toBe(true);
    await cache.set('item:1', { ok: true, n: 42 }, 15);
    expect(fake.store.get('svc:item:1')).toBe('{"ok":true,"n":42}');
    expect(fake.ttls.get('svc:item:1')).toBe(15_000);
    expect(await cache.get<{ ok: boolean; n: number }>('item:1')).toEqual({ ok: true, n: 42 });
    await cache.del('item:1');
    expect(await cache.get('item:1')).toBeNull();
    await cache.close();
  });

  it('enforces opTimeoutMs deadline and opens breaker on timeout', async () => {
    const fake = makeFakeRedis({ hang: true });
    const cache = createGuardedCache({
      redisUrl: 'redis://127.0.0.1:6379',
      keyPrefix: 'svc:',
      opTimeoutMs: 50,
      breakerMs: 5000,
      connect: async () => fake.client,
    });

    const t0 = Date.now();
    expect(await cache.get('k')).toBeNull();
    expect(Date.now() - t0).toBeLessThan(250);

    const callsAfterFirst = fake.getCalls();
    const t1 = Date.now();
    await cache.set('k', { v: 1 }, 10);
    expect(await cache.get('k')).toBeNull();
    await cache.del('k');
    expect(Date.now() - t1).toBeLessThan(50);
    expect(fake.getCalls()).toBe(callsAfterFirst);
    await cache.close();
  });

  it('retries a failed or hanging connect after breakerMs', async () => {
    let attempts = 0;
    const fake = makeFakeRedis();
    fake.store.set('svc:k', JSON.stringify('ok'));

    const cache = createGuardedCache({
      redisUrl: 'redis://127.0.0.1:6379',
      keyPrefix: 'svc:',
      opTimeoutMs: 50,
      breakerMs: 60,
      connect: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('connect failed');
        return fake.client;
      },
    });

    expect(await cache.get('k')).toBeNull();
    expect(attempts).toBe(1);
    // Still inside breaker window
    expect(await cache.get('k')).toBeNull();
    expect(attempts).toBe(1);

    await new Promise((r) => setTimeout(r, 80));
    expect(await cache.get('k')).toBe('ok');
    expect(attempts).toBe(2);
    await cache.close();
  });

  it('isolates counter breaker from cache breaker', async () => {
    const failOn = new Set<string>(['multi']);
    const fake = makeFakeRedis({ failOn });
    const cache = createGuardedCache({
      redisUrl: 'redis://127.0.0.1:6379',
      keyPrefix: 'svc:',
      opTimeoutMs: 50,
      breakerMs: 5000,
      connect: async () => fake.client,
    });

    // Counter fails and opens counter breaker
    expect(await cache.countInWindow('rate:1', 1000)).toBeNull();
    // Cache operations still work
    await cache.set('k', 'v', 10);
    expect(await cache.get('k')).toBe('v');

    // Now fail cache get, counter breaker is separate (though multi is still failing here,
    // test the reverse: cache fails, counter still works)
    failOn.clear();
    failOn.add('get');
    const cache2 = createGuardedCache({
      redisUrl: 'redis://127.0.0.1:6379',
      keyPrefix: 'svc:',
      opTimeoutMs: 50,
      breakerMs: 5000,
      connect: async () => makeFakeRedis({ failOn }).client,
    });
    expect(await cache2.get('k')).toBeNull();
    expect(await cache2.countInWindow('rate:2', 1000)).toEqual({ count: 1, ttlMs: 1000 });

    await cache.close();
    await cache2.close();
  });

  it('probe ignores an open breaker and resets it on success', async () => {
    const failOn = new Set<string>(['get']);
    const fake = makeFakeRedis({ failOn });
    fake.store.set('svc:k', JSON.stringify('recovered'));
    const cache = createGuardedCache({
      redisUrl: 'redis://127.0.0.1:6379',
      keyPrefix: 'svc:',
      opTimeoutMs: 50,
      breakerMs: 5000,
      connect: async () => fake.client,
    });

    expect(await cache.get('k')).toBeNull();
    // Breaker is now open for 5s; clear failure and probe
    failOn.clear();
    const probe = await cache.probe();
    expect(probe.ok).toBe(true);
    // Cache breaker was reset by successful probe
    expect(await cache.get('k')).toBe('recovered');
    await cache.close();
  });
});

describe.skipIf(!hasRedisServer())('createGuardedCache with real redis-server', () => {
  let port = 0;
  let proc: ChildProcess | undefined;

  beforeAll(async () => {
    port = await getFreePort();
    proc = await startRedisServer(port);
  });

  afterAll(async () => {
    await stopRedisServer(proc);
  });

  it('handles hit, miss, del, and 50 concurrent countInWindow calls with expiry', async () => {
    const cache = createGuardedCache({
      redisUrl: `redis://127.0.0.1:${port}`,
      keyPrefix: 'test:guarded:',
    });
    expect(cache.enabled).toBe(true);

    expect(await cache.get('missing')).toBeNull();
    await cache.set('user:1', { name: 'Ada' }, 10);
    expect(await cache.get<{ name: string }>('user:1')).toEqual({ name: 'Ada' });
    await cache.del('user:1');
    expect(await cache.get('user:1')).toBeNull();

    const results = await Promise.all(
      Array.from({ length: 50 }, () => cache.countInWindow('burst', 10_000)),
    );
    expect(results.every((r) => r !== null)).toBe(true);
    const counts = results.map((r) => r!.count);
    expect(new Set(counts).size).toBe(50);
    expect(Math.min(...counts)).toBe(1);
    expect(Math.max(...counts)).toBe(50);
    expect(results.every((r) => r!.ttlMs > 0 && r!.ttlMs <= 10_000)).toBe(true);

    const inspect = new Redis({ host: '127.0.0.1', port });
    try {
      const pttl = await inspect.pttl('test:guarded:burst');
      expect(pttl).toBeGreaterThan(0);
    } finally {
      await inspect.quit();
    }

    await cache.close();
  });

  it('stays fast when Redis is paused (SIGSTOP) and recovers after SIGCONT', async () => {
    const cache = createGuardedCache({
      redisUrl: `redis://127.0.0.1:${port}`,
      keyPrefix: 'test:pause:',
      opTimeoutMs: 80,
      breakerMs: 120,
    });

    await cache.set('before', { v: 1 }, 30);
    expect(await cache.get('before')).toEqual({ v: 1 });

    // Pause redis-server so it stops answering without closing sockets
    proc!.kill('SIGSTOP');
    try {
      const t0 = Date.now();
      expect(await cache.get('before')).toBeNull();
      expect(Date.now() - t0).toBeLessThan(300);

      await expect(cache.set('during', { v: 2 }, 30)).resolves.toBeUndefined();
      expect(await cache.countInWindow('during', 5000)).toBeNull();
      expect((await cache.probe()).ok).toBe(false);
    } finally {
      proc!.kill('SIGCONT');
    }

    // Probe ignores breaker and sees recovery at once
    const probe = await cache.probe();
    expect(probe.ok).toBe(true);

    // Wait past breakerMs and verify full recovery
    await new Promise((r) => setTimeout(r, 150));
    await cache.set('after', { v: 3 }, 30);
    expect(await cache.get('after')).toEqual({ v: 3 });
    expect(await cache.countInWindow('counter-after', 5000)).toEqual({
      count: 1,
      ttlMs: expect.any(Number),
    });

    await cache.close();
  });

  it('fails open when Redis is stopped and recovers when restarted', async () => {
    await stopRedisServer(proc);
    proc = undefined;

    const cache = createGuardedCache({
      redisUrl: `redis://127.0.0.1:${port}`,
      keyPrefix: 'test:stopped:',
      opTimeoutMs: 80,
      breakerMs: 100,
    });

    expect(await cache.get('k')).toBeNull();
    await expect(cache.set('k', { v: 1 }, 10)).resolves.toBeUndefined();
    await expect(cache.del('k')).resolves.toBeUndefined();
    expect(await cache.countInWindow('c', 5000)).toBeNull();
    expect((await cache.probe()).ok).toBe(false);

    // Restart redis-server on the same port and wait for ioredis retryStrategy to reconnect
    proc = await startRedisServer(port);
    await vi.waitFor(
      async () => {
        expect((await cache.probe()).ok).toBe(true);
      },
      { timeout: 3000, interval: 100 },
    );
    await cache.set('k', { v: 2 }, 10);
    expect(await cache.get('k')).toEqual({ v: 2 });

    await cache.close();
  });

  it('revoke while Redis is stopped, Redis comes back with the old entry still in it, the next read is a miss', async () => {
    const cache = createGuardedCache<{ kind: 'item'; id: string }>({
      redisUrl: `redis://127.0.0.1:${port}`,
      keyPrefix: 'test:revoke-restart:',
      opTimeoutMs: 80,
      breakerMs: 100,
      keysFor: (ev) => ({ keys: [`item:${ev.id}`] }),
    });

    await cache.set('item:k', { v: 'old' }, 60);
    expect(await cache.get('item:k')).toEqual({ v: 'old' });

    await stopRedisServer(proc);
    proc = undefined;

    expect(await cache.invalidate({ kind: 'item', id: 'k' })).toBe(false);

    proc = await startRedisServer(port);
    const seed = new Redis({ host: '127.0.0.1', port });
    try {
      await seed.set('test:revoke-restart:item:k', JSON.stringify({ v: 'old' }), 'EX', 60);
    } finally {
      await seed.quit();
    }

    await vi.waitFor(
      async () => {
        expect((await cache.probe()).ok).toBe(true);
      },
      { timeout: 3000, interval: 100 },
    );

    expect(await cache.get('item:k')).toBeNull();

    const inspect = new Redis({ host: '127.0.0.1', port });
    try {
      expect(await inspect.get('test:revoke-restart:item:k')).toBeNull();
    } finally {
      await inspect.quit();
    }

    await cache.close();
  });
});

type TestEvent =
  | { kind: 'item'; id?: string }
  | { kind: 'group'; tenant?: string }
  | { kind: 'all' };

const testKeysFor = (event: TestEvent) => {
  if (event.kind === 'item' && event.id) return { keys: [`item:${event.id}`] };
  if (event.kind === 'group' && event.tenant) return { prefixes: [`group:${event.tenant}:`] };
  if (event.kind === 'all') return { all: true };
  return {};
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeInvalidationFakeRedis(opts: {
  delayMs?: number;
  prefix?: string;
  down?: boolean;
  failOps?: boolean;
  hang?: boolean;
} = {}) {
  const delay = opts.delayMs ?? 0;
  const store = new Map<string, string>();
  const published: Array<{ channel: string; message: string }> = [];
  const subscribed: string[] = [];
  const listeners = new Map<string, Set<(channel: string, message: string) => void>>();
  const faults = {
    down: opts.down ?? false,
    delFailures: 0,
    denied: [] as string[],
  };
  const calls = { total: 0, scan: 0, keys: 0, del: 0, unsubscribe: 0 };

  const guard = async (op: string, key?: string) => {
    calls.total += 1;
    if (opts.hang) return new Promise<never>(() => {});
    if (opts.failOps || faults.down) throw new Error(`redis ${op} error`);
    if (opts.prefix && key !== undefined && !key.startsWith(opts.prefix)) {
      faults.denied.push(`${op} ${key}`);
      throw new Error(`NOPERM ${op}`);
    }
  };

  const client = {
    async get(key: string) {
      await guard('get', key);
      return store.get(key) ?? null;
    },
    async set(key: string, value: string) {
      await guard('set', key);
      store.set(key, value);
      return 'OK';
    },
    async del(...keys: string[]) {
      for (const k of keys) await guard('del', k);
      if (delay > 0) await wait(delay);
      if (faults.delFailures > 0) {
        faults.delFailures -= 1;
        throw new Error('del failed');
      }
      calls.del += keys.length;
      let removed = 0;
      for (const k of keys) {
        if (store.delete(k)) removed += 1;
      }
      return removed;
    },
    async scan(_cursor: string, ...args: string[]) {
      const matchIndex = args.indexOf('MATCH');
      const pattern = matchIndex >= 0 ? (args[matchIndex + 1] ?? '*') : '*';
      await guard('scan', pattern);
      calls.scan += 1;
      const regex = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
      const snapshot = [...store.keys()].filter((k) => regex.test(k));
      if (delay > 0) await wait(delay);
      return ['0', snapshot] as [string, string[]];
    },
    async keys(pattern: string) {
      calls.keys += 1;
      const prefix = pattern.replace(/\*$/, '');
      return [...store.keys()].filter((k) => k.startsWith(prefix));
    },
    async publish(channel: string, message: string) {
      await guard('publish', channel);
      published.push({ channel, message });
      for (const listener of listeners.get('message') ?? []) {
        listener(channel, message);
      }
      return 1;
    },
    async subscribe(channel: string) {
      await guard('subscribe', channel);
      subscribed.push(channel);
      return 1;
    },
    async unsubscribe() {
      calls.unsubscribe += 1;
      return 1;
    },
    async ping() {
      await guard('ping');
      return 'PONG';
    },
    async quit() {
      return 'OK';
    },
    disconnect() {},
    duplicate() {
      return client;
    },
    on(event: string, listener: (channel: string, message: string) => void) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return client;
    },
    removeListener(event: string, listener: (channel: string, message: string) => void) {
      listeners.get(event)?.delete(listener);
      return client;
    },
  };

  return { client: client as unknown as Redis, store, published, subscribed, faults, calls };
}

describe('createGuardedCache invalidation and subscribe', () => {
  it('returns true when the delete worked and true for a disabled cache', async () => {
    const r = makeInvalidationFakeRedis();
    const cache = createGuardedCache<TestEvent>({
      redisUrl: 'redis://x',
      keyPrefix: 'svc:',
      keysFor: testKeysFor,
      connect: async () => r.client,
    });
    await cache.set('item:h1', { active: true }, 30);
    expect(await cache.invalidate({ kind: 'item', id: 'h1' })).toBe(true);
    expect(r.store.size).toBe(0);
    expect(await createGuardedCache<TestEvent>({ keyPrefix: 'svc:', keysFor: testKeysFor }).invalidate({ kind: 'all' })).toBe(true);
    await cache.close();
  });

  it('retries the DEL once: a single failure still returns true and removes the entry', async () => {
    const r = makeInvalidationFakeRedis();
    const cache = createGuardedCache<TestEvent>({
      redisUrl: 'redis://x',
      keyPrefix: 'svc:',
      keysFor: testKeysFor,
      connect: async () => r.client,
    });
    await cache.set('item:h1', { active: true }, 30);
    r.faults.delFailures = 1;
    expect(await cache.invalidate({ kind: 'item', id: 'h1' })).toBe(true);
    expect(r.store.size).toBe(0);
    expect(r.published).toHaveLength(1);
    await cache.close();
  });

  it('returns false when the delete fails twice, then flushes before any read once Redis answers', async () => {
    const r = makeInvalidationFakeRedis();
    const cache = createGuardedCache<TestEvent>({
      redisUrl: 'redis://x',
      keyPrefix: 'svc:',
      opTimeoutMs: 80,
      breakerMs: 40,
      keysFor: testKeysFor,
      connect: async () => r.client,
    });
    await cache.set('item:h1', { active: true }, 30);
    r.faults.delFailures = 2;
    expect(await cache.invalidate({ kind: 'item', id: 'h1' })).toBe(false);
    expect(r.store.has('svc:item:h1')).toBe(true);
    await wait(60);
    expect(await cache.get('item:h1')).toBeNull();
    expect(r.store.has('svc:item:h1')).toBe(false);
    expect(r.published).toHaveLength(1);
    await cache.close();
  });

  it('a revoke while the breaker is open returns false and flushes when Redis recovers', async () => {
    const r = makeInvalidationFakeRedis();
    const cache = createGuardedCache<TestEvent>({
      redisUrl: 'redis://x',
      keyPrefix: 'svc:',
      opTimeoutMs: 80,
      breakerMs: 60,
      keysFor: testKeysFor,
      connect: async () => r.client,
    });
    await cache.set('item:h1', { active: true }, 30);
    r.faults.down = true;
    expect(await cache.get('item:h1')).toBeNull();
    expect(await cache.invalidate({ kind: 'item', id: 'h1' })).toBe(false);
    r.faults.down = false;
    await wait(90);
    expect(await cache.get('item:h1')).toBeNull();
    expect(r.store.size).toBe(0);
    await cache.close();
  });

  it('keeps the pending flush while Redis is still down: reads miss, never stale', async () => {
    const r = makeInvalidationFakeRedis();
    const cache = createGuardedCache<TestEvent>({
      redisUrl: 'redis://x',
      keyPrefix: 'svc:',
      opTimeoutMs: 80,
      breakerMs: 30,
      keysFor: testKeysFor,
      connect: async () => r.client,
    });
    await cache.set('item:h1', { active: true }, 30);
    r.faults.down = true;
    expect(await cache.invalidate({ kind: 'all' })).toBe(false);
    await wait(50);
    expect(await cache.get('item:h1')).toBeNull();
    r.faults.down = false;
    await wait(50);
    expect(await cache.get('item:h1')).toBeNull();
    expect(r.store.size).toBe(0);
    await cache.close();
  });

  it('100 parallel reads after a failed DEL and recovery never see the revoked entry', async () => {
    const r = makeInvalidationFakeRedis({ delayMs: 25 });
    const cache = createGuardedCache<TestEvent>({
      redisUrl: 'redis://x',
      keyPrefix: 'svc:',
      opTimeoutMs: 500,
      breakerMs: 40,
      keysFor: testKeysFor,
      connect: async () => r.client,
    });
    await cache.set('item:h1', { active: true }, 30);
    r.faults.delFailures = 2;
    expect(await cache.invalidate({ kind: 'item', id: 'h1' })).toBe(false);
    await wait(60);
    const results = await Promise.all(Array.from({ length: 100 }, () => cache.get('item:h1')));
    expect(results.filter((x) => x !== null)).toHaveLength(0);
    expect(r.store.has('svc:item:h1')).toBe(false);
    await cache.close();
  });

  it('reads that arrive during a full-sweep SCAN window are held until the flush applied', async () => {
    const r = makeInvalidationFakeRedis({ delayMs: 25 });
    const cache = createGuardedCache<TestEvent>({
      redisUrl: 'redis://x',
      keyPrefix: 'svc:',
      opTimeoutMs: 500,
      breakerMs: 40,
      keysFor: testKeysFor,
      connect: async () => r.client,
    });
    await cache.set('item:h1', { active: true }, 30);
    await cache.set('group:t1:a', { tenant: 't1' }, 30);
    r.faults.down = true;
    expect(await cache.invalidate({ kind: 'all' })).toBe(false);
    r.faults.down = false;
    await wait(60);
    const first = cache.get('item:h1');
    await wait(5);
    const during = await Promise.all([
      cache.get('item:h1'),
      cache.get('group:t1:a'),
      cache.get('item:h1'),
    ]);
    expect(during).toEqual([null, null, null]);
    expect(await first).toBeNull();
    expect(r.store.size).toBe(0);
    await cache.close();
  });

  it('an event queued while a flush runs is not lost', async () => {
    const r = makeInvalidationFakeRedis({ delayMs: 25 });
    const cache = createGuardedCache<TestEvent>({
      redisUrl: 'redis://x',
      keyPrefix: 'svc:',
      opTimeoutMs: 500,
      breakerMs: 40,
      keysFor: testKeysFor,
      connect: async () => r.client,
    });
    await cache.set('item:h1', { active: true }, 30);
    r.faults.down = true;
    await cache.invalidate({ kind: 'all' });
    r.faults.down = false;
    await wait(60);
    const running = cache.get('item:h1');
    await wait(5);
    r.store.set('svc:item:h2', JSON.stringify({ active: true }));
    await cache.invalidate({ kind: 'item', id: 'h2' });
    await running;
    expect(r.store.has('svc:item:h2')).toBe(false);
    await cache.close();
  });

  it('keeps the event queued until it has been applied (a failed flush re-serves nothing)', async () => {
    const r = makeInvalidationFakeRedis({ delayMs: 25 });
    const cache = createGuardedCache<TestEvent>({
      redisUrl: 'redis://x',
      keyPrefix: 'svc:',
      opTimeoutMs: 500,
      breakerMs: 40,
      keysFor: testKeysFor,
      connect: async () => r.client,
    });
    await cache.set('item:h1', { active: true }, 30);
    r.faults.delFailures = 2;
    await cache.invalidate({ kind: 'item', id: 'h1' });
    r.faults.delFailures = 2;
    await wait(60);
    expect(await cache.get('item:h1')).toBeNull();
    expect(r.store.has('svc:item:h1')).toBe(true);
    await wait(60);
    expect(await cache.get('item:h1')).toBeNull();
    expect(r.store.has('svc:item:h1')).toBe(false);
    await cache.close();
  });

  it('collapses more than 64 queued events into one full sweep using SCAN (never KEYS)', async () => {
    const r = makeInvalidationFakeRedis();
    const cache = createGuardedCache<TestEvent>({
      redisUrl: 'redis://x',
      keyPrefix: 'svc:',
      opTimeoutMs: 100,
      breakerMs: 40,
      keysFor: testKeysFor,
      connect: async () => r.client,
    });
    for (let i = 0; i < 70; i += 1) {
      await cache.set(`item:k${i}`, { i }, 30);
    }
    r.faults.down = true;
    for (let i = 0; i < 65; i += 1) {
      expect(await cache.invalidate({ kind: 'item', id: `k${i}` })).toBe(false);
    }
    r.faults.down = false;
    await wait(60);
    const scanBefore = r.calls.scan;
    expect(await cache.get('item:k69')).toBeNull();
    expect(r.calls.scan - scanBefore).toBe(1);
    expect(r.calls.keys).toBe(0);
    expect(r.store.size).toBe(0);
    await cache.close();
  });

  it('uses SCAN + DEL for prefix invalidation, stays inside prefix ACL, and delivers pub/sub events', async () => {
    const r = makeInvalidationFakeRedis({ prefix: 'svc:sub:' });
    const received: TestEvent[] = [];
    const cache = createGuardedCache<TestEvent>({
      redisUrl: 'redis://x',
      keyPrefix: 'svc:sub:',
      keysFor: testKeysFor,
      connect: async () => r.client,
    });

    const unsub = await cache.subscribe((event) => {
      received.push(event);
    });

    r.store.set('svc:sub:group:t1:aaa', '{}');
    r.store.set('svc:sub:group:t2:bbb', '{}');

    expect(await cache.invalidate({ kind: 'group', tenant: 't1' })).toBe(true);
    expect(r.store.has('svc:sub:group:t1:aaa')).toBe(false);
    expect(r.store.has('svc:sub:group:t2:bbb')).toBe(true);
    expect(r.calls.scan).toBe(1);
    expect(r.calls.del).toBe(1);
    expect(r.calls.keys).toBe(0);
    expect(r.faults.denied).toEqual([]);
    expect(r.published).toEqual([
      { channel: 'svc:sub:invalidate', message: JSON.stringify({ kind: 'group', tenant: 't1' }) },
    ]);
    expect(received).toEqual([{ kind: 'group', tenant: 't1' }]);

    await unsub();
    expect(r.calls.unsubscribe).toBe(1);
    await cache.close();
  });

  it('reaches subscribers held by other instances, through unsubscribe and resubscribe', async () => {
    const connections: Array<{ channels: Set<string>; listeners: Set<(channel: string, message: string) => void> }> = [];
    const connect = (): Redis => {
      const connection = { channels: new Set<string>(), listeners: new Set<(channel: string, message: string) => void>() };
      connections.push(connection);
      const client = {
        async publish(channel: string, message: string) {
          for (const peer of connections) {
            if (peer.channels.has(channel)) for (const listener of peer.listeners) listener(channel, message);
          }
          return 1;
        },
        async subscribe(channel: string) {
          connection.channels.add(channel);
          return 1;
        },
        async unsubscribe(channel: string) {
          connection.channels.delete(channel);
          return 1;
        },
        async del() {
          return 0;
        },
        async quit() {
          return 'OK';
        },
        disconnect() {},
        duplicate: connect,
        on(event: string, listener: (channel: string, message: string) => void) {
          if (event === 'message') connection.listeners.add(listener);
          return client;
        },
        removeListener(_event: string, listener: (channel: string, message: string) => void) {
          connection.listeners.delete(listener);
          return client;
        },
      };
      return client as unknown as Redis;
    };
    const instance = () => {
      const client = connect();
      return createGuardedCache<TestEvent>({
        redisUrl: 'redis://x',
        keyPrefix: 'svc:',
        keysFor: testKeysFor,
        connect: async () => client,
      });
    };

    const [publisher, second, third] = [instance(), instance(), instance()];
    const got: { second: TestEvent[]; third: TestEvent[] } = { second: [], third: [] };
    const notice = (id: string): TestEvent => ({ kind: 'item', id });

    const leave = await second.subscribe((event) => got.second.push(event));
    await third.subscribe((event) => got.third.push(event));
    await publisher.invalidate(notice('h1'));
    await leave();
    await publisher.invalidate(notice('h2'));
    await second.subscribe((event) => got.second.push(event));
    await publisher.invalidate(notice('h3'));

    expect(got.second).toEqual([notice('h1'), notice('h3')]);
    expect(got.third).toEqual([notice('h1'), notice('h2'), notice('h3')]);
    await Promise.all([publisher.close(), second.close(), third.close()]);
  });
});
