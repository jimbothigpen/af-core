import BetterSqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SCRYPT_PARAMS,
  RateLimiter,
  authenticateLocalUser,
  createActor,
  createCompositeLocalUserStore,
  createDbLocalUserStore,
  createInMemoryAuditStore,
  createLocalUserSession,
  createLocalAuthHelpers,
  createLocalUsersRouter,
  createSessionManager,
  handleCreateLocalUser,
  handleListLocalUsers,
  handleSelfPasswordChange,
  hashPassword,
  resetLocalUsersRateLimit,
  type Actor,
  type LocalSessionActor,
  type LocalUserStore,
} from '../../src/auth/index.js';
import { runAdvisoryMigrations, sqliteSchema, type SqliteDbClient } from '../../src/db/index.js';

const FAST = { ...DEFAULT_SCRYPT_PARAMS, N: 1024 };

const openClients: SqliteDbClient[] = [];

async function setupRouter(options: {
  actor?: LocalSessionActor | null;
  env?: NodeJS.ProcessEnv;
  maxBodyBytes?: number;
  requireRevocationClaims?: boolean;
} = {}) {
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
  const store: LocalUserStore = createCompositeLocalUserStore({ dbStore, env: options.env });
  const auditStore = createInMemoryAuditStore();

  let currentActor: LocalSessionActor | null = options.actor ?? null;
  const router = createLocalUsersRouter({
    store,
    authenticate: () => currentActor,
    auditStore,
    env: options.env,
    scryptParams: FAST,
    maxBodyBytes: options.maxBodyBytes,
    requireRevocationClaims: options.requireRevocationClaims,
  });

  return {
    dbStore,
    store,
    auditStore,
    router,
    setActor(next: LocalSessionActor | null) {
      currentActor = next;
    },
  };
}

afterEach(() => {
  resetLocalUsersRateLimit();
  for (const client of openClients.splice(0)) {
    client.close();
  }
});

function jsonReq(path: string, method: string, body?: unknown, headers?: Record<string, string>): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

describe('local auth helpers', () => {
  it('awaits migration/bootstrap before resolving the store, shares default-env initialization, and resets it', async () => {
    const { dbStore } = await setupRouter({ env: {} });
    const events: string[] = [];
    const beforeOpenStore = vi.fn(async (env: NodeJS.ProcessEnv) => {
      events.push('migrate');
      await Promise.resolve();
      if (env.BOOTSTRAP_ADMIN_PASSWORD && (await dbStore.countUsers!()) === 0) {
        await dbStore.createFirstUser!({ username: env.BOOTSTRAP_ADMIN_USERNAME!, passwordHash: 'hash', role: 'admin' });
      }
      events.push('bootstrap');
    });
    const helpers = createLocalAuthHelpers({
      service: 'wiki',
      beforeOpenStore,
      resolveStore: (env) => {
        events.push('resolve');
        return createCompositeLocalUserStore({ dbStore, env });
      },
    });
    const [first, second] = await Promise.all([helpers.getLocalUserStore(), helpers.getLocalUserStore()]);
    expect(first).toBe(second);
    expect(events).toEqual(['migrate', 'bootstrap', 'resolve']);
    helpers.resetStoreCache();
    await helpers.getLocalUserStore();
    expect(beforeOpenStore).toHaveBeenCalledTimes(2);
    const env = { BOOTSTRAP_ADMIN_USERNAME: 'operator', BOOTSTRAP_ADMIN_PASSWORD: 'secret' };
    await helpers.getLocalUserStore(env);
    await helpers.getLocalUserStore(env);
    expect(beforeOpenStore).toHaveBeenCalledTimes(4);
    expect(await dbStore.findByUsername('operator')).toMatchObject({ role: 'admin' });
  });

  it('retries failed initialization without caching a rejected promise', async () => {
    const beforeOpenStore = vi.fn().mockRejectedValueOnce(new Error('migration failed')).mockResolvedValue(undefined);
    const helpers = createLocalAuthHelpers({ service: 'wiki', beforeOpenStore, resolveStore: () => null });
    await expect(helpers.getLocalUserStore()).rejects.toThrow('migration failed');
    await expect(helpers.getLocalUserStore()).resolves.toBeNull();
    expect(beforeOpenStore).toHaveBeenCalledTimes(2);
  });

  it('reads dynamic OIDC settings for sessions, capabilities, logout cookies, and router CSRF', async () => {
    const { store } = await setupRouter({ env: {} });
    let config = { enabled: true, publicUrl: 'https://first.example', sessionTtlSeconds: 42 };
    const getOidcConfig = vi.fn(() => config);
    const helpers = createLocalAuthHelpers({
      service: 'wiki', resolveStore: () => store, getOidcConfig,
      session: { secret: 's'.repeat(40) },
      localUsers: { authenticate: () => createActor({ subject: 'oidc-admin', authMethod: 'oidc', roles: ['admin'] }), scryptParams: FAST },
    });
    const sm = helpers.getSessionManager({});
    const session = await sm.create({ sub: 'alice' });
    expect(session.setCookie).toContain('Max-Age=42');
    expect(session.setCookie).toContain('Secure');
    expect(helpers.getLoginCapabilities({})).toEqual({ oidcEnabled: true, localEnabled: true });
    const create = (origin: string, username: string) => helpers.handleLocalUsersRequest(jsonReq('/api/auth/local-users', 'POST', { username, password: 'password-123' }, { origin, cookie: 'af_wiki_session=test' }), {});
    expect((await create('https://first.example', 'first')).status).toBe(201);
    config = { enabled: false, publicUrl: 'http://second.example', sessionTtlSeconds: 84 };
    expect(helpers.getLoginCapabilities({})).toEqual({ oidcEnabled: false, localEnabled: true });
    expect((await helpers.getSessionManager({}).create({ sub: 'alice' })).setCookie).toContain('Max-Age=84');
    expect((await create('https://first.example', 'old')).status).toBe(403);
    expect((await create('http://second.example', 'second')).status).toBe(201);
    const logout = await helpers.handleLogoutRequest(jsonReq('/api/auth/logout', 'POST'), {});
    expect(logout.status).toBe(204);
    expect(logout.headers.get('set-cookie')).not.toContain('Secure');
    expect(getOidcConfig).toHaveBeenCalled();
  });

  it('requires API-key admin scope regardless of roles, never falls back, and bypasses CSRF only on the key path', async () => {
    const { store, dbStore } = await setupRouter({ env: {} });
    const admin = await dbStore.createUser({ username: 'admin', passwordHash: 'hash', role: 'admin' });
    let keyActor: Actor | null = createActor({ subject: 'key', authMethod: 'api_key', roles: ['admin'], scopes: ['wiki:read'] });
    const authenticate = vi.fn(() => keyActor);
    const helpers = createLocalAuthHelpers({
      service: 'wiki', resolveStore: () => store, session: { secret: 's'.repeat(40) },
      apiKey: { authenticate, adminScope: 'wiki:admin' },
      localUsers: { scryptParams: FAST },
    });
    const sm = helpers.getSessionManager({});
    const cookie = createLocalUserSession(sm, admin).setCookie.split(';')[0]!;
    const mutate = (headers: Record<string, string>, username: string) => helpers.handleLocalUsersRequest(jsonReq('/api/auth/local-users', 'POST', { username, password: 'password-123' }, headers), {});
    expect((await mutate({ authorization: 'Bearer key', cookie }, 'denied')).status).toBe(403);
    keyActor = null;
    expect((await mutate({ authorization: 'Bearer bad', cookie }, 'invalid')).status).toBe(401);
    keyActor = createActor({ subject: 'key', authMethod: 'api_key', scopes: ['wiki:admin'] });
    expect((await mutate({ authorization: 'Bearer key', cookie, origin: 'https://evil.example' }, 'allowed')).status).toBe(201);
    keyActor = createActor({ subject: 'key', authMethod: 'api_key', roles: ['admin'], grants: ['wiki:admin'], scopes: ['other:admin'] });
    expect((await mutate({ 'x-api-key': 'key', cookie }, 'grants-denied')).status).toBe(403);
    for (const scope of ['wiki:*', '*']) {
      keyActor = createActor({ subject: 'key', authMethod: 'api_key', scopes: [scope] });
      expect((await mutate({ 'x-api-key': 'key', cookie, origin: 'https://evil.example' }, scope === '*' ? 'global' : 'service')).status).toBe(201);
    }
    expect((await mutate({ cookie, origin: 'https://evil.example' }, 'csrf')).status).toBe(403);
    expect((await mutate({ cookie }, 'session')).status).toBe(201);
    expect(authenticate).toHaveBeenCalledTimes(6);
  });
});

