import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigConflictError, ConfigManager, REDACTED, createDbConfigStore } from '../../src/config/index.js';
import { coreMigrations, createDbClient, runAdvisoryMigrations, withTransaction, type DbClient } from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

for (const backend of ['sqlite', 'postgres'] as const) {
describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(`createDbConfigStore (${backend})`, () => {
let client: DbClient;
let schema: PgTestSchema | undefined;

beforeEach(async () => {
if (backend === 'postgres') {
schema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_config');
client = await schema.createClient({ env: {} });
} else {
client = await createDbClient({ backend, sqlitePath: ':memory:', env: {} });
}
});

afterEach(async () => {
if (schema) await schema.drop();
else await client?.close();
});

it('copies every legacy row, preserves metadata and tenant, and upgrades idempotently', async () => {
await runAdvisoryMigrations(client, { migrations: coreMigrations.slice(0, 3) });
const updatedAt = new Date('2025-01-02T03:04:05.000Z');
if (client.backend === 'postgres') {
await client.pool.query(`INSERT INTO app_config (key, value, is_secret, updated_at) VALUES ('legacy', 'ciphertext', true, $1)`, [updatedAt]);
await client.pool.query(`INSERT INTO app_config (key, value, tenant_id, updated_at) VALUES ('other', 'tenant value', 'tenant-b', $1)`, [updatedAt]);
} else {
client.sqlite.prepare(`INSERT INTO app_config (key, value, is_secret, updated_at) VALUES ('legacy', 'ciphertext', 1, ?)`).run(updatedAt.getTime());
client.sqlite.prepare(`INSERT INTO app_config (key, value, tenant_id, updated_at) VALUES ('other', 'tenant value', 'tenant-b', ?)`).run(updatedAt.getTime());
}
await runAdvisoryMigrations(client);
expect(await createDbConfigStore(client).loadAll()).toEqual([{ key: 'legacy', value: 'ciphertext', isSecret: true, updatedAt }]);
expect(await createDbConfigStore(client, { tenantId: 'tenant-b' }).loadAll()).toEqual([{ key: 'other', value: 'tenant value', isSecret: false, updatedAt }]);
expect((await runAdvisoryMigrations(client)).applied).toEqual([]);
await createDbConfigStore(client, { tenantId: 'tenant-b' }).upsert({ key: 'legacy', value: 'independent' });
expect((await createDbConfigStore(client).loadAll())[0]?.value).toBe('ciphertext');
});

it('isolates loads, upserts, and removals for identical keys in two tenants', async () => {
await runAdvisoryMigrations(client);
const a = createDbConfigStore(client, { tenantId: "tenant-a'" });
const b = createDbConfigStore(client, { tenantId: 'tenant-b' });
const updatedAt = new Date('2025-02-03T00:00:00.000Z');
await a.upsert({ key: "shared'", value: 'a', isSecret: true, updatedAt });
await b.upsert({ key: "shared'", value: 'b', updatedAt: updatedAt.toISOString() });
expect(await a.loadAll()).toEqual([{ key: "shared'", value: 'a', isSecret: true, updatedAt }]);
expect(await b.loadAll()).toEqual([{ key: "shared'", value: 'b', isSecret: false, updatedAt }]);
await a.upsert({ key: "shared'", value: 'a2' });
expect(await a.loadAll()).toEqual([{ key: "shared'", value: 'a2', isSecret: false, updatedAt: expect.any(Date) }]);
expect((await b.loadAll())[0]?.value).toBe('b');
await a.remove("shared'");
expect(await a.loadAll()).toEqual([]);
expect((await b.loadAll())[0]?.value).toBe('b');
expect(await createDbConfigStore(client).loadAll()).toEqual([]);
});

it('works with ConfigManager without exposing or decrypting stored secrets', async () => {
await runAdvisoryMigrations(client);
const store = createDbConfigStore(client);
const options = { store, env: {}, encryption: { key: 'a'.repeat(64) } };
const manager = new ConfigManager(options);
await manager.set('token', 'private-value', { secret: true });
expect((await store.loadAll())[0]?.value).not.toBe('private-value');
const reloaded = new ConfigManager(options);
await reloaded.load();
expect(reloaded.get('token')).toBe('private-value');
expect(reloaded.toPublicObject()).toEqual({ token: REDACTED });
await expect(reloaded.set('token', 'public', { secret: false })).rejects.toThrow(/declassify/);
await reloaded.delete('token');
expect(await store.loadAll()).toEqual([]);
});

if (backend === 'sqlite') {
  it('keeps a concurrent write after another request rolls back', async () => {
    await runAdvisoryMigrations(client);
    const store = createDbConfigStore(client);
    let started!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const transaction = withTransaction(client, async (tx) => {
      if (tx.backend !== 'sqlite') throw new Error('Expected sqlite');
      tx.sqlite
        .prepare("INSERT INTO app_config (tenant_id, key, value, is_secret, updated_at) VALUES ('default', 'rolled-back', 'discard', 0, ?)")
        .run(Date.now());
      started();
      await gate;
      throw new Error('abort');
    });
    const failed = expect(transaction).rejects.toThrow('abort');
    await ready;
    let written = false;
    const write = store.upsert({ key: 'independent', value: 'keep' }).then(() => {
      written = true;
    });
    void write.catch(() => {});
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(written).toBe(false);
    } finally {
      release();
      await failed;
    }
    await write;
    expect(await store.loadAll()).toEqual([
      { key: 'independent', value: 'keep', isSecret: false, updatedAt: expect.any(Date) },
    ]);
  });
}

if (backend === 'postgres') {
  it('preserves GRANT privileges on app_config across 0004_tenant_app_config', async () => {
    const pgClient = client.backend === 'postgres' ? client : (() => { throw new Error('Expected postgres'); })();
    const roleName = `af_grant_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await pgClient.pool.query(`CREATE ROLE "${roleName}"`);
    try {
      await runAdvisoryMigrations(pgClient, { migrations: coreMigrations.slice(0, 3) });
      await pgClient.pool.query(`GRANT SELECT ON app_config TO "${roleName}"`);

      const before = await pgClient.pool.query<{ has_priv: boolean }>(
        `SELECT has_table_privilege($1, 'app_config', 'SELECT') AS has_priv`,
        [roleName],
      );
      expect(before.rows[0]?.has_priv).toBe(true);

      await runAdvisoryMigrations(pgClient);

      const after = await pgClient.pool.query<{ has_priv: boolean }>(
        `SELECT has_table_privilege($1, 'app_config', 'SELECT') AS has_priv`,
        [roleName],
      );
      expect(after.rows[0]?.has_priv).toBe(true);
    } finally {
      await pgClient.pool.query(`REVOKE ALL ON app_config FROM "${roleName}"`).catch(() => {});
      await pgClient.pool.query(`DROP ROLE IF EXISTS "${roleName}"`);
    }
  });

  it('allows only one of two PostgreSQL connections calling setIfUnchanged concurrently', async () => {
    await runAdvisoryMigrations(client);
    const client2 = await schema!.createClient({ env: {} });
    try {
      const store1 = createDbConfigStore(client, { tenantId: 't1' });
      const store2 = createDbConfigStore(client2, { tenantId: 't1' });
      const m1 = new ConfigManager({ store: store1 });
      const m2 = new ConfigManager({ store: store2 });
      await m1.set('k', '1');
      await Promise.all([m1.load(), m2.load()]);

      const [r1, r2] = await Promise.allSettled([
        m1.setIfUnchanged('k', '1', '2'),
        m2.setIfUnchanged('k', '1', '3'),
      ]);
      const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
      const rejected = [r1, r2].filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConfigConflictError);
    } finally {
      await client2.close();
    }
  });
}
});
}
