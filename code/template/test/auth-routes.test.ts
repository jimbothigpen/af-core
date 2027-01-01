import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateTestKey, signJwt, futureClaims, pkceChallenge } from './jwt-helpers';
import { DEFAULT_SCRYPT_PARAMS, hashPassword, resetLocalLoginThrottle, resetLocalUsersRateLimit } from '@agent-fabric/core/auth';
import { createRedisClientFromEnv } from '@agent-fabric/core/cache';

it('keeps relative imports in src and test inside the template', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const violations: string[] = [];
  const scan = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const file = join(folder, entry.name);
      if (entry.isDirectory()) {
        scan(file);
        continue;
      }
      if (!/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node) => {
        let specifier: ts.Node | undefined;
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
        if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
          || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) specifier = node.arguments[0];
        if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
          specifier = node.moduleReference.expression;
        }
        if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) specifier = node.argument.literal;
        if (specifier && ts.isStringLiteralLike(specifier) && specifier.text.startsWith('.')) {
          const target = relative(root, resolve(dirname(file), specifier.text));
          if (target === '..' || target.startsWith('../') || isAbsolute(target)) {
            violations.push(`${relative(root, file)}: ${specifier.text}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  };
  scan(join(root, 'src'));
  scan(join(root, 'test'));
  expect(violations).toEqual([]);
});

let tempDir: string;

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'af-template-auth-'));
  process.env.DATA_DIR = tempDir;
  process.env.AUTH_SESSION_SECRET = 'test-session-secret-0123456789abcdef';
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetLocalLoginThrottle();
  resetLocalUsersRateLimit();
});

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function extractCookiePair(setCookieHeader: string | null): string {
  expect(setCookieHeader).toBeTruthy();
  return setCookieHeader!.split(';')[0]!;
}

describe('template local auth, session revocation, and local-users router', () => {
  it('enforces fail-closed session secret in production and dev fallback outside production', async () => {
    const { resolveSessionSecret } = await import('../src/lib/auth');
    expect(() => resolveSessionSecret({ NODE_ENV: 'production' })).toThrow(/AUTH_SESSION_SECRET/);
    expect(resolveSessionSecret({ NODE_ENV: 'production', AUTH_SESSION_SECRET: 'prod-secret' })).toBe('prod-secret');
    const devSecret = resolveSessionSecret({ NODE_ENV: 'development' });
    expect(devSecret.length).toBeGreaterThanOrEqual(32);
    expect(resolveSessionSecret({ NODE_ENV: 'test' })).toBe(devSecret);
  });

  it('supports login, session hydration, local-user CRUD, revocation on disable/password-change, and logout', async () => {
    const adminPassword = 'admin-password-123';
    const adminHash = await hashPassword(adminPassword, { ...DEFAULT_SCRYPT_PARAMS, N: 1024 });
    vi.stubEnv('LOCAL_ADMIN_USERNAME', 'breakglass-admin');
    vi.stubEnv('LOCAL_ADMIN_PASSWORD_HASH', adminHash);

    const { GET: getAuthCaps } = await import('../src/app/api/auth/capabilities/route');
    const { POST: postLogin } = await import('../src/app/api/auth/login/route');
    const { POST: postLogout } = await import('../src/app/api/auth/logout/route');
    const { GET: getSession } = await import('../src/app/api/auth/session/route');
    const { GET: getUsers, POST: createUser } = await import('../src/app/api/auth/local-users/[[...path]]/route');
    const { PATCH: patchUser } = await import('../src/app/api/auth/local-users/[[...path]]/route');
    const { POST: resetUserPw } = await import('../src/app/api/auth/local-users/[[...path]]/route');
    const { POST: changeOwnPw } = await import('../src/app/api/auth/local-users/[[...path]]/route');
    const { getCurrentPublicUser } = await import('../src/lib/auth');

    // Auth capabilities reflect LOCAL_LOGIN_ENABLED dynamically
    expect(await (await getAuthCaps(new Request('http://localhost:3000/api/auth/capabilities'))).json()).toMatchObject({
      oidc: false,
      local: true,
    });

    vi.stubEnv('LOCAL_LOGIN_ENABLED', 'false');
    const disabledLogin = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'breakglass-admin', password: adminPassword }),
      }),
    );
    expect(disabledLogin.status).toBe(403);
    vi.stubEnv('LOCAL_LOGIN_ENABLED', 'true');

    // Break-glass admin signs in
    const adminLoginRes = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'breakglass-admin', password: adminPassword }),
      }),
    );
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = extractCookiePair(adminLoginRes.headers.get('set-cookie'));
    const adminCookieValue = adminCookie.split('=').slice(1).join('=');

    // SSR helper hydrates live SuiteUser and never leaks passwordHash
    const ssrUser = await getCurrentPublicUser({
      get: (name) => (name === 'af_template_session' ? { value: adminCookieValue } : undefined),
    });
    expect(ssrUser?.username).toBe('breakglass-admin');
    expect(ssrUser?.role).toBe('admin');
    expect(await getCurrentPublicUser(undefined)).toBeNull();

    // Cross-origin CSRF mutation is rejected
    const csrfBlocked = await createUser(
      new Request('http://localhost:3000/api/auth/local-users', {
        method: 'POST',
        headers: {
          cookie: adminCookie,
          origin: 'https://evil.example.test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ username: 'alice', password: 'alice-password-123', role: 'admin' }),
      }),
    );
    expect(csrfBlocked.status).toBe(403);

    // Admin creates DB-backed admin user alice
    const createRes = await createUser(
      new Request('http://localhost:3000/api/auth/local-users', {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'alice',
          password: 'alice-password-123',
          role: 'admin',
          displayName: 'Alice Admin',
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as { user: { id: string; username: string; passwordHash?: unknown } };
    expect(createdBody.user.username).toBe('alice');
    expect('passwordHash' in createdBody.user).toBe(false);
    const aliceId = createdBody.user.id;

    // Admin lists users
    const listRes = await getUsers(
      new Request('http://localhost:3000/api/auth/local-users', {
        method: 'GET',
        headers: { cookie: adminCookie },
      }),
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { items: Array<{ username: string; passwordHash?: unknown }> };
    expect(listBody.items.some((u) => u.username === 'alice')).toBe(true);
    expect(listBody.items.every((u) => !('passwordHash' in u))).toBe(true);

    // Alice logs in and gets her own session cookie
    const aliceLoginRes = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'alice-password-123' }),
      }),
    );
    expect(aliceLoginRes.status).toBe(200);
    const aliceCookie = extractCookiePair(aliceLoginRes.headers.get('set-cookie'));

    const sessionRes = await getSession(
      new Request('http://localhost:3000/api/auth/session', { headers: { cookie: aliceCookie } }),
    );
    expect(await sessionRes.json()).toMatchObject({
      authenticated: true,
      user: { id: aliceId, label: 'Alice Admin', role: 'admin', authMethod: 'local' },
    });

    // Alice changes her own password -> prior cookie is immediately revoked
    const pwRes = await changeOwnPw(
      new Request('http://localhost:3000/api/auth/local-users/password', {
        method: 'POST',
        headers: { cookie: aliceCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'alice-password-123', newPassword: 'alice-password-456' }),
      }),
    );
    expect(pwRes.status).toBe(200);

    const revokedSession = await getSession(
      new Request('http://localhost:3000/api/auth/session', { headers: { cookie: aliceCookie } }),
    );
    expect(await revokedSession.json()).toEqual({ authenticated: false, user: null });

    // Alice logs in with new password, then admin resets it -> new cookie also revoked
    const aliceLogin2 = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'alice-password-456' }),
      }),
    );
    expect(aliceLogin2.status).toBe(200);
    const aliceCookie2 = extractCookiePair(aliceLogin2.headers.get('set-cookie'));

    const resetRes = await resetUserPw(
      new Request(`http://localhost:3000/api/auth/local-users/${aliceId}/reset-password`, {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ newPassword: 'alice-password-789' }),
      }),
    );
    expect(resetRes.status).toBe(200);

    const revokedAfterReset = await getUsers(
      new Request('http://localhost:3000/api/auth/local-users', {
        method: 'GET',
        headers: { cookie: aliceCookie2 },
      }),
    );
    expect(revokedAfterReset.status).toBe(401);

    // Disable alice via PATCH and verify login fails
    const patchRes = await patchUser(
      new Request(`http://localhost:3000/api/auth/local-users/${aliceId}`, {
        method: 'PATCH',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ isActive: false }),
      }),
    );
    expect(patchRes.status).toBe(200);

    const disabledUserLogin = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'alice-password-789' }),
      }),
    );
    expect(disabledUserLogin.status).toBe(401);

    // Logout clears cookie
    const logoutRes = await postLogout(
      new Request('http://localhost:3000/api/auth/logout', {
        method: 'POST',
        headers: { cookie: adminCookie },
      }),
    );
    expect(logoutRes.status).toBe(204);
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');

    // CORE-025: DB-backed user logout revokes sessionVersion immediately so copied cookies fail
    const adminReloginRes = await postLogin(new Request('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'breakglass-admin', password: adminPassword }),
    }));
    expect(adminReloginRes.status).toBe(200);
    const freshAdminCookie = extractCookiePair(adminReloginRes.headers.get('set-cookie'));
    const bobCreateRes = await createUser(
      new Request('http://localhost:3000/api/auth/local-users', {
        method: 'POST',
        headers: { cookie: freshAdminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'bob',
          password: 'bob-password-123',
          role: 'admin',
          displayName: 'Bob Admin',
        }),
      }),
    );
    expect(bobCreateRes.status).toBe(201);

    const bobLoginRes = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'bob', password: 'bob-password-123' }),
      }),
    );
    expect(bobLoginRes.status).toBe(200);
    const bobCookie = extractCookiePair(bobLoginRes.headers.get('set-cookie'));

    const bobLogoutCsrfBlocked = await postLogout(
      new Request('http://localhost:3000/api/auth/logout', {
        method: 'POST',
        headers: { cookie: bobCookie, origin: 'https://evil.example' },
      }),
    );
    expect(bobLogoutCsrfBlocked.status).toBe(403);

    const bobLogoutRes = await postLogout(
      new Request('http://localhost:3000/api/auth/logout', {
        method: 'POST',
        headers: { cookie: bobCookie },
      }),
    );
    expect(bobLogoutRes.status).toBe(204);
    expect(bobLogoutRes.headers.get('set-cookie')).toContain('Max-Age=0');

    const copiedSessionAfterLogout = await getSession(
      new Request('http://localhost:3000/api/auth/session', { headers: { cookie: bobCookie } }),
    );
    expect(await copiedSessionAfterLogout.json()).toEqual({ authenticated: false, user: null });

    const copiedAdminAfterLogout = await getUsers(
      new Request('http://localhost:3000/api/auth/local-users', {
        method: 'GET',
        headers: { cookie: bobCookie },
      }),
    );
    expect(copiedAdminAfterLogout.status).toBe(401);
  });

  it('CORE-027: rejects cross-origin and non-JSON login requests before parsing or throttling', async () => {
    const { POST: postLogin } = await import('../src/app/api/auth/login/route');

    const crossOriginJson = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: {
          origin: 'https://evil.example',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ username: 'nobody', password: 'wrong' }),
      }),
    );
    expect(crossOriginJson.status).toBe(403);
    expect(crossOriginJson.headers.get('cache-control')).toBe('no-store');
    expect(await crossOriginJson.json()).toMatchObject({ error: 'csrf_origin_mismatch' });

    const crossOriginText = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: {
          origin: 'https://evil.example',
          'content-type': 'text/plain',
        },
        body: '{"username":"nobody","password":"wrong"}',
      }),
    );
    expect(crossOriginText.status).toBe(403);
    expect(crossOriginText.headers.get('cache-control')).toBe('no-store');

    const crossReferer = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: {
          referer: 'https://evil.example/login.html',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ username: 'nobody', password: 'wrong' }),
      }),
    );
    expect(crossReferer.status).toBe(403);
    expect(crossReferer.headers.get('cache-control')).toBe('no-store');

    const textPlain = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: '{"username":"nobody","password":"wrong"}',
      }),
    );
    expect(textPlain.status).toBe(415);
    expect(textPlain.headers.get('cache-control')).toBe('no-store');
    expect(await textPlain.json()).toMatchObject({ error: 'unsupported_media_type' });

    const forwardedHostAllowed = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: {
          origin: 'https://app.example.test',
          'x-forwarded-host': 'app.example.test',
          'x-forwarded-proto': 'https',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ username: 'nobody', password: 'wrong' }),
      }),
    );
    expect(forwardedHostAllowed.status).toBe(401);
  });

  it('CORE-028: no trusted address means no common ceiling across distinct usernames', async () => {
    vi.stubEnv('TRUST_PROXY', '0');
    vi.resetModules();
    vi.doMock('@/lib/auth', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/lib/auth')>();
      return {
        ...actual,
        authenticateLocalUser: vi.fn().mockResolvedValue(null),
      };
    });
    try {
      const { POST: postLogin } = await import('../src/app/api/auth/login/route');

      for (let i = 1; i <= 25; i += 1) {
        const res = await postLogin(
          new Request('http://localhost:3000/api/auth/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: `spray-user-${i}`, password: 'wrong-password' }),
          }),
        );
        expect(res.status).toBe(401);
      }
    } finally {
      vi.doUnmock('@/lib/auth');
      vi.resetModules();
    }
  });

  it('CORE-029: /api/ready returns 503 and instrumentation fails fast in production without AUTH_SESSION_SECRET', async () => {
    const { GET: getReady } = await import('../src/app/api/ready/route');
    const { register } = await import('../src/instrumentation');

    vi.stubEnv('NODE_ENV', 'production');
    // Production behaviour on SQLite.
    vi.stubEnv('AF_TEST_ALLOW_LOCAL_STATE', 'true');
    vi.stubEnv('AUTH_SESSION_SECRET', '');
    vi.stubEnv('AUTH_SESSION_SECRET_FILE', '');

    const notReady = await getReady();
    expect(notReady.status).toBe(503);
    const notReadyBody = (await notReady.json()) as {
      status: string;
      checks: Record<string, { status: string }>;
    };
    expect(notReadyBody.status).toBe('not_ready');
    expect(notReadyBody.checks.session_secret?.status).toBe('error');

    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('NEXT_PHASE', '');
    await expect(register()).rejects.toThrow(/AUTH_SESSION_SECRET/);

    vi.stubEnv('NEXT_PHASE', 'phase-production-build');
    await expect(register()).resolves.toBeUndefined();

    vi.stubEnv('AUTH_SESSION_SECRET', 'test-session-secret-0123456789abcdef');
    await vi.waitFor(async () => {
      const ready = await getReady();
      expect(ready.status).toBe(200);
      expect(await ready.json()).toMatchObject({ status: 'ready' });
    });
  });

  it('CORE-030: reports configured OIDC sign-in on auth capabilities only when issuer and clientId are set', async () => {
    vi.stubEnv('OIDC_ENABLED', 'true');
    const { GET: getAuthCaps } = await import('../src/app/api/auth/capabilities/route');
    const { isTemplateOidcEnabled } = await import('../src/lib/auth');

    expect(isTemplateOidcEnabled()).toBe(false);
    const missingRes = await getAuthCaps(new Request('http://localhost:3000/api/auth/capabilities'));
    expect(missingRes.status).toBe(200);
    expect(await missingRes.json()).toMatchObject({ oidc: false, local: true });

    vi.stubEnv('OIDC_ISSUER', 'https://idp.example.test');
    vi.stubEnv('OIDC_CLIENT_ID', 'client-123');
    expect(isTemplateOidcEnabled()).toBe(true);
    const res = await getAuthCaps(new Request('http://localhost:3000/api/auth/capabilities'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ oidc: true, local: true });
  });

  it('stores opaque sessions and revokes copied break-glass cookies on logout', async () => {
    const password = 'opaque-admin-password';
    vi.stubEnv('LOCAL_ADMIN_USERNAME', 'opaque-admin');
    vi.stubEnv('LOCAL_ADMIN_PASSWORD_HASH', await hashPassword(password, { ...DEFAULT_SCRYPT_PARAMS, N: 1024 }));
    const { POST: login } = await import('../src/app/api/auth/login/route');
    const { POST: logout } = await import('../src/app/api/auth/logout/route');
    const { GET: session } = await import('../src/app/api/auth/session/route');
    const response = await login(new Request('http://localhost:3000/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'opaque-admin', password }),
    }));
    expect(response.status).toBe(200);
    const cookie = extractCookiePair(response.headers.get('set-cookie'));
    expect(cookie.split('=')[1]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await logout(new Request('http://localhost:3000/api/auth/logout', {
      method: 'POST', headers: { cookie },
    }))).status).toBe(204);
    expect(await (await session(new Request('http://localhost:3000/api/auth/session', {
      headers: { cookie },
    }))).json()).toEqual({ authenticated: false, user: null });
  });

  it('signs in through the fake OIDC provider, hydrates the session, and revokes it on logout', async () => {
    const issuer = 'https://template-idp.example.test';
    vi.stubEnv('OIDC_ENABLED', 'true');
    vi.stubEnv('OIDC_ISSUER', issuer);
    vi.stubEnv('OIDC_CLIENT_ID', 'template-client');
    vi.stubEnv('OIDC_DEFAULT_ROLE', 'user');
    const key = generateTestKey('RS256');
    let nonce = '';
    let challenge = '';
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/.well-known/openid-configuration')) return Response.json({
        issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
      });
      if (url === `${issuer}/jwks`) return Response.json({ keys: [key.publicJwk] });
      if (url === `${issuer}/token`) {
        const body = new URLSearchParams(String(init?.body));
        expect(pkceChallenge(body.get('code_verifier')!)).toBe(challenge);
        expect(body.get('redirect_uri')).toBe('http://localhost:3000/api/auth/oidc/callback');
        return Response.json({ access_token: 'provider-secret', token_type: 'Bearer', id_token: signJwt(futureClaims({
          iss: issuer, aud: 'template-client', sub: 'oidc-template-user', nonce, name: 'OIDC User', email: 'oidc@example.test',
        }), key) });
      }
      throw new Error(`Unexpected provider URL: ${url}`);
    });
    try {
      const { GET: login } = await import('../src/app/api/auth/oidc/login/route');
      const { GET: callback } = await import('../src/app/api/auth/oidc/callback/route');
      const { POST: logout } = await import('../src/app/api/auth/oidc/logout/route');
      const { GET: session } = await import('../src/app/api/auth/session/route');
      const start = await login(new Request('http://localhost:3000/api/auth/oidc/login?returnTo=/settings'));
      expect(start.status).toBe(302);
      const authUrl = new URL(start.headers.get('location')!);
      nonce = authUrl.searchParams.get('nonce')!;
      challenge = authUrl.searchParams.get('code_challenge')!;
      expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
      const cookie = extractCookiePair(start.headers.get('set-cookie'));
      const result = await callback(new Request(`http://localhost:3000/api/auth/oidc/callback?code=fake-code&state=${authUrl.searchParams.get('state')}`, { headers: { cookie } }));
      expect(result.status).toBe(302);
      expect(result.headers.get('location')).toBe('/settings');
      const sessionCookie = extractCookiePair(result.headers.get('set-cookie'));
      const hydrated = await (await session(new Request('http://localhost:3000/api/auth/session', { headers: { cookie: sessionCookie } }))).json();
      expect(hydrated).toMatchObject({
        authenticated: true,
        user: { id: 'oidc-template-user', label: 'OIDC User', role: 'user', authMethod: 'oidc' },
      });
      expect(JSON.stringify(hydrated)).not.toContain('provider-secret');
      const { getDb } = await import('../src/lib/server');
      const db = await getDb();
      if (db.backend !== 'sqlite') throw new Error('expected the SQLite test database');
      expect(db.sqlite.prepare('SELECT email, display_name FROM users WHERE issuer = ? AND oidc_subject = ?')
        .all(issuer, 'oidc-template-user')).toEqual([{ email: 'oidc@example.test', display_name: 'OIDC User' }]);
      expect((await logout(new Request('http://localhost:3000/api/auth/oidc/logout', { method: 'POST', headers: { cookie: sessionCookie, origin: 'https://evil.example' } }))).status).toBe(403);
      expect((await logout(new Request('http://localhost:3000/api/auth/oidc/logout', { method: 'POST', headers: { cookie: sessionCookie } }))).status).toBe(204);
      expect(await (await session(new Request('http://localhost:3000/api/auth/session', { headers: { cookie: sessionCookie } }))).json()).toEqual({ authenticated: false, user: null });
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('uses the tenant-scoped core API key database adapter without leaking stored hashes', async () => {
    const { getApiKeyStore } = await import('../src/lib/auth');
    const { authenticateApiKey } = await import('@agent-fabric/core/auth');
    const store = await getApiKeyStore();
    const issued = await store.create({ name: 'template-test', scopes: ['template:mcp:run'] });
    expect(JSON.stringify(issued.record)).not.toContain('keyHash');
    const request = new Request('http://localhost:3000/api/mcp', { headers: { authorization: `Bearer ${issued.key}` } });
    expect((await authenticateApiKey(request, { service: 'af-template', store })).ok).toBe(true);
    expect((await authenticateApiKey(request, { service: 'af-template', store: await getApiKeyStore('other-tenant') })).ok).toBe(false);
    await store.revoke(issued.record.id);
    expect((await authenticateApiKey(request, { service: 'af-template', store })).ok).toBe(false);
  });

  it('throttles repeated failed local login attempts with 429 and Retry-After', async () => {
    vi.stubEnv('LOCAL_LOGIN_RPM', '2');
    const { POST: postLogin } = await import('../src/app/api/auth/login/route');

    for (let i = 0; i < 2; i += 1) {
      const res = await postLogin(
        new Request('http://localhost:3000/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'nobody-throttled', password: 'wrong-password' }),
        }),
      );
      expect(res.status).toBe(401);
    }

    const limited = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'nobody-throttled', password: 'wrong-password' }),
      }),
    );
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  });

  it('CORE-033: replaying an already-logged-out or pre-reset cookie to logout does not revoke a newer active session', async () => {
    const adminPassword = 'admin-password-123';
    const adminHash = await hashPassword(adminPassword, { ...DEFAULT_SCRYPT_PARAMS, N: 1024 });
    vi.stubEnv('LOCAL_ADMIN_USERNAME', 'breakglass-admin');
    vi.stubEnv('LOCAL_ADMIN_PASSWORD_HASH', adminHash);

    const { POST: postLogin } = await import('../src/app/api/auth/login/route');
    const { POST: postLogout } = await import('../src/app/api/auth/logout/route');
    const { GET: getSession } = await import('../src/app/api/auth/session/route');
    const { POST: createUser } = await import('../src/app/api/auth/local-users/[[...path]]/route');
    const { POST: resetUserPw } = await import('../src/app/api/auth/local-users/[[...path]]/route');

    const adminLoginRes = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'breakglass-admin', password: adminPassword }),
      }),
    );
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = extractCookiePair(adminLoginRes.headers.get('set-cookie'));

    const createRes = await createUser(
      new Request('http://localhost:3000/api/auth/local-users', {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'carol-logout',
          password: 'carol-password-123',
          role: 'user',
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const carolId = ((await createRes.json()) as { user: { id: string } }).user.id;

    // 1. Log in -> copy cookie1 -> log out with cookie1 -> log in again (cookie2) -> POST old cookie1 to logout.
    const login1 = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'carol-logout', password: 'carol-password-123' }),
      }),
    );
    expect(login1.status).toBe(200);
    const cookie1 = extractCookiePair(login1.headers.get('set-cookie'));

    expect(
      (
        await postLogout(
          new Request('http://localhost:3000/api/auth/logout', {
            method: 'POST',
            headers: { cookie: cookie1 },
          }),
        )
      ).status,
    ).toBe(204);

    const login2 = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'carol-logout', password: 'carol-password-123' }),
      }),
    );
    expect(login2.status).toBe(200);
    const cookie2 = extractCookiePair(login2.headers.get('set-cookie'));

    const replayLogout = await postLogout(
      new Request('http://localhost:3000/api/auth/logout', {
        method: 'POST',
        headers: { cookie: cookie1 },
      }),
    );
    expect(replayLogout.status).toBe(204);
    expect(replayLogout.headers.get('set-cookie')).toContain('Max-Age=0');

    const sessionAfterReplay = await getSession(
      new Request('http://localhost:3000/api/auth/session', { headers: { cookie: cookie2 } }),
    );
    expect(sessionAfterReplay.status).toBe(200);
    expect(await sessionAfterReplay.json()).toMatchObject({
      authenticated: true,
      user: { id: carolId, label: 'carol-logout', authMethod: 'local' },
    });

    // 2. Copied cookie from BEFORE password reset posting to logout leaves post-reset cookie3 valid.
    const resetRes = await resetUserPw(
      new Request(`http://localhost:3000/api/auth/local-users/${carolId}/reset-password`, {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ newPassword: 'carol-password-456' }),
      }),
    );
    expect(resetRes.status).toBe(200);

    const login3 = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'carol-logout', password: 'carol-password-456' }),
      }),
    );
    expect(login3.status).toBe(200);
    const cookie3 = extractCookiePair(login3.headers.get('set-cookie'));

    const preResetLogout = await postLogout(
      new Request('http://localhost:3000/api/auth/logout', {
        method: 'POST',
        headers: { cookie: cookie2 },
      }),
    );
    expect(preResetLogout.status).toBe(204);
    expect(preResetLogout.headers.get('set-cookie')).toContain('Max-Age=0');

    const sessionAfterResetReplay = await getSession(
      new Request('http://localhost:3000/api/auth/session', { headers: { cookie: cookie3 } }),
    );
    expect(sessionAfterResetReplay.status).toBe(200);
    expect(await sessionAfterResetReplay.json()).toMatchObject({
      authenticated: true,
      user: { id: carolId, label: 'carol-logout', authMethod: 'local' },
    });
  });

  it('CORE-034: repeated failed attempts on one username with no trusted IP do not lock out another username', async () => {
    vi.stubEnv('TRUST_PROXY', '0');
    vi.stubEnv('LOCAL_LOGIN_RPM', '');
    const { POST: postLogin } = await import('../src/app/api/auth/login/route');

    for (let i = 0; i < 20; i += 1) {
      const res = await postLogin(
        new Request('http://localhost:3000/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'single-target', password: 'wrong-password' }),
        }),
      );
      expect(res.status).toBe(i < 10 ? 401 : 429);
    }

    const otherUserRes = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
      }),
    );
    expect(otherUserRes.status).toBe(401);
  });

  it('allows OIDC admin to manage local users and denies OIDC non-admin with 403', async () => {
    const issuer = 'https://admin-idp.example.test';
    vi.stubEnv('OIDC_ENABLED', 'true');
    vi.stubEnv('OIDC_ISSUER', issuer);
    vi.stubEnv('OIDC_CLIENT_ID', 'template-client');
    vi.stubEnv('OIDC_ROLE_MAPPING', JSON.stringify({ admins: 'admin', users: 'user' }));
    const key = generateTestKey('RS256');
    let nonce = '';
    let currentGroups = ['admins'];
    let currentSub = 'oidc-admin-1';

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/.well-known/openid-configuration')) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
        });
      }
      if (url === `${issuer}/jwks`) return Response.json({ keys: [key.publicJwk] });
      if (url === `${issuer}/token`) {
        return Response.json({
          access_token: 'tok',
          token_type: 'Bearer',
          id_token: signJwt(
            futureClaims({
              iss: issuer,
              aud: 'template-client',
              sub: currentSub,
              nonce,
              groups: currentGroups,
            }),
            key,
          ),
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    try {
      const { GET: oidcLogin } = await import('../src/app/api/auth/oidc/login/route');
      const { GET: oidcCallback } = await import('../src/app/api/auth/oidc/callback/route');
      const { GET: getUsers, POST: createUser } = await import('../src/app/api/auth/local-users/[[...path]]/route');

      const signIn = async () => {
        const start = await oidcLogin(new Request('http://localhost:3000/api/auth/oidc/login'));
        const authUrl = new URL(start.headers.get('location')!);
        nonce = authUrl.searchParams.get('nonce')!;
        const txCookie = extractCookiePair(start.headers.get('set-cookie'));
        const cb = await oidcCallback(
          new Request(
            `http://localhost:3000/api/auth/oidc/callback?code=c&state=${authUrl.searchParams.get('state')}`,
            { headers: { cookie: txCookie } },
          ),
        );
        return extractCookiePair(cb.headers.get('set-cookie'));
      };

      const adminCookie = await signIn();
      const listRes = await getUsers(new Request('http://localhost:3000/api/auth/local-users', { headers: { cookie: adminCookie } }));
      expect(listRes.status).toBe(200);
      const createRes = await createUser(
        new Request('http://localhost:3000/api/auth/local-users', {
          method: 'POST',
          headers: { cookie: adminCookie, 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'oidc-created-user', password: 'strong-password-123', role: 'user' }),
        }),
      );
      expect(createRes.status).toBe(201);

      currentGroups = ['users'];
      currentSub = 'oidc-user-2';
      const userCookie = await signIn();
      const deniedRes = await getUsers(new Request('http://localhost:3000/api/auth/local-users', { headers: { cookie: userCookie } }));
      expect(deniedRes.status).toBe(403);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('logs the error name, not the minified class name, of a TypeError', async () => {
    vi.stubEnv('OIDC_ENABLED', 'true');
    vi.stubEnv('OIDC_ISSUER', 'https://down-idp.example.test');
    vi.stubEnv('OIDC_CLIENT_ID', 'template-client');
    class E extends TypeError {}
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new E('ECONNREFUSED'));
    const { log } = await import('../src/lib/server');
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const { GET: oidcLogin } = await import('../src/app/api/auth/oidc/login/route');
      const res = await oidcLogin(new Request('http://localhost:3000/api/auth/oidc/login'));
      expect(res.status).toBe(302);
      expect(warn).toHaveBeenCalledWith(
        'oidc handler error',
        expect.objectContaining({ step: 'login', errorClass: 'TypeError' }),
      );
    } finally {
      fetchMock.mockRestore();
      warn.mockRestore();
    }
  });

  it('redirects OIDC provider errors to /login?error=provider_unavailable', async () => {
    vi.stubEnv('OIDC_ENABLED', 'true');
    vi.stubEnv('OIDC_ISSUER', 'https://down-idp.example.test');
    vi.stubEnv('OIDC_CLIENT_ID', 'template-client');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'));
    try {
      const { GET: oidcLogin } = await import('../src/app/api/auth/oidc/login/route');
      const res = await oidcLogin(new Request('http://localhost:3000/api/auth/oidc/login'));
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('http://localhost:3000/login?error=provider_unavailable');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('supports OIDC_ISSUER_FILE and OIDC_CLIENT_ID_FILE in isTemplateOidcEnabled', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'af-oidc-file-'));
    try {
      const issuerFile = join(dir, 'oidc-issuer.txt');
      const clientIdFile = join(dir, 'oidc-client-id.txt');
      writeFileSync(issuerFile, 'https://file-idp.example.test\n');
      writeFileSync(clientIdFile, 'file-client-id\n');

      vi.stubEnv('OIDC_ENABLED', 'true');
      vi.stubEnv('OIDC_ISSUER', '');
      vi.stubEnv('OIDC_CLIENT_ID', '');
      vi.stubEnv('OIDC_ISSUER_FILE', issuerFile);
      vi.stubEnv('OIDC_CLIENT_ID_FILE', clientIdFile);

      const { isTemplateOidcEnabled } = await import('../src/lib/auth');
      expect(isTemplateOidcEnabled()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves /api/keys and /api/audit with real SQLite routes, RBAC, scope validation, 401, and CSRF 403', async () => {
    const adminPassword = 'admin-keys-password-123';
    const userPassword = 'user-keys-password-123';
    const adminHash = await hashPassword(adminPassword, { ...DEFAULT_SCRYPT_PARAMS, N: 1024 });
    vi.stubEnv('LOCAL_ADMIN_USERNAME', 'keys-admin');
    vi.stubEnv('LOCAL_ADMIN_PASSWORD_HASH', adminHash);

    const { POST: postLogin } = await import('../src/app/api/auth/login/route');
    const { POST: createUser } = await import('../src/app/api/auth/local-users/[[...path]]/route');
    const { GET: getKeys, POST: postKeys } = await import('../src/app/api/keys/route');
    const { DELETE: deleteKey } = await import('../src/app/api/keys/[id]/route');
    const { GET: getAudit } = await import('../src/app/api/audit/route');

    // Signed out -> 401 on /api/keys and /api/audit
    expect((await getKeys(new Request('http://localhost:3000/api/keys'))).status).toBe(401);
    expect((await getAudit(new Request('http://localhost:3000/api/audit'))).status).toBe(401);

    // Admin signs in
    const adminLogin = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'keys-admin', password: adminPassword }),
      }),
    );
    const adminCookie = extractCookiePair(adminLogin.headers.get('set-cookie'));

    // Foreign origin on POST /api/keys -> 403
    const foreignRes = await postKeys(
      new Request('http://localhost:3000/api/keys', {
        method: 'POST',
        headers: { cookie: adminCookie, origin: 'https://evil.example', 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'bad', scopes: [] }),
      }),
    );
    expect(foreignRes.status).toBe(403);

    // Admin creates a key, lists it, revokes it
    const createKeyRes = await postKeys(
      new Request('http://localhost:3000/api/keys', {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Admin Key', scopes: ['template:mcp:run'] }),
      }),
    );
    expect(createKeyRes.status).toBe(201);
    const createdKey = (await createKeyRes.json()) as { id: string; key: string };

    const listAdminKeys = await getKeys(new Request('http://localhost:3000/api/keys', { headers: { cookie: adminCookie } }));
    expect(listAdminKeys.status).toBe(200);
    expect(((await listAdminKeys.json()) as { items: { id: string }[] }).items.some((k) => k.id === createdKey.id)).toBe(true);

    const revokeRes = await deleteKey(
      new Request(`http://localhost:3000/api/keys/${createdKey.id}`, {
        method: 'DELETE',
        headers: { cookie: adminCookie },
      }),
    );
    expect(revokeRes.status).toBe(200);

    // Both create and revoke appear in /api/audit
    const auditRes = await getAudit(new Request('http://localhost:3000/api/audit', { headers: { cookie: adminCookie } }));
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as { items: { action: string }[] };
    const actions = auditBody.items.map((i) => i.action);
    expect(actions).toContain('api_key.create');
    expect(actions).toContain('api_key.revoke');

    // Normal user: 403 on /api/audit, sees only own keys, cannot grant disallowed scope
    const userRes = await createUser(
      new Request('http://localhost:3000/api/auth/local-users', {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'bob-keys', password: userPassword, role: 'user' }),
      }),
    );
    expect(userRes.status).toBe(201);
    const userLogin = await postLogin(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'bob-keys', password: userPassword }),
      }),
    );
    const userCookie = extractCookiePair(userLogin.headers.get('set-cookie'));

    expect((await getAudit(new Request('http://localhost:3000/api/audit', { headers: { cookie: userCookie } }))).status).toBe(403);

    const bobKeys = (await (await getKeys(new Request('http://localhost:3000/api/keys', { headers: { cookie: userCookie } }))).json()) as { items: { id: string }[] };
    expect(bobKeys.items.some((k) => k.id === createdKey.id)).toBe(false);

    const badScopeRes = await postKeys(
      new Request('http://localhost:3000/api/keys', {
        method: 'POST',
        headers: { cookie: userCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Bad Scope', scopes: ['not:a:template:scope'] }),
      }),
    );
    expect([400, 403]).toContain(badScopeRes.status);
  });
});

