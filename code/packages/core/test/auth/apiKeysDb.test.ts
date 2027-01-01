import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hmacSha256 } from '../../src/auth/apiKeys.js';
import {
  authenticateApiKey,
  createDbApiKeyStore,
  hashApiKey,
} from '../../src/auth/index.js';
import {
  apiKeysMigrations,
  coreMigrations,
  createDbClient,
  localUsersMigrations,
  runAdvisoryMigrations,
  withTransaction,
  type DbClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

const MIGRATIONS = [...coreMigrations, ...apiKeysMigrations];

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(
    `createDbApiKeyStore (${backend})`,
    () => {
      let client: DbClient;
      let schema: PgTestSchema | undefined;

      beforeEach(async () => {
        if (backend === 'postgres') {
          schema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_api_keys');
          client = await schema.createClient({ env: {} });
        } else {
          client = await createDbClient({ backend, sqlitePath: ':memory:', env: {} });
        }
        await runAdvisoryMigrations(client, { migrations: MIGRATIONS });
      });

      afterEach(async () => {
        if (schema) await schema.drop();
        else await client?.close();
      });

      it('covers the whole life of a key: create, list, findByHash, touchLastUsed, authenticate, and revoke', async () => {
        const store = createDbApiKeyStore(client, { tenantId: 'acme', service: 'svc' });

        expect(await store.list()).toEqual([]);

        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
        const created = await store.create({
          name: 'ci-runner',
          scopes: ['read:jobs', 'write:logs'],
          rateLimitRpm: 120,
          expiresAt,
          createdBy: 'admin-1',
        });

        expect(created.key).toMatch(/^svc_live_/);
        expect(created.record.id).toBeTruthy();
        expect(created.record.name).toBe('ci-runner');
        expect(created.record.keyPrefix).toBe(created.key.slice(0, 16));
        expect(created.record.scopes).toEqual(['read:jobs', 'write:logs']);
        expect(created.record.rateLimitRpm).toBe(120);
        expect(created.record.expiresAt?.getTime()).toBe(expiresAt.getTime());
        expect(created.record.createdBy).toBe('admin-1');
        expect(created.record.hashKind).toBe('sha256');
        expect(created.record.tenantId).toBe('acme');
        expect(created.record.revokedAt).toBeNull();
        expect(created.record.lastUsedAt).toBeNull();
        expect('key' in created.record).toBe(false);
        expect('keyHash' in created.record).toBe(false);

        const listed = await store.list();
        expect(listed).toHaveLength(1);
        expect(listed[0]?.id).toBe(created.record.id);
        expect(listed[0]?.name).toBe('ci-runner');
        expect(listed[0]?.scopes).toEqual(['read:jobs', 'write:logs']);
        expect('key' in (listed[0] as unknown as Record<string, unknown>)).toBe(false);
        expect('keyHash' in (listed[0] as unknown as Record<string, unknown>)).toBe(false);

        const digest = hashApiKey(created.key);
        const found = await store.findByHash(digest);
        expect(found).not.toBeNull();
        expect(found?.id).toBe(created.record.id);
        expect(found?.keyHash).toBe(digest);
        expect(found?.grants).toEqual(['read:jobs', 'write:logs']);
        expect(found?.tenantId).toBe('acme');

        const touchedAt = new Date('2026-01-15T12:00:00.000Z');
        await store.touchLastUsed(created.record.id, touchedAt);
        const afterTouch = await store.list();
        expect(afterTouch[0]?.lastUsedAt?.getTime()).toBe(touchedAt.getTime());

        const authOk = await authenticateApiKey(
          new Request('http://localhost/test', {
            headers: { authorization: `Bearer ${created.key}` },
          }),
          { service: 'svc', store, localKeyPrefixes: ['svc_live_'] },
        );
        expect(authOk.ok).toBe(true);
        if (authOk.ok) {
          expect(authOk.tenantId).toBe('acme');
          expect(authOk.grants).toEqual(['read:jobs', 'write:logs']);
        }

        const revokedAt = new Date('2026-01-15T13:00:00.000Z');
        const revoked = await store.revoke(created.record.id, revokedAt);
        expect(revoked?.id).toBe(created.record.id);
        expect(revoked?.revokedAt?.getTime()).toBe(revokedAt.getTime());

        // Second revoke does not overwrite the original revocation timestamp.
        expect(await store.revoke(created.record.id, new Date('2026-01-15T14:00:00.000Z'))).toBeNull();

        expect(await store.list({ includeRevoked: false })).toEqual([]);
        expect(await store.list()).toHaveLength(1);

        const authRevoked = await authenticateApiKey(
          new Request('http://localhost/test', {
            headers: { authorization: `Bearer ${created.key}` },
          }),
          { service: 'svc', store, localKeyPrefixes: ['svc_live_'] },
        );
        expect(authRevoked.ok).toBe(false);
        if (!authRevoked.ok) {
          expect(authRevoked.status).toBe(401);
        }
      });

      if (backend === 'sqlite') it('keeps concurrent writes after another request rolls back', async () => {
  const store = createDbApiKeyStore(client, { service: 'svc' });
  const existing = await store.create({ name: 'existing' });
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
  const at = new Date('2026-01-15T12:00:00.000Z');
  const write = Promise.all([
    store.create({ name: 'independent' }),
    store.touchLastUsed(existing.record.id, at),
    store.revoke(existing.record.id, at),
  ]).then((result) => { written = true; return result; });
  void write.catch(() => {});
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(written).toBe(false);
  } finally {
    release();
    await failed;
  }
  const [created] = await write;
  expect(await store.findByHash(hashApiKey(created.key))).not.toBeNull();
  expect(await store.findByHash(hashApiKey(existing.key))).toMatchObject({
    lastUsedAt: at,
    revokedAt: at,
  });
});

it('does not store the plain key in the database', async () => {
        const store = createDbApiKeyStore(client, { service: 'svc' });
        const created = await store.create({ name: 'secret-check' });

        const rows =
          client.backend === 'postgres'
            ? (await client.pool.query('SELECT * FROM api_keys WHERE id = $1', [created.record.id])).rows
            : (client.sqlite.prepare('SELECT * FROM api_keys WHERE id = ?').all(created.record.id) as Record<
                string,
                unknown
              >[]);

        expect(rows).toHaveLength(1);
        const serializedRow = JSON.stringify(rows[0]);
        expect(serializedRow).not.toContain(created.key);
        expect(rows[0]?.key_hash).toBe(hashApiKey(created.key));
        expect(rows[0]?.key_prefix).toBe(created.key.slice(0, 16));
      });

      it('isolates tenants across create, list, findByHash, touchLastUsed, and revoke', async () => {
        const storeA = createDbApiKeyStore(client, { tenantId: 'tenant-a', service: 'svc' });
        const storeB = createDbApiKeyStore(client, { tenantId: 'tenant-b', service: 'svc' });

        const keyA = await storeA.create({ name: 'alpha-key', scopes: ['a:read'] });
        const keyB = await storeB.create({ name: 'beta-key', scopes: ['b:read'] });

        expect((await storeA.list()).map((r) => r.id)).toEqual([keyA.record.id]);
        expect((await storeB.list()).map((r) => r.id)).toEqual([keyB.record.id]);

        const hashA = hashApiKey(keyA.key);
        expect((await storeA.findByHash(hashA))?.id).toBe(keyA.record.id);
        expect(await storeB.findByHash(hashA)).toBeNull();

        await storeB.touchLastUsed(keyA.record.id, new Date('2026-02-01T00:00:00.000Z'));
        expect((await storeA.list())[0]?.lastUsedAt).toBeNull();

        expect(await storeB.revoke(keyA.record.id)).toBeNull();
        expect((await storeA.list())[0]?.revokedAt).toBeNull();

        const crossAuth = await authenticateApiKey(
          new Request('http://localhost/test', {
            headers: { authorization: `Bearer ${keyA.key}` },
          }),
          { service: 'svc', store: storeB, localKeyPrefixes: ['svc_live_'] },
        );
        expect(crossAuth.ok).toBe(false);
      });

      it('supports custom hashers (e.g. hmacSha256) and rejects expired keys', async () => {
        const hasher = hmacSha256('test-pepper-secret');
        const store = createDbApiKeyStore(client, {
          tenantId: 'default',
          service: 'svc',
          hasher,
          hashKind: 'hmac-sha256',
        });

        const active = await store.create({ name: 'hmac-active', scopes: ['mcp:call'] });
        expect(active.record.hashKind).toBe('hmac-sha256');
        expect(await store.findByHash(hashApiKey(active.key))).toBeNull();
        expect((await store.findByHash(hasher(active.key)))?.id).toBe(active.record.id);

        const authHmac = await authenticateApiKey(
          new Request('http://localhost/test', {
            headers: { authorization: `Bearer ${active.key}` },
          }),
          { service: 'svc', store, localKeyPrefixes: ['svc_live_'], hashers: [hasher] },
        );
        expect(authHmac.ok).toBe(true);

        const expired = await store.create({
          name: 'already-expired',
          expiresAt: new Date(Date.now() - 10_000),
        });
        const authExpired = await authenticateApiKey(
          new Request('http://localhost/test', {
            headers: { authorization: `Bearer ${expired.key}` },
          }),
          { service: 'svc', store, localKeyPrefixes: ['svc_live_'], hashers: [hasher] },
        );
        expect(authExpired.ok).toBe(false);
      });

      it('requires a non-af service prefix and enforces users.is_active in findByHash', async () => {
        expect(() =>
          createDbApiKeyStore(client, { tenantId: 'default', service: '' }),
        ).toThrow(/service/);
        expect(() =>
          createDbApiKeyStore(client, { tenantId: 'default', service: 'af' }),
        ).toThrow(/reserved/);

        const store = createDbApiKeyStore(client, { tenantId: 'default', service: 'svc' });
        await expect(
          store.create({ name: 'bad-service', service: 'af' }),
        ).rejects.toThrow(/reserved/);

        const activeLit = backend === 'postgres' ? 'true' : '1';
        const inactiveLit = backend === 'postgres' ? 'false' : '0';
        const activeUserId = '00000000-0000-4000-8000-000000000001';
        const disabledUserId = '00000000-0000-4000-8000-000000000002';
        const insertUsersSql = `INSERT INTO users (id, username, email, role, password_hash, is_active, tenant_id, created_at, updated_at)
           VALUES ('${activeUserId}', 'alice', 'alice@example.com', 'user', 'hash', ${activeLit}, 'default', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
                  ('${disabledUserId}', 'bob', 'bob@example.com', 'user', 'hash', ${inactiveLit}, 'default', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`;
        if (client.backend === 'postgres') {
          await client.pool.query(insertUsersSql);
        } else {
          client.sqlite.exec(insertUsersSql);
        }

        const activeKey = await store.create({ name: 'alice-key', userId: activeUserId });
        const disabledKey = await store.create({ name: 'bob-key', userId: disabledUserId });
        const serviceKey = await store.create({ name: 'svc-key' });

        const foundActive = await store.findByHash(hashApiKey(activeKey.key));
        expect(foundActive?.ownerActive).toBe(true);

        const foundDisabled = await store.findByHash(hashApiKey(disabledKey.key));
        expect(foundDisabled?.ownerActive).toBe(false);

        const foundService = await store.findByHash(hashApiKey(serviceKey.key));
        expect(foundService).not.toBeNull();

        const authDisabled = await authenticateApiKey(
          new Request('http://localhost/test', {
            headers: { authorization: `Bearer ${disabledKey.key}` },
          }),
          { service: 'svc', store, localKeyPrefixes: ['svc_live_'] },
        );
        expect(authDisabled).toMatchObject({ ok: false, status: 401, code: 'owner_inactive' });
      });

      it('finds keys across all tenants when created without tenantId and touches lastUsedAt on that row', async () => {
        const storeA = createDbApiKeyStore(client, { tenantId: 'tenant-a', service: 'svc' });
        const storeB = createDbApiKeyStore(client, { tenantId: 'tenant-b', service: 'svc' });
        const storeAny = createDbApiKeyStore(client, { service: 'svc' });

        const keyB = await storeB.create({ name: 'beta-key', scopes: ['b:read'] });
        const hashB = hashApiKey(keyB.key);

        const foundByAny = await storeAny.findByHash(hashB);
        expect(foundByAny).not.toBeNull();
        expect(foundByAny?.id).toBe(keyB.record.id);
        expect(foundByAny?.tenantId).toBe('tenant-b');

        expect(await storeA.findByHash(hashB)).toBeNull();

        const touchedAt = new Date('2026-03-01T10:00:00.000Z');
        await storeAny.touchLastUsed(keyB.record.id, touchedAt);
        expect((await storeB.list())[0]?.lastUsedAt?.getTime()).toBe(touchedAt.getTime());

        const authOk = await authenticateApiKey(
          new Request('http://localhost/test', {
            headers: { authorization: `Bearer ${keyB.key}` },
          }),
          { service: 'svc', store: storeAny, localKeyPrefixes: ['svc_live_'] },
        );
        expect(authOk.ok).toBe(true);
        if (authOk.ok) {
          expect(authOk.tenantId).toBe('tenant-b');
        }

        // Other operations on storeAny still stay inside its default tenant.
        expect(await storeAny.list()).toEqual([]);
        expect(await storeAny.revoke(keyB.record.id)).toBeNull();
      });

      it('enforces local_users.is_active by created_by in the same tenant when user_id is null', async () => {
        const store = createDbApiKeyStore(client, { tenantId: 'tenant-b', service: 'svc' });
        const activeLit = backend === 'postgres' ? 'true' : '1';
        const inactiveLit = backend === 'postgres' ? 'false' : '0';
        const activeLocalId = 'aaaaaaaa-0000-4000-8000-000000000001';
        const disabledLocalId = 'aaaaaaaa-0000-4000-8000-000000000002';
        const otherTenantLocalId = 'aaaaaaaa-0000-4000-8000-000000000004';

        const insertLocalUsersSql = `INSERT INTO local_users (id, tenant_id, username, password_hash, role, is_active, created_at, updated_at)
           VALUES ('${activeLocalId}', 'tenant-b', 'local-alice', 'hash', 'user', ${activeLit}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
                  ('${disabledLocalId}', 'tenant-b', 'local-bob', 'hash', 'user', ${inactiveLit}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
                  ('${otherTenantLocalId}', 'tenant-a', 'local-carol', 'hash', 'user', ${inactiveLit}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`;
        if (client.backend === 'postgres') {
          await client.pool.query(insertLocalUsersSql);
        } else {
          client.sqlite.exec(insertLocalUsersSql);
        }

        const activeKey = await store.create({ name: 'local-alice-key', createdBy: activeLocalId });
        const disabledKey = await store.create({ name: 'local-bob-key', createdBy: disabledLocalId });
        const crossTenantCreatorKey = await store.create({
          name: 'cross-tenant-creator-key',
          createdBy: otherTenantLocalId,
        });
        const noLocalUserKey = await store.create({ name: 'svc-key', createdBy: 'external-admin' });

        const foundActive = await store.findByHash(hashApiKey(activeKey.key));
        expect(foundActive?.ownerActive).toBe(true);

        const foundDisabled = await store.findByHash(hashApiKey(disabledKey.key));
        expect(foundDisabled?.ownerActive).toBe(false);

        const foundCrossTenant = await store.findByHash(hashApiKey(crossTenantCreatorKey.key));
        expect(foundCrossTenant?.ownerActive).toBeUndefined();

        const foundNoLocalUser = await store.findByHash(hashApiKey(noLocalUserKey.key));
        expect(foundNoLocalUser?.ownerActive).toBeUndefined();

        const authActive = await authenticateApiKey(
          new Request('http://localhost/test', {
            headers: { authorization: `Bearer ${activeKey.key}` },
          }),
          { service: 'svc', store, localKeyPrefixes: ['svc_live_'] },
        );
        expect(authActive.ok).toBe(true);

        const authDisabled = await authenticateApiKey(
          new Request('http://localhost/test', {
            headers: { authorization: `Bearer ${disabledKey.key}` },
          }),
          { service: 'svc', store, localKeyPrefixes: ['svc_live_'] },
        );
        expect(authDisabled).toMatchObject({ ok: false, status: 401, code: 'owner_inactive' });

        const authNoLocalUser = await authenticateApiKey(
          new Request('http://localhost/test', {
            headers: { authorization: `Bearer ${noLocalUserKey.key}` },
          }),
          { service: 'svc', store, localKeyPrefixes: ['svc_live_'] },
        );
        expect(authNoLocalUser.ok).toBe(true);
      });

      it('deletes only revoked keys, leaving active keys and other tenants alone', async () => {
        const store = createDbApiKeyStore(client, { tenantId: 'acme', service: 'svc' });
        const active = await store.create({ name: 'active-key' });
        const revoked = await store.create({ name: 'revoked-key' });
        await store.revoke(revoked.record.id);

        expect(await store.delete?.(active.record.id)).toBe(false);
        expect(await store.delete?.('00000000-0000-4000-8000-000000000099')).toBe(false);
        expect(await store.delete?.(revoked.record.id)).toBe(true);

        const remaining = await store.list();
        expect(remaining.map((record) => record.id)).toEqual([active.record.id]);
      });

      it('does not delete a revoked row with a central-key prefix', async () => {
        const store = createDbApiKeyStore(client, { tenantId: 'acme', service: 'svc' });
        const made = await store.create({ name: 'central-block' });
        const values = ['af_live_blockedc', made.record.id];
        if (client.backend === 'postgres') {
          await client.pool.query('UPDATE api_keys SET key_prefix = $1 WHERE id = $2', values);
        } else {
          client.sqlite.prepare('UPDATE api_keys SET key_prefix = ? WHERE id = ?').run(...values);
        }
        await store.revoke(made.record.id);

        expect(await store.delete?.(made.record.id)).toBe(false);
        expect((await store.list()).map((record) => record.id)).toEqual([made.record.id]);
      });
    },
  );
}

