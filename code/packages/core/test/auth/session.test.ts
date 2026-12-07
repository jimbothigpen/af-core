import { describe, expect, it } from 'vitest';
import {
  SESSION_TOKEN_VERSION,
  clearSessionCookie,
  createLogoutHandler,
  createSessionManager,
  getSessionSecret,
  isSecureCookie,
  serializeSessionCookie,
  sessionCookieName,
  sessionServiceSlug,
  signSessionToken,
  verifySessionToken,
} from '../../src/auth/session.js';

const SECRET = 'test-session-secret-please-rotate';
const fixedNow = () => new Date('2026-01-02T03:04:05.000Z');

describe('cookie naming', () => {
  it('builds af_<svc>_session names', () => {
    expect(sessionCookieName('rsch')).toBe('af_rsch_session');
    expect(sessionCookieName('af-rsch')).toBe('af_rsch_session');
    expect(sessionCookieName('AF-RSCH')).toBe('af_rsch_session');
    expect(sessionCookieName('construction-crew')).toBe('af_construction_crew_session');
  });

  it('rejects an empty service slug', () => {
    expect(() => sessionServiceSlug('  ')).toThrow();
  });
});

describe('cookie flags', () => {
  it('sets Secure only for https public URLs', () => {
    expect(isSecureCookie('https://af-rsch.example.test')).toBe(true);
    expect(isSecureCookie('HTTP://localhost:3000')).toBe(false);
    expect(isSecureCookie(undefined)).toBe(false);
    expect(isSecureCookie('ftp://x')).toBe(false);
  });

  it('serializes httpOnly, sameSite=lax, path=/, secure for https', () => {
    const cookie = serializeSessionCookie('rsch', 'v1.payload.sig', { publicUrl: 'https://af-rsch.example.test' });
    expect(cookie.startsWith('af_rsch_session=v1.payload.sig')).toBe(true);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('Secure');
  });

  it('omits Secure on plain-http deployments', () => {
    const cookie = serializeSessionCookie('rsch', 'tok', { publicUrl: 'http://localhost:3000' });
    expect(cookie).not.toContain('Secure');
  });

  it('honours an explicit secure override and maxAge', () => {
    const cookie = serializeSessionCookie('rsch', 'tok', { publicUrl: 'http://localhost', secure: true, maxAgeSeconds: 60 });
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('Max-Age=60');
  });

  it('clears the cookie with Max-Age=0', () => {
    const cookie = clearSessionCookie('rsch', { publicUrl: 'https://af-rsch.example.test' });
    expect(cookie).toContain('af_rsch_session=');
    expect(cookie).toContain('Max-Age=0');
    expect(cookie).toContain('Secure');
  });
});

describe('session token signing', () => {
  it('round-trips a signed payload', () => {
    const token = signSessionToken({ sub: 'user-1', role: 'admin' }, { secret: SECRET, now: fixedNow });
    expect(token.startsWith(`${SESSION_TOKEN_VERSION}.`)).toBe(true);
    const payload = verifySessionToken(token, { secret: SECRET, now: fixedNow });
    expect(payload?.sub).toBe('user-1');
    expect(payload?.data).toEqual({ role: 'admin' });
    expect(payload?.exp).toBeGreaterThan(payload!.iat);
  });

  it('rejects a tampered payload', () => {
    const token = signSessionToken({ sub: 'user-1' }, { secret: SECRET, now: fixedNow });
    const [version, , signature] = token.split('.') as [string, string, string];
    const forged = Buffer.from(JSON.stringify({ v: 'v1', sub: 'admin', iat: 1, exp: 9999999999 })).toString(
      'base64url',
    );
    expect(verifySessionToken(`${version}.${forged}.${signature}`, { secret: SECRET })).toBeNull();
  });

  it('rejects a token signed with a different secret', () => {
    const token = signSessionToken({ sub: 'user-1' }, { secret: SECRET, now: fixedNow });
    expect(verifySessionToken(token, { secret: 'other-secret' })).toBeNull();
  });

  it('rejects expired tokens', () => {
    const token = signSessionToken({ sub: 'user-1' }, { secret: SECRET, maxAgeSeconds: 10, now: fixedNow });
    const later = () => new Date('2026-01-02T03:05:00.000Z');
    expect(verifySessionToken(token, { secret: SECRET, now: later })).toBeNull();
    expect(verifySessionToken(token, { secret: SECRET, now: fixedNow })).not.toBeNull();
  });

  it('rejects malformed tokens', () => {
    expect(verifySessionToken(undefined, { secret: SECRET })).toBeNull();
    expect(verifySessionToken('', { secret: SECRET })).toBeNull();
    expect(verifySessionToken('a.b', { secret: SECRET })).toBeNull();
    expect(verifySessionToken('v2.x.y', { secret: SECRET })).toBeNull();
  });

  it('requires a secret to sign', () => {
    expect(() => signSessionToken({ sub: 'u' }, { secret: '' })).toThrow(/AUTH_SESSION_SECRET/);
  });
});

describe('createSessionManager', () => {
  const manager = createSessionManager({
    service: 'rsch',
    secret: SECRET,
    publicUrl: 'https://af-rsch.example.test',
    now: fixedNow,
  });

  it('creates a Set-Cookie value and reads the session back', () => {
    const { token, setCookie } = manager.create({ sub: 'user-1', role: 'admin' });
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    const request = new Request('https://af-rsch.example.test/api/me', {
      headers: { cookie: `af_rsch_session=${token}` },
    });
    const payload = manager.get(request);
    expect(payload?.sub).toBe('user-1');
    expect(payload?.data).toEqual({ role: 'admin' });
  });

  it('returns null when the cookie is absent', () => {
    expect(manager.get(new Request('https://af-rsch.example.test'))).toBeNull();
  });

  it('destroys the session with a clearing cookie', () => {
    expect(manager.destroy()).toContain('Max-Age=0');
  });
});

describe('createLogoutHandler', () => {
  const handler = createLogoutHandler({ service: 'rsch', publicUrl: 'https://af-rsch.example.test' });

  it('accepts POST and clears the cookie', () => {
    const response = handler(new Request('https://af-rsch.example.test/api/auth/logout', { method: 'POST' }));
    expect(response.status).toBe(204);
    expect(response.headers.get('set-cookie')).toContain('af_rsch_session=');
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('rejects GET with 405', () => {
    const response = handler(new Request('https://af-rsch.example.test/api/auth/logout', { method: 'GET' }));
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });
});

describe('getSessionSecret', () => {
  it('reads the secret from env or file', () => {
    expect(getSessionSecret({ AUTH_SESSION_SECRET: 'abc' })).toBe('abc');
    expect(getSessionSecret({ AUTH_SESSION_SECRET: '' })).toBeUndefined();
    expect(getSessionSecret({})).toBeUndefined();
  });
});