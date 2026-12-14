import BetterSqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SCRYPT_PARAMS,
  authenticateLocalUser,
  createActor,
  createCompositeLocalUserStore,
  createDbLocalUserStore,
  createInMemoryAuditStore,
  createLocalUsersRouter,
  hashPassword,
  type Actor,
  type LocalUserStore,
} from '../../src/auth/index.js';
import { runAdvisoryMigrations, sqliteSchema, type SqliteDbClient } from '../../src/db/index.js';

const FAST = { ...DEFAULT_SCRYPT_PARAMS, N: 1024 };

const openClients: SqliteDbClient[] = [];

async function setupRouter(options: {
  actor?: Actor | null;
  env?: NodeJS.ProcessEnv;
  maxBodyBytes?: number;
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

  let currentActor: Actor | null = options.actor ?? null;
  const router = createLocalUsersRouter({
    store,
    authenticate: () => currentActor,
    auditStore,
    env: options.env,
    scryptParams: FAST,
    maxBodyBytes: options.maxBodyBytes,
  });

  return {
    dbStore,
    store,
    auditStore,
    router,
    setActor(next: Actor | null) {
      currentActor = next;
    },
  };
}

afterEach(() => {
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

describe('localUsersRoutes', () => {
  it('returns 403 when LOCAL_LOGIN_ENABLED=false', async () => {
    const { router } = await setupRouter({
      actor: createActor({ subject: 'admin-1', roles: ['admin'] }),
      env: { LOCAL_LOGIN_ENABLED: 'false' },
    });

    const res = await router(jsonReq('/api/auth/local-users', 'GET'));
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'Local login is disabled' });
  });

  it('requires authentication (401) and admin role (403) on management routes', async () => {
    const { router, setActor } = await setupRouter();

    expect((await router(jsonReq('/api/auth/local-users', 'GET'))).status).toBe(401);

    setActor(createActor({ subject: 'user-1', roles: ['user'], authMethod: 'local' }));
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
    const adminActor = createActor({ subject: 'admin-1', roles: ['admin'], authMethod: 'local' });
    const { router, dbStore, auditStore } = await setupRouter({ actor: adminActor });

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
    const listBody = (await listRes.json()) as { users: Array<Record<string, unknown>> };
    expect(listBody.users).toHaveLength(1);
    expect('passwordHash' in listBody.users[0]!).toBe(false);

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

    setActor(createActor({ subject: tenantAAdmin.id, tenantId: 'tenant-a', roles: ['admin'], authMethod: 'local' }));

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
    const listBody = (await listRes.json()) as { users: Array<{ id: string }> };
    expect(listBody.users.map((u) => u.id)).toEqual([tenantAAdmin.id]);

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
    setActor(createActor({ subject: 'env:breakglass', roles: ['admin'], authMethod: 'local' }));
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
    setActor(createActor({ subject: alice.id, roles: ['user'], authMethod: 'local' }));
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
    const { router } = await setupRouter({
      actor: createActor({ subject: 'admin-1', roles: ['admin'] }),
      maxBodyBytes: 64,
    });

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
});