it('accepts keys with only apiKeysMigrations and detects local_users added later on the same client', async () => {
  const client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {} });
  try {
    if (client.backend !== 'sqlite') throw new Error('Expected sqlite');
    for (const statement of coreMigrations[0]!.sqlite) {
      if (/^CREATE TABLE IF NOT EXISTS (users|api_keys) \(/.test(statement)) client.sqlite.exec(statement);
    }
    await runAdvisoryMigrations(client, { migrations: apiKeysMigrations });
    expect(client.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name = 'local_users'").get()).toBeUndefined();
    const store = createDbApiKeyStore(client, { tenantId: 'acme', service: 'svc' });
    const serviceKey = await store.create({ name: 'ci', createdBy: 'external-admin' });
    const authenticate = (key: string) => authenticateApiKey(
      new Request('http://localhost/test', { headers: { authorization: `Bearer ${key}` } }),
      { service: 'svc', store },
    );
    expect((await authenticate(serviceKey.key)).ok).toBe(true);
    expect((await authenticate(serviceKey.key)).ok).toBe(true);
    await runAdvisoryMigrations(client, { migrations: localUsersMigrations });
    client.sqlite.exec(`INSERT INTO local_users (id, tenant_id, username, password_hash, role, is_active, created_at, updated_at)
      VALUES ('aaaaaaaa-0000-4000-8000-000000000003', 'acme', 'disabled', 'hash', 'user', 0, 0, 0)`);
    const localKey = await store.create({ name: 'local', createdBy: 'aaaaaaaa-0000-4000-8000-000000000003' });
    expect(await authenticate(localKey.key)).toMatchObject({ ok: false, status: 401, code: 'owner_inactive' });
    expect((await authenticate(serviceKey.key)).ok).toBe(true);
    const secondStore = createDbApiKeyStore(client, { tenantId: 'acme', service: 'svc' });
    expect((await secondStore.findByHash(hashApiKey(localKey.key)))?.ownerActive).toBe(false);
  } finally {
    await client.close();
  }
});

it('finds keys in a service that has its own users and the lists for keys and local users from core', async () => {
  const client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {} });
  try {
    const own = coreMigrations.filter((migration) => !migration.id.includes('local_user'));
    await runAdvisoryMigrations(client, { migrations: [...own, ...localUsersMigrations, ...apiKeysMigrations] });
    const store = createDbApiKeyStore(client, { service: 'svc' });
    const created = await store.create({ name: 'ci', createdBy: 'someone' });
    const found = await store.findByHash(hashApiKey(created.key));
    expect(found?.id).toBe(created.record.id);
    expect(found?.ownerActive).toBeUndefined();
  } finally {
    await client.close();
  }
});
