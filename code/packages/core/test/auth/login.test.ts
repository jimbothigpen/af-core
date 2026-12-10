import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCAL_LOGIN_RPM,
  UNKNOWN_CLIENT,
  getLoginCapabilities,
  isLocalLoginEnabled,
  localLoginThrottleHeaders,
  resolveClientIp,
  resetLocalLoginThrottle,
  throttleLocalLogin,
} from '../../src/auth/login.js';
import { RateLimiter } from '../../src/auth/apiKeys.js';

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
    expect(isLocalLoginEnabled({ LOCAL_LOGIN_ENABLED: 'bogus' })).toBe(true);
  });

  it('keeps local login default-on while making a hardened profile a pure config change', () => {
    const hardened = { LOCAL_LOGIN_ENABLED: 'false' };
    expect(getLoginCapabilities(true, hardened)).toEqual({ oidcEnabled: true, localEnabled: false });
    expect(getLoginCapabilities(true, {})).toEqual({ oidcEnabled: true, localEnabled: true });
  });
});

describe('resolveClientIp', () => {
  it('ignores X-Forwarded-For when TRUST_PROXY is off (spoof-proof)', () => {
    const req = request({ 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.10' });
    expect(resolveClientIp(req.headers, { env: {}, socketAddress: '203.0.113.5' })).toBe('203.0.113.5');
    expect(resolveClientIp(req.headers, { env: {} })).toBe(UNKNOWN_CLIENT);
  });

  it('uses the rightmost X-Forwarded-For hop when TRUST_PROXY is on', () => {
    const req = request({ 'x-forwarded-for': '203.0.113.9, 198.51.100.7' });
    expect(resolveClientIp(req.headers, { env: { TRUST_PROXY: 'true' } })).toBe('198.51.100.7');
  });

  it('falls back to X-Real-IP then the socket address when trusted', () => {
    const real = request({ 'x-real-ip': '203.0.113.20' });
    expect(resolveClientIp(real.headers, { env: { TRUST_PROXY: 'true' }, socketAddress: '203.0.113.5' })).toBe(
      '203.0.113.20',
    );
    const bare = request();
    expect(resolveClientIp(bare.headers, { env: { TRUST_PROXY: 'true' }, socketAddress: '203.0.113.5' })).toBe('203.0.113.5');
  });

  it('lets an explicit trustProxy override the env', () => {
    const req = request({ 'x-forwarded-for': '203.0.113.9' });
    expect(resolveClientIp(req.headers, { trustProxy: true, socketAddress: '203.0.113.5' })).toBe('203.0.113.9');
    expect(resolveClientIp(req.headers, { trustProxy: false, env: { TRUST_PROXY: 'true' }, socketAddress: '203.0.113.5' })).toBe(
      '203.0.113.5',
    );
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
    const base = { env: {}, socketAddress: '203.0.113.5', limiter, now: 1_000 };
    for (let i = 0; i < DEFAULT_LOCAL_LOGIN_RPM; i += 1) {
      throttleLocalLogin(request({ 'x-forwarded-for': `203.0.113.${i + 1}` }), { ...base, username: 'alice' });
    }
    const forged = throttleLocalLogin(request({ 'x-forwarded-for': '203.0.113.200' }), {
      ...base,
      username: 'alice',
    });
    expect(forged.ip).toBe('203.0.113.5');
    expect(forged.allowed).toBe(false);
  });

  it('honours per-username buckets behind a trusted proxy', () => {
    const limiter = new RateLimiter(60_000);
    const base = { env: { TRUST_PROXY: 'true' }, limiter, now: 1_000 };
    for (let i = 0; i < DEFAULT_LOCAL_LOGIN_RPM; i += 1) {
      throttleLocalLogin(request({ 'x-forwarded-for': '203.0.113.9' }), { ...base, username: 'alice' });
    }
    expect(
      throttleLocalLogin(request({ 'x-forwarded-for': '203.0.113.9' }), { ...base, username: 'alice' }).allowed,
    ).toBe(false);
    expect(
      throttleLocalLogin(request({ 'x-forwarded-for': '203.0.113.9' }), { ...base, username: 'bob' }).allowed,
    ).toBe(true);
    expect(
      throttleLocalLogin(request({ 'x-forwarded-for': '203.0.113.10' }), { ...base, username: 'alice' }).allowed,
    ).toBe(true);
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

  it('buckets by ip only when no username is supplied', () => {
    const limiter = new RateLimiter(60_000);
    const result = throttleLocalLogin(request(), { env: {}, socketAddress: '203.0.113.7', limiter, now: 1_000 });
    expect(result.key).toBe('203.0.113.7');
  });
});
