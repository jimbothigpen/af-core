import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Redis } from 'ioredis';

import { createRateLimiter, type AsyncRateLimiter } from '../../src/cache/index.js';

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
