import { afterEach, describe, expect, it } from 'vitest';
import { authenticateApiKey, createDbApiKeyStore, hashApiKey } from '../../src/auth/index.js';
import { apiKeysMigrations, coreMigrations, localUsersMigrations, runAdvisoryMigrations } from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from './helpers.js';

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) logPgSkip('apiKeysOnly.pg.test.ts');

describe.skipIf(!testDbUrl)('API keys without local_users (PostgreSQL)', () => {
  let schema: PgTestSchema | undefined;

  afterEach(async () => {
    await schema?.drop();
  });

  it('accepts keys with only apiKeysMigrations and detects local_users added later on the same client', async () => {
    schema = await createPgTestSchema(testDbUrl!, 'af_keys_only');
    const client = await schema.createClient({ env: {} });
    for (const statement of coreMigrations[0]!.pg) {
      if (/^CREATE TABLE IF NOT EXISTS (users|api_keys) \(/.test(statement)) await client.pool.query(statement);
    }
    await runAdvisoryMigrations(client, { migrations: apiKeysMigrations });
    expect((await client.pool.query("SELECT to_regclass('local_users') AS name")).rows[0].name).toBeNull();
    const store = createDbApiKeyStore(client, { tenantId: 'acme', service: 'svc' });
    const serviceKey = await store.create({ name: 'ci', createdBy: 'external-admin' });
    const authenticate = (key: string) => authenticateApiKey(
      new Request('http://localhost/test', { headers: { authorization: `Bearer ${key}` } }),
      { service: 'svc', store },
    );
    expect((await authenticate(serviceKey.key)).ok).toBe(true);
    expect((await authenticate(serviceKey.key)).ok).toBe(true);
    await runAdvisoryMigrations(client, { migrations: localUsersMigrations });
    await client.pool.query(`INSERT INTO local_users (id, tenant_id, username, password_hash, role, is_active)
      VALUES ('aaaaaaaa-0000-4000-8000-000000000003', 'acme', 'disabled', 'hash', 'user', false)`);
    const localKey = await store.create({ name: 'local', createdBy: 'aaaaaaaa-0000-4000-8000-000000000003' });
    expect(await authenticate(localKey.key)).toMatchObject({ ok: false, status: 401, code: 'owner_inactive' });
    expect((await authenticate(serviceKey.key)).ok).toBe(true);
    const secondStore = createDbApiKeyStore(client, { tenantId: 'acme', service: 'svc' });
    expect((await secondStore.findByHash(hashApiKey(localKey.key)))?.ownerActive).toBe(false);
  });
});
