import { afterEach, describe, expect, it } from 'vitest';
import {
  coreMigrations, createDbClient, runAdvisoryMigrations, type SqliteDbClient,
} from '../../src/db/index.js';
import { createSqlSessionStore } from '../../src/auth/sessionStore.js';
import { K1, K2, L1, U1, release044, rows044 } from './normalizeFixture.js';
import { convertsSessions, keepsOrphanKeyOwner, movesSecretsAndFullText } from './normalizeExtra.js';

const clients: SqliteDbClient[] = [];
afterEach(() => { for (const c of clients.splice(0)) c.close(); });

async function db044(): Promise<SqliteDbClient> {
  const client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' }) as SqliteDbClient;
  clients.push(client);
  await runAdvisoryMigrations(client, { migrations: release044 });
  for (const sql of rows044((ms) => String(ms), '1')) client.sqlite.exec(sql);
  return client;
}

function dump(client: SqliteDbClient): unknown {
  const schema = client.sqlite.prepare<[], { name: string; sql: string }>(
    'SELECT name, sql FROM sqlite_master ORDER BY name').all();
  const data = schema.filter((s) => s.sql?.startsWith('CREATE TABLE'))
    .map((s) => [s.name, client.sqlite.prepare(`SELECT * FROM "${s.name}"`).all()]);
  return { schema, data };
}

const columns = (client: SqliteDbClient, table: string) =>
  (client.sqlite.pragma(`table_info(${table})`) as Array<{ name: string }>).map((c) => c.name);

describe('0.4.4 database (SQLite)', () => {
  it('moves with its rows, and a second start changes nothing', async () => {
    const client = await db044();
    await runAdvisoryMigrations(client, { migrations: coreMigrations });
    const q = (sql: string) => client.sqlite.prepare(sql).all();

    expect(q('SELECT id, subject, user_id, updated_at FROM user_sessions ORDER BY id')).toEqual([
      { id: 's-local', subject: L1, user_id: null, updated_at: 1_700_000_000_000 },
      { id: 's-oidc', subject: 'idp|abc', user_id: null, updated_at: 1_700_000_000_000 },
      { id: 's-user', subject: U1, user_id: U1, updated_at: 1_700_000_000_000 },
    ]);
    expect(q('PRAGMA foreign_key_list(user_sessions)')).toMatchObject([{ table: 'users', from: 'user_id' }]);
    expect(q('SELECT id, user_id, scopes, expires_at FROM api_keys ORDER BY id')).toEqual([
      { id: K1, user_id: U1, scopes: '["read"]', expires_at: null },
      { id: K2, user_id: null, scopes: '[]', expires_at: null },
    ]);
    expect(q('SELECT detail_data FROM audit_logs')).toEqual([{ detail_data: '{"n":1}' }]);
    expect(q('SELECT created_at FROM app_config')).toEqual([{ created_at: 1_700_000_000_000 }]);
    expect(q('SELECT tenant_id, claimed_until_at FROM af_event_webhook_deliveries'))
      .toEqual([{ tenant_id: 'default', claimed_until_at: 0 }]);
    for (const table of ['ran_migrations', 'af_idempotency', 'af_event_marks', 'af_event_cursors', 'user_sessions']) {
      expect(columns(client, table)).toEqual(expect.arrayContaining(['tenant_id', 'created_at']));
    }
    const indexes = (q("SELECT name FROM sqlite_master WHERE type = 'index'") as Array<{ name: string }>).map((r) => r.name);
    expect(indexes).toContain('local_users_tenant_id_idx');
    expect(indexes).not.toContain('local_users_tenant_idx');

    const before = dump(client);
    const second = await runAdvisoryMigrations(client, { migrations: coreMigrations });
    expect(second.applied).toEqual([]);
    expect(dump(client)).toEqual(before);
  });

  it('stops with table, column and count, changing nothing', async () => {
    const client = await db044();
    client.sqlite.exec(`UPDATE users SET groups = 'ops,dev'`);
    client.sqlite.exec(`UPDATE user_sessions SET data = '{broken' WHERE id <> 's-user'`);
    const before = dump(client);
    await expect(runAdvisoryMigrations(client, { migrations: coreMigrations })).rejects.toThrow(
      /users\.groups: 1 value[\s\S]*user_sessions\.data: 2 values/);
    expect(dump(client)).toEqual(before);
  });

  it('stops on a flag that is neither 0 nor 1, and checks flags afterwards', async () => {
    const client = await db044();
    client.sqlite.exec('UPDATE local_users SET is_active = 7');
    await expect(runAdvisoryMigrations(client, { migrations: coreMigrations })).rejects.toThrow(/local_users\.is_active: 1 value/);
    client.sqlite.exec('UPDATE local_users SET is_active = 1');
    await runAdvisoryMigrations(client, { migrations: coreMigrations });
    for (const sql of ['UPDATE users SET is_active = 7', 'UPDATE local_users SET is_active = 7', 'UPDATE app_config SET is_secret = 7']) {
      expect(() => client.sqlite.exec(sql)).toThrow(/CHECK/);
    }
  });

  it('keeps local-user and OIDC sessions working', async () => {
    const client = await db044();
    await runAdvisoryMigrations(client, { migrations: coreMigrations });
    const store = createSqlSessionStore(client);
    const expiresAt = new Date(Date.now() + 60_000);
    for (const [idHash, sub] of [['n1', U1], ['n2', L1], ['n3', 'idp|new']] as const) {
      await store.create({ idHash, sub, expiresAt, data: { k: idHash } });
      expect(await store.touch(idHash)).toMatchObject({ sub, data: { k: idHash } });
    }
    expect(client.sqlite.prepare("SELECT user_id FROM user_sessions WHERE id IN ('n1','n2','n3') ORDER BY id").all())
      .toEqual([{ user_id: U1 }, { user_id: null }, { user_id: null }]);
    expect(await store.revokeSubject('idp|new')).toBe(1);
  });

  const empty = async () => {
    const client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' }) as SqliteDbClient;
    clients.push(client);
    const q = async (sql: string) => {
      const statement = client.sqlite.prepare(sql);
      if (statement.reader) return statement.all() as Array<Record<string, unknown>>;
      statement.run();
      return [];
    };
    return { client, q };
  };

  it('moves app_secrets and the full-text bookkeeping', async () => {
    const { client, q } = await empty();
    await movesSecretsAndFullText(client, q);
  });

  it('leaves an owner that names no user and adds no foreign key', async () => {
    const { client, q } = await empty();
    client.sqlite.unsafeMode(true);
    await keepsOrphanKeyOwner(client, q, async () =>
      (client.sqlite.pragma('foreign_key_list(api_keys)') as unknown[]).length > 0);
  });

  it('converts a service\'s session table', async () => {
    const { client, q } = await empty();
    await convertsSessions(client, q);
  });
});
