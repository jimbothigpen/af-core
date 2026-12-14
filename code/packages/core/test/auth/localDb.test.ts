import BetterSqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SCRYPT_PARAMS,
  LEGACY_SCRYPT_PARAMS,
  LocalUserConflictError,
  LocalUserReadOnlyError,
  authenticateLocalUser,
  createCompositeLocalUserStore,
  createDbLocalUserStore,
  hasLocalUserSourceAsync,
  hashPassword,
  parsePasswordHash,
  resolveLocalUserStore,
  toPublicLocalUser,
  verifyPassword,
} from '../../src/auth/index.js';
import { runAdvisoryMigrations, sqliteSchema, type SqliteDbClient } from '../../src/db/index.js';

const FAST = { ...DEFAULT_SCRYPT_PARAMS, N: 1024 };

const openClients: SqliteDbClient[] = [];

async function createMemorySqliteClient(): Promise<SqliteDbClient> {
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
  return client;
}

afterEach(() => {
  for (const client of openClients.splice(0)) {
    client.close();
  }
});

describe('createDbLocalUserStore (SQLite)', () => {
  it('creates, lists, counts, updates, and authenticates local users', async () => {
    const client = await createMemorySqliteClient();
    const store = createDbLocalUserStore(client);

    expect(await store.countUsers?.()).toBe(0);

    const pwHash = await hashPassword('hunter2-secret', FAST);
    const created = await store.createUser({
      username: 'alice',
      passwordHash: pwHash,
      role: 'admin',
      email: 'alice@example.com',
      displayName: 'Alice Example',
    });

    expect(created.id).toBeTruthy();
    expect(created.tenantId).toBe('default');
    expect(created.role).toBe('admin');
    expect(created.isActive).toBe(true);
    expect(created.email).toBe('alice@example.com');
    expect(created.displayName).toBe('Alice Example');

    const pub = toPublicLocalUser(created);
    expect('passwordHash' in pub).toBe(false);

    expect(await store.countUsers?.()).toBe(1);
    expect((await store.listUsers?.())?.map((u) => u.username)).toEqual(['alice']);
    expect((await store.findById?.(created.id))?.username).toBe('alice');

    const authed = await authenticateLocalUser(store, { username: 'alice', password: 'hunter2-secret' });
    expect(authed?.id).toBe(created.id);

    const updated = await store.updateUser?.(created.id, { displayName: 'Alice Updated', role: 'user' });
    expect(updated?.displayName).toBe('Alice Updated');
    expect(updated?.role).toBe('user');

    await store.setActive?.(created.id, false);
    expect(await authenticateLocalUser(store, { username: 'alice', password: 'hunter2-secret' })).toBeNull();

    await store.setActive?.(created.id, true);
    const nextHash = await hashPassword('new-secret-pw', FAST);
    await store.setPassword?.(created.id, nextHash);
    expect(await authenticateLocalUser(store, { username: 'alice', password: 'hunter2-secret' })).toBeNull();
    expect((await authenticateLocalUser(store, { username: 'alice', password: 'new-secret-pw' }))?.id).toBe(
      created.id,
    );
  });

  it('rejects duplicate usernames within the same tenant with LocalUserConflictError and isolates tenants', async () => {
    const client = await createMemorySqliteClient();
    const store = createDbLocalUserStore(client);
    const hash = await hashPassword('pw-123456', FAST);

    const tenantAUser = await store.createUser({
      username: 'bob',
      passwordHash: hash,
      tenantId: 'tenant-a',
    });
    const tenantBUser = await store.createUser({
      username: 'bob',
      passwordHash: hash,
      tenantId: 'tenant-b',
      role: 'admin',
    });

    expect(tenantAUser.id).not.toBe(tenantBUser.id);
    expect(await store.countUsers?.('tenant-a')).toBe(1);
    expect(await store.countUsers?.('tenant-b')).toBe(1);
    expect(await store.findById?.(tenantAUser.id, 'tenant-b')).toBeNull();

    await expect(
      store.createUser({ username: 'bob', passwordHash: hash, tenantId: 'tenant-a' }),
    ).rejects.toBeInstanceOf(LocalUserConflictError);
  });

  it('transparently upgrades legacy scrypt hashes in the database on login', async () => {
    const client = await createMemorySqliteClient();
    const store = createDbLocalUserStore(client);
    const legacyHash = await hashPassword('legacy-password', LEGACY_SCRYPT_PARAMS);

    const created = await store.createUser({
      username: 'legacy-user',
      passwordHash: legacyHash,
      role: 'user',
    });

    const authed = await authenticateLocalUser(store, { username: 'legacy-user', password: 'legacy-password' });
    expect(authed).not.toBeNull();
    expect(parsePasswordHash(authed!.passwordHash)?.params.N).toBe(DEFAULT_SCRYPT_PARAMS.N);

    const reloaded = await store.findById?.(created.id);
    expect(reloaded?.passwordHash).toBe(authed?.passwordHash);
    await expect(verifyPassword('legacy-password', reloaded?.passwordHash)).resolves.toBe(true);
  }, 60_000);
});