function hasRedisServer(): boolean {
  try {
    execFileSync('redis-server', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolvePort(port)));
    });
    server.on('error', reject);
  });
}

async function startRedisServer(port: number): Promise<ChildProcess> {
  const proc = spawn(
    'redis-server',
    ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'],
    { stdio: 'ignore' },
  );
  const probe = createRedisClientFromEnv({ REDIS_URL: `redis://127.0.0.1:${port}` });
  if (!probe) throw new Error('Expected Redis client for probe');
  try {
    await vi.waitFor(
      async () => {
        await probe.ping();
      },
      { timeout: 5000, interval: 50 },
    );
  } finally {
    probe.disconnect();
  }
  return proc;
}

async function stopRedisServer(proc: ChildProcess | undefined): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  await new Promise<void>((resolveStop) => {
    proc.once('exit', () => resolveStop());
    proc.kill('SIGTERM');
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }, 2000).unref();
  });
}

describe.skipIf(!hasRedisServer())('shared Redis login rate limiter', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('shares login attempt counts across two limiter instances on one temporary Redis', async () => {
    const port = await getFreePort();
    const redisProc = await startRedisServer(port);
    try {
      vi.stubEnv('REDIS_URL', `redis://127.0.0.1:${port}`);
      vi.stubEnv('LOCAL_LOGIN_RPM', '2');

      vi.resetModules();
      const { POST: loginA } = await import('../src/app/api/auth/login/route');
      vi.resetModules();
      const { POST: loginB } = await import('../src/app/api/auth/login/route');

      const attempt = (post: typeof loginA) =>
        post(
          new Request('http://localhost:3000/api/auth/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'redis-shared-user', password: 'wrong-password' }),
          }),
        );

      expect((await attempt(loginA)).status).toBe(401);
      expect((await attempt(loginB)).status).toBe(401);

      const limited = await attempt(loginA);
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    } finally {
      await stopRedisServer(redisProc);
    }
  });
});
