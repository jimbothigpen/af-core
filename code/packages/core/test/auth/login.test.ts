import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as authIndex from '../../src/auth/index.js';
import * as loginModule from '../../src/auth/login.js';
import {
  DEFAULT_LOCAL_LOGIN_GLOBAL_RPM,
  DEFAULT_LOCAL_LOGIN_RPM,
  MAX_BUCKET_USERNAME_CHARS,
  assertTrustProxy,
  clientIp,
  clientIpHash,
  createLocalLoginThrottler,
  getLoginCapabilities,
  isLocalLoginEnabled,
  localLoginThrottleHeaders,
  localLoginThrottleResponse,
  resolveClientAddress,
  resetLocalLoginThrottle,
  throttleLocalLogin,
  throttleLocalLoginAsync,
} from '../../src/auth/login.js';
import { RateLimiter } from '../../src/auth/apiKeys.js';
import { createRateLimiter } from '../../src/cache/rateLimit.js';

describe('throttleLocalLoginAsync', () => {
it('preserves the per-user decision when the trusted-address ceiling allows', async () => {
const limiter = createRateLimiter();
const options = { env: {}, limiter, rpm: 2, globalRpm: 10, socketAddress: '203.0.113.5', username: 'alice', now: 1000 };
const result = await throttleLocalLoginAsync(request(), options);
expect(result).toMatchObject({ allowed: true, limit: 2, globalLimit: 10, decision: { info: { limit: 2, remaining: 1 } } });
expect(result).toEqual(throttleLocalLogin(request(), { ...options, limiter: new RateLimiter() }));
});

  it('shares one budget across callers and isolates users without a trusted address', async () => {
    const limiter = createRateLimiter();
    const first = { env: {}, limiter, rpm: 1, now: 1000 };
    const second = { ...first };
    expect((await throttleLocalLoginAsync(request(), { ...first, username: 'alice' })).allowed).toBe(true);
    expect((await throttleLocalLoginAsync(request(), { ...second, username: 'alice' })).allowed).toBe(false);
    expect((await throttleLocalLoginAsync(request(), { ...second, username: 'bob' })).allowed).toBe(true);
  });

  it.each([undefined, 'open', 'closed'] as const)(
    'uses the caller login policy when the failing Redis factory policy is %s',
    async (factoryPolicy) => {
      const evalRedis = vi.fn().mockRejectedValue(new Error('Redis unavailable'));
      const limiter = createRateLimiter({
        client: { eval: evalRedis } as unknown as Redis,
        onStoreError: factoryPolicy,
        log: vi.fn(),
      });
      const options = { env: {}, limiter, username: 'alice', rpm: 1, windowMs: 1500, now: 1000 };

      const denied = await throttleLocalLoginAsync(request(), options);
      expect(denied.allowed).toBe(false);
      expect(denied.retryAfter).toBeGreaterThanOrEqual(1);
      expect(localLoginThrottleResponse(denied)?.status).toBe(429);
      expect((await throttleLocalLoginAsync(request(), { ...options, onStoreError: 'open' })).allowed).toBe(true);
      expect((await throttleLocalLoginAsync(request(), { ...options, onStoreError: 'closed' })).allowed).toBe(false);
      expect(evalRedis).toHaveBeenCalledTimes(3);
    },
  );

  it('fails closed by default and allows an explicit open policy on store failure', async () => {
    const limiter = { check: async () => { throw new Error('store unavailable'); } };
    const options = { env: {}, limiter, username: 'alice', rpm: 1 };
    expect((await throttleLocalLoginAsync(request(), options)).allowed).toBe(false);
    expect((await throttleLocalLoginAsync(request(), { ...options, onStoreError: 'open' })).allowed).toBe(true);
  });

  it('limits many addresses targeting one username when accountRpm is set', async () => {
    const limiter = createRateLimiter();
    const base = { env: {}, limiter, rpm: 10, globalRpm: 100, accountRpm: 3, username: 'alice', now: 1000 };
    expect((await throttleLocalLoginAsync(request(), { ...base, socketAddress: '203.0.113.1' })).allowed).toBe(true);
    expect((await throttleLocalLoginAsync(request(), { ...base, socketAddress: '203.0.113.2' })).allowed).toBe(true);
    expect((await throttleLocalLoginAsync(request(), { ...base, socketAddress: '203.0.113.3' })).allowed).toBe(true);

    const fourth = await throttleLocalLoginAsync(request(), { ...base, socketAddress: '203.0.113.4' });
    expect(fourth.allowed).toBe(false);
    expect(fourth.retryAfter).toBeGreaterThanOrEqual(1);

    // Another username from the same address is not affected.
    const bob = await throttleLocalLoginAsync(request(), {
      ...base,
      username: 'bob',
      socketAddress: '203.0.113.4',
    });
    expect(bob.allowed).toBe(true);
  });

  it('leaves behaviour unchanged when accountRpm is unset or 0', async () => {
    const limiter = createRateLimiter();
    for (let i = 0; i < 5; i += 1) {
      const res = await throttleLocalLoginAsync(request(), {
        env: {},
        limiter,
        rpm: 2,
        globalRpm: 10,
        socketAddress: `203.0.113.${i + 1}`,
        username: 'alice',
        now: 1000,
      });
      expect(res.allowed).toBe(true);
    }

    const zeroLimiter = createRateLimiter();
    for (let i = 0; i < 5; i += 1) {
      const res = await throttleLocalLoginAsync(request(), {
        env: {},
        limiter: zeroLimiter,
        rpm: 2,
        globalRpm: 10,
        accountRpm: 0,
        socketAddress: `203.0.113.${i + 1}`,
        username: 'alice',
        now: 1000,
      });
      expect(res.allowed).toBe(true);
    }
  });
});

