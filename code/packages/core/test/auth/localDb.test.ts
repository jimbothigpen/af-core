import BetterSqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SCRYPT_PARAMS,
  LocalUserConflictError,
  LocalUserLastAdminError,
  LocalUserReadOnlyError,
  authenticateLocalUser,
  bootstrapFirstRunAdmin,
  createCompositeLocalUserStore,
  createDbLocalUserStore,
  hasLocalUserSourceAsync,
  hashPassword,
  parsePasswordHash,
  resolveLocalUserStore,
  revokeLocalUserSession,
  toPublicLocalUser,
  verifyPassword,
  type FirstRunStore,
} from '../../src/auth/index.js';
import { runAdvisoryMigrations, sqliteSchema, withTransaction, type SqliteDbClient } from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip } from '../pg/helpers.js';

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
  it('keeps concurrent writes after another request rolls back', async () => {
    const client = await createMemorySqliteClient();
    const store = createDbLocalUserStore(client);
    const duringRollback = async <T>(operation: () => T | Promise<T>): Promise<T> => {
      let started!: () => void;
      let release!: () => void;
      const ready = new Promise<void>((resolve) => { started = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const transaction = withTransaction(client, async () => {
        started();
        await gate;
        throw new Error('abort');
      });
      const failed = expect(transaction).rejects.toThrow('abort');
      await ready;
      let written = false;
      const write = Promise.resolve().then(operation).then((result) => { written = true; return result; });
      void write.catch(() => {});
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(written).toBe(false);
      } finally {
        release();
        await failed;
      }
      return write;
    };
    expect(await duringRollback(() => store.createFirstUser!({
      username: 'admin', passwordHash: 'hash', role: 'admin',
    }))).toBe(true);
    const user = await duringRollback(() => store.createUser({ username: 'independent', passwordHash: 'hash' }));
    await duringRollback(() => store.updateUser!(user.id, { displayName: 'Updated' }));
    await duringRollback(() => store.setPassword!(user.id, 'reset'));
    expect(await duringRollback(() => store.compareAndSetPassword!(user.id, 'rehash', 'reset'))).toBe(true);
    await duringRollback(() => store.setActive!(user.id, false));
    expect(await duringRollback(() => store.bumpSessionVersion!(user.id))).toBe(4);
    expect(await store.findById!(user.id)).toMatchObject({
      displayName: 'Updated', passwordHash: 'rehash', isActive: false, sessionVersion: 4,
    });
  });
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

  it('transparently upgrades lower-cost scrypt hashes in the database on login', async () => {
    const client = await createMemorySqliteClient();
    const store = createDbLocalUserStore(client);
    const legacyHash = await hashPassword('legacy-password', { ...DEFAULT_SCRYPT_PARAMS, N: 16_384 });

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

  it('createFirstUser creates an admin only when the table is empty', async () => {
    const client = await createMemorySqliteClient();
    const store = createDbLocalUserStore(client);
    const hash1 = await hashPassword('pw-first', FAST);
    const hash2 = await hashPassword('pw-second', FAST);

    await expect(
      store.createFirstUser!({ username: 'admin1', passwordHash: hash1, role: 'admin' }),
    ).resolves.toBe(true);
    await expect(
      store.createFirstUser!({ username: 'admin2', passwordHash: hash2, role: 'admin' }),
    ).resolves.toBe(false);

    expect(await store.countUsers?.()).toBe(1);
    expect((await store.listUsers?.())?.map((u) => u.username)).toEqual(['admin1']);
  });

  it('creates only one admin across two parallel bootstrapFirstRunAdmin calls on SQLite', async () => {
    const client = await createMemorySqliteClient();
    const store = createDbLocalUserStore(client);
    const firstRunStore: FirstRunStore = {
      countUsers: () => store.countUsers!(),
      createUser: async (input) => {
        await store.createUser(input);
      },
      createFirstUser: store.createFirstUser,
    };

    const [first, second] = await Promise.all([
      bootstrapFirstRunAdmin({
        store: firstRunStore,
        username: 'admin-a',
        password: 'pw-a-secret',
        env: {},
      }),
      bootstrapFirstRunAdmin({
        store: firstRunStore,
        username: 'admin-b',
        password: 'pw-b-secret',
        env: {},
      }),
    ]);

    const created = [first, second].filter((entry) => entry !== null);
    expect(created).toHaveLength(1);
    expect(await store.countUsers?.()).toBe(1);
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

  it('CORE-001: bumps sessionVersion and passwordChangedAt on disable, role change, and setPassword, but not metadata edits or CAS rehash', async () => {
    const client = await createMemorySqliteClient();
    const store = createDbLocalUserStore(client);
    const pwHash = await hashPassword('pw-secret-1', FAST);
    const created = await store.createUser({ username: 'alice', passwordHash: pwHash, role: 'user' });
    expect(created.sessionVersion).toBe(1);
    expect(created.passwordChangedAt).toBeNull();

    // Metadata-only update does not bump revocation counters.
    const metaUpdated = await store.updateUser?.(created.id, { displayName: 'Alice A', role: 'user' });
    expect(metaUpdated?.sessionVersion).toBe(1);
    expect(metaUpdated?.passwordChangedAt).toBeNull();

    // CAS rehash updates hash without bumping revocation counters.
    const nextRehash = await hashPassword('pw-secret-1', { ...FAST, N: 2048 });
    expect(await store.compareAndSetPassword?.(created.id, nextRehash, pwHash)).toBe(true);
    expect(await store.compareAndSetPassword?.(created.id, pwHash, pwHash)).toBe(false);
    const afterCas = await store.findById?.(created.id);
    expect(afterCas?.passwordHash).toBe(nextRehash);
    expect(afterCas?.sessionVersion).toBe(1);
    expect(afterCas?.passwordChangedAt).toBeNull();

    // Role change bumps sessionVersion and passwordChangedAt.
    const promoted = await store.updateUser?.(created.id, { role: 'admin' });
    expect(promoted?.sessionVersion).toBe(2);
    expect(promoted?.passwordChangedAt).toBeInstanceOf(Date);

    // Disabling bumps sessionVersion and passwordChangedAt.
    const disabled = await store.updateUser?.(created.id, { isActive: false });
    expect(disabled?.sessionVersion).toBe(3);

    // setActive(false) bumps; setActive(true) preserves version.
    await store.setActive?.(created.id, true);
    expect((await store.findById?.(created.id))?.sessionVersion).toBe(3);
    await store.setActive?.(created.id, false);
    expect((await store.findById?.(created.id))?.sessionVersion).toBe(4);

    // setPassword bumps sessionVersion and passwordChangedAt.
    await store.setPassword?.(created.id, await hashPassword('pw-secret-2', FAST));
    const afterReset = await store.findById?.(created.id);
    expect(afterReset?.sessionVersion).toBe(5);
    expect(afterReset?.passwordChangedAt).toBeInstanceOf(Date);
  });

  it('CORE-004 & CORE-005: blocks break-glass shadowing in composite store and authenticates across tenants', async () => {
    const client = await createMemorySqliteClient();
    const dbStore = createDbLocalUserStore(client);
    const envHash = await hashPassword('break-glass-pw', FAST);
    const env = { LOCAL_ADMIN_USERNAME: 'admin', LOCAL_ADMIN_PASSWORD_HASH: envHash };
    const store = resolveLocalUserStore({ client, env })!;

    // Pre-existing DB row with same username as break-glass admin.
    await dbStore.createUser({
      username: 'admin',
      passwordHash: await hashPassword('other-db-pw', FAST),
      role: 'user',
    });

    // Break-glass login still succeeds via fallback!
    const bg = await authenticateLocalUser(
      store,
      { username: 'admin', password: 'break-glass-pw' },
      { rehashOnLogin: false, dummyParams: FAST },
    );
    expect(bg?.id).toBe('env:admin');

    // Creating a new user colliding with break-glass username fails with 409 conflict.
    await expect(
      store.createUser({ username: ' ADMIN ', passwordHash: await hashPassword('x', FAST) }),
    ).rejects.toBeInstanceOf(LocalUserConflictError);

    // Tenant-scoped authentication (P2).
    await store.createUser({
      username: 'tina',
      passwordHash: await hashPassword('password-123', FAST),
      role: 'user',
      tenantId: 'tenant-b',
    });
    expect(
      await authenticateLocalUser(store, { username: 'tina', password: 'password-123' }, { rehashOnLogin: false, dummyParams: FAST }),
    ).toBeNull();
    expect(
      await authenticateLocalUser(
        store,
        { username: 'tina', password: 'password-123', tenantId: 'tenant-a' },
        { rehashOnLogin: false, dummyParams: FAST },
      ),
    ).toBeNull();
    const tinaB = await authenticateLocalUser(
      store,
      { username: 'tina', password: 'password-123', tenantId: 'tenant-b' },
      { rehashOnLogin: false, dummyParams: FAST },
    );
    expect(tinaB?.username).toBe('tina');
    expect(tinaB?.tenantId).toBe('tenant-b');
  });

  it('CORE-017: atomic compareAndSetPassword prevents rehash-on-login from overwriting concurrent admin reset in SQLite', async () => {
    const client = await createMemorySqliteClient();
    const store = createDbLocalUserStore(client);
    const legacyHash = await hashPassword('password-123', FAST);
    const user = await store.createUser({ username: 'rita', passwordHash: legacyHash, role: 'user' });

    const racingStore = {
      ...store,
      compareAndSetPassword: async (id: string, nextHash: string, expectedHash: string, tenantId?: string) => {
        // Simulate an admin password reset happening while rehash scrypt ran.
        await store.setPassword!(id, await hashPassword('RESET-by-admin', FAST), tenantId);
        return store.compareAndSetPassword!(id, nextHash, expectedHash, tenantId);
      },
    };

    const res = await authenticateLocalUser(
      racingStore,
      { username: 'rita', password: 'password-123' },
      { rehashParams: { ...FAST, N: 2048 }, dummyParams: FAST },
    );
    expect(res).toBeNull();

    const current = await store.findById?.(user.id);
    await expect(verifyPassword('password-123', current?.passwordHash)).resolves.toBe(false);
    await expect(verifyPassword('RESET-by-admin', current?.passwordHash)).resolves.toBe(true);
  });

  it('CORE-017 (P5 verbatim slowStore): preserves admin reset when store.setPassword is wrapped with spread', async () => {
    const client = await createMemorySqliteClient();
    const store = resolveLocalUserStore({ client, env: {} })!;
    const legacyHash = await hashPassword('password-123', FAST);
    const u = await store.createUser({ username: 'rita', passwordHash: legacyHash, role: 'user' });

    const slowStore = {
      ...store,
      setPassword: async (id: string, h: string, ten?: Parameters<NonNullable<typeof store.setPassword>>[2]) => {
        await store.setPassword!(id, await hashPassword('RESET-by-admin', FAST));
        await store.setPassword!(id, h, ten);
      },
    };
    const res = await authenticateLocalUser(
      slowStore,
      { username: 'rita', password: 'password-123' },
      { rehashParams: { ...FAST, N: 2048 }, dummyParams: FAST },
    );
    expect(res).toBeNull();
    const now = await store.findById!(u.id);
    await expect(verifyPassword('password-123', now?.passwordHash)).resolves.toBe(false);
    await expect(verifyPassword('RESET-by-admin', now?.passwordHash)).resolves.toBe(true);
  });

  it('CORE-025: bumpSessionVersion and revokeLocalUserSession atomically increment DB sessionVersion and no-op on env accounts', async () => {
    const client = await createMemorySqliteClient();
    const dbStore = createDbLocalUserStore(client);
    const envHash = await hashPassword('env-admin-pw', FAST);
    const composite = createCompositeLocalUserStore({
      dbStore,
      env: { LOCAL_ADMIN_USERNAME: 'root-admin', LOCAL_ADMIN_PASSWORD_HASH: envHash },
    });

    const user = await dbStore.createUser({
      username: 'alice',
      passwordHash: await hashPassword('alice-pw-1', FAST),
      role: 'user',
    });
    expect(user.sessionVersion).toBe(1);
    expect(user.passwordChangedAt).toBeNull();

    const v2 = await revokeLocalUserSession(composite, user.id, 'default');
    expect(v2).toBe(2);
    const updated = await composite.findById?.(user.id);
    expect(updated?.sessionVersion).toBe(2);
    // Logout bump should not alter passwordChangedAt.
    expect(updated?.passwordChangedAt).toBeNull();

    const v3 = await dbStore.bumpSessionVersion?.(user.id);
    expect(v3).toBe(3);

    // Virtual env break-glass accounts safely no-op without throwing.
    await expect(revokeLocalUserSession(composite, 'env:root-admin')).resolves.toBeUndefined();
    await expect(composite.bumpSessionVersion?.('env:root-admin')).resolves.toBeUndefined();
  });
});

async function expectOneAdminKept(store: ReturnType<typeof createDbLocalUserStore>): Promise<void> {
  const [a, b] = [
    await store.createUser({ username: 'admin-a', passwordHash: 'scrypt$unused', role: 'admin' }),
    await store.createUser({ username: 'admin-b', passwordHash: 'scrypt$unused', role: 'admin' }),
  ];
  const results = await Promise.allSettled([
    store.updateUserKeepingAdmin!(a.id, { isActive: false }),
    store.updateUserKeepingAdmin!(b.id, { role: 'user' }),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((r) => r.status === 'rejected')).toMatchObject({
    reason: expect.any(LocalUserLastAdminError),
  });
  const left = (await store.listUsers!()).filter((u) => u.isActive && u.role === 'admin');
  expect(left).toHaveLength(1);

  // An admin outside the store makes the change safe, and revokes sessions as updateUser does.
  const disabled = await store.updateUserKeepingAdmin!(left[0]!.id, { isActive: false }, undefined, {
    otherActiveAdmin: true,
  });
  expect(disabled).toMatchObject({ isActive: false, sessionVersion: 2 });
  await expect(store.updateUserKeepingAdmin!('missing', { isActive: false })).resolves.toBeNull();
}

describe('updateUserKeepingAdmin', () => {
  it('keeps one active admin under concurrent changes (SQLite)', async () => {
    await expectOneAdminKept(createDbLocalUserStore(await createMemorySqliteClient()));
  });

  const databaseUrl = getTestDatabaseUrl();
  if (!databaseUrl) logPgSkip('updateUserKeepingAdmin');
  it.skipIf(!databaseUrl)('keeps one active admin under concurrent changes (PostgreSQL)', async () => {
    const schema = await createPgTestSchema(databaseUrl!, 'last_admin');
    const client = await schema.createClient();
    try {
      await runAdvisoryMigrations(client);
      for (let round = 0; round < 10; round += 1) {
        await expectOneAdminKept(createDbLocalUserStore(client, { tenantId: `tenant-${round}` }));
      }
    } finally {
      await client.close();
      await schema.drop();
    }
  });
});
