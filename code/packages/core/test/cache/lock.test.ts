import { EventEmitter } from 'node:events';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Redis } from 'ioredis';
import pg from 'pg';

import { createLock, type Lock } from '../../src/cache/index.js';

const testRedisUrl = process.env.TEST_REDIS_URL?.trim() || undefined;
const testDbUrl = process.env.TEST_DATABASE_URL?.trim() || undefined;

if (!testRedisUrl) {
  console.info('[redis] Skipping Redis lock tests: TEST_REDIS_URL is not set.');
}
if (!testDbUrl) {
  console.info('[pg] Skipping Postgres advisory lock tests: TEST_DATABASE_URL is not set.');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function registerSharedLockTests(
  label: string,
  createLockInstance: () => Lock,
) {
  describe(`Lock (${label})`, () => {
    it('acquires, blocks concurrent acquire, and releases', async () => {
      const lock = createLockInstance();
      const key = `acq-${Date.now()}-${Math.random().toString(36).slice(2)}`;

      const handle = await lock.acquire(key, 5_000);
      expect(handle).not.toBeNull();
      expect(typeof handle!.token).toBe('number');
      expect(handle!.token).toBeGreaterThan(0);

      // Concurrent acquire on the same key must fail
      const contended = await lock.acquire(key, 5_000);
      expect(contended).toBeNull();

      // Different key can still be acquired
      const other = await lock.acquire(`${key}-other`, 5_000);
      expect(other).not.toBeNull();
      expect(await other!.release()).toBe(true);

      expect(await handle!.release()).toBe(true);
      // Second release is a no-op returning false
      expect(await handle!.release()).toBe(false);
    });

    it('issues monotonically growing fencing tokens on every acquire of a key', async () => {
      const lock = createLockInstance();
      const key = `fence-${Date.now()}-${Math.random().toString(36).slice(2)}`;

      const h1 = await lock.acquire(key, 5_000);
      expect(h1).not.toBeNull();
      await h1!.release();

      const h2 = await lock.acquire(key, 5_000);
      expect(h2).not.toBeNull();
      expect(h2!.token).toBeGreaterThan(h1!.token);
      await h2!.release();

      const h3 = await lock.acquire(key, 5_000);
      expect(h3).not.toBeNull();
      expect(h3!.token).toBeGreaterThan(h2!.token);
      await h3!.release();
    });

    it('expires a lock after ttlMs and refuses renew/release on the lost lock', async () => {
      const lock = createLockInstance();
      const key = `exp-${Date.now()}-${Math.random().toString(36).slice(2)}`;

      const h1 = await lock.acquire(key, 80);
      expect(h1).not.toBeNull();

      expect(await lock.acquire(key, 5_000)).toBeNull();

      await sleep(130);

      const h2 = await lock.acquire(key, 5_000);
      expect(h2).not.toBeNull();
      expect(h2!.token).toBeGreaterThan(h1!.token);

      // Lost lock: renew and release do nothing and return false
      expect(await h1!.renew(5_000)).toBe(false);
      expect(await h1!.release()).toBe(false);

      // h2 must still be held (h1.release did not delete h2's lock)
      expect(await lock.acquire(key, 5_000)).toBeNull();
      expect(await h2!.release()).toBe(true);
    });

    it('renews a held lock to extend its TTL', async () => {
      const lock = createLockInstance();
      const key = `renew-${Date.now()}-${Math.random().toString(36).slice(2)}`;

      const handle = await lock.acquire(key, 100);
      expect(handle).not.toBeNull();

      await sleep(60);
      expect(await handle!.renew(200)).toBe(true);

      // Past original 100ms TTL, lock must still be held
      await sleep(70);
      expect(await lock.acquire(key, 5_000)).toBeNull();

      expect(await handle!.release()).toBe(true);
    });

    it('rejects non-positive ttlMs', async () => {
      const lock = createLockInstance();
      await expect(lock.acquire('bad-ttl', 0)).rejects.toThrow();
      await expect(lock.acquire('bad-ttl', -10)).rejects.toThrow();
    });
  });
}

registerSharedLockTests('memory', () => createLock({ onStoreError: 'closed' }));

describe('Lock (memory cleanup)', () => {
  it('leaves an empty map after acquiring and releasing 1,000 different lock names', async () => {
    const lock = createLock({ onStoreError: 'closed' });
    for (let i = 0; i < 1_000; i += 1) {
      const handle = await lock.acquire(`many-${i}`, 5_000);
      expect(handle).not.toBeNull();
      expect(await handle!.release()).toBe(true);
    }

    const entries = (lock as unknown as { entries: Map<string, unknown> }).entries;
    expect(entries.size).toBe(0);
  });

  it('prunes expired entries so 1,000 expired lock names leave an empty map', async () => {
    let now = 1_000;
    const lock = createLock({ onStoreError: 'closed', now: () => now });
    for (let i = 0; i < 1_000; i += 1) {
      const handle = await lock.acquire(`expired-${i}`, 50);
      expect(handle).not.toBeNull();
    }

    now += 100;
    const finalHandle = await lock.acquire('final-key', 5_000);
    expect(finalHandle).not.toBeNull();
    expect(await finalHandle!.release()).toBe(true);

    const entries = (lock as unknown as { entries: Map<string, unknown> }).entries;
    expect(entries.size).toBe(0);
  });
});

describe.skipIf(!testRedisUrl)('Lock (redis integration)', () => {
  let redisA: Redis;
  let redisB: Redis;
  const prefix = `af:test:lock:${Date.now()}:`;

  beforeAll(async () => {
    redisA = new Redis(testRedisUrl!);
    redisB = new Redis(testRedisUrl!);
    await Promise.all([redisA.ping(), redisB.ping()]);
  });

  afterAll(async () => {
    await Promise.all([redisA?.quit(), redisB?.quit()]);
  });

  registerSharedLockTests('redis', () =>
    createLock({ client: redisA, keyPrefix: prefix, onStoreError: 'closed' }),
  );

  it('coordinates locks and fencing tokens across two Lock instances on the same Redis', async () => {
    const lockA = createLock({ client: redisA, keyPrefix: prefix, onStoreError: 'closed' });
    const lockB = createLock({ client: redisB, keyPrefix: prefix, onStoreError: 'closed' });
    const key = `shared-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const hA = await lockA.acquire(key, 5_000);
    expect(hA).not.toBeNull();

    expect(await lockB.acquire(key, 5_000)).toBeNull();

    expect(await hA!.release()).toBe(true);

    const hB = await lockB.acquire(key, 5_000);
    expect(hB).not.toBeNull();
    expect(hB!.token).toBeGreaterThan(hA!.token);
    expect(await hB!.release()).toBe(true);
  });

  it('sets a 7-day expiry on the :seq key, renews it on each lock, and keeps fencing numbers rising', async () => {
    const lock = createLock({ client: redisA, keyPrefix: prefix, onStoreError: 'closed' });
    const key = `seq-ttl-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const seqKey = `${prefix}${key}:seq`;
    const sevenDaysSec = 7 * 24 * 60 * 60;

    const h1 = await lock.acquire(key, 5_000);
    expect(h1).not.toBeNull();
    const ttl1 = await redisA.ttl(seqKey);
    expect(ttl1).toBeGreaterThan(sevenDaysSec - 60);
    expect(ttl1).toBeLessThanOrEqual(sevenDaysSec);
    expect(await h1!.release()).toBe(true);

    await redisA.expire(seqKey, 100);

    const h2 = await lock.acquire(key, 5_000);
    expect(h2).not.toBeNull();
    expect(h2!.token).toBeGreaterThan(h1!.token);
    const ttl2 = await redisA.ttl(seqKey);
    expect(ttl2).toBeGreaterThan(sevenDaysSec - 60);
    expect(ttl2).toBeLessThanOrEqual(sevenDaysSec);
    expect(await h2!.release()).toBe(true);
  });
});

describe.skipIf(!testDbUrl)('Lock (postgres advisory lock integration)', () => {
  let poolA: pg.Pool;
  let poolB: pg.Pool;

  beforeAll(async () => {
    poolA = new pg.Pool({ connectionString: testDbUrl!, max: 4 });
    poolB = new pg.Pool({ connectionString: testDbUrl!, max: 4 });
    await Promise.all([poolA.query('SELECT 1'), poolB.query('SELECT 1')]);
  });

  afterAll(async () => {
    await Promise.all([poolA?.end(), poolB?.end()]);
  });

  registerSharedLockTests('postgres', () =>
    createLock({ pg: poolA, onStoreError: 'closed' }),
  );

  it('coordinates advisory locks across two pools', async () => {
    const lockA = createLock({ pg: poolA, onStoreError: 'closed' });
    const lockB = createLock({ pg: poolB, onStoreError: 'closed' });
    const key = `pg-shared-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const hA = await lockA.acquire(key, 5_000);
    expect(hA).not.toBeNull();
    expect(await lockB.acquire(key, 5_000)).toBeNull();

    expect(await hA!.release()).toBe(true);

    const hB = await lockB.acquire(key, 5_000);
    expect(hB).not.toBeNull();
    expect(await hB!.release()).toBe(true);
  });

  it('issues monotonically growing fencing tokens across two separate pools', async () => {
    const lockA = createLock({ pg: poolA, onStoreError: 'closed' });
    const lockB = createLock({ pg: poolB, onStoreError: 'closed' });
    const key = `pg-mono-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const h1 = await lockA.acquire(key, 5_000);
    expect(h1).not.toBeNull();
    expect(await h1!.release()).toBe(true);

    const h2 = await lockB.acquire(key, 5_000);
    expect(h2).not.toBeNull();
    expect(h2!.token).toBeGreaterThan(h1!.token);
    expect(await h2!.release()).toBe(true);

    const h3 = await lockA.acquire(key, 5_000);
    expect(h3).not.toBeNull();
    expect(h3!.token).toBeGreaterThan(h2!.token);
    expect(await h3!.release()).toBe(true);
  });

  it('handles pg_terminate_backend while lock is held without uncaught error, calls release(true) once, and returns false from renew/release', async () => {
    const termPool = new pg.Pool({ connectionString: testDbUrl!, max: 2 });
    let capturedClient: pg.PoolClient | undefined;
    let releaseSpy: ReturnType<typeof vi.spyOn> | undefined;
    const origConnect = termPool.connect.bind(termPool);
    vi.spyOn(termPool, 'connect').mockImplementation(async () => {
      const client = await origConnect();
      capturedClient = client;
      releaseSpy = vi.spyOn(client, 'release');
      return client;
    });

    try {
      const lock = createLock({ pg: termPool, onStoreError: 'closed', log: () => {} });
      const key = `pg-term-${Date.now()}-${Math.random().toString(36).slice(2)}`;

      const handle = await lock.acquire(key, 5_000);
      expect(handle).not.toBeNull();
      expect(capturedClient).toBeDefined();

      const backendPid = (capturedClient as unknown as { processID?: number }).processID;
      expect(typeof backendPid).toBe('number');

      await poolB.query('SELECT pg_terminate_backend($1)', [backendPid]);
      await sleep(100);

      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(releaseSpy).toHaveBeenCalledWith(true);
      expect(await handle!.renew(5_000)).toBe(false);
      expect(await handle!.release()).toBe(false);
      expect(releaseSpy).toHaveBeenCalledTimes(1);

      const lockB = createLock({ pg: poolB, onStoreError: 'closed' });
      const hB = await lockB.acquire(key, 5_000);
      expect(hB).not.toBeNull();
      expect(await hB!.release()).toBe(true);
    } finally {
      await termPool.end();
    }
  });
});

describe('Lock (redis :seq expiry unit)', () => {
  it('passes a 7-day expiry for the :seq key to the acquire Lua script', async () => {
    const evalSpy = vi.fn().mockResolvedValue(1);
    const fakeRedis = { eval: evalSpy } as unknown as Redis;

    const lock = createLock({ client: fakeRedis, keyPrefix: 'af:lock:', onStoreError: 'closed' });
    const handle = await lock.acquire('my-key', 5_000);
    expect(handle).not.toBeNull();
    expect(evalSpy).toHaveBeenCalledTimes(1);

    const [script, numKeys, lockKey, seqKey, ttlMsArg, seqTtlSecArg] = evalSpy.mock.calls[0]!;
    expect(numKeys).toBe(2);
    expect(lockKey).toBe('af:lock:my-key');
    expect(seqKey).toBe('af:lock:my-key:seq');
    expect(ttlMsArg).toBe('5000');
    expect(seqTtlSecArg).toBe(String(7 * 24 * 60 * 60));
    expect(String(script)).toContain("redis.call('EXPIRE', KEYS[2]");
  });
});

describe('Lock store error handling', () => {
  it('returns null on Redis error when onStoreError is closed', async () => {
    const log = vi.fn();
    const brokenRedis = {
      eval: vi.fn().mockRejectedValue(new Error('Connection is closed')),
    } as unknown as Redis;

    const lock = createLock({ client: brokenRedis, onStoreError: 'closed', log });
    expect(await lock.acquire('k1', 1_000)).toBeNull();
    expect(log).toHaveBeenCalledOnce();
  });

  it('returns fallback handle on Redis error when onStoreError is open', async () => {
    const log = vi.fn();
    const brokenRedis = {
      eval: vi.fn().mockRejectedValue(new Error('Connection is closed')),
    } as unknown as Redis;

    const lock = createLock({ client: brokenRedis, onStoreError: 'open', log });
    const handle = await lock.acquire('k1', 1_000);
    expect(handle).not.toBeNull();
    expect(typeof handle!.token).toBe('number');
    expect(await handle!.release()).toBe(true);
    expect(log).toHaveBeenCalledOnce();
  });

  it('returns null on Postgres error when onStoreError is closed', async () => {
    const log = vi.fn();
    const brokenPool = {
      connect: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    } as unknown as pg.Pool;

    const lock = createLock({ pg: brokenPool, onStoreError: 'closed', log });
    expect(await lock.acquire('k1', 1_000)).toBeNull();
    expect(log).toHaveBeenCalledOnce();
  });

  it('catches error events emitted between pool.connect() and lock acquisition without uncaught exception', async () => {
    const log = vi.fn();
    const emitter = new EventEmitter();
    const release = vi.fn();
    const query = vi.fn(async () => {
      expect(emitter.listenerCount('error')).toBe(1);
      emitter.emit('error', new Error('connection lost during acquire'));
      throw new Error('query failed');
    });
    const fakeClient = Object.assign(emitter, { query, release }) as unknown as pg.PoolClient;
    const pool = { connect: vi.fn(async () => fakeClient) } as unknown as pg.Pool;

    const lock = createLock({ pg: pool, onStoreError: 'closed', log });
    expect(await lock.acquire('k1', 1_000)).toBeNull();
    expect(release).toHaveBeenCalledTimes(1);
    expect(emitter.listenerCount('error')).toBe(0);
    expect(log).toHaveBeenCalled();
  });
});

describe('Lock allowWhenNoClient', () => {
  it('defaults allowWhenNoClient to false (in-memory mutual exclusion)', async () => {
    const lock = createLock();
    const first = await lock.acquire('k1', 5_000);
    expect(first).not.toBeNull();
    expect(await lock.acquire('k1', 5_000)).toBeNull();
    expect(await first!.release()).toBe(true);
  });

  it('grants a no-op LockHandle when allowWhenNoClient is true and no client or pg is configured', async () => {
    const lock = createLock({ allowWhenNoClient: true });
    const h1 = await lock.acquire('k1', 5_000);
    const h2 = await lock.acquire('k1', 5_000);

    expect(h1).not.toBeNull();
    expect(h2).not.toBeNull();
    expect(h2!.token).toBeGreaterThan(h1!.token);

    expect(await h1!.renew(5_000)).toBe(true);
    expect(await h1!.release()).toBe(true);
    expect(await h1!.renew(5_000)).toBe(false);
    expect(await h1!.release()).toBe(false);

    await expect(lock.acquire('k1', 0)).rejects.toThrow();
    await expect(h2!.renew(-1)).rejects.toThrow();
    expect(await h2!.release()).toBe(true);
  });

  it('does not bypass Redis when client is provided alongside allowWhenNoClient', async () => {
    const evalSpy = vi.fn().mockResolvedValue(null);
    const fakeRedis = { eval: evalSpy } as unknown as Redis;
    const lock = createLock({ client: fakeRedis, allowWhenNoClient: true });
    expect(await lock.acquire('k1', 5_000)).toBeNull();
    expect(evalSpy).toHaveBeenCalledOnce();
  });
});