function request(headers: Record<string, string> = {}, url = 'https://app.example.test/api/auth/local'): Request {
  return new Request(url, { method: 'POST', headers });
}

afterEach(() => resetLocalLoginThrottle());

describe('isLocalLoginEnabled', () => {
  it('defaults to true and honours explicit true/false', () => {
    expect(isLocalLoginEnabled({})).toBe(true);
    expect(isLocalLoginEnabled({ LOCAL_LOGIN_ENABLED: 'false' })).toBe(false);
    expect(isLocalLoginEnabled({ LOCAL_LOGIN_ENABLED: 'true' })).toBe(true);
    expect(isLocalLoginEnabled({ LOCAL_LOGIN_ENABLED: 'FALSE' })).toBe(false);
    expect(() => isLocalLoginEnabled({ LOCAL_LOGIN_ENABLED: 'bogus' })).toThrow(/LOCAL_LOGIN_ENABLED/);
  });

  it('keeps local login default-on while making a hardened profile a pure config change', () => {
    const hardened = { LOCAL_LOGIN_ENABLED: 'false' };
    expect(getLoginCapabilities(true, hardened)).toEqual({ oidcEnabled: true, localEnabled: false });
    expect(getLoginCapabilities(true, {})).toEqual({ oidcEnabled: true, localEnabled: true });
  });
});

describe('login environment validation', () => {
  it.each(['0', 'no', 'off'])('disables login with %s', (value) => {
    expect(isLocalLoginEnabled({ LOCAL_LOGIN_ENABLED: value })).toBe(false);
  });

  it('rejects disabled instead of leaving login enabled', () => {
    expect(() => isLocalLoginEnabled({ LOCAL_LOGIN_ENABLED: 'disabled' })).toThrow(/LOCAL_LOGIN_ENABLED/);
  });

  it.each(['LOCAL_LOGIN_RPM', 'LOCAL_LOGIN_WINDOW_MS', 'LOCAL_LOGIN_GLOBAL_RPM'])(
    'rejects malformed %s in both throttlers',
    async (name) => {
      const options = { env: { [name]: '30s' }, username: 'alice' };
      expect(() => throttleLocalLogin(request(), options)).toThrow(new RegExp(`${name}.*whole number`));
      await expect(throttleLocalLoginAsync(request(), options)).rejects.toThrow(new RegExp(`${name}.*whole number`));
    },
  );

  it.each(['0', '-1'])('preserves whole-number RPM %s instead of using the fallback', async (value) => {
    const options = { env: { LOCAL_LOGIN_RPM: value }, username: 'alice' };
    expect(throttleLocalLogin(request(), options).limit).toBe(Number(value));
    expect((await throttleLocalLoginAsync(request(), options)).limit).toBe(Number(value));
  });
});

