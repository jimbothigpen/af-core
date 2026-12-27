import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createFailedAttemptLimiter } from '../../src/auth/index.js';
import { createRateLimiter, type AsyncRateLimiter } from '../../src/cache/rateLimit.js';

function req(ip: string): Request {
  return new Request('https://app.example.test/api/data', {
    method: 'POST',
    headers: { 'x-forwarded-for': ip },
  });
}

describe('createFailedAttemptLimiter', () => {
  it('limits failed keys per credential across many addresses', async () => {
    const limiter = createRateLimiter();
    const failed = createFailedAttemptLimiter({
      limiter,
      perCredential: 2,
      perAddress: 100,
      windowMs: 60_000,
      trustProxy: 1,
    });

    const badKey = 'sk-wrong-secret-key-1';
    expect(await failed.isBlocked(req('203.0.113.1'), badKey)).toBe(false);
    await failed.recordFailure(req('203.0.113.1'), badKey);
    expect(await failed.isBlocked(req('203.0.113.2'), badKey)).toBe(false);
    await failed.recordFailure(req('203.0.113.2'), badKey);

    expect(await failed.isBlocked(req('203.0.113.3'), badKey)).toBe(true);
    // A different key from a fresh address is not blocked.
    expect(await failed.isBlocked(req('203.0.113.3'), 'sk-other-key')).toBe(false);
  });

  it('limits failed keys per address across many credentials', async () => {
    const limiter = createRateLimiter();
    const failed = createFailedAttemptLimiter({
      limiter,
      perCredential: 100,
      perAddress: 2,
      windowMs: 60_000,
      trustProxy: 1,
    });

    await failed.recordFailure(req('198.51.100.9'), 'sk-bad-1');
    expect(await failed.isBlocked(req('198.51.100.9'), 'sk-bad-2')).toBe(false);
    await failed.recordFailure(req('198.51.100.9'), 'sk-bad-2');

    expect(await failed.isBlocked(req('198.51.100.9'), 'sk-bad-3')).toBe(true);
    expect(await failed.isBlocked(req('198.51.100.10'), 'sk-bad-3')).toBe(false);
  });

  it('never counts or blocks good keys when only isBlocked is called', async () => {
    const limiter = createRateLimiter();
    const checkSpy = vi.spyOn(limiter, 'check');
    const failed = createFailedAttemptLimiter({
      limiter,
      perCredential: 2,
      perAddress: 2,
      windowMs: 60_000,
      trustProxy: 1,
    });

    const goodKey = 'sk-valid-good-key';
    for (let i = 0; i < 10; i += 1) {
      expect(await failed.isBlocked(req('203.0.113.50'), goodKey)).toBe(false);
    }
    expect(checkSpy).not.toHaveBeenCalled();
  });

  it('disables a limit when set to 0', async () => {
    const limiter = createRateLimiter();
    const checkSpy = vi.spyOn(limiter, 'check');
    const failed = createFailedAttemptLimiter({
      limiter,
      perCredential: 0,
      perAddress: 0,
      windowMs: 60_000,
      trustProxy: 1,
    });

    for (let i = 0; i < 5; i += 1) {
      await failed.recordFailure(req('203.0.113.70'), 'sk-any-key');
      expect(await failed.isBlocked(req('203.0.113.70'), 'sk-any-key')).toBe(false);
    }
    expect(checkSpy).not.toHaveBeenCalled();

    // perCredential: 0 with perAddress > 0 only limits by address.
    const addrOnly = createFailedAttemptLimiter({
      limiter: createRateLimiter(),
      perCredential: 0,
      perAddress: 2,
      windowMs: 60_000,
      trustProxy: 1,
    });
    await addrOnly.recordFailure(req('203.0.113.71'), 'sk-same');
    await addrOnly.recordFailure(req('203.0.113.72'), 'sk-same');
    expect(await addrOnly.isBlocked(req('203.0.113.73'), 'sk-same')).toBe(false);
  });

  it('never passes the plain credential to the store, only its SHA-256 hex digest', async () => {
    const seenKeys: string[] = [];
    const store: AsyncRateLimiter = {
      async check(key) {
        seenKeys.push(key);
        return { allowed: true, info: { limit: 5, remaining: 4, resetAt: Date.now() + 60_000, retryAfter: 60 } };
      },
    };
    const failed = createFailedAttemptLimiter({
      limiter: store,
      perCredential: 5,
      perAddress: 5,
      windowMs: 60_000,
      trustProxy: 1,
    });

    const plainKey = 'af_live_super_secret_plaintext_key_12345'; // af-verify-scrub-ignore
    const expectedHash = createHash('sha256').update(plainKey, 'utf8').digest('hex');

    await failed.recordFailure(req('203.0.113.80'), plainKey);

    expect(seenKeys.length).toBe(2);
    for (const k of seenKeys) {
      expect(k).not.toContain(plainKey);
    }
    expect(seenKeys.some((k) => k.includes(expectedHash))).toBe(true);
  });

  it('respects onStoreError closed (default) and open when the store fails', async () => {
    const failingStore: AsyncRateLimiter = {
      async check() {
        throw new Error('redis down');
      },
    };

    const closedLimiter = createFailedAttemptLimiter({
      limiter: failingStore,
      perCredential: 5,
      perAddress: 5,
      windowMs: 60_000,
      onStoreError: 'closed',
      trustProxy: 1,
    });
    await closedLimiter.recordFailure(req('203.0.113.90'), 'sk-test');
    expect(await closedLimiter.isBlocked(req('203.0.113.90'), 'sk-test')).toBe(true);

    const openLimiter = createFailedAttemptLimiter({
      limiter: failingStore,
      perCredential: 5,
      perAddress: 5,
      windowMs: 60_000,
      onStoreError: 'open',
      trustProxy: 1,
    });
    await openLimiter.recordFailure(req('203.0.113.90'), 'sk-test');
    expect(await openLimiter.isBlocked(req('203.0.113.90'), 'sk-test')).toBe(false);
  });

  it.skipIf(!process.env.TEST_REDIS_URL)(
    'shares blocks across processes/restarts on Redis and isBlocked never increments counters',
    async () => {
      const { Redis } = await import('ioredis');
      const { createRateLimiter } = await import('../../src/cache/rateLimit.js');
      const url = process.env.TEST_REDIS_URL!;
      const prefix = `af:fa-test:${Date.now()}:`;
      const r1 = new Redis(url);
      const r2 = new Redis(url);
      try {
        const l1 = createRateLimiter({ client: r1, keyPrefix: prefix });
        const l2 = createRateLimiter({ client: r2, keyPrefix: prefix });
        const fa1 = createFailedAttemptLimiter({ limiter: l1, perAddress: 3, windowMs: 60_000, trustProxy: 1 });
        const fa2 = createFailedAttemptLimiter({ limiter: l2, perAddress: 3, windowMs: 60_000, trustProxy: 1 });

        await fa1.recordFailure(req('203.0.113.77'), 'k1');
        await fa1.recordFailure(req('203.0.113.77'), 'k2');
        expect(await fa2.isBlocked(req('203.0.113.77'), 'k3')).toBe(false);

        // 100 isBlocked calls must not consume the 3rd attempt
        for (let i = 0; i < 100; i += 1) {
          expect(await fa2.isBlocked(req('203.0.113.77'), 'k3')).toBe(false);
        }

        await fa1.recordFailure(req('203.0.113.77'), 'k3');
        expect(await fa2.isBlocked(req('203.0.113.77'), 'k4')).toBe(true);

        // Simulated restart with fresh limiter instance
        const lRestart = createRateLimiter({ client: r2, keyPrefix: prefix });
        const faRestart = createFailedAttemptLimiter({
          limiter: lRestart,
          perAddress: 3,
          windowMs: 60_000,
          trustProxy: 1,
        });
        expect(await faRestart.isBlocked(req('203.0.113.77'), 'k4')).toBe(true);

        // 10 sequential instances with perAddress: 3 let exactly 3 tries through
        let allowedCount = 0;
        for (let i = 0; i < 10; i += 1) {
          const inst = createFailedAttemptLimiter({
            limiter: createRateLimiter({ client: r1, keyPrefix: prefix }),
            perAddress: 3,
            windowMs: 60_000,
            trustProxy: 1,
          });
          if (!(await inst.isBlocked(req('203.0.113.88'), 'cred'))) {
            allowedCount += 1;
            await inst.recordFailure(req('203.0.113.88'), 'cred');
          }
        }
        expect(allowedCount).toBe(3);
      } finally {
        await r1.quit();
        await r2.quit();
      }
    },
  );
});
