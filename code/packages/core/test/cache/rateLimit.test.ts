import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Redis } from 'ioredis';

import {
  checkRateLimit,
  createRateLimiter,
  mapRateLimitDecision,
  type AsyncRateLimiter,
  type CheckRateLimitOptions,
} from '../../src/cache/index.js';

const testRedisUrl = process.env.TEST_REDIS_URL?.trim() || undefined;
if (!testRedisUrl) {
  console.info('[redis] Skipping Redis rateLimit tests: TEST_REDIS_URL is not set.');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function registerSharedRateLimiterTests(
  label: string,
  createLimiter: () => AsyncRateLimiter,
) {
  describe(`AsyncRateLimiter (${label})`, () => {
    it('allows requests up to limit and denies once exceeded', async () => {
      const limiter = createLimiter();
      const key = `limit-${Date.now()}-${Math.random().toString(36).slice(2)}`;

      const first = await limiter.check(key, { limit: 2, windowMs: 5_000 });
      expect(first.allowed).toBe(true);
      expect(first.info?.limit).toBe(2);
      expect(first.info?.remaining).toBe(1);
      expect(first.info?.retryAfter).toBeGreaterThanOrEqual(1);

      const second = await limiter.check(key, { limit: 2, windowMs: 5_000 });
      expect(second.allowed).toBe(true);
      expect(second.info?.remaining).toBe(0);

      const third = await limiter.check(key, { limit: 2, windowMs: 5_000 });
      expect(third.allowed).toBe(false);
      expect(third.info?.limit).toBe(2);
      expect(third.info?.remaining).toBe(0);
      expect(third.info?.retryAfter).toBeGreaterThanOrEqual(1);
    });

    it('resets the window after windowMs elapses', async () => {
      const limiter = createLimiter();
      const key = `reset-${Date.now()}-${Math.random().toString(36).slice(2)}`;

      expect((await limiter.check(key, { limit: 1, windowMs: 80 })).allowed).toBe(true);
      expect((await limiter.check(key, { limit: 1, windowMs: 80 })).allowed).toBe(false);

      await sleep(120);

      const afterReset = await limiter.check(key, { limit: 1, windowMs: 80 });
      expect(afterReset.allowed).toBe(true);
      expect(afterReset.info?.remaining).toBe(0);
    });

    it('isolates counts across distinct keys (tenant separation)', async () => {
      const limiter = createLimiter();
      const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

      expect((await limiter.check(`tenant-a:${suffix}`, { limit: 1, windowMs: 5_000 })).allowed).toBe(true);
      expect((await limiter.check(`tenant-a:${suffix}`, { limit: 1, windowMs: 5_000 })).allowed).toBe(false);

      const tenantB = await limiter.check(`tenant-b:${suffix}`, { limit: 1, windowMs: 5_000 });
      expect(tenantB.allowed).toBe(true);
    });

    it('does not enforce a limit when limit <= 0 or non-finite', async () => {
      const limiter = createLimiter();
      const key = `nolimit-${Date.now()}-${Math.random().toString(36).slice(2)}`;

      expect((await limiter.check(key, { limit: 0, windowMs: 5_000 })).allowed).toBe(true);
      expect((await limiter.check(key, { limit: -1, windowMs: 5_000 })).allowed).toBe(true);
      expect((await limiter.check(key, { limit: Number.NaN, windowMs: 5_000 })).allowed).toBe(true);
    });
  });
}

registerSharedRateLimiterTests('memory', () =>
  createRateLimiter({ onStoreError: 'closed' }),
);

describe.skipIf(!testRedisUrl)('AsyncRateLimiter (redis integration)', () => {
  let redisA: Redis;
  let redisB: Redis;
  const prefix = `af:test:rl:${Date.now()}:`;

  beforeAll(async () => {
    redisA = new Redis(testRedisUrl!);
    redisB = new Redis(testRedisUrl!);
    await Promise.all([redisA.ping(), redisB.ping()]);
  });

  afterAll(async () => {
    await Promise.all([redisA?.quit(), redisB?.quit()]);
  });

  registerSharedRateLimiterTests('redis', () =>
    createRateLimiter({ client: redisA, keyPrefix: prefix, onStoreError: 'closed' }),
  );

  it('shares the count across two limiters on the same Redis', async () => {
    const limiterA = createRateLimiter({ client: redisA, keyPrefix: prefix, onStoreError: 'closed' });
    const limiterB = createRateLimiter({ client: redisB, keyPrefix: prefix, onStoreError: 'closed' });
    const key = `shared-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const r1 = await limiterA.check(key, { limit: 2, windowMs: 5_000 });
    expect(r1.allowed).toBe(true);
    expect(r1.info?.remaining).toBe(1);

    const r2 = await limiterB.check(key, { limit: 2, windowMs: 5_000 });
    expect(r2.allowed).toBe(true);
    expect(r2.info?.remaining).toBe(0);

    const r3 = await limiterA.check(key, { limit: 2, windowMs: 5_000 });
    expect(r3.allowed).toBe(false);
    expect(r3.info?.remaining).toBe(0);
  });
});

describe('AsyncRateLimiter store error handling', () => {
  it.each([undefined, 'open', 'closed'] as const)(
    'overrides the %s factory policy per call without changing its default',
    async (onStoreError) => {
      const client = { eval: vi.fn().mockRejectedValue(new Error('Connection is closed')) } as unknown as Redis;
      const limiter = createRateLimiter({ client, onStoreError, log: vi.fn() });
      const options = { limit: 5, windowMs: 1500, now: 1000 };

      expect(await limiter.check('k1', { ...options, onStoreError: 'open' })).toEqual({ allowed: true });
      expect(await limiter.check('k1', { ...options, onStoreError: 'closed' })).toEqual({
        allowed: false,
        info: { limit: 5, remaining: 0, resetAt: 2500, retryAfter: 2 },
      });
      expect((await limiter.check('k1', options)).allowed).toBe(onStoreError === 'open');
    },
  );

  it('allows on store error when onStoreError is open', async () => {
    const log = vi.fn();
    const brokenRedis = {
      eval: vi.fn().mockRejectedValue(new Error('Connection is closed')),
    } as unknown as Redis;

    const limiter = createRateLimiter({ client: brokenRedis, onStoreError: 'open', log });
    const res = await limiter.check('k1', { limit: 5, windowMs: 1_000 });
    expect(res.allowed).toBe(true);
    expect(log).toHaveBeenCalledOnce();
  });

  it('denies on store error when onStoreError is closed', async () => {
    const log = vi.fn();
    const brokenRedis = {
      eval: vi.fn().mockRejectedValue(new Error('Connection is closed')),
    } as unknown as Redis;

    const limiter = createRateLimiter({ client: brokenRedis, onStoreError: 'closed', log });
    const res = await limiter.check('k1', { limit: 5, windowMs: 1_000 });
    expect(res.allowed).toBe(false);
    expect(res.info?.remaining).toBe(0);
    expect(log).toHaveBeenCalledOnce();
  });
});

describe.each(['memory', 'redis local fallback'] as const)('onCapacity deny (%s)', (mode) => {
  function createLimiter() {
    const client = mode === 'memory' ? undefined : {
      eval: vi.fn().mockRejectedValue(new Error('Connection is closed')),
    } as unknown as Redis;
    return createRateLimiter({ client, maxKeys: 2, onCapacity: 'deny', onStoreError: 'local', log: vi.fn() });
  }

  async function fill(limiter: AsyncRateLimiter) {
    await limiter.check('long', { limit: 2, windowMs: 10_000, now: 1_000 });
    await limiter.check('short', { limit: 1, windowMs: 2_000, now: 2_000 });
  }

  it.each(['check', 'peek'] as const)('%s denies new keys until the earliest live expiry', async (method) => {
    const limiter = createLimiter();
    await fill(limiter);
    expect(await limiter[method]!('new', { limit: 7, windowMs: 20_000, now: 2_500 })).toEqual({
      allowed: false,
      info: { limit: 7, remaining: 0, resetAt: 4_000, retryAfter: 2 },
    });
    expect((await limiter.check('long', { limit: 2, windowMs: 10_000, now: 2_500 })).info?.remaining).toBe(0);
    expect((await limiter.check('long', { limit: 2, windowMs: 10_000, now: 2_500 })).allowed).toBe(false);
    expect((await limiter.check('short', { limit: 1, windowMs: 2_000, now: 2_500 })).allowed).toBe(false);
  });

  it.each(['check', 'peek'] as const)('%s sweeps expired windows at capacity', async (method) => {
    const limiter = createLimiter();
    await fill(limiter);
    expect((await limiter[method]!('new', { limit: 1, windowMs: 5_000, now: 4_000 })).allowed).toBe(true);
    expect((await limiter.check('new', { limit: 1, windowMs: 5_000, now: 4_000 })).allowed).toBe(method === 'peek');
    expect((await limiter.check('long', { limit: 2, windowMs: 10_000, now: 4_000 })).info?.remaining).toBe(0);
    expect((await limiter.check('long', { limit: 2, windowMs: 10_000, now: 4_000 })).allowed).toBe(false);
  });

  it('still allows disabled limits at capacity', async () => {
    const limiter = createLimiter();
    await fill(limiter);
    for (const limit of [0, -1]) {
      expect(await limiter.check('new', { limit, windowMs: 5_000, now: 2_500 })).toEqual({ allowed: true });
      expect(await limiter.peek!('new', { limit, windowMs: 5_000, now: 2_500 })).toEqual({ allowed: true });
    }
  });
});

describe('onCapacity eviction compatibility', () => {
  it.each([undefined, 'evict'] as const)('evicts live keys with policy %s', async (onCapacity) => {
    const limiter = createRateLimiter({ maxKeys: 1, onCapacity });
    const options = { limit: 1, windowMs: 10_000, now: 1_000 };
    expect((await limiter.check('first', options)).allowed).toBe(true);
    expect((await limiter.check('second', options)).allowed).toBe(true);
    expect((await limiter.check('first', options)).allowed).toBe(true);
  });
});

describe('checkRateLimit', () => {
  it('checks the key once and maps an allowed decision', async () => {
    const check = vi.fn().mockResolvedValue({
      allowed: true,
      info: { limit: 5, remaining: 4, resetAt: 3_000, retryAfter: 2 },
    });
    const options: CheckRateLimitOptions = {
      limit: 5, windowMs: 2_000, now: 1_000, onStoreError: 'closed', hasStore: true,
    };

    expect(await checkRateLimit({ check }, 'tenant:user', options)).toEqual({
      allowed: true, remaining: 4, resetAtMs: 3_000, degraded: false,
    });
    expect(check).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledWith('tenant:user', options);
  });

  it('maps a denied decision after the memory limit is reached', async () => {
    const limiter = createRateLimiter();
    const options = { limit: 1, windowMs: 2_000, now: 1_000 };
    await limiter.check('k1', options);

    expect(await checkRateLimit(limiter, 'k1', options)).toEqual({
      allowed: false, remaining: 0, resetAtMs: 3_000, degraded: false,
    });
  });

  it('marks an open store failover as degraded with hasStore true', async () => {
    const client = {
      eval: vi.fn().mockRejectedValue(new Error('Connection is closed')),
    } as unknown as Redis;
    const limiter = createRateLimiter({ client, log: vi.fn() });

    expect(await checkRateLimit(limiter, 'k1', {
      limit: 5, windowMs: 2_000, now: 1_000, onStoreError: 'open', hasStore: true,
    })).toEqual({
      allowed: true, remaining: 5, resetAtMs: 3_000, degraded: true,
    });
  });

  it('uses the now override for the memory window and fallback reset time', async () => {
    const options = { limit: 2, windowMs: 500, now: 10_000 };
    const limiter = createRateLimiter({ now: () => 99_000 });

    expect(await checkRateLimit(limiter, 'k1', options)).toEqual({
      allowed: true, remaining: 1, resetAtMs: 10_500, degraded: false,
    });
    expect(await checkRateLimit({ check: async () => ({ allowed: true }) }, 'k1', options)).toEqual({
      allowed: true, remaining: 2, resetAtMs: 10_500, degraded: false,
    });
  });
});

describe('mapRateLimitDecision', () => {
  it('maps decisions with info as non-degraded', () => {
    expect(
      mapRateLimitDecision(
        { allowed: true, info: { limit: 10, remaining: 9, resetAt: 5_000, retryAfter: 5 } },
        { limit: 10, windowMs: 5_000, now: 1_000, hasStore: true },
      ),
    ).toEqual({
      allowed: true,
      remaining: 9,
      resetAtMs: 5_000,
      degraded: false,
    });
  });

  it('marks open failovers as degraded when a store is configured and limit > 0', async () => {
    const brokenRedis = {
      eval: vi.fn().mockRejectedValue(new Error('Connection is closed')),
    } as unknown as Redis;
    const limiter = createRateLimiter({ client: brokenRedis, onStoreError: 'open', log: vi.fn() });
    const decision = await limiter.check('k1', { limit: 5, windowMs: 2_000, now: 1_000 });

    expect(
      mapRateLimitDecision(decision, { limit: 5, windowMs: 2_000, now: 1_000, hasStore: true }),
    ).toEqual({
      allowed: true,
      remaining: 5,
      resetAtMs: 3_000,
      degraded: true,
    });

    expect(
      mapRateLimitDecision(decision, { limit: 5, windowMs: 2_000, now: 1_000, hasStore: false }),
    ).toEqual({
      allowed: true,
      remaining: 5,
      resetAtMs: 3_000,
      degraded: false,
    });

    expect(
      mapRateLimitDecision({ allowed: true }, { limit: 0, windowMs: 2_000, now: 1_000, hasStore: true }),
    ).toEqual({
      allowed: true,
      remaining: 0,
      resetAtMs: 3_000,
      degraded: false,
    });
  });

  it('preserves explicit degraded flag on decision', () => {
    expect(
      mapRateLimitDecision(
        { allowed: true, degraded: true },
        { limit: 5, windowMs: 2_000, now: 1_000, hasStore: false },
      ),
    ).toEqual({
      allowed: true,
      remaining: 5,
      resetAtMs: 3_000,
      degraded: true,
    });
  });
});