describe('clientIp', () => {
  it('ignores X-Forwarded-For and X-Real-IP when TRUST_PROXY is off', () => {
    const req = request({ 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.10' });
    expect(clientIp(req.headers, { env: {} })).toBeNull();
    expect('resolveClientIp' in loginModule).toBe(false);
    expect('resolveClientIp' in authIndex).toBe(false);
    expect(clientIp(req, { env: { TRUST_PROXY: '0' } })).toBeNull();
    expect(() => clientIp(req, { env: { TRUST_PROXY: 'invalid' } })).toThrow(/invalid/);
    expect(() => clientIp(req, { env: { TRUST_PROXY: 'true' } })).toThrow(/true/);
  });

  it('uses the rightmost X-Forwarded-For entry for TRUST_PROXY=1', () => {
    const req = request({ 'x-forwarded-for': '203.0.113.9, 198.51.100.7' });
    expect(clientIp(req, { env: { TRUST_PROXY: '1' } })).toBe('198.51.100.7');
  });

  it('selects the Nth entry from the right for TRUST_PROXY=N', () => {
    const req = request({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3' });
    expect(clientIp(req, { env: { TRUST_PROXY: '1' } })).toBe('3.3.3.3');
    expect(clientIp(req, { env: { TRUST_PROXY: '2' } })).toBe('2.2.2.2');
    expect(clientIp(req, { env: { TRUST_PROXY: '3' } })).toBe('1.1.1.1');
  });

  it('never falls back to X-Real-IP when trusted (client-forgeable)', () => {
    const real = request({ 'x-real-ip': '203.0.113.20' });
    expect(clientIp(real, { env: { TRUST_PROXY: '1' } })).toBeNull();
  });

  it('honours a runtime-provided socket address', () => {
    expect(clientIp(request({ 'x-forwarded-for': '203.0.113.9' }), { env: {}, socketAddress: '203.0.113.5' })).toBe(
      '203.0.113.5',
    );
  });

  it('lets an explicit trustProxy hop count override the env', () => {
    const req = request({ 'x-forwarded-for': '203.0.113.9, 198.51.100.1' });
    expect(clientIp(req, { trustProxy: 1 })).toBe('198.51.100.1');
    expect(clientIp(req, { trustProxy: 2 })).toBe('203.0.113.9');
    expect(clientIp(req, { trustProxy: 0, env: { TRUST_PROXY: '1' } })).toBeNull();
  });
});

describe('resolveClientAddress', () => {
  it('supports whole-number hop counts as today', () => {
    const req = request({ 'x-forwarded-for': '198.51.100.1, 203.0.113.5, 192.0.2.2' });
    expect(resolveClientAddress(req, '192.0.2.1', {})).toBe('192.0.2.1');
    expect(resolveClientAddress(req, '192.0.2.1', { TRUST_PROXY: '0' })).toBe('192.0.2.1');
    expect(resolveClientAddress(req, '192.0.2.1', { TRUST_PROXY: '1' })).toBe('192.0.2.2');
    expect(resolveClientAddress(req, '192.0.2.1', { TRUST_PROXY: '2' })).toBe('203.0.113.5');
    expect(resolveClientAddress(req, undefined, {})).toBeNull();
  });

  it('resolves the rightmost non-trusted address from a comma list of IPs and IPv4 CIDRs', () => {
    const env = { TRUST_PROXY: '127.0.0.1, 192.0.2.0/24, 198.51.100.0/24' };
    const req = request({ 'x-forwarded-for': '203.0.113.5, 192.0.2.3, 198.51.100.9' });
    expect(resolveClientAddress(req, '127.0.0.1', env)).toBe('203.0.113.5');
    expect(resolveClientAddress(req, undefined, env)).toBe('203.0.113.5');
    // Untrusted direct peer ignores X-Forwarded-For completely.
    expect(resolveClientAddress(req, '203.0.113.44', env)).toBe('203.0.113.44');
    // When every hop is trusted, falls back to peerAddress or null.
    const allTrusted = request({ 'x-forwarded-for': '192.0.2.2, 198.51.100.1' });
    expect(resolveClientAddress(allTrusted, '127.0.0.1', env)).toBe('127.0.0.1');
    expect(resolveClientAddress(allTrusted, undefined, env)).toBeNull();
  });

  it('supports IPv6 networks and IPv4-mapped IPv6 peers', () => {
    const env = { TRUST_PROXY: 'fd00::/8, ::1, 192.0.2.0/24' };
    const req = request({ 'x-forwarded-for': '2001:db8::42, fd12:3456::1' });
    expect(resolveClientAddress(req, '::1', env)).toBe('2001:db8::42');
    const v4MappedReq = request({ 'x-forwarded-for': '203.0.113.7' });
    expect(resolveClientAddress(v4MappedReq, '::ffff:192.0.2.1', env)).toBe('203.0.113.7');
  });

  it('ignores forged left entries in X-Forwarded-For', () => {
    const env = { TRUST_PROXY: '192.0.2.0/24' };
    const req = request({ 'x-forwarded-for': '1.1.1.1, 198.51.100.2, 192.0.2.5' });
    expect(resolveClientAddress(req, '192.0.2.1', env)).toBe('198.51.100.2');
  });

  it('throws on a wrong TRUST_PROXY entry and names it', () => {
    const req = request({ 'x-forwarded-for': '203.0.113.5' });
    expect(() => resolveClientAddress(req, '192.0.2.1', { TRUST_PROXY: 'not-an-ip' })).toThrow(/not-an-ip/);
    expect(() => resolveClientAddress(req, '192.0.2.1', { TRUST_PROXY: '192.0.2.1, bad-cidr' })).toThrow(/bad-cidr/);
    expect(() => resolveClientAddress(req, '192.0.2.1', { TRUST_PROXY: '192.0.2.0/33' })).toThrow(/192\.0\.2\.0\/33/);
    expect(() => resolveClientAddress(req, '192.0.2.1', { TRUST_PROXY: 'fd00::/129' })).toThrow(/fd00::\/129/);
    expect(() => resolveClientAddress(req, '192.0.2.1', { TRUST_PROXY: '-1' })).toThrow(/-1/);
    expect(() => resolveClientAddress(req, '192.0.2.1', { TRUST_PROXY: '192.0.2.1, ' })).toThrow(/TRUST_PROXY/);
  });

  it('assertTrustProxy validates at startup without needing a request', () => {
    expect(() => assertTrustProxy({})).not.toThrow();
    expect(() => assertTrustProxy({ TRUST_PROXY: '1' })).not.toThrow();
    expect(() => assertTrustProxy({ TRUST_PROXY: '127.0.0.1, 192.0.2.0/24' })).not.toThrow();
    expect(() => assertTrustProxy({ TRUST_PROXY: 'bad-proxy-entry' })).toThrow(/bad-proxy-entry/);
  });

  it('strips ports and brackets in both list and hop modes and rejects non-IP garbage entries', () => {
    const listEnv = { TRUST_PROXY: '192.0.2.1, 2001:db8::1' };
    expect(
      resolveClientAddress(
        request({ 'x-forwarded-for': '198.51.100.5:443, 192.0.2.1:8443' }),
        '192.0.2.1',
        listEnv,
      ),
    ).toBe('198.51.100.5');
    expect(
      resolveClientAddress(
        request({ 'x-forwarded-for': '[2001:db8::5]:443, [2001:db8::1]:443' }),
        '192.0.2.1',
        listEnv,
      ),
    ).toBe('2001:db8::5');
    expect(
      resolveClientAddress(request({ 'x-forwarded-for': '[2001:db8::5]' }), '192.0.2.1', listEnv),
    ).toBe('2001:db8::5');
    // Garbage entry stops resolution and falls back to peerAddress / null
    expect(
      resolveClientAddress(
        request({ 'x-forwarded-for': '198.51.100.5, not-an-ip, 192.0.2.1' }),
        '192.0.2.9',
        listEnv,
      ),
    ).toBe('192.0.2.9');
    expect(
      resolveClientAddress(request({ 'x-forwarded-for': 'not-an-ip' }), undefined, listEnv),
    ).toBeNull();

    // Hop-count mode also strips ports/brackets and rejects garbage
    expect(
      resolveClientAddress(request({ 'x-forwarded-for': '198.51.100.5:443' }), '192.0.2.1', { TRUST_PROXY: '1' }),
    ).toBe('198.51.100.5');
    expect(
      resolveClientAddress(request({ 'x-forwarded-for': '[2001:db8::5]:443' }), '192.0.2.1', { TRUST_PROXY: '1' }),
    ).toBe('2001:db8::5');
    expect(
      resolveClientAddress(request({ 'x-forwarded-for': 'garbage' }), '192.0.2.1', { TRUST_PROXY: '1' }),
    ).toBe('192.0.2.1');
  });
});

describe('throttleLocalLogin', () => {
  it('buckets per <ip>:<username> so one account cannot lock out others', () => {
    const limiter = new RateLimiter(60_000);
    const opts = { env: {}, socketAddress: '203.0.113.5', limiter, now: 1_000 };
    for (let i = 0; i < DEFAULT_LOCAL_LOGIN_RPM; i += 1) {
      expect(throttleLocalLogin(request(), { ...opts, username: 'alice' }).allowed).toBe(true);
    }
    const denied = throttleLocalLogin(request(), { ...opts, username: 'alice' });
    expect(denied.allowed).toBe(false);
    expect(denied.key).toBe('203.0.113.5:alice');
    expect(denied.retryAfter).toBeGreaterThanOrEqual(1);
    expect(throttleLocalLogin(request(), { ...opts, username: 'bob' }).allowed).toBe(true);
  });

  it('is spoof-proof: a forged X-Forwarded-For cannot bypass the limiter', () => {
    const limiter = new RateLimiter(60_000);
    const base = { env: {}, limiter, now: 1_000 };
    for (let i = 0; i < DEFAULT_LOCAL_LOGIN_RPM; i += 1) {
      throttleLocalLogin(request({ 'x-forwarded-for': `203.0.113.${i + 1}` }), { ...base, username: 'alice' });
    }
    const forged = throttleLocalLogin(request({ 'x-forwarded-for': '203.0.113.200' }), {
      ...base,
      username: 'alice',
    });
    expect(forged.ip).toBeNull();
    expect(forged.key).toBe('u:alice');
    expect(forged.allowed).toBe(false);
  });

  it('H2: rotating the leftmost XFF entry with TRUST_PROXY=1 gets no fresh bucket', () => {
    const limiter = new RateLimiter(60_000);
    const base = { env: { TRUST_PROXY: '1' }, limiter, now: 1_000, username: 'alice' };
    // Client controls everything left of the hop the proxy appends.
    for (let i = 0; i < DEFAULT_LOCAL_LOGIN_RPM; i += 1) {
      throttleLocalLogin(request({ 'x-forwarded-for': `203.0.113.${i + 1}, 198.51.100.1` }), base);
    }
    const rotated = throttleLocalLogin(request({ 'x-forwarded-for': '203.0.113.250, 198.51.100.1' }), base);
    expect(rotated.ip).toBe('198.51.100.1');
    expect(rotated.allowed).toBe(false);
  });

  it('H2: TRUST_PROXY=2 tracks the second hop and still ignores forged left hop', () => {
    const limiter = new RateLimiter(60_000);
    const base = { env: { TRUST_PROXY: '2' }, limiter, now: 1_000, username: 'alice' };
    // Rightmost hop is the outer edge; the second from right is the client.
    for (let i = 0; i < DEFAULT_LOCAL_LOGIN_RPM; i += 1) {
      throttleLocalLogin(request({ 'x-forwarded-for': `203.0.113.${i + 1}, 198.51.100.7, 192.0.2.1` }), base);
    }
    expect(
      throttleLocalLogin(request({ 'x-forwarded-for': '203.0.113.99, 198.51.100.7, 192.0.2.1' }), base).allowed,
    ).toBe(false);
    // A genuinely different client at hop 2 gets its own bucket.
    expect(
      throttleLocalLogin(request({ 'x-forwarded-for': '203.0.113.99, 198.51.100.8, 192.0.2.1' }), base).allowed,
    ).toBe(true);
  });

  it('M2: no trusted IP and no username falls into a per-username bucket, never one global bucket', () => {
    const limiter = new RateLimiter(60_000);
    const base = { env: {}, limiter, now: 1_000 };
    for (let i = 0; i < DEFAULT_LOCAL_LOGIN_RPM; i += 1) throttleLocalLogin(request(), { ...base, username: 'alice' });
    expect(throttleLocalLogin(request(), { ...base, username: 'alice' }).allowed).toBe(false);
    expect(throttleLocalLogin(request(), { ...base, username: 'bob' }).allowed).toBe(true);
  });

  it('M2: an empty username is rejected (400) before throttling', () => {
    const limiter = new RateLimiter(60_000);
    const result = throttleLocalLogin(request(), { env: {}, limiter, username: '   ', now: 1_000 });
    expect(result.reason).toBe('missing_username');
    expect(limiter.size).toBe(0);
    const response = localLoginThrottleResponse(result);
    expect(response?.status).toBe(400);
  });

  it('M3: bounds username length in the bucket key', () => {
    const limiter = new RateLimiter(60_000);
    const long = 'a'.repeat(500);
    const result = throttleLocalLogin(request(), { env: {}, socketAddress: '203.0.113.5', limiter, username: long, now: 1_000 });
    expect(result.key).toBe(`203.0.113.5:${'a'.repeat(MAX_BUCKET_USERNAME_CHARS)}`);
  });

  it('M3: hashes the client address for logs without leaking it', () => {
    expect(clientIpHash(null)).toBeNull();
    const hashed = clientIpHash('203.0.113.5');
    expect(hashed).toMatch(/^[0-9a-f]{16}$/);
    expect(hashed).not.toContain('203.0.113.5');
  });

  it('returns an explicit Retry-After and rate-limit headers on denial', () => {
    const limiter = new RateLimiter(60_000);
    const base = { env: {}, socketAddress: '203.0.113.5', limiter, now: 1_000 };
    for (let i = 0; i < DEFAULT_LOCAL_LOGIN_RPM; i += 1) throttleLocalLogin(request(), { ...base, username: 'alice' });
    const denied = throttleLocalLogin(request(), { ...base, username: 'alice' });
    const headers = localLoginThrottleHeaders(denied);
    expect(headers['retry-after']).toBe(String(denied.retryAfter));
    expect(Number(headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(headers['x-ratelimit-limit']).toBe(String(DEFAULT_LOCAL_LOGIN_RPM));
    expect(headers['x-ratelimit-remaining']).toBe('0');
    expect(headers['cache-control']).toBe('no-store');

    const response = localLoginThrottleResponse(denied);
    expect(response?.status).toBe(429);
    expect(response?.headers.get('retry-after')).toBe(String(denied.retryAfter));
    expect(localLoginThrottleResponse({ ...denied, allowed: true, reason: undefined })).toBeNull();
  });

  it('never reports a Retry-After below 1s', () => {
    const limiter = new RateLimiter(60_000);
    const base = { env: {}, socketAddress: '203.0.113.5', limiter };
    for (let i = 0; i < DEFAULT_LOCAL_LOGIN_RPM; i += 1) throttleLocalLogin(request(), { ...base, username: 'a', now: 1_000 });
    const denied = throttleLocalLogin(request(), { ...base, username: 'a', now: 60_999 });
    expect(denied.retryAfter).toBe(1);
  });

  it('reads LOCAL_LOGIN_RPM / LOCAL_LOGIN_WINDOW_MS overrides', () => {
    const limiter = new RateLimiter(1_000);
    const base = { env: { LOCAL_LOGIN_RPM: '2', LOCAL_LOGIN_WINDOW_MS: '1000' }, limiter, socketAddress: '203.0.113.5' };
    expect(throttleLocalLogin(request(), { ...base, username: 'a', now: 0 }).allowed).toBe(true);
    expect(throttleLocalLogin(request(), { ...base, username: 'a', now: 0 }).allowed).toBe(true);
    const denied = throttleLocalLogin(request(), { ...base, username: 'a', now: 0 });
    expect(denied.allowed).toBe(false);
    expect(denied.limit).toBe(2);
    expect(throttleLocalLogin(request(), { ...base, username: 'a', now: 1_000 }).allowed).toBe(true);
  });

  it('shares one limiter across callers by default', () => {
    const base = { env: {}, socketAddress: '203.0.113.6', now: 1_000 };
    for (let i = 0; i < DEFAULT_LOCAL_LOGIN_RPM; i += 1) throttleLocalLogin(request(), { ...base, username: 'carol' });
    expect(throttleLocalLogin(request(), { ...base, username: 'carol' }).allowed).toBe(false);
  });

  it('global ceiling rejects beyond the total per-IP limit even when each per-username bucket is fresh', () => {
    const limiter = new RateLimiter(60_000);
    const base = { env: {}, socketAddress: '203.0.113.5', limiter, now: 1_000, rpm: 10, globalRpm: 20 };
    // Two usernames x 10 attempts each: both per-username buckets sit exactly
    // at their limit and the address reaches its global ceiling of 20 total.
    for (let u = 0; u < 2; u += 1) {
      for (let i = 0; i < 10; i += 1) {
        const result = throttleLocalLogin(request(), { ...base, username: `user${u}`, now: 1_000 + i });
        expect(result.allowed).toBe(true);
      }
    }
    // A genuinely fresh username (user2 at 0/10) must still be denied by the
    // global `g:<ip>` ceiling (20/20), not by its own bucket.
    const fresh = throttleLocalLogin(request(), { ...base, username: 'user2', now: 1_200 });
    expect(fresh.allowed).toBe(false);
    expect(fresh.globalLimit).toBe(20);
    expect(fresh.key).toBe('203.0.113.5:user2');
    expect(fresh.retryAfter).toBeGreaterThanOrEqual(1);
  });

  it('global ceiling is disabled when no trusted IP is available', () => {
    const limiter = new RateLimiter(60_000);
    const base = { env: {}, limiter, now: 1_000, rpm: 10, globalRpm: 2 };
    // No trusted address: per-username bucket only, no global check.
    expect(throttleLocalLogin(request(), { ...base, username: 'a', now: 1_000 }).allowed).toBe(true);
    expect(throttleLocalLogin(request(), { ...base, username: 'b', now: 1_001 }).allowed).toBe(true);
    expect(throttleLocalLogin(request(), { ...base, username: 'c', now: 1_002 }).allowed).toBe(true);
  });

  it('reads LOCAL_LOGIN_GLOBAL_RPM env override', () => {
    const limiter = new RateLimiter(60_000);
    const base = {
      env: { LOCAL_LOGIN_GLOBAL_RPM: '4' },
      socketAddress: '203.0.113.9',
      limiter,
      now: 1_000,
      rpm: 10,
    };
    for (let i = 0; i < 4; i += 1) {
      expect(throttleLocalLogin(request(), { ...base, username: `user${i}`, now: 1_000 + i }).allowed).toBe(true);
    }
    const over = throttleLocalLogin(request(), { ...base, username: 'user9', now: 1_004 });
    expect(over.allowed).toBe(false);
    expect(over.globalLimit).toBe(4);
  });

  it('default limiter window is not fixed by the first caller', () => {
    const first = { env: { LOCAL_LOGIN_RPM: '1' }, socketAddress: '203.0.113.7', now: 1_000 };
    expect(throttleLocalLogin(request(), { ...first, windowMs: 10, username: 'dave' }).allowed).toBe(true);
    // A later caller with a longer window must get its own limiter, not the 10ms one.
    const second = { env: { LOCAL_LOGIN_RPM: '1' }, socketAddress: '203.0.113.7', now: 1_000 };
    expect(throttleLocalLogin(request(), { ...second, windowMs: 60_000, username: 'dave' }).allowed).toBe(true);
    expect(throttleLocalLogin(request(), { ...second, windowMs: 60_000, username: 'dave', now: 1_005 }).allowed).toBe(
      false,
    );
  });

  it('CORE-028: limits users without a known address per user name only', () => {
    const limiter = new RateLimiter(60_000);
    // Distinct usernames with no trusted IP are not capped by a common ceiling.
    const base = { env: {}, limiter, now: 1_000, rpm: 2 };
    for (let i = 0; i < 25; i += 1) {
      const ok = throttleLocalLogin(request({ 'x-forwarded-for': `203.0.113.${i + 1}` }), {
        ...base,
        username: `spray-${i}`,
        now: 1_000 + i,
      });
      expect(ok.ip).toBeNull();
      expect(ok.key).toBe(`u:spray-${i}`);
      expect(ok.allowed).toBe(true);
      expect(ok.globalLimit).toBeUndefined();
    }

    // Each individual username is still rate-limited by rpm.
    expect(throttleLocalLogin(request(), { ...base, username: 'alice', now: 2_000 }).allowed).toBe(true);
    expect(throttleLocalLogin(request(), { ...base, username: 'alice', now: 2_001 }).allowed).toBe(true);
    const over = throttleLocalLogin(request(), { ...base, username: 'alice', now: 2_002 });
    expect(over.ip).toBeNull();
    expect(over.key).toBe('u:alice');
    expect(over.allowed).toBe(false);
    expect(over.globalLimit).toBeUndefined();
    expect(over.retryAfter).toBeGreaterThanOrEqual(1);

    // Another user remains unaffected.
    expect(throttleLocalLogin(request(), { ...base, username: 'bob', now: 2_003 }).allowed).toBe(true);
  });

  it('CORE-034: already-throttled per-username attempts do not affect other usernames without a trusted IP', () => {
    const limiter = new RateLimiter(60_000);
    const base = { env: {}, limiter, now: 4_000, rpm: 10 };

    // First 10 attempts for attacker-target pass per-user check.
    for (let i = 0; i < 10; i += 1) {
      const ok = throttleLocalLogin(request(), { ...base, username: 'target-user', now: 4_000 + i });
      expect(ok.ip).toBeNull();
      expect(ok.allowed).toBe(true);
    }

    // Next 10 attempts for the same username are denied by the per-user bucket.
    for (let i = 10; i < 20; i += 1) {
      const denied = throttleLocalLogin(request(), { ...base, username: 'target-user', now: 4_000 + i });
      expect(denied.allowed).toBe(false);
      expect(denied.globalLimit).toBeUndefined();
      expect(denied.retryAfter).toBeGreaterThanOrEqual(1);
    }

    // A different username ('admin') must NOT be locked out by the repeated attempts against 'target-user'.
    const adminAttempt = throttleLocalLogin(request(), { ...base, username: 'admin', now: 4_025 });
    expect(adminAttempt.allowed).toBe(true);
    expect(adminAttempt.globalLimit).toBeUndefined();
  });
});

describe('createLocalLoginThrottler & removed unknown-IP symbols', () => {
  it('does not export removed unknown-IP limit symbols from login or auth index', () => {
    const removed = [
      'resolveUnknownIpRpm',
      'DEFAULT_LOCAL_LOGIN_UNKNOWN_IP_RPM',
      'NO_IP_GLOBAL_BUCKET_KEY',
    ];
    for (const name of removed) {
      expect(Object.keys(loginModule)).not.toContain(name);
      expect(Object.keys(authIndex)).not.toContain(name);
    }
  });

  it('creates a throttler and returns 429 guard responses when per-user rpm is exceeded', async () => {
    const limiter = new RateLimiter(60_000);
    const throttler = createLocalLoginThrottler({
      rpm: 2,
      limiter,
      env: {},
      now: 5_000,
    });
    const { guard } = throttler;

    expect(guard(request(), 'alice')).toBeNull();
    expect(throttler.guard(request(), 'alice')).toBeNull();

    const blocked = throttler.guard(request(), 'alice');
    expect(blocked?.status).toBe(429);
    expect(await blocked?.json()).toEqual({ error: 'rate_limited' });

    // Other usernames are unaffected when no trusted IP is present.
    expect(throttler.guard(request(), 'bob')).toBeNull();

    const missing = throttler.guard(request(), '');
    expect(missing?.status).toBe(400);
    expect(await missing?.json()).toEqual({ error: 'missing_username' });
  });
});
