import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createFailedAttemptLimiter, type CreateFailedAttemptLimiterOptions } from '../../src/auth/index.js';
import { createRateLimiter, type AsyncRateLimiter } from '../../src/cache/rateLimit.js';
import { fakeRedis } from '../cache/fakeRedis.js';

const ADDRESS = '203.0.113.5';
const req = (ip: string | null = ADDRESS) =>
  new Request('https://app.example.test/api', { headers: ip ? { 'x-forwarded-for': ip } : {} });

const make = (options: CreateFailedAttemptLimiterOptions = {}) =>
  createFailedAttemptLimiter({ trustProxy: 1, warn: () => {}, now: () => 1_000, ...options });

describe('failed attempts: one address, many callers', () => {
  it('one bad key does not block another key from the same address', async () => {
    const failed = make({ perAddressCredential: 2, perAddress: 5 });
    for (let i = 0; i < 20; i += 1) await failed.recordFailure(req(), 'bad');
    expect(await failed.isBlocked(req(), 'bad')).toBe(true);
    expect(await failed.isBlocked(req('203.0.113.6'), 'bad')).toBe(false);
    // The loop spent only its own budget, not the address budget.
    expect(await failed.isBlocked(req(), 'other')).toBe(false);
  });

  it('lets a known good key through a reached address limit until it fails', async () => {
    const failed = make({ perAddress: 2 });
    failed.recordSuccess(req(), 'good');
    await failed.recordFailure(req(), 'a');
    await failed.recordFailure(req(), 'b');
    expect(await failed.isBlocked(req(), 'new')).toBe(true);
    expect(await failed.isBlocked(req(), 'good')).toBe(false);

    await failed.recordFailure(req(), 'good');
    expect(await failed.isBlocked(req(), 'good')).toBe(true);
  });

  it('does not exempt a known good key from its own limits', async () => {
    const failed = make({ perCredential: 1, perAddress: 100 });
    await failed.recordFailure(req(), 'k');
    failed.recordSuccess(req(), 'k');
    expect(await failed.isBlocked(req(), 'k')).toBe(true);
  });

  it('uses the anonymous bucket only with countUnknownAddress', async () => {
    const off = make({ perAddress: 1 });
    await off.recordFailure(req(null), 'a');
    expect(await off.isBlocked(req(null), 'b')).toBe(false);

    const keys: string[] = [];
    const store = createRateLimiter();
    const on = make({
      perAddress: 1,
      countUnknownAddress: true,
      limiter: { check: (key, o) => (keys.push(key), store.check(key, o)) },
    });
    await on.recordFailure(req(null), 'a');
    expect(await on.isBlocked(req(null), 'b')).toBe(true);
    expect(keys).toEqual([`fa:addr:${createHash('sha256').update('anonymous').digest('hex')}`]);
  });

  it('reports retryAfter in seconds', async () => {
    let now = 1_000;
    const failed = make({ perAddressCredential: 1, now: () => now });
    expect(await failed.checkBlocked(req(), 'k')).toEqual({ blocked: false, retryAfter: 0 });
    expect(await failed.recordFailureDetailed(req(), 'k')).toEqual({ blocked: true, retryAfter: 60 });
    now = 31_000;
    expect(await failed.checkBlocked(req(), 'k')).toEqual({ blocked: true, retryAfter: 30 });
    now = 61_000;
    expect(await failed.checkBlocked(req(), 'k')).toEqual({ blocked: false, retryAfter: 0 });
  });

  it('warns once per address window, with the hash of the address only', async () => {
    let now = 1_000;
    const warn = vi.fn();
    const failed = make({ perAddress: 1, warn, now: () => now });
    await failed.recordFailure(req(), 'secret-1');
    await failed.isBlocked(req(), 'secret-2');
    await failed.recordFailure(req(), 'secret-3');
    expect(warn).toHaveBeenCalledOnce();
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain(createHash('sha256').update(ADDRESS).digest('hex').slice(0, 16));
    expect(logged).not.toContain(ADDRESS);
    expect(logged).not.toContain('secret');

    now = 62_000;
    await failed.recordFailure(req(), 'secret-4');
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe("failed attempts: probe 'local' and two instances", () => {
  it('reads only own memory and learns a peer count from recordFailure', async () => {
    const redis = fakeRedis();
    const instance = () =>
      make({ perAddress: 2, probe: 'local', limiter: createRateLimiter({ client: redis.client }) });
    const a = instance();
    const b = instance();
    await a.recordFailure(req(), 'k1');
    await a.recordFailure(req(), 'k2');

    const before = redis.state.calls;
    expect(await b.isBlocked(req(), 'k3')).toBe(false);
    expect(redis.state.calls).toBe(before);

    expect(await b.recordFailure(req(), 'k3')).toBe(true);
    expect(await b.isBlocked(req(), 'k4')).toBe(true);
  });

  it('asks the store by default', async () => {
    const redis = fakeRedis();
    const instance = () => make({ perAddress: 1, limiter: createRateLimiter({ client: redis.client }) });
    await instance().recordFailure(req(), 'k1');
    expect(await instance().checkBlocked(req(), 'k2')).toEqual({ blocked: true, retryAfter: 60 });
  });
});

describe("failed attempts: onStoreError: 'local'", () => {
  const broken: AsyncRateLimiter = {
    async check() {
      throw new Error('redis down');
    },
    async peek() {
      throw new Error('redis down');
    },
  };

  it('counts per process with any store that throws', async () => {
    const failed = make({ perAddress: 2, onStoreError: 'local', limiter: broken });
    expect(await failed.recordFailure(req(), 'a')).toBe(false);
    expect(await failed.isBlocked(req(), 'b')).toBe(false);
    expect(await failed.recordFailure(req(), 'b')).toBe(true);
    expect(await failed.isBlocked(req(), 'c')).toBe(true);
  });

  it('keeps counting while Redis is away and shares again when it is back', async () => {
    const redis = fakeRedis();
    const instance = () =>
      make({
        perAddress: 2,
        onStoreError: 'local',
        limiter: createRateLimiter({ client: redis.client, log: () => {} }),
      });
    const a = instance();
    const b = instance();

    redis.state.down = true;
    await a.recordFailure(req(), 'a');
    expect(await a.isBlocked(req(), 'x')).toBe(false);
    await a.recordFailure(req(), 'b');
    expect(await a.isBlocked(req(), 'x')).toBe(true);
    expect(await b.isBlocked(req(), 'x')).toBe(false);

    redis.state.down = false;
    const other = '203.0.113.9';
    await a.recordFailure(req(other), 'a');
    await b.recordFailure(req(other), 'b');
    expect(await a.isBlocked(req(other), 'x')).toBe(true);
  });
});

describe("failed attempts: onStoreError 'closed' with perAddressCredential", () => {
  it('still blocks the whole address while the store refuses everything', async () => {
    const redis = fakeRedis();
    redis.state.down = true;
    const failed = make({
      perAddressCredential: 2,
      perAddress: 5,
      limiter: createRateLimiter({ client: redis.client, log: () => {} }),
      probe: 'local',
    });
    await failed.recordFailure(req(), 'a');
    expect(await failed.isBlocked(req(), 'b')).toBe(true);
  });
});

describe('failed attempts: limit of entries', () => {
  it('holds 10,000 entries per kind and many credentials keep the address entry', async () => {
    const failed = make({ perCredential: 1, perAddress: 2, probe: 'local' });
    for (let i = 0; i <= 10_000; i += 1) await failed.recordFailure(req(), `key-${i}`);
    const elsewhere = req('198.51.100.1');
    expect(await failed.isBlocked(elsewhere, 'key-0')).toBe(false);
    expect(await failed.isBlocked(elsewhere, 'key-10000')).toBe(true);
    expect(await failed.isBlocked(req(), 'unseen')).toBe(true);
  });

  it('remembers at most 10,000 signed-in credentials', async () => {
    const failed = make({ perAddress: 1 });
    for (let i = 0; i <= 10_000; i += 1) failed.recordSuccess(req(), `key-${i}`);
    await failed.recordFailure(req(), 'bad');
    expect(await failed.isBlocked(req(), 'key-0')).toBe(true);
    expect(await failed.isBlocked(req(), 'key-10000')).toBe(false);
  });
});

describe.skipIf(!process.env.TEST_REDIS_URL)('failed attempts on a real Redis', () => {
  it("shares between instances and survives an outage with onStoreError 'local'", async () => {
    const { Redis } = await import('ioredis');
    const url = process.env.TEST_REDIS_URL!;
    const keyPrefix = `af:fa-local:${Date.now()}:`;
    const r1 = new Redis(url);
    const r2 = new Redis(url, { maxRetriesPerRequest: 1 });
    try {
      const instance = (client: InstanceType<typeof Redis>) =>
        make({
          perAddress: 2,
          onStoreError: 'local',
          now: Date.now,
          limiter: createRateLimiter({ client, keyPrefix, onStoreError: 'local', log: () => {} }),
        });
      const a = instance(r1);
      const b = instance(r2);
      await a.recordFailure(req(), 'a');
      await b.recordFailure(req(), 'b');
      expect(await a.isBlocked(req(), 'x')).toBe(true);

      r2.disconnect();
      const other = '203.0.113.9';
      await b.recordFailure(req(other), 'a');
      await b.recordFailure(req(other), 'b');
      expect(await b.isBlocked(req(other), 'x')).toBe(true);
      expect(await a.isBlocked(req(other), 'x')).toBe(false);

      await r2.connect();
      const third = '203.0.113.10';
      await a.recordFailure(req(third), 'a');
      await b.recordFailure(req(third), 'b');
      expect(await a.isBlocked(req(third), 'x')).toBe(true);
    } finally {
      r1.disconnect();
      r2.disconnect();
    }
  });
});
