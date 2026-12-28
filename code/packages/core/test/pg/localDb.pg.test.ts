import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SCRYPT_PARAMS,
  LocalUserConflictError,
  authenticateLocalUser,
  createDbLocalUserStore,
  hashPassword,
  toPublicLocalUser,
} from '../../src/auth/index.js';
import {
  corePgTables,
  createDbAuditStore,
  createMutationAuditor,
  runAdvisoryMigrations,
  writeAuditLog,
  writeMutationAudit,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from './helpers.js';

const FAST = { ...DEFAULT_SCRYPT_PARAMS, N: 1024 };

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) {
  logPgSkip('localDb.pg.test.ts');
}

describe.skipIf(!testDbUrl)('localDb and audit persistence (PostgreSQL)', () => {
  let schema: PgTestSchema;

  beforeAll(async () => {
    schema = await createPgTestSchema(testDbUrl!, 'af_localdb');
  });

  beforeEach(async () => {
    await schema.reset();
  });

  afterAll(async () => {
    await schema?.drop();
  });

  it('creates, reads, updates, and authenticates local users with tenant isolation', async () => {
    const client = await schema.createClient();
    await runAdvisoryMigrations(client);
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
    expect(created.sessionVersion).toBe(1);
    expect('passwordHash' in toPublicLocalUser(created)).toBe(false);

    expect(await store.countUsers?.()).toBe(1);
    expect((await store.listUsers?.())?.map((u) => u.username)).toEqual(['alice']);
    expect((await store.findById?.(created.id))?.username).toBe('alice');

    const authed = await authenticateLocalUser(store, { username: 'alice', password: 'hunter2-secret' });
    expect(authed?.id).toBe(created.id);

    // Update role -> bumps sessionVersion and sets passwordChangedAt
    const updated = await store.updateUser?.(created.id, {
      displayName: 'Alice Updated',
      email: 'alice2@example.com',
      role: 'user',
    });
    expect(updated?.displayName).toBe('Alice Updated');
    expect(updated?.email).toBe('alice2@example.com');
    expect(updated?.role).toBe('user');
    expect(updated?.sessionVersion).toBe(2);
    expect(updated?.passwordChangedAt).toBeInstanceOf(Date);

    // Disable / re-enable
    await store.setActive?.(created.id, false);
    expect(await authenticateLocalUser(store, { username: 'alice', password: 'hunter2-secret' })).toBeNull();
    await store.setActive?.(created.id, true);

    // CAS password update + setPassword (authenticateLocalUser may transparently rehash weak FAST params)
    const currentHash = (await store.findById?.(created.id))!.passwordHash;
    const nextHash = await hashPassword('new-secret-pw', FAST);
    expect(await store.compareAndSetPassword?.(created.id, nextHash, 'wrong-hash')).toBe(false);
    expect(await store.compareAndSetPassword?.(created.id, nextHash, currentHash)).toBe(true);
    expect((await authenticateLocalUser(store, { username: 'alice', password: 'new-secret-pw' }))?.id).toBe(
      created.id,
    );

    const thirdHash = await hashPassword('third-secret-pw', FAST);
    await store.setPassword?.(created.id, thirdHash);
    expect((await store.findById?.(created.id))?.sessionVersion).toBeGreaterThanOrEqual(3);
    expect(await store.bumpSessionVersion?.(created.id)).toBeGreaterThanOrEqual(4);

    // Duplicate username in same tenant throws LocalUserConflictError; different tenant succeeds
    await expect(
      store.createUser({ username: 'alice', passwordHash: pwHash }),
    ).rejects.toBeInstanceOf(LocalUserConflictError);

    const otherTenant = await store.createUser({
      username: 'alice',
      passwordHash: pwHash,
      tenantId: 'tenant-b',
      role: 'user',
    });
    expect(otherTenant.id).not.toBe(created.id);
    expect(await store.findById?.(created.id, 'tenant-b')).toBeNull();
    expect(await store.countUsers?.('tenant-b')).toBe(1);
  });

  it('creates first user atomically under concurrent calls', async () => {
    const clientA = await schema.createClient();
    const clientB = await schema.createClient();
    await runAdvisoryMigrations(clientA);

    const storeA = createDbLocalUserStore(clientA);
    const storeB = createDbLocalUserStore(clientB);
    const hash = await hashPassword('first-admin-pw', FAST);

    const [createdA, createdB] = await Promise.all([
      storeA.createFirstUser!({ username: 'admin-a', passwordHash: hash, role: 'admin' }),
      storeB.createFirstUser!({ username: 'admin-b', passwordHash: hash, role: 'admin' }),
    ]);

    expect([createdA, createdB].sort()).toEqual([false, true]);
    expect(await storeA.countUsers?.()).toBe(1);

    const third = await storeA.createFirstUser!({ username: 'admin-c', passwordHash: hash, role: 'admin' });
    expect(third).toBe(false);
  });

  it('persists redacted audit_logs rows on PostgreSQL', async () => {
    const client = await schema.createClient();
    await runAdvisoryMigrations(client);

    const fixed = new Date('2026-06-01T12:00:00.000Z');
    const row = await writeMutationAudit(
      client,
      {
        actor: 'user-1',
        authMethod: 'oidc',
        resourceType: 'api_key',
        resourceId: 'key-42',
        action: 'api_key.create',
        summary: 'Created key with Bearer sk-secret-token-value',
        detail: {
          label: 'ci-runner',
          apiKey: 'af_live_supersecret',
          password: 'hunter2',
        },
        tenantId: 'acme',
      },
      { now: () => fixed },
    );

    expect(row.tenantId).toBe('acme');
    expect(row.summary).not.toContain('sk-secret-token-value');
    expect(row.detail).not.toContain('af_live_supersecret');
    expect(row.detail).not.toContain('hunter2');

    // Also verify raw Drizzle handle auto-detects PostgreSQL and createMutationAuditor works
    const rawStore = createDbAuditStore(client.db);
    await writeAuditLog(
      { actor: 'system', action: 'migration.run', resourceType: 'schema' },
      { store: rawStore },
    );
    const auditor = createMutationAuditor(client);
    await auditor({
      actor: 'bob',
      action: 'user.update',
      resourceType: 'local_user',
      resourceId: 'u-9',
    });

    const persisted = await client.db.select().from(corePgTables.auditLogs);
    expect(persisted).toHaveLength(3);
    const first = persisted.find((r) => r.action === 'api_key.create');
    expect(first).toMatchObject({
      actor: 'user-1',
      authMethod: 'oidc',
      resourceType: 'api_key',
      resourceId: 'key-42',
      tenantId: 'acme',
    });
    expect(JSON.parse(first?.detail ?? '{}')).toMatchObject({
      label: 'ci-runner',
      apiKey: '[REDACTED]',
      password: '[REDACTED]',
    });
  });

  it('masks case collisions on sign-in and folds ASCII A-Z only for non-English capitals on PostgreSQL', async () => {
    const client = await schema.createClient();
    await runAdvisoryMigrations(client);
    const store = createDbLocalUserStore(client);

    const bobUpperHash = await hashPassword('pw-Bob', FAST);
    const bobLowerHash = await hashPassword('pw-bob', FAST);
    await client.db.insert(corePgTables.localUsers).values([
      {
        id: 'bbbbbbbb-0000-4000-8000-000000000001',
        tenantId: 'default',
        username: 'Bob',
        passwordHash: bobUpperHash,
        role: 'user',
        isActive: true,
        sessionVersion: 1,
      },
      {
        id: 'bbbbbbbb-0000-4000-8000-000000000002',
        tenantId: 'default',
        username: 'bob',
        passwordHash: bobLowerHash,
        role: 'user',
        isActive: true,
        sessionVersion: 1,
      },
    ]);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        authenticateLocalUser(store, { username: 'BOB', password: 'wrong-password' }, { dummyParams: FAST }),
      ).resolves.toBeNull();
      expect(warnSpy).toHaveBeenCalled();

      const exact = await authenticateLocalUser(
        store,
        { username: 'Bob', password: 'pw-Bob' },
        { rehashOnLogin: false, dummyParams: FAST },
      );
      expect(exact?.id).toBe('bbbbbbbb-0000-4000-8000-000000000001');

      await expect(store.createUser({ username: 'BOB', passwordHash: bobUpperHash })).rejects.toBeInstanceOf(
        LocalUserConflictError,
      );
    } finally {
      warnSpy.mockRestore();
    }

    const hashUpper = await hashPassword('pw-aerzte-1', FAST);
    const hashLower = await hashPassword('pw-aerzte-2', FAST);
    const createdUpper = await store.createUser({ username: 'Ärzte', passwordHash: hashUpper });
    expect(
      (
        await authenticateLocalUser(
          store,
          { username: 'Ärzte', password: 'pw-aerzte-1' },
          { rehashOnLogin: false, dummyParams: FAST },
        )
      )?.id,
    ).toBe(createdUpper.id);
    expect(
      (
        await authenticateLocalUser(
          store,
          { username: 'ÄRZTE', password: 'pw-aerzte-1' },
          { rehashOnLogin: false, dummyParams: FAST },
        )
      )?.id,
    ).toBe(createdUpper.id);
    await expect(store.createUser({ username: 'ÄRZTE', passwordHash: hashUpper })).rejects.toBeInstanceOf(
      LocalUserConflictError,
    );

    const createdLower = await store.createUser({ username: 'ärzte', passwordHash: hashLower });
    expect(createdLower.id).not.toBe(createdUpper.id);
    expect(
      (
        await authenticateLocalUser(
          store,
          { username: 'ärzte', password: 'pw-aerzte-2' },
          { rehashOnLogin: false, dummyParams: FAST },
        )
      )?.id,
    ).toBe(createdLower.id);
  });
});
