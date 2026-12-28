import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { coreMigrations, createDbClient, runAdvisoryMigrations, type PgDbClient } from '../../src/db/index.js';
import { createSqlSessionStore } from '../../src/auth/sessionStore.js';
import { createDbLocalUserStore } from '../../src/auth/localDb.js';
import { K1, K2, L1, U1, release044, rows044 } from '../db/normalizeFixture.js';
import { convertsSessions, keepsOrphanKeyOwner, movesSecretsAndFullText } from '../db/normalizeExtra.js';
import { buildSchemaDatabaseUrl, createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from './helpers.js';

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) logPgSkip('normalize.pg.test.ts');

describe.skipIf(!testDbUrl)('0.4.4 database (PostgreSQL)', () => {
  let schema: PgTestSchema;
  beforeAll(async () => { schema = await createPgTestSchema(testDbUrl!, 'af_normalize'); });
  beforeEach(async () => { await schema.reset(); });
  afterAll(async () => { await schema?.drop(); });

  async function db044(): Promise<PgDbClient> {
    const client = await schema.createClient();
    await runAdvisoryMigrations(client, { migrations: release044 });
    for (const sql of rows044((ms) => `to_timestamp(${ms / 1000})`, 'true')) await client.pool.query(sql);
    return client;
  }

  async function dump(client: PgDbClient): Promise<unknown> {
    const q = async (sql: string) => (await client.pool.query(sql)).rows;
    const cols = await q(`SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = current_schema() ORDER BY 1, 2`);
    const indexes = await q(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() ORDER BY 1`);
    const data = [];
    for (const name of [...new Set(cols.map((c) => c.table_name as string))]) {
      data.push([name, await q(`SELECT to_jsonb(t) AS row FROM "${name}" t ORDER BY 1`)]);
    }
    return { cols, indexes, data };
  }

  it('moves with its rows, and a second start changes nothing', async () => {
    const client = await db044();
    await runAdvisoryMigrations(client, { migrations: coreMigrations });
    const q = async (sql: string) => (await client.pool.query(sql)).rows;
    const type = async (table: string, column: string) => (await q(`SELECT data_type FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}'`))[0]?.data_type;

    for (const [t, c] of [['api_keys', 'id'], ['local_users', 'id'], ['user_sessions', 'user_id']] as const) {
      expect(await type(t, c)).toBe('uuid');
    }
    expect(await type('user_sessions', 'id')).toBe('text');
    // Identity instead of bigserial, and the next event id follows the old ones.
    await q(`INSERT INTO af_events (event_id, name, data) VALUES (gen_random_uuid(), 'e', '{}')`);
    expect(await q('SELECT id::int AS id FROM af_events ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
    expect((await q(`SELECT is_identity FROM information_schema.columns WHERE table_schema = current_schema()
      AND table_name = 'af_events' AND column_name = 'id'`))[0]?.is_identity).toBe('YES');
    for (const [t, c] of [['users', 'groups'], ['users', 'preferences'], ['user_sessions', 'data'], ['api_keys', 'scopes'], ['audit_logs', 'detail_data']] as const) {
      expect(await type(t, c)).toBe('jsonb');
    }
    expect(await type('af_event_webhook_deliveries', 'claimed_until_at')).toBe('timestamp with time zone');
    expect(await q('SELECT id, subject, user_id FROM user_sessions ORDER BY id')).toEqual([
      { id: 's-local', subject: L1, user_id: null },
      { id: 's-oidc', subject: 'idp|abc', user_id: null },
      { id: 's-user', subject: U1, user_id: U1 },
    ]);
    expect(await q('SELECT id, user_id, scopes FROM api_keys ORDER BY id')).toEqual([
      { id: K1, user_id: U1, scopes: ['read'] },
      { id: K2, user_id: null, scopes: [] },
    ]);
    expect(await q(`SELECT conname FROM pg_constraint WHERE conrelid = to_regclass('user_sessions') AND contype = 'f'`)).toHaveLength(1);

    const before = await dump(client);
    expect((await runAdvisoryMigrations(client, { migrations: coreMigrations })).applied).toEqual([]);
    expect(await dump(client)).toEqual(before);
  });

  it('stops with table, column and count, changing nothing', async () => {
    const client = await db044();
    await client.pool.query(`UPDATE users SET groups = 'ops,dev'`);
    await client.pool.query(`UPDATE api_keys SET id = 'key-' || name`);
    const before = await dump(client);
    await expect(runAdvisoryMigrations(client, { migrations: coreMigrations })).rejects.toThrow(
      /users\.groups: 1 value[\s\S]*api_keys\.id: 2 values/);
    expect(await dump(client)).toEqual(before);
  });

  it('keeps local-user and OIDC sessions working, and unknown ids are not found', async () => {
    const client = await db044();
    await runAdvisoryMigrations(client, { migrations: coreMigrations });
    const store = createSqlSessionStore(client);
    const expiresAt = new Date(Date.now() + 60_000);
    for (const [idHash, sub] of [['n1', U1], ['n2', L1], ['n3', 'idp|new']] as const) {
      await store.create({ idHash, sub, expiresAt, data: { k: idHash } });
      expect(await store.touch(idHash)).toMatchObject({ sub, data: { k: idHash } });
    }
    expect(await store.revokeSubject('idp|new')).toBe(1);
    expect(await createDbLocalUserStore(client).findById!('not-a-uuid')).toBeNull();
  });

  const empty = async () => {
    const client = await schema.createClient();
    const q = async (sql: string) => (await client.pool.query(sql)).rows as Array<Record<string, unknown>>;
    return { client, q };
  };

  it('moves app_secrets and the full-text bookkeeping', async () => {
    // `public` too: the server may have pg_trgm installed there.
    const client = await createDbClient({
      backend: 'postgres', assertHa: false, databaseUrl: buildSchemaDatabaseUrl(testDbUrl!, `${schema.schemaName},public`),
    }) as PgDbClient;
    try {
      await movesSecretsAndFullText(client, async (sql) => (await client.pool.query(sql)).rows);
    } finally {
      await client.close();
    }
  });

  it('leaves an owner that names no user and adds no foreign key', async () => {
    const { client, q } = await empty();
    await keepsOrphanKeyOwner(client, q, async () => (await q(`SELECT 1 FROM pg_constraint
      WHERE conrelid = to_regclass('api_keys') AND contype = 'f'`)).length > 0);
  });

  it('converts a service\'s session table', async () => {
    const { client, q } = await empty();
    await convertsSessions(client, q);
  });
});
