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
  it('is disabled and never connects when no Redis config or URL is given', async () => {
    let connects = 0;
    const cache = createGuardedCache({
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
    fake.store.set('af:k', JSON.stringify('ok'));

    const cache = createGuardedCache({
      redisUrl: 'redis://127.0.0.1:6379',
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
    fake.store.set('af:k', JSON.stringify('recovered'));
    const cache = createGuardedCache({
      redisUrl: 'redis://127.0.0.1:6379',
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
});
