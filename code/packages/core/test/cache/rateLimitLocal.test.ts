import { describe, expect, it, vi } from 'vitest';
import { createRateLimiter } from '../../src/cache/index.js';
import { fakeRedis } from './fakeRedis.js';

const options = { limit: 2, windowMs: 60_000, now: 1_000 };

describe("createRateLimiter onStoreError: 'local'", () => {
  it('counts per process while Redis fails and returns to Redis when it answers', async () => {
    const redis = fakeRedis();
    const log = vi.fn();
    const limiter = createRateLimiter({ client: redis.client, onStoreError: 'local', log });

    redis.state.down = true;
    expect((await limiter.check('k', options)).allowed).toBe(true);
    expect((await limiter.check('k', options)).allowed).toBe(true);
    const refused = await limiter.check('k', options);
    expect(refused.allowed).toBe(false);
    expect(refused.info?.retryAfter).toBe(60);
    expect((await limiter.peek!('k', options)).allowed).toBe(false);
    expect((await limiter.check('other', options)).allowed).toBe(true);
    expect(log).toHaveBeenCalledOnce();

    redis.state.down = false;
    expect((await limiter.check('k', options)).allowed).toBe(true);
    expect([...redis.counts.values()]).toEqual([1]);
  });

  it('already holds the traffic seen before an outage', async () => {
    const redis = fakeRedis();
    const limiter = createRateLimiter({ client: redis.client, onStoreError: 'local', log: vi.fn() });
    await limiter.check('k', options);
    await limiter.check('k', options);
    redis.state.down = true;
    expect((await limiter.check('k', options)).allowed).toBe(false);
  });

  it('shares one budget between two instances while Redis answers', async () => {
    const redis = fakeRedis();
    const a = createRateLimiter({ client: redis.client, onStoreError: 'local' });
    const b = createRateLimiter({ client: redis.client, onStoreError: 'local' });
    await a.check('k', options);
    await b.check('k', options);
    expect((await a.check('k', options)).allowed).toBe(false);
  });

  it('works as a per-call option and without a client', async () => {
    const redis = fakeRedis();
    redis.state.down = true;
    const closed = createRateLimiter({ client: redis.client, log: vi.fn() });
    expect((await closed.check('k', { ...options, onStoreError: 'local' })).allowed).toBe(true);
    expect((await closed.check('k', options)).allowed).toBe(false);

    const memory = createRateLimiter({ client: null, onStoreError: 'local' });
    await memory.check('k', options);
    await memory.check('k', options);
    expect((await memory.check('k', options)).allowed).toBe(false);
  });
});