describe('createCompositeLocalUserStore & resolveLocalUserStore', () => {
  it('falls back to env break-glass admin on empty DB and protects it from mutations', async () => {
    const client = await createMemorySqliteClient();
    const envHash = await hashPassword('break-glass-pw', FAST);
    const env = {
      LOCAL_ADMIN_USERNAME: 'root-admin',
      LOCAL_ADMIN_PASSWORD_HASH: envHash,
    };

    const composite = resolveLocalUserStore({ client, env });
    expect(composite).not.toBeNull();

    const envUser = await authenticateLocalUser(composite!, { username: 'root-admin', password: 'break-glass-pw' });
    expect(envUser?.id).toBe('env:root-admin');
    expect(envUser?.readOnly).toBe(true);
    expect(envUser?.role).toBe('admin');

    const listed = await composite!.listUsers?.();
    expect(listed).toHaveLength(1);
    expect(listed?.[0]?.id).toBe('env:root-admin');
    expect(await composite!.countUsers?.()).toBe(1);

    await expect(composite!.updateUser?.('env:root-admin', { role: 'user' })).rejects.toBeInstanceOf(
      LocalUserReadOnlyError,
    );
    await expect(composite!.setPassword?.('env:root-admin', 'x')).rejects.toBeInstanceOf(LocalUserReadOnlyError);
    await expect(composite!.setActive?.('env:root-admin', false)).rejects.toBeInstanceOf(LocalUserReadOnlyError);

    // Create a DB user alongside the env break-glass admin.
    const dbHash = await hashPassword('alice-secret', FAST);
    const alice = await composite!.createUser({ username: 'alice', passwordHash: dbHash, role: 'user' });
    expect(await composite!.countUsers?.()).toBe(2);
    expect((await composite!.listUsers?.())?.map((u) => u.username)).toEqual(['alice', 'root-admin']);

    const authedAlice = await authenticateLocalUser(composite!, { username: 'alice', password: 'alice-secret' });
    expect(authedAlice?.id).toBe(alice.id);
  });

  it('respects LOCAL_ADMIN_ENABLED and LOCAL_LOGIN_ENABLED flags', async () => {
    const client = await createMemorySqliteClient();
    const dbStore = createDbLocalUserStore(client);
    const dbHash = await hashPassword('db-user-pw', FAST);
    await dbStore.createUser({ username: 'alice', passwordHash: dbHash });

    const envHash = await hashPassword('env-admin-pw', FAST);

    // LOCAL_ADMIN_ENABLED=false disables break-glass while DB users keep working.
    const adminOff = createCompositeLocalUserStore({
      dbStore,
      env: {
        LOCAL_ADMIN_USERNAME: 'breakglass',
        LOCAL_ADMIN_PASSWORD_HASH: envHash,
        LOCAL_ADMIN_ENABLED: 'false',
      },
    });
    expect(await adminOff.findByUsername('breakglass')).toBeNull();
    expect((await adminOff.findByUsername('alice'))?.username).toBe('alice');
    expect(await hasLocalUserSourceAsync({ store: adminOff, env: { LOCAL_ADMIN_ENABLED: 'false' } })).toBe(true);

    // LOCAL_LOGIN_ENABLED=false disables all local authentication & source checks.
    const loginOffEnv = {
      LOCAL_ADMIN_USERNAME: 'breakglass',
      LOCAL_ADMIN_PASSWORD_HASH: envHash,
      LOCAL_LOGIN_ENABLED: 'false',
    };
    const loginOff = createCompositeLocalUserStore({ dbStore, env: loginOffEnv });
    expect(await loginOff.findByUsername('alice')).toBeNull();
    expect(await loginOff.findByUsername('breakglass')).toBeNull();
    expect(await hasLocalUserSourceAsync({ store: loginOff, env: loginOffEnv })).toBe(false);
  });
});