describe('localUsersRoutes', () => {
  it('returns 403 when LOCAL_LOGIN_ENABLED=false', async () => {
    const { router } = await setupRouter({
      actor: createActor({ subject: 'admin-1', roles: ['admin'] }),
      env: { LOCAL_LOGIN_ENABLED: 'false' },
    });

    const res = await router(jsonReq('/api/auth/local-users', 'GET'));
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'local_login_disabled', message: 'Local login is disabled' });
  });

  it('requires authentication (401) and admin role (403) on management routes', async () => {
    const { router, dbStore, setActor } = await setupRouter();

    expect((await router(jsonReq('/api/auth/local-users', 'GET'))).status).toBe(401);

    const regularUser = await dbStore.createUser({
      username: 'user-1',
      passwordHash: await hashPassword('password-123', FAST),
      role: 'user',
    });
    setActor({ ...createActor({ subject: regularUser.id, roles: ['user'], authMethod: 'local' }), issuedAtMs: Date.now() });
    expect((await router(jsonReq('/api/auth/local-users', 'GET'))).status).toBe(403);
    expect(
      (
        await router(
          jsonReq('/api/auth/local-users', 'POST', { username: 'bob', password: 'long-password' }),
        )
      ).status,
    ).toBe(403);
  });

  it('creates, lists, updates, resets password, and audits without leaking secrets', async () => {
    const { router, dbStore, auditStore, setActor } = await setupRouter();
    const seededAdmin = await dbStore.createUser({
      username: 'admin-1',
      passwordHash: await hashPassword('admin-password-1', FAST),
      role: 'admin',
    });
    setActor({ ...createActor({ subject: seededAdmin.id, roles: ['admin'], authMethod: 'local' }), issuedAtMs: Date.now() });

    // Create user
    const createRes = await router(
      jsonReq('/api/auth/local-users', 'POST', {
        username: 'alice',
        password: 'initial-password-1',
        role: 'user',
        email: 'alice@example.com',
        displayName: 'Alice',
      }),
    );
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get('cache-control')).toBe('no-store');
    const createdBody = (await createRes.json()) as { user: Record<string, unknown> };
    expect(createdBody.user.username).toBe('alice');
    expect(createdBody.user.role).toBe('user');
    expect('passwordHash' in createdBody.user).toBe(false);

    // Duplicate username returns 409
    const dupRes = await router(
      jsonReq('/api/auth/local-users', 'POST', {
        username: 'alice',
        password: 'another-password-1',
      }),
    );
    expect(dupRes.status).toBe(409);

    // List users
    const listRes = await router(jsonReq('/api/auth/local-users', 'GET'));
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { items: Array<Record<string, unknown>> };
    expect('users' in listBody).toBe(false);
    expect(listBody.items).toHaveLength(2);
    expect(listBody.items.map((u) => u.username)).toEqual(['admin-1', 'alice']);
    expect('passwordHash' in listBody.items[0]!).toBe(false);

    const aliceId = String(createdBody.user.id);

    // Update user
    const patchRes = await router(
      jsonReq(`/api/auth/local-users/${aliceId}`, 'PATCH', {
        role: 'admin',
        displayName: 'Alice Admin',
        isActive: false,
      }),
    );
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as { user: Record<string, unknown> };
    expect(patchBody.user.role).toBe('admin');
    expect(patchBody.user.displayName).toBe('Alice Admin');
    expect(patchBody.user.isActive).toBe(false);
    expect('passwordHash' in patchBody.user).toBe(false);

    // Admin reset password
    const resetRes = await router(
      jsonReq(`/api/auth/local-users/${aliceId}/reset-password`, 'POST', {
        newPassword: 'reset-password-2',
      }),
    );
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as { ok: boolean; user: Record<string, unknown> };
    expect(resetBody.ok).toBe(true);
    expect('passwordHash' in resetBody.user).toBe(false);

    // Re-enable alice and verify new password works
    await router(jsonReq(`/api/auth/local-users/${aliceId}`, 'PATCH', { isActive: true }));
    expect(await authenticateLocalUser(dbStore, { username: 'alice', password: 'reset-password-2' })).not.toBeNull();

    // Audit entries never contain plaintext passwords or scrypt hashes
    expect(auditStore.rows.map((r) => r.action)).toEqual([
      'local_user.created',
      'local_user.updated',
      'local_user.password_reset',
      'local_user.updated',
    ]);
    for (const row of auditStore.rows) {
      const serialized = JSON.stringify(row);
      expect(serialized).not.toContain('initial-password-1');
      expect(serialized).not.toContain('reset-password-2');
      expect(serialized).not.toContain('scrypt$');
    }
  });

  it('prevents admin self-disable and self-demotion and scopes operations to actor tenant', async () => {
    const { router, dbStore, setActor } = await setupRouter();
    const pw = await hashPassword('admin-secret-pw', FAST);
    const tenantAAdmin = await dbStore.createUser({
      username: 'admin-a',
      passwordHash: pw,
      role: 'admin',
      tenantId: 'tenant-a',
    });
    const tenantBUser = await dbStore.createUser({
      username: 'user-b',
      passwordHash: pw,
      role: 'user',
      tenantId: 'tenant-b',
    });

    setActor({
      ...createActor({ subject: tenantAAdmin.id, tenantId: 'tenant-a', roles: ['admin'], authMethod: 'local' }),
      issuedAtMs: Date.now(),
    });

    const selfDisable = await router(
      jsonReq(`/api/auth/local-users/${tenantAAdmin.id}`, 'PATCH', { isActive: false }),
    );
    expect(selfDisable.status).toBe(400);

    const selfDemote = await router(
      jsonReq(`/api/auth/local-users/${tenantAAdmin.id}`, 'PATCH', { role: 'user' }),
    );
    expect(selfDemote.status).toBe(400);

    // Tenant-A admin cannot see or mutate tenant-B user
    const listRes = await router(jsonReq('/api/auth/local-users', 'GET'));
    const listBody = (await listRes.json()) as { items: Array<{ id: string }> };
    expect('users' in listBody).toBe(false);
    expect(listBody.items.map((u) => u.id)).toEqual([tenantAAdmin.id]);

    const crossTenantPatch = await router(
      jsonReq(`/api/auth/local-users/${tenantBUser.id}`, 'PATCH', { role: 'admin' }),
    );
    expect(crossTenantPatch.status).toBe(404);
  });

  it('rejects mutating env break-glass accounts and enforces self-password-change rules', async () => {
    const envHash = await hashPassword('env-secret-pw', FAST);
    const { router, dbStore, setActor } = await setupRouter({
      env: {
        LOCAL_ADMIN_USERNAME: 'breakglass',
        LOCAL_ADMIN_PASSWORD_HASH: envHash,
      },
    });

    const userHash = await hashPassword('old-password-1', FAST);
    const alice = await dbStore.createUser({ username: 'alice', passwordHash: userHash, role: 'user' });

    // Admin cannot patch or reset env:breakglass
    setActor({ ...createActor({ subject: 'env:breakglass', roles: ['admin'], authMethod: 'local' }), issuedAtMs: Date.now() });
    expect(
      (await router(jsonReq('/api/auth/local-users/env:breakglass', 'PATCH', { isActive: false }))).status,
    ).toBe(403);
    expect(
      (
        await router(
          jsonReq('/api/auth/local-users/env:breakglass/reset-password', 'POST', {
            newPassword: 'new-password-1',
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await router(
          jsonReq('/api/auth/local-users/password', 'POST', {
            currentPassword: 'env-secret-pw',
            newPassword: 'new-password-1',
          }),
        )
      ).status,
    ).toBe(403);

    // OIDC user cannot change local password
    setActor(createActor({ subject: 'oidc-sub-1', roles: ['user'], authMethod: 'oidc' }));
    expect(
      (
        await router(
          jsonReq('/api/auth/local-users/password', 'POST', {
            currentPassword: 'old-password-1',
            newPassword: 'new-password-1',
          }),
        )
      ).status,
    ).toBe(403);

    // Local non-admin user fails with wrong currentPassword (401), then succeeds with right one (200)
    setActor({ ...createActor({ subject: alice.id, roles: ['user'], authMethod: 'local' }), issuedAtMs: Date.now() });
    expect(
      (
        await router(
          jsonReq('/api/auth/local-users/password', 'POST', {
            currentPassword: 'wrong-password',
            newPassword: 'brand-new-password',
          }),
        )
      ).status,
    ).toBe(401);

    const okRes = await router(
      jsonReq('/api/auth/local-users/password', 'POST', {
        currentPassword: 'old-password-1',
        newPassword: 'brand-new-password',
      }),
    );
    expect(okRes.status).toBe(200);
    expect(await authenticateLocalUser(dbStore, { username: 'alice', password: 'brand-new-password' })).not.toBeNull();
  });

  it('rejects oversized bodies (413), short passwords (400), and cross-site Origins (403)', async () => {
    const { router, dbStore, setActor } = await setupRouter({
      maxBodyBytes: 64,
    });
    const seededAdmin = await dbStore.createUser({
      username: 'admin-1',
      passwordHash: await hashPassword('admin-password-1', FAST),
      role: 'admin',
    });
    setActor({ ...createActor({ subject: seededAdmin.id, roles: ['admin'], authMethod: 'local' }), issuedAtMs: Date.now() });

    const tooLarge = await router(
      jsonReq('/api/auth/local-users', 'POST', {
        username: 'alice',
        password: 'x'.repeat(100),
      }),
    );
    expect(tooLarge.status).toBe(413);

    const shortPw = await router(
      jsonReq('/api/auth/local-users', 'POST', {
        username: 'a',
        password: '123',
      }),
    );
    expect(shortPw.status).toBe(400);

    const csrfRes = await router(
      new Request('http://localhost/api/auth/local-users', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://evil.example',
        },
        body: JSON.stringify({ username: 'bob', password: 'long-password' }),
      }),
    );
    expect(csrfRes.status).toBe(403);
  });

  it('CORE-001 (P1): revokes disabled/demoted admin and password-reset sessions immediately', async () => {
    const { store, dbStore } = await setupRouter();
    const sm = createSessionManager({ service: 'af-x', secret: 's'.repeat(40) });
    const alice = await dbStore.createUser({
      username: 'alice',
      passwordHash: await hashPassword('password-123', FAST),
      role: 'admin',
    });
    const bob = await dbStore.createUser({
      username: 'bob',
      passwordHash: await hashPassword('password-123', FAST),
      role: 'admin',
    });

    // Proof P1 scenario: custom authenticate returning stale roles from cookie.
    const staleAuthenticate = (req: Request): LocalSessionActor | null => {
      const p = sm.get(req);
      return p
        ? {
            subject: p.sub,
            roles: (p.data?.roles as string[] | undefined) ?? [],
            authMethod: 'local',
            tenantId: p.tenantId,
            ...(typeof p.data?.sessionVersion === 'number' ? { sessionVersion: p.data.sessionVersion } : {}),
            ...(typeof p.data?.issuedAtMs === 'number' ? { issuedAtMs: p.data.issuedAtMs } : {}),
            tokenIat: p.iat,
          }
        : null;
    };
    const customOpts = { store, authenticate: staleAuthenticate, csrf: false as const, scryptParams: FAST };
    const bobCookie = sm.create({ sub: bob.id, roles: ['admin'] }).setCookie.split(';')[0]!;
    const reqFor = (cookie: string, method: string, body?: unknown) =>
      new Request('http://localhost/api/auth/local-users', {
        method,
        headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });

    await store.updateUser?.(bob.id, { isActive: false, role: 'user' });
    expect((await handleListLocalUsers(reqFor(bobCookie, 'GET'), customOpts)).status).toBe(401);
    expect(
      (await handleCreateLocalUser(reqFor(bobCookie, 'POST', { username: 'mallory', password: 'password-123', role: 'admin' }), customOpts))
        .status,
    ).toBe(401);

    // Built-in sessionManager authenticator revokes on admin password reset and demotion.
    const sessionOpts = { store, sessionManager: sm, csrf: false as const, scryptParams: FAST };
    const aliceSession = createLocalUserSession(sm, alice);
    const aliceCookie = aliceSession.setCookie.split(';')[0]!;
    expect((await handleListLocalUsers(reqFor(aliceCookie, 'GET'), sessionOpts)).status).toBe(200);

    await store.setPassword?.(alice.id, await hashPassword('new-admin-pw', FAST));
    expect((await handleListLocalUsers(reqFor(aliceCookie, 'GET'), sessionOpts)).status).toBe(401);
    expect(
      (await handleCreateLocalUser(reqFor(aliceCookie, 'POST', { username: 'mallory', password: 'password-123', role: 'admin' }), sessionOpts))
        .status,
    ).toBe(401);

    // Fresh session after re-login succeeds.
    const freshAlice = (await store.findById?.(alice.id))!;
    const freshCookie = createLocalUserSession(sm, freshAlice).setCookie.split(';')[0]!;
    expect((await handleListLocalUsers(reqFor(freshCookie, 'GET'), sessionOpts)).status).toBe(200);

    // Demoting active admin revokes existing session (401 via sessionManager) and overrides stale cookie role (403 via custom authenticate).
    await store.updateUser?.(freshAlice.id, { role: 'user' });
    expect((await handleListLocalUsers(reqFor(freshCookie, 'GET'), sessionOpts)).status).toBe(401);
    const staleDemotedCookie = sm
      .create({ sub: freshAlice.id, roles: ['admin'], issuedAtMs: Date.now() + 10 })
      .setCookie.split(';')[0]!;
    expect((await handleListLocalUsers(reqFor(staleDemotedCookie, 'GET'), customOpts)).status).toBe(403);
  });

  it('CORE-004 (P3): blocks break-glass username creation with 409 and preserves break-glass login', async () => {
    const env = {
      LOCAL_ADMIN_USERNAME: 'admin',
      LOCAL_ADMIN_PASSWORD_HASH: await hashPassword('break-glass-pw', FAST),
    };
    const { router, store, dbStore, setActor } = await setupRouter({ env });
    const operator = await dbStore.createUser({
      username: 'operator',
      passwordHash: await hashPassword('operator-pw-1', FAST),
      role: 'admin',
    });
    setActor({ ...createActor({ subject: operator.id, roles: ['admin'], authMethod: 'local' }), issuedAtMs: Date.now() });

    const before = await authenticateLocalUser(
      store,
      { username: 'admin', password: 'break-glass-pw' },
      { rehashOnLogin: false, dummyParams: FAST },
    );
    expect(before?.id).toBe('env:admin');

    const conflict = await router(
      jsonReq('/api/auth/local-users', 'POST', { username: 'admin', password: 'other-password', role: 'user' }),
    );
    expect(conflict.status).toBe(409);

    const caseConflict = await router(
      jsonReq('/api/auth/local-users', 'POST', { username: 'Admin', password: 'other-password', role: 'user' }),
    );
    expect(caseConflict.status).toBe(409);

    const after = await authenticateLocalUser(
      store,
      { username: 'admin', password: 'break-glass-pw' },
      { rehashOnLogin: false, dummyParams: FAST },
    );
    expect(after?.id).toBe('env:admin');
  });

  it('CORE-006 (P4): rate-limits self password change and admin routes before scrypt work', async () => {
    const { store, dbStore } = await setupRouter();
    const sm = createSessionManager({ service: 'af-x', secret: 's'.repeat(40) });
    const alice = await dbStore.createUser({
      username: 'alice',
      passwordHash: await hashPassword('password-123', FAST),
      role: 'admin',
    });
    const limiter = new RateLimiter(60_000);
    const findByIdSpy = vi.spyOn(store, 'findById');
    const opts = {
      store,
      sessionManager: sm,
      csrf: false as const,
      scryptParams: FAST,
      rateLimiter: limiter,
      selfPasswordRpm: 5,
      adminRpm: 3,
      trustProxy: 1,
    };
    const cookie = createLocalUserSession(sm, alice).setCookie.split(';')[0]!;

    const statuses: number[] = [];
    let limitedResponse: Response | undefined;
    for (let i = 0; i < 40; i += 1) {
      const res = await handleSelfPasswordChange(
        new Request('http://localhost/api/auth/local-users/password', {
          method: 'POST',
          headers: {
            cookie,
            'content-type': 'application/json',
            'x-forwarded-for': '203.0.113.10',
          },
          body: JSON.stringify({ currentPassword: `guess-${i}`, newPassword: 'password-456' }),
        }),
        opts,
      );
      statuses.push(res.status);
      if (res.status === 429 && !limitedResponse) limitedResponse = res;
    }

    expect(statuses.filter((s) => s === 401)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(35);
    expect(limitedResponse?.headers.get('retry-after')).toBeTruthy();
    expect(limitedResponse?.headers.get('x-ratelimit-limit')).toBe('5');
    expect(limitedResponse?.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(limitedResponse?.headers.get('x-ratelimit-reset')).toBeTruthy();
    // 40 calls: 1 findById in guardRequest per call, and NEVER a second findById inside handleSelfPasswordChange on 429s.
    expect(findByIdSpy).toHaveBeenCalledTimes(40 + 5);

    // Different trusted client IP gets its own bucket.
    const otherIpRes = await handleSelfPasswordChange(
      new Request('http://localhost/api/auth/local-users/password', {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.99',
        },
        body: JSON.stringify({ currentPassword: 'wrong', newPassword: 'password-456' }),
      }),
      opts,
    );
    expect(otherIpRes.status).toBe(401);

    // Admin routes enforce adminRpm too.
    for (let i = 0; i < 3; i += 1) {
      const ok = await handleListLocalUsers(
        new Request('http://localhost/api/auth/local-users', {
          method: 'GET',
          headers: { cookie, 'x-forwarded-for': '203.0.113.10' },
        }),
        opts,
      );
      expect(ok.status).toBe(200);
    }
    const adminLimited = await handleListLocalUsers(
      new Request('http://localhost/api/auth/local-users', {
        method: 'GET',
        headers: { cookie, 'x-forwarded-for': '203.0.113.10' },
      }),
      opts,
    );
    expect(adminLimited.status).toBe(429);
    expect(adminLimited.headers.get('retry-after')).toBeTruthy();
    expect(adminLimited.headers.get('x-ratelimit-limit')).toBe('3');
    expect(adminLimited.headers.get('x-ratelimit-remaining')).toBe('0');
  });

  it('CORE-023: rejects local actors without revocation claims with 401 by default and honours opt-out', async () => {
    const { router, dbStore, setActor } = await setupRouter();
    const admin = await dbStore.createUser({
      username: 'claims-admin',
      passwordHash: await hashPassword('password-123', FAST),
      role: 'admin',
    });

    // Local actor missing sessionVersion / issuedAtMs / tokenIat / iat is rejected by default.
    setActor(createActor({ subject: admin.id, roles: ['admin'], authMethod: 'local' }));
    expect((await router(jsonReq('/api/auth/local-users', 'GET'))).status).toBe(401);

    // Explicit opt-out allows legacy custom authenticators without claims.
    const legacySetup = await setupRouter({
      actor: createActor({ subject: admin.id, roles: ['admin'], authMethod: 'local' }),
      requireRevocationClaims: false,
    });
    const legacyAdmin = await legacySetup.dbStore.createUser({
      username: 'legacy-admin',
      passwordHash: await hashPassword('password-123', FAST),
      role: 'admin',
    });
    legacySetup.setActor(createActor({ subject: legacyAdmin.id, roles: ['admin'], authMethod: 'local' }));
    expect((await legacySetup.router(jsonReq('/api/auth/local-users', 'GET'))).status).toBe(200);
  });

  it('CORE-026: never looks up local_users or elevates role when authMethod is missing or non-local', async () => {
    const { router, store, dbStore, setActor } = await setupRouter();
    const carol = await dbStore.createUser({
      username: 'carol@example.com',
      passwordHash: await hashPassword('carol-pw-123', FAST),
      role: 'admin',
    });

    const findByIdSpy = vi.spyOn(store, 'findById');
    const findByUsernameSpy = vi.spyOn(store, 'findByUsername');

    // Actor without authMethod (e.g. from a token with { sub: 'carol@example.com' } and no authMethod)
    // must fail closed (401) and NEVER look up local_users or inherit Carol's admin role.
    setActor(createActor({ subject: 'carol@example.com' }));
    expect((await router(jsonReq('/api/auth/local-users', 'GET'))).status).toBe(401);
    expect((await router(jsonReq('/api/auth/local-users/password', 'POST', { currentPassword: 'x', newPassword: 'new-password-1' }))).status).toBe(401);
    expect(findByIdSpy).not.toHaveBeenCalled();
    expect(findByUsernameSpy).not.toHaveBeenCalled();

    // Even when carrying revocation claims, missing authMethod still fails closed without DB lookup.
    setActor({ ...createActor({ subject: 'carol@example.com', roles: ['admin'] }), issuedAtMs: Date.now() });
    expect((await router(jsonReq('/api/auth/local-users', 'GET'))).status).toBe(401);
    expect(findByIdSpy).not.toHaveBeenCalled();
    expect(findByUsernameSpy).not.toHaveBeenCalled();

    // Also test matching Carol's DB id without authMethod or with non-local authMethod.
    setActor(createActor({ subject: carol.id, authMethod: 'oidc', roles: ['user'] }));
    expect((await router(jsonReq('/api/auth/local-users', 'GET'))).status).toBe(403);
    expect(findByIdSpy).not.toHaveBeenCalled();
    expect(findByUsernameSpy).not.toHaveBeenCalled();
  });

  it('CORE-024: rotating LOCAL_ADMIN_PASSWORD_HASH invalidates prior break-glass cookies via localUsersRoutes', async () => {
    const hashV1 = await hashPassword('break-glass-v1', FAST);
    const hashV2 = await hashPassword('break-glass-v2', FAST);
    const env: NodeJS.ProcessEnv = {
      LOCAL_ADMIN_USERNAME: 'admin',
      LOCAL_ADMIN_PASSWORD_HASH: hashV1,
    };
    const { store } = await setupRouter({ env });
    const sm = createSessionManager({ service: 'af-x', secret: 's'.repeat(40) });
    const bgUser = await authenticateLocalUser(store, { username: 'admin', password: 'break-glass-v1' }, { rehashOnLogin: false, dummyParams: FAST });
    expect(bgUser?.id).toBe('env:admin');
    expect(typeof bgUser?.sessionVersion).toBe('number');
    expect(bgUser!.sessionVersion!).toBeGreaterThan(0);

    const cookie = createLocalUserSession(sm, bgUser!).setCookie.split(';')[0]!;
    const req = new Request('http://localhost/api/auth/local-users', {
      method: 'GET',
      headers: { cookie },
    });
    expect((await handleListLocalUsers(req, { store, sessionManager: sm, env })).status).toBe(200);

    // Rotate LOCAL_ADMIN_PASSWORD_HASH: prior cookie must now be rejected with 401.
    env.LOCAL_ADMIN_PASSWORD_HASH = hashV2;
    expect((await handleListLocalUsers(req, { store, sessionManager: sm, env })).status).toBe(401);
  });

  it('CORE-032: custom authenticate omitting authMethod fails closed (401) while explicit non-local admin passes (200)', async () => {
    const { store, dbStore } = await setupRouter();
    const bob = await dbStore.createUser({
      username: 'bob',
      passwordHash: await hashPassword('password-123', FAST),
      role: 'admin',
    });
    await store.updateUser?.(bob.id, { isActive: false, role: 'user' });

    const findByIdSpy = vi.spyOn(store, 'findById');
    const findByUsernameSpy = vi.spyOn(store, 'findByUsername');

    let returnedActor: Actor | null = { subject: bob.id, tenantId: 'default', roles: ['admin'] };
    const opts = {
      store,
      authenticate: () => returnedActor,
      csrf: false as const,
      scryptParams: FAST,
    };
    const reqFor = (method: string, body?: unknown) =>
      new Request('http://localhost/api/auth/local-users', {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });

    // Actor omitting authMethod enters store revalidation and fails closed with 401 (no DB lookup).
    expect((await handleListLocalUsers(reqFor('GET'), opts)).status).toBe(401);
    expect(
      (await handleCreateLocalUser(reqFor('POST', { username: 'mallory', password: 'password-123', role: 'admin' }), opts))
        .status,
    ).toBe(401);

    // Even with revocation claims present and requireRevocationClaims=false, omitting authMethod still fails closed with 401.
    returnedActor = {
      ...createActor({ subject: bob.id, tenantId: 'default', roles: ['admin'] }),
      sessionVersion: 1,
      issuedAtMs: Date.now(),
    } as LocalSessionActor;
    expect((await handleListLocalUsers(reqFor('GET'), { ...opts, requireRevocationClaims: false })).status).toBe(401);
    expect(findByIdSpy).not.toHaveBeenCalled();
    expect(findByUsernameSpy).not.toHaveBeenCalled();

    // Explicit non-local actor (e.g. OIDC admin) still passes cleanly.
    returnedActor = { subject: 'oidc-admin', tenantId: 'default', authMethod: 'oidc', roles: ['admin'] };
    expect((await handleListLocalUsers(reqFor('GET'), opts)).status).toBe(200);
  });

  it('core-123: returns 501 {error:"unsupported"} and changes nothing when store lacks updateUser and patch holds more than isActive', async () => {
    const { store, dbStore, auditStore } = await setupRouter();
    const admin = await dbStore.createUser({
      username: 'admin-1',
      passwordHash: await hashPassword('admin-password-1', FAST),
      role: 'admin',
    });
    const alice = await dbStore.createUser({
      username: 'alice',
      passwordHash: await hashPassword('alice-password-1', FAST),
      role: 'user',
      isActive: true,
    });

    const reducedStore: LocalUserStore = {
      findByUsername: store.findByUsername.bind(store),
      findById: store.findById!.bind(store),
      listUsers: store.listUsers!.bind(store),
      createUser: store.createUser.bind(store),
      setActive: store.setActive!.bind(store),
      setPassword: store.setPassword!.bind(store),
    };
    const setActiveSpy = vi.spyOn(reducedStore, 'setActive');

    const router = createLocalUsersRouter({
      store: reducedStore,
      authenticate: () => ({
        ...createActor({ subject: admin.id, roles: ['admin'], authMethod: 'local' }),
        issuedAtMs: Date.now(),
      }),
      auditStore,
      scryptParams: FAST,
    });

    const res = await router(
      jsonReq(`/api/auth/local-users/${alice.id}`, 'PATCH', {
        role: 'admin',
        isActive: false,
      }),
    );
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: 'unsupported' });
    expect(setActiveSpy).not.toHaveBeenCalled();

    const unchanged = await dbStore.findById?.(alice.id);
    expect(unchanged?.role).toBe('user');
    expect(unchanged?.isActive).toBe(true);
    expect(auditStore.rows).toHaveLength(0);

    // isActive-only patch still uses setActive on the reduced store.
    const activeOnlyRes = await router(
      jsonReq(`/api/auth/local-users/${alice.id}`, 'PATCH', {
        isActive: false,
      }),
    );
    expect(activeOnlyRes.status).toBe(200);
    expect(setActiveSpy).toHaveBeenCalledTimes(1);
    const deactivated = await dbStore.findById?.(alice.id);
    expect(deactivated?.isActive).toBe(false);
    expect(deactivated?.role).toBe('user');
  });

  it('returns 404 for malformed percent-encoding in user address', async () => {
    const { router, dbStore, setActor } = await setupRouter();
    const admin = await dbStore.createUser({
      username: 'admin-1',
      passwordHash: await hashPassword('admin-password-1', FAST),
      role: 'admin',
    });
    setActor({
      ...createActor({ subject: admin.id, roles: ['admin'], authMethod: 'local' }),
      issuedAtMs: Date.now(),
    });

    const getRes = await router(jsonReq('/api/auth/local-users/%E0%A4%A', 'GET'));
    expect(getRes.status).toBe(404);
    expect(await getRes.json()).toEqual({ error: 'not_found' });

    const patchRes = await router(
      jsonReq('/api/auth/local-users/%E0%A4%A', 'PATCH', { isActive: false }),
    );
    expect(patchRes.status).toBe(404);
    expect(await patchRes.json()).toEqual({ error: 'not_found' });

    const resetRes = await router(
      jsonReq('/api/auth/local-users/%E0%A4%A/reset-password', 'POST', {
        newPassword: 'new-password-1',
      }),
    );
    expect(resetRes.status).toBe(404);
    expect(await resetRes.json()).toEqual({ error: 'not_found' });
  });

  it('with `service`, accepts `<svc>:admin`, `<svc>:*`, and `*` via Bearer without CSRF, rejects `<svc>:config:write` and `other:admin` with 403, and keeps self-password local-only', async () => {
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
    const store: LocalUserStore = createCompositeLocalUserStore({ dbStore });
    const auditStore = createInMemoryAuditStore();

    const makeRouter = (service?: string) =>
      createLocalUsersRouter({
        store,
        service,
        authenticate: (req) => {
          const token = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
          if (!token) return null;
          const [field, scope] = token.split('|');
          return createActor({
            subject: `key-${token}`,
            authMethod: 'api_key',
            roles: ['user'],
            ...(field === 'grants' ? { grants: [scope!] } : { scopes: [scope!] }),
          });
        },
        auditStore,
        scryptParams: FAST,
      });

    const router = makeRouter('svc');
    const bearer = (scope: string, field: 'scopes' | 'grants' = 'scopes') => ({
      authorization: `Bearer ${field}|${scope}`,
    });

    // <svc>:admin, <svc>:*, and * (in scopes or grants) can list and mutate without Origin/Sec-Fetch-Site.
    for (const [field, scope] of [
      ['scopes', 'svc:admin'],
      ['grants', 'svc:admin'],
      ['scopes', 'svc:*'],
      ['scopes', '*'],
    ] as const) {
      expect((await router(jsonReq('/api/auth/local-users', 'GET', undefined, bearer(scope, field)))).status).toBe(200);
    }

    const createRes = await router(
      jsonReq(
        '/api/auth/local-users',
        'POST',
        { username: 'alice', password: 'initial-password-1', role: 'user' },
        bearer('svc:admin'),
      ),
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { user: { id: string } };

    const updateRes = await router(
      jsonReq(
        `/api/auth/local-users/${created.user.id}`,
        'PATCH',
        { displayName: 'Alice' },
        bearer('svc:admin'),
      ),
    );
    expect(updateRes.status).toBe(200);

    const resetRes = await router(
      jsonReq(
        `/api/auth/local-users/${created.user.id}/reset-password`,
        'POST',
        { newPassword: 'reset-password-1' },
        bearer('svc:admin'),
      ),
    );
    expect(resetRes.status).toBe(200);

    // Own-account password change still requires a local user.
    const selfRes = await router(
      jsonReq(
        '/api/auth/local-users/password',
        'POST',
        { currentPassword: 'reset-password-1', newPassword: 'another-password-1' },
        bearer('svc:admin'),
      ),
    );
    expect(selfRes.status).toBe(403);

    // <svc>:config:write, other:admin, other:*, and plain admin get 403.
    for (const denied of ['svc:config:write', 'other:admin', 'other:*', 'admin']) {
      expect((await router(jsonReq('/api/auth/local-users', 'GET', undefined, bearer(denied)))).status).toBe(403);
      expect(
        (
          await router(
            jsonReq(
              '/api/auth/local-users',
              'POST',
              { username: 'bob', password: 'initial-password-1' },
              bearer(denied),
            ),
          )
        ).status,
      ).toBe(403);
    }

    // Without `service`, nothing changes: svc:admin and * are still 403.
    const noServiceRouter = makeRouter(undefined);
    for (const scope of ['svc:admin', '*']) {
      expect(
        (await noServiceRouter(jsonReq('/api/auth/local-users', 'GET', undefined, bearer(scope)))).status,
      ).toBe(403);
    }
  });

  describe('last active admin', () => {
    const ENV_ADMIN: NodeJS.ProcessEnv = {
      LOCAL_ADMIN_USERNAME: 'breakglass',
      LOCAL_ADMIN_PASSWORD_HASH: 'scrypt$unused',
    };
    const changes = [{ isActive: false }, { role: 'user' }] as const;

    const externalAdmin = (authMethod: 'api_key' | 'oidc') =>
      createActor({ subject: `${authMethod}-admin`, authMethod, roles: ['admin'] });

    async function seed(names: string[], env: NodeJS.ProcessEnv = {}) {
      const ctx = await setupRouter({ actor: externalAdmin('api_key'), env });
      const passwordHash = await hashPassword('admin-password-1', FAST);
      const admins = [];
      for (const username of names) {
        admins.push(await ctx.dbStore.createUser({ username, passwordHash, role: 'admin' }));
      }
      const activeAdmins = async () =>
        (await ctx.dbStore.listUsers!()).filter((u) => u.isActive && u.role === 'admin');
      return { ...ctx, admins, activeAdmins };
    }

    const patch = (router: (req: Request) => Promise<Response>, id: string, body: unknown) =>
      router(jsonReq(`/api/auth/local-users/${id}`, 'PATCH', body));

    /** A custom store offering only the older mutation methods. */
    const customStore = (store: LocalUserStore, mutation: 'updateUser' | 'setActive'): LocalUserStore => ({
      findByUsername: store.findByUsername.bind(store),
      findById: store.findById!.bind(store),
      listUsers: store.listUsers!.bind(store),
      createUser: store.createUser.bind(store),
      ...(mutation === 'updateUser'
        ? { updateUser: store.updateUser!.bind(store) }
        : { setActive: store.setActive!.bind(store) }),
    });

    for (const authMethod of ['api_key', 'oidc'] as const) {
      it(`returns 409 and changes nothing when an ${authMethod} admin disables or demotes it`, async () => {
        const { router, dbStore, auditStore, setActor, admins } = await seed(['admin-1']);
        setActor(externalAdmin(authMethod));
        const before = await dbStore.findById!(admins[0]!.id);

        for (const body of changes) {
          const res = await patch(router, admins[0]!.id, body);
          expect(res.status).toBe(409);
          expect(await res.json()).toMatchObject({ error: 'last_active_admin' });
        }

        expect(await dbStore.findById!(admins[0]!.id)).toEqual(before);
        expect(auditStore.rows).toHaveLength(0);
      });
    }

    it('does not count inactive admins or regular users', async () => {
      const { router, dbStore, admins } = await seed(['admin-1']);
      const passwordHash = admins[0]!.passwordHash;
      await dbStore.createUser({ username: 'off', passwordHash, role: 'admin', isActive: false });
      await dbStore.createUser({ username: 'bob', passwordHash, role: 'user' });
      expect((await patch(router, admins[0]!.id, { isActive: false })).status).toBe(409);
    });

    it('still allows changes that keep it an active admin', async () => {
      const { router, admins } = await seed(['admin-1']);
      const res = await patch(router, admins[0]!.id, { role: 'admin', isActive: true, displayName: 'One' });
      expect(res.status).toBe(200);
    });

    for (const body of changes) {
      it(`keeps one active admin under concurrent ${JSON.stringify(body)} requests`, async () => {
        const { router, admins, activeAdmins } = await seed(['admin-1', 'admin-2']);
        const results = await Promise.all(admins.map((admin) => patch(router, admin.id, body)));
        expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(await activeAdmins()).toHaveLength(1);
      });
    }

    for (const mutation of ['updateUser', 'setActive'] as const) {
      it(`guards a custom store that offers only ${mutation}, also under concurrency`, async () => {
        const { store, admins, activeAdmins } = await seed(['admin-1', 'admin-2']);
        const router = createLocalUsersRouter({
          store: customStore(store, mutation),
          authenticate: () => externalAdmin('api_key'),
          scryptParams: FAST,
        });
        const results = await Promise.all(admins.map((admin) => patch(router, admin.id, { isActive: false })));
        expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(await activeAdmins()).toHaveLength(1);
      });
    }

    for (const body of changes) {
      it(`allows ${JSON.stringify(body)} when another active DB admin exists`, async () => {
        const { router, admins } = await seed(['admin-1', 'admin-2']);
        expect((await patch(router, admins[0]!.id, body)).status).toBe(200);
      });

      it(`allows ${JSON.stringify(body)} when an active env admin exists`, async () => {
        const { router, admins } = await seed(['admin-1'], ENV_ADMIN);
        expect((await patch(router, admins[0]!.id, body)).status).toBe(200);
      });
    }

    it('does not count a switched-off env admin, or the env admin in another tenant', async () => {
      const off = await seed(['admin-1'], { ...ENV_ADMIN, LOCAL_ADMIN_ENABLED: 'false' });
      expect((await patch(off.router, off.admins[0]!.id, { isActive: false })).status).toBe(409);

      const other = await seed([], ENV_ADMIN);
      const admin = await other.dbStore.createUser({
        username: 'admin-a',
        passwordHash: 'scrypt$unused',
        role: 'admin',
        tenantId: 'tenant-a',
      });
      other.setActor(
        createActor({ subject: 'key', authMethod: 'api_key', roles: ['admin'], tenantId: 'tenant-a' }),
      );
      expect((await patch(other.router, admin.id, { isActive: false })).status).toBe(409);
    });
  });
});
