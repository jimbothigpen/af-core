import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigManager, REDACTED, createDbConfigStore } from '../../src/config/index.js';
import { coreMigrations, createDbClient, runAdvisoryMigrations, type DbClient } from '../../src/db/index.js';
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
}
});
}
