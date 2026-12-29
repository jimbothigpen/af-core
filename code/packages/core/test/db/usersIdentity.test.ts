import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  convertTable, coreMigrations, createDbClient, runAdvisoryMigrations, usersMigrations, withTransaction,
  type DbClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

const ISS = 'https://idp.example.test';
const MARK = `${ISS}#duplicate-user:`;
const testDbUrl = getTestDatabaseUrl();
/** Core as released before the identity key. */
const before = coreMigrations.filter((m) => m.id !== '0024_users_identity_key');

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

async function exec(client: DbClient, statement: string): Promise<Array<Record<string, unknown>>> {
  if (client.backend === 'postgres') return (await client.pool.query(statement)).rows;
  const prepared = client.sqlite.prepare(statement);
  if (prepared.reader) return prepared.all() as Array<Record<string, unknown>>;
  prepared.run();
  return [];
}

interface Row { n: number; issuer?: string | null; subject?: string | null; active?: boolean; login?: number }

function insert(client: DbClient, row: Row): Promise<unknown> {
  const text = (v: string | null) => (v === null ? 'NULL' : `'${v}'`);
  const time = (ms: number) => (client.backend === 'postgres' ? `to_timestamp(${ms / 1000})` : String(ms));
  const flag = (v: boolean) => (client.backend === 'postgres' ? String(v) : String(Number(v)));
  return exec(client, `INSERT INTO users
    (id, email, issuer, oidc_subject, is_active, last_login_at, created_at, updated_at)
    VALUES ('${id(row.n)}', 'u${row.n}@example.test', ${text(row.issuer === undefined ? ISS : row.issuer)},
    ${text(row.subject === undefined ? 'sub' : row.subject)}, ${flag(row.active ?? true)},
    ${row.login === undefined ? 'NULL' : time(row.login)}, ${time(row.n * 1000)}, ${time(row.n * 1000)})`);
}

const identities = (client: DbClient) => exec(client, 'SELECT id, issuer, oidc_subject FROM users ORDER BY id');

function suite(open: () => Promise<DbClient>): void {
  it('lets one of two concurrent first sign-ins of an identity make the row', async () => {
    const client = await open();
    await runAdvisoryMigrations(client, { migrations: coreMigrations });
    const results = await Promise.allSettled([insert(client, { n: 1 }), insert(client, { n: 2 })]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await identities(client)).toHaveLength(1);
  });

  it('keeps one identity apart from another and allows rows without one', async () => {
    const client = await open();
    await runAdvisoryMigrations(client, { migrations: coreMigrations });
    await insert(client, { n: 1 });
    await insert(client, { n: 2, issuer: 'https://other.example.test' });
    await insert(client, { n: 3, subject: 'other' });
    await insert(client, { n: 4, issuer: null });
    await insert(client, { n: 5, issuer: null });
    await insert(client, { n: 6, subject: null });
    await insert(client, { n: 7, subject: null });
    expect(await identities(client)).toHaveLength(7);
  });

  it('migrates existing duplicates keeping every row, value and reference', async () => {
    const client = await open();
    await runAdvisoryMigrations(client, { migrations: before });
    await insert(client, { n: 1, login: 1_000_000 });
    await insert(client, { n: 2, login: 2_000_000 });
    await insert(client, { n: 3 });
    // A disabled row does not take the identity from an enabled one, however recent.
    await insert(client, { n: 4, login: 9_000_000, active: false });
    const now = client.backend === 'postgres' ? 'now()' : '0';
    await exec(client, `INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, created_at)
      VALUES ('${id(9)}', '${id(1)}', 'k', 'h', 'p', ${now})`);

    await runAdvisoryMigrations(client, { migrations: coreMigrations });

    expect(await identities(client)).toEqual([
      { id: id(1), issuer: MARK + id(1), oidc_subject: 'sub' },
      { id: id(2), issuer: ISS, oidc_subject: 'sub' },
      { id: id(3), issuer: MARK + id(3), oidc_subject: 'sub' },
      { id: id(4), issuer: MARK + id(4), oidc_subject: 'sub' },
    ]);
    expect(await exec(client, 'SELECT user_id FROM api_keys')).toEqual([{ user_id: id(1) }]);
    await expect(insert(client, { n: 5 })).rejects.toThrow(/unique/i);
  });

  it('adds the key with usersMigrations too', async () => {
    const client = await open();
    await runAdvisoryMigrations(client, { migrations: before });
    await runAdvisoryMigrations(client, { migrations: usersMigrations });
    await insert(client, { n: 1 });
    await expect(insert(client, { n: 2 })).rejects.toThrow(/unique/i);
  });

  it('converts a users table that holds duplicates', async () => {
    const client = await open();
    await exec(client, `CREATE TABLE users (id text PRIMARY KEY, email text, iss text, sub text,
      tenant_id text NOT NULL DEFAULT 'default', created_at ${client.backend === 'postgres' ? 'timestamptz' : 'integer'} NOT NULL,
      updated_at ${client.backend === 'postgres' ? 'timestamptz' : 'integer'} NOT NULL)`);
    const now = client.backend === 'postgres' ? 'now()' : '0';
    for (const n of [1, 2]) {
      await exec(client, `INSERT INTO users (id, email, iss, sub, created_at, updated_at)
        VALUES ('${id(n)}', 'u${n}@example.test', '${ISS}', 'sub', ${now}, ${now})`);
    }
    await withTransaction(client, (tx) => {
      const done = convertTable(tx, {
        table: 'users', extended: true,
        columns: {
          id: 'id', email: 'email', issuer: 'iss', oidc_subject: 'sub', tenant_id: 'tenant_id',
          created_at: 'created_at', updated_at: 'updated_at',
        },
      });
      return done;
    });
    expect(await identities(client)).toEqual([
      { id: id(1), issuer: ISS, oidc_subject: 'sub' },
      { id: id(2), issuer: MARK + id(2), oidc_subject: 'sub' },
    ]);
    await expect(insert(client, { n: 3 })).rejects.toThrow(/unique/i);
  });
}

describe('users identity key (SQLite)', () => {
  const clients: DbClient[] = [];
  afterAll(async () => { for (const c of clients) await c.close(); });
  suite(async () => {
    const client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' });
    clients.push(client);
    return client;
  });
});

describe.skipIf(!testDbUrl)('users identity key (PostgreSQL)', () => {
  let schema: PgTestSchema;
  beforeAll(async () => { schema = await createPgTestSchema(testDbUrl!, 'af_identity'); });
  beforeEach(async () => { await schema.reset(); });
  afterAll(async () => { await schema?.drop(); });
  suite(() => schema.createClient());
});
