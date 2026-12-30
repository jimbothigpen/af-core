import type { SessionRecord, SessionStore } from '../../src/auth/sessionStore.js';
import { randomUUID } from 'node:crypto';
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
  createSqlSessionStore,
  getSessionSecret,
  hashPassword,
  hashSessionId,
  isSecureCookie,
  serializeSessionCookie,
  sessionCookieName,
  sessionServiceSlug,
  signSessionToken,
  verifySessionToken,
} from '../../src/auth/index.js';
import { SecretValidationError } from '../../src/config/index.js';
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
  it('defaults Secure to true unless publicUrl starts with http://', () => {
    expect(isSecureCookie('https://af-rsch.example.test')).toBe(true);
    expect(isSecureCookie('HTTP://localhost:3000')).toBe(false);
    expect(isSecureCookie('http://localhost:3000')).toBe(false);
    expect(isSecureCookie(undefined)).toBe(true);
    expect(isSecureCookie('ftp://x')).toBe(true);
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

  it.each([
    ['sessionStore', undefined, 'service_unavailable'],
    ['sessionStore', 'session_revocation_failed', 'session_revocation_failed'],
    ['sessionManager', undefined, 'service_unavailable'],
    ['sessionManager', 'session_revocation_failed', 'session_revocation_failed'],
  ] as const)('reports %s failure with error code %s', async (source, storeRevocationErrorCode, expectedError) => {
    const failure = new Error('store offline');
    const fail = vi.fn(async () => {
      throw failure;
    });
    const onError = vi.fn();
    const onLogout = vi.fn();
    const sessionStore: SessionStore = {
      create: vi.fn(),
      get: vi.fn(),
      touch: vi.fn(),
      revoke: fail,
      revokeSubject: vi.fn(),
    };
    const sessionManager = {
      ...createSessionManager({ service: 'rsch', secret: SECRET, store: sessionStore }),
      destroy: fail,
    };
    const logout = createLogoutHandler({
      service: 'rsch',
      publicUrl: 'https://af-rsch.example.test',
      ...(source === 'sessionStore' ? { sessionStore } : { sessionManager }),
      storeRevocationErrorCode,
      onError,
      onLogout,
    });
    const request = new Request('https://af-rsch.example.test/api/auth/logout', {
      method: 'POST',
      headers: { cookie: 'af_rsch_session=copied-session' },
    });
    const response = await logout(request);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: expectedError, message: 'Session store unavailable' });
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('set-cookie')).toContain('af_rsch_session=');
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(fail).toHaveBeenCalledWith(source === 'sessionStore' ? hashSessionId('copied-session') : request);
    expect(onError).toHaveBeenCalledWith(failure);
    expect(onLogout).not.toHaveBeenCalled();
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

  it('CORE-025: logout reports revocation errors via onRevokeError, answers 503, and still clears the cookie', async () => {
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
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'session_revocation_failed',
      message: 'Session revocation failed',
    });
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(onRevokeError).toHaveBeenCalledTimes(1);
  });

  it('core-715: a failed local revocation still ends the session in the session store', async () => {
    const sm = createSessionManager({ service: 'rsch', secret: SECRET });
    const cookie = sm.create({ sub: 'u1', authMethod: 'local' }).setCookie.split(';')[0]!;
    const revoke = vi.fn(async () => {});
    const onLogout = vi.fn();
    const logout = createLogoutHandler({
      service: 'rsch',
      sessionStore: { revoke } as unknown as SessionStore,
      onLogout,
      revokeSession: {
        sessionManager: sm,
        store: {
          findByUsername: () => null,
          findById: () => {
            throw new Error('db down');
          },
          createUser: () => {
            throw new Error('unused');
          },
        },
        onRevokeError: () => {},
      },
    });
    const res = await logout(new Request('http://localhost/api/auth/logout', { method: 'POST', headers: { cookie } }));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'session_revocation_failed' });
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it('core-715: logs error by default and answers 503 session_revocation_failed when revocation throws, and 204 on normal sign-out', async () => {
    const sm = createSessionManager({ service: 'rsch', secret: SECRET });
    const cookie = sm.create({ sub: 'u1', authMethod: 'local' }).setCookie.split(';')[0]!;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const failingStore = {
        findByUsername: () => null,
        findById: () => {
          throw new Error('db down');
        },
        createUser: () => {
          throw new Error('unused');
        },
      };
      const failingLogout = createLogoutHandler({
        service: 'rsch',
        revokeSession: { sessionManager: sm, store: failingStore },
      });

      const failRes = await failingLogout(
        new Request('http://localhost/api/auth/logout', { method: 'POST', headers: { cookie } }),
      );
      expect(failRes.status).toBe(503);
      expect(await failRes.json()).toEqual({
        error: 'session_revocation_failed',
        message: 'Session revocation failed',
      });
      expect(failRes.headers.get('set-cookie')).toContain('Max-Age=0');
      expect(errorSpy).toHaveBeenCalledTimes(1);

      const okStore = {
        findByUsername: () => null,
        findById: () => null,
        createUser: () => {
          throw new Error('unused');
        },
      };
      const okLogout = createLogoutHandler({
        service: 'rsch',
        revokeSession: { sessionManager: sm, store: okStore },
      });

      const okRes = await okLogout(
        new Request('http://localhost/api/auth/logout', { method: 'POST', headers: { cookie } }),
      );
      expect(okRes.status).toBe(204);
      expect(okRes.headers.get('set-cookie')).toContain('Max-Age=0');
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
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

describe('core-309 session store, rotation, idle timeout, and secret validation', () => {
  const PREVIOUS = 'previous-session-secret-rotate-now';
  const CURRENT = 'current-session-secret-very-strong';

  it('runs assertSecrets on creation and rejects weak secrets when enforced', () => {
    expect(() =>
      createSessionManager({
        service: 'rsch',
        secrets: ['too-short'],
        env: { NODE_ENV: 'production' },
      }),
    ).toThrow(SecretValidationError);

    expect(() =>
      createSessionManager({
        service: 'rsch',
        secrets: ['changeme'],
        env: { SECRET_CHECK_MODE: 'enforce' },
      }),
    ).toThrow(SecretValidationError);
  });

  it('supports custom cookieName and accepts previous secret during rotation', () => {
    const oldManager = createSessionManager({
      cookieName: 'custom_sess',
      secrets: [PREVIOUS],
      maxAgeSeconds: 3600,
      now: fixedNow,
    });
    expect(oldManager.cookieName).toBe('custom_sess');
    const { token, setCookie } = oldManager.create({ sub: 'oidc-user-1', authMethod: 'oidc' });
    expect(setCookie).toContain('custom_sess=');
    expect(setCookie).toContain('Secure');

    const rotatedManager = createSessionManager({
      cookieName: 'custom_sess',
      secrets: [CURRENT, PREVIOUS],
      maxAgeSeconds: 3600,
      now: fixedNow,
    });
    const req = new Request('https://af-rsch.example.test/api/me', {
      headers: { cookie: `custom_sess=${token}` },
    });
    expect(rotatedManager.get(req)?.sub).toBe('oidc-user-1');

    // New sessions are signed with CURRENT and rejected by a manager holding only PREVIOUS
    const { token: newToken } = rotatedManager.create({ sub: 'oidc-user-2' });
    expect(
      oldManager.get(new Request('https://af-rsch.example.test/api/me', { headers: { cookie: `custom_sess=${newToken}` } })),
    ).toBeNull();
  });

  it('with a store: cookie holds random id, store holds hash, logout revokes OIDC session so reuse fails', async () => {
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

    const userId = randomUUID();
    const now = Date.now();
    sqlite
      .prepare('INSERT INTO users (id, email, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(userId, 'oidc@example.test', 'default', now, now);

    let nowMs = new Date('2026-01-02T03:04:05.000Z').getTime();
    const store = createSqlSessionStore(client, { now: () => new Date(nowMs) });
    const sm = createSessionManager({
      service: 'rsch',
      store,
      secrets: [CURRENT],
      maxAgeSeconds: 3600,
      idleTimeoutSeconds: 300,
      publicUrl: 'https://af-rsch.example.test',
      now: () => new Date(nowMs),
    });

    const { token, setCookie } = await sm.create({ sub: userId, authMethod: 'oidc' });
    expect(token.startsWith('v2.')).toBe(false);
    expect(setCookie).toContain(`af_rsch_session=${token}`);

    // Store holds the hash, not the raw cookie id
    expect(await store.get(token)).toBeNull();
    expect(await store.get(hashSessionId(token))).not.toBeNull();

    const copiedCookie = setCookie.split(';')[0]!;
    const authedReq = () => new Request('https://af-rsch.example.test/api/me', { headers: { cookie: copiedCookie } });
    expect((await sm.get(authedReq()))?.sub).toBe(userId);

    // Logout via createLogoutHandler ends the OIDC session for good
    const logout = createLogoutHandler({
      service: 'rsch',
      publicUrl: 'https://af-rsch.example.test',
      sessionManager: sm,
    });
    const logoutRes = await logout(
      new Request('https://af-rsch.example.test/api/auth/logout', {
        method: 'POST',
        headers: { cookie: copiedCookie },
      }),
    );
    expect(logoutRes.status).toBe(204);
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');

    // Reusing the copied cookie after logout fails
    expect(await sm.get(authedReq())).toBeNull();
  });

  it('enforces idleTimeoutSeconds and refreshes activity on get', async () => {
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

    const userId = randomUUID();
    const now = Date.now();
    sqlite
      .prepare('INSERT INTO users (id, email, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(userId, 'idle@example.test', 'default', now, now);

    let nowMs = new Date('2026-01-02T03:04:05.000Z').getTime();
    const store = createSqlSessionStore(client, { now: () => new Date(nowMs) });
    const sm = createSessionManager({
      service: 'rsch',
      store,
      secrets: [CURRENT],
      maxAgeSeconds: 3600,
      idleTimeoutSeconds: 120,
      now: () => new Date(nowMs),
    });

    const { token } = await sm.create({ sub: userId, authMethod: 'oidc' });
    const req = () =>
      new Request('https://af-rsch.example.test/api/me', { headers: { cookie: `af_rsch_session=${token}` } });

    // Activity at +90s keeps session alive and resets idle timer
    nowMs += 90_000;
    expect((await sm.get(req()))?.sub).toBe(userId);

    // +90s more (180s total, 90s since last access) is still alive
    nowMs += 90_000;
    expect((await sm.get(req()))?.sub).toBe(userId);

    // +120s without activity exceeds idleTimeoutSeconds -> rejected and revoked
    nowMs += 120_000;
    expect(await sm.get(req())).toBeNull();
    expect(await store.get(hashSessionId(token))).toBeNull();
  });

  it('core-716: 10 reads in one minute give one write; after the interval a second one; touchIntervalMs 0 writes each time', async () => {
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

    const userId = randomUUID();
    const t0 = new Date('2026-01-02T03:04:05.000Z').getTime();
    sqlite
      .prepare('INSERT INTO users (id, email, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(userId, 'touch-interval@example.test', 'default', t0, t0);

    let nowMs = t0;
    const baseStore = createSqlSessionStore(client, { now: () => new Date(nowMs) });
    let writes = 0;
    const spiedStore: SessionStore = {
      create: async (input) => {
        writes += 1;
        return baseStore.create(input);
      },
      get: (idHash, tenantId) => baseStore.get(idHash, tenantId),
      touch: async (idHash, now, tenantId) => {
        writes += 1;
        return baseStore.touch(idHash, now, tenantId);
      },
      revoke: (idHash, tenantId) => baseStore.revoke(idHash, tenantId),
      revokeSubject: (sub, tenantId) => baseStore.revokeSubject(sub, tenantId),
    };

    const sm = createSessionManager({
      service: 'rsch',
      store: spiedStore,
      secrets: [CURRENT],
      maxAgeSeconds: 3600,
      idleTimeoutSeconds: 120,
      now: () => new Date(nowMs),
    });

    const { token } = await sm.create({ sub: userId, authMethod: 'oidc' });
    expect(writes).toBe(1);

    const req = () =>
      new Request('https://af-rsch.example.test/api/me', { headers: { cookie: `af_rsch_session=${token}` } });

    // 10 reads within the first minute (< 60_000 ms since create): still 1 write total.
    for (let i = 1; i <= 10; i += 1) {
      nowMs = t0 + i * 5_000; // +5s .. +50s
      expect((await sm.get(req()))?.sub).toBe(userId);
    }
    expect(writes).toBe(1);

    // After the 60s interval, the next read triggers a second write.
    nowMs = t0 + 60_000;
    expect((await sm.get(req()))?.sub).toBe(userId);
    expect(writes).toBe(2);

    // Reads within the new 60s window do not write again.
    nowMs = t0 + 110_000;
    expect((await sm.get(req()))?.sub).toBe(userId);
    expect(writes).toBe(2);

    // With touchIntervalMs: 0, every read writes.
    writes = 0;
    nowMs = t0;
    const smEvery = createSessionManager({
      service: 'rsch',
      store: spiedStore,
      secrets: [CURRENT],
      maxAgeSeconds: 3600,
      touchIntervalMs: 0,
      now: () => new Date(nowMs),
    });
    const { token: tokenEvery } = await smEvery.create({ sub: userId, authMethod: 'oidc' });
    expect(writes).toBe(1);
    const reqEvery = () =>
      new Request('https://af-rsch.example.test/api/me', { headers: { cookie: `af_rsch_session=${tokenEvery}` } });
    for (let i = 1; i <= 5; i += 1) {
      nowMs = t0 + i * 1_000;
      expect((await smEvery.get(reqEvery()))?.sub).toBe(userId);
    }
    expect(writes).toBe(6);
  });

  it('core-716: an idle timeout shorter than touchIntervalMs does not end a session in use', async () => {
    let nowMs = Date.parse('2026-01-02T03:04:05.000Z');
    const at = () => new Date(nowMs);
    let record: SessionRecord | null = null;
    const store = {
      create: async () => undefined,
      get: async () => record,
      touch: async (_idHash: string, now: Date) => (record = { ...record!, lastAccessedAt: now }),
      revoke: async () => (record = null),
    } as unknown as SessionStore;
    const manager = createSessionManager({ service: 'af-test', secret: 'x'.repeat(40), store, idleTimeoutSeconds: 30, now: at })!;
    record = { sub: 'u', tenantId: 'default', createdAt: at(), expiresAt: new Date(nowMs + 3_600_000), lastAccessedAt: at(), data: {} } as SessionRecord;
    const request = new Request('https://x.test/', { headers: { cookie: `${manager.cookieName}=abc` } });
    for (let i = 0; i < 6; i += 1) {
      nowMs += 20_000;
      expect(await manager.get(request)).not.toBeNull();
    }
  });

  it('core-716: idle timeout ends at most touchIntervalMs earlier, never later', async () => {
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

    const userId = randomUUID();
    const t0 = new Date('2026-01-02T03:04:05.000Z').getTime();
    sqlite
      .prepare('INSERT INTO users (id, email, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(userId, 'idle-bound@example.test', 'default', t0, t0);

    let nowMs = t0;
    const store = createSqlSessionStore(client, { now: () => new Date(nowMs) });
    const sm = createSessionManager({
      service: 'rsch',
      store,
      secrets: [CURRENT],
      maxAgeSeconds: 3600,
      idleTimeoutSeconds: 120,
      now: () => new Date(nowMs),
    });

    const { token } = await sm.create({ sub: userId, authMethod: 'oidc' });
    const req = () =>
      new Request('https://af-rsch.example.test/api/me', { headers: { cookie: `af_rsch_session=${token}` } });

    // Read at +50s is within touchIntervalMs (60s), so lastAccessedAt stays at t0.
    nowMs = t0 + 50_000;
    expect((await sm.get(req()))?.sub).toBe(userId);

    // At t0 + 120s (70s after the read, 120s after last write), session expires (50s earlier, < 60s, never later).
    nowMs = t0 + 120_000;
    expect(await sm.get(req())).toBeNull();
  });
});