import BetterSqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SCRYPT_PARAMS,
  SESSION_TOKEN_VERSION,
  clearSessionCookie,
  createCompositeLocalUserStore,
  createDbLocalUserStore,
  createLocalSessionAuthenticator,
  createLocalUserSession,
  createLogoutHandler,
  createSessionManager,
  getSessionSecret,
  hashPassword,
  isSecureCookie,
  serializeSessionCookie,
  sessionCookieName,
  sessionServiceSlug,
  signSessionToken,
  verifySessionToken,
} from '../../src/auth/index.js';
import { runAdvisoryMigrations, sqliteSchema, type SqliteDbClient } from '../../src/db/index.js';

const SECRET = 'test-session-secret-please-rotate';
const fixedNow = () => new Date('2026-01-02T03:04:05.000Z');
const FAST = { ...DEFAULT_SCRYPT_PARAMS, N: 1024 };
const openClients: SqliteDbClient[] = [];

afterEach(() => {
  for (const client of openClients.splice(0)) {
    client.close();
  }
});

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
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('Max-Age=0');
    expect(cookie).toContain('Secure');
  });

  it('uses the same attributes for set and clear with a custom path and defaults to /', () => {
    const setDefault = serializeSessionCookie('rsch', 'tok', { publicUrl: 'https://af-rsch.example.test' });
    const clearDefault = clearSessionCookie('rsch', { publicUrl: 'https://af-rsch.example.test' });
    expect(setDefault.split('; ').slice(1)).toEqual(['Path=/', 'HttpOnly', 'SameSite=Lax', 'Secure']);
    expect(clearDefault.split('; ').slice(1)).toEqual(['Path=/', 'HttpOnly', 'SameSite=Lax', 'Secure', 'Max-Age=0']);

    const opts = { publicUrl: 'https://af-rsch.example.test', path: '/app', sameSite: 'strict' as const };
    const setCustom = serializeSessionCookie('rsch', 'tok', opts);
    const clearCustom = clearSessionCookie('rsch', opts);
    expect(setCustom.split('; ').slice(1)).toEqual(['Path=/app', 'HttpOnly', 'SameSite=Strict', 'Secure']);
    expect(clearCustom.split('; ').slice(1)).toEqual([
      'Path=/app',
      'HttpOnly',
      'SameSite=Strict',
      'Secure',
      'Max-Age=0',
    ]);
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

  it('clears the cookie with the configured path on logout', () => {
    const appLogout = createLogoutHandler({
      service: 'rsch',
      publicUrl: 'https://af-rsch.example.test',
      path: '/app',
    });
    const response = appLogout(new Request('https://af-rsch.example.test/app/api/auth/logout', { method: 'POST' }));
    expect(response.status).toBe(204);
    expect(response.headers.get('set-cookie')).toContain('Path=/app');
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('rejects GET with 405', () => {
    const response = handler(new Request('https://af-rsch.example.test/api/auth/logout', { method: 'GET' }));
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('CORE-025: bumps DB sessionVersion on logout so a copied cookie is immediately rejected', async () => {
    const sqlite = new BetterSqlite(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const client: SqliteDbClient = {
      backend: 'sqlite',
      db: drizzle(sqlite, { schema: sqliteSchema }),
      sqlite,
      path: ':memory:',
      close() {
        sqlite.close();
      },
    };
    openClients.push(client);
    await runAdvisoryMigrations(client);

    const dbStore = createDbLocalUserStore(client);
    const store = createCompositeLocalUserStore({ dbStore, env: {} });
    const alice = await dbStore.createUser({
      username: 'alice',
      passwordHash: await hashPassword('pw-secret-123', FAST),
      role: 'admin',
    });

    const sm = createSessionManager({ service: 'rsch', secret: SECRET, publicUrl: 'https://af-rsch.example.test' });
    const authn = createLocalSessionAuthenticator({ sessionManager: sm, store });
    const { setCookie } = createLocalUserSession(sm, alice);
    const copiedCookie = setCookie.split(';')[0]!;

    // Before logout: copied cookie authenticates cleanly.
    const authedBefore = await authn(
      new Request('https://af-rsch.example.test/api/me', { headers: { cookie: copiedCookie } }),
    );
    expect(authedBefore?.subject).toBe(alice.id);

    const onLogout = vi.fn();
    const logoutWithRevoke = createLogoutHandler({
      service: 'rsch',
      publicUrl: 'https://af-rsch.example.test',
      revokeSession: { sessionManager: sm, store },
      onLogout,
    });

    const logoutRes = await logoutWithRevoke(
      new Request('https://af-rsch.example.test/api/auth/logout', {
        method: 'POST',
        headers: { cookie: copiedCookie },
      }),
    );
    expect(logoutRes.status).toBe(204);
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(onLogout).toHaveBeenCalledTimes(1);

    // DB sessionVersion bumped and copied cookie now fails authentication immediately.
    expect((await dbStore.findById?.(alice.id))?.sessionVersion).toBe(2);
    const authedAfter = await authn(
      new Request('https://af-rsch.example.test/api/me', { headers: { cookie: copiedCookie } }),
    );
    expect(authedAfter).toBeNull();
  });

  it('CORE-025: logout reports revocation errors via onRevokeError and still clears the cookie', async () => {
    const sm = createSessionManager({ service: 'rsch', secret: SECRET });
    const cookie = sm.create({ sub: 'u1', authMethod: 'local' }).setCookie.split(';')[0]!;
    const onRevokeError = vi.fn();
    const failingStore = {
      findByUsername: () => null,
      findById: () => {
        throw new Error('db down');
      },
      createUser: () => {
        throw new Error('unused');
      },
    };
    const logout = createLogoutHandler({
      service: 'rsch',
      revokeSession: { sessionManager: sm, store: failingStore, onRevokeError },
    });

    const res = await logout(
      new Request('http://localhost/api/auth/logout', { method: 'POST', headers: { cookie } }),
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(onRevokeError).toHaveBeenCalledTimes(1);
  });

  it('CORE-033: logout with an already-revoked or pre-password-reset cookie does not revoke a newer active session', async () => {
    const sqlite = new BetterSqlite(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const client: SqliteDbClient = {
      backend: 'sqlite',
      db: drizzle(sqlite, { schema: sqliteSchema }),
      sqlite,
      path: ':memory:',
      close() {
        sqlite.close();
      },
    };
    openClients.push(client);
    await runAdvisoryMigrations(client);

    const env = {
      LOCAL_ADMIN_USERNAME: 'breakglass',
      LOCAL_ADMIN_PASSWORD_HASH: await hashPassword('bg-secret-123', FAST),
    };
    const dbStore = createDbLocalUserStore(client);
    const store = createCompositeLocalUserStore({ dbStore, env });
    const alice = await dbStore.createUser({
      username: 'alice',
      passwordHash: await hashPassword('pw-secret-123', FAST),
      role: 'admin',
    });

    const sm = createSessionManager({ service: 'rsch', secret: SECRET, publicUrl: 'https://af-rsch.example.test' });
    const authn = createLocalSessionAuthenticator({ sessionManager: sm, store, env });
    const onRevokeError = vi.fn();
    const logoutWithRevoke = createLogoutHandler({
      service: 'rsch',
      publicUrl: 'https://af-rsch.example.test',
      revokeSession: { sessionManager: sm, store, env, onRevokeError },
    });

    // 1. Log in (cookie1) -> log out with cookie1 -> log in again (cookie2).
    const cookie1 = createLocalUserSession(sm, alice).setCookie.split(';')[0]!;
    const firstLogout = await logoutWithRevoke(
      new Request('https://af-rsch.example.test/api/auth/logout', {
        method: 'POST',
        headers: { cookie: cookie1 },
      }),
    );
    expect(firstLogout.status).toBe(204);
    expect((await dbStore.findById?.(alice.id))?.sessionVersion).toBe(2);

    const aliceV2 = (await dbStore.findById?.(alice.id))!;
    const cookie2 = createLocalUserSession(sm, aliceV2).setCookie.split(';')[0]!;
    expect(
      (await authn(new Request('https://af-rsch.example.test/api/me', { headers: { cookie: cookie2 } })))?.subject,
    ).toBe(alice.id);

    // Replaying old cookie1 to logout still returns 204 & clears cookie, but must NOT bump sessionVersion.
    const replayLogout = await logoutWithRevoke(
      new Request('https://af-rsch.example.test/api/auth/logout', {
        method: 'POST',
        headers: { cookie: cookie1 },
      }),
    );
    expect(replayLogout.status).toBe(204);
    expect(replayLogout.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await dbStore.findById?.(alice.id))?.sessionVersion).toBe(2);
    expect(
      (await authn(new Request('https://af-rsch.example.test/api/me', { headers: { cookie: cookie2 } })))?.subject,
    ).toBe(alice.id);

    // 2. Copied cookie from BEFORE a password reset (even without sessionVersion bump on a legacy token)
    //    posting to logout leaves the post-reset session valid.
    const preResetLegacyCookie = sm
      .create({ sub: alice.id, authMethod: 'local', issuedAtMs: Date.now() - 5_000 })
      .setCookie.split(';')[0]!;
    await dbStore.setPassword?.(alice.id, await hashPassword('pw-secret-456', FAST));
    const aliceV3 = (await dbStore.findById?.(alice.id))!;
    const cookie3 = createLocalUserSession(sm, aliceV3).setCookie.split(';')[0]!;

    const preResetLogout = await logoutWithRevoke(
      new Request('https://af-rsch.example.test/api/auth/logout', {
        method: 'POST',
        headers: { cookie: preResetLegacyCookie },
      }),
    );
    expect(preResetLogout.status).toBe(204);
    expect(preResetLogout.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await dbStore.findById?.(alice.id))?.sessionVersion).toBe(3);
    expect(
      (await authn(new Request('https://af-rsch.example.test/api/me', { headers: { cookie: cookie3 } })))?.subject,
    ).toBe(alice.id);

    // 3. Read-only env: break-glass admin logout is a safe no-op without calling onRevokeError.
    const bgUser = (await store.findById?.('env:breakglass'))!;
    const bgCookie = createLocalUserSession(sm, bgUser).setCookie.split(';')[0]!;
    const bgLogout = await logoutWithRevoke(
      new Request('https://af-rsch.example.test/api/auth/logout', {
        method: 'POST',
        headers: { cookie: bgCookie },
      }),
    );
    expect(bgLogout.status).toBe(204);
    expect(bgLogout.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(onRevokeError).not.toHaveBeenCalled();
  });
});

describe('getSessionSecret', () => {
  it('reads the secret from env or file', () => {
    expect(getSessionSecret({ AUTH_SESSION_SECRET: 'abc' })).toBe('abc');
    expect(getSessionSecret({ AUTH_SESSION_SECRET: '' })).toBeUndefined();
    expect(getSessionSecret({})).toBeUndefined();
  });
});