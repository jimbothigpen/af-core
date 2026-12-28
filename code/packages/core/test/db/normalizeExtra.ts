import { expect } from 'vitest';
import {
  convertTable, fullTextMigrations, runAdvisoryMigrations, sessionMigrations, coreMigrations,
  searchFullText, withTransaction, type DbClient,
} from '../../src/db/index.js';
import { secretStoreMigrations } from '../../src/secrets/sql.js';
import { release044, rows044, U1, L1 } from './normalizeFixture.js';

type Query = (sql: string) => Promise<Array<Record<string, unknown>>>;

/** Rows of `app_secrets` and the full-text bookkeeping move too; a second indexed table still works. */
export async function movesSecretsAndFullText(client: DbClient, q: Query): Promise<void> {
  await q('CREATE TABLE notes (id text PRIMARY KEY, body text)');
  await q('CREATE TABLE pages (id text PRIMARY KEY, body text)');
  const notes = fullTextMigrations({ table: 'notes', idColumn: 'id', columns: ['body'] });
  await runAdvisoryMigrations(client, { migrations: [secretStoreMigrations[0]!, notes[0]!] });
  const at = client.backend === 'postgres' ? 'now()' : '1';
  await q(`INSERT INTO app_secrets (tenant_id, key, version, value, created_at) VALUES ('default', 'k', 1, 'cipher', ${at})`);
  await q(`INSERT INTO notes (id, body) VALUES ('n1', 'alpha')`);

  await runAdvisoryMigrations(client, { migrations: [...secretStoreMigrations, ...notes] });
  await runAdvisoryMigrations(client, { migrations: fullTextMigrations({ table: 'pages', idColumn: 'id', columns: ['body'] }) });
  await q(`INSERT INTO pages (id, body) VALUES ('p1', 'beta')`);

  expect(await q('SELECT encrypted_value FROM app_secrets')).toEqual([{ encrypted_value: 'cipher' }]);
  expect(await searchFullText(client, { table: 'notes', query: 'alpha', limit: 5 })).toHaveLength(1);
  expect(await searchFullText(client, { table: 'pages', query: 'beta', limit: 5 })).toHaveLength(1);
}

/** A `user_id` that names no user stays, and the key has no foreign key to add. */
export async function keepsOrphanKeyOwner(client: DbClient, q: Query, hasKey: () => Promise<boolean>): Promise<void> {
  await runAdvisoryMigrations(client, { migrations: release044 });
  for (const sql of rows044((ms) => (client.backend === 'postgres' ? `to_timestamp(${ms / 1000})` : String(ms)), client.backend === 'postgres' ? 'true' : '1')) {
    await q(sql);
  }
  if (client.backend === 'postgres') await q('ALTER TABLE api_keys DROP CONSTRAINT api_keys_user_id_fkey');
  else {
    await q('PRAGMA writable_schema = ON');
    await q(`UPDATE sqlite_master SET sql = replace(sql, 'REFERENCES users (id) ON DELETE CASCADE', '') WHERE name = 'api_keys'`);
    await q('PRAGMA writable_schema = RESET');
  }
  await q(`UPDATE api_keys SET user_id = '${L1}' WHERE user_id = '${U1}'`);
  await runAdvisoryMigrations(client, { migrations: coreMigrations });
  expect(await q('SELECT count(*) AS n FROM api_keys WHERE user_id IS NOT NULL')).toEqual([{ n: expect.anything() }]);
  expect(await hasKey()).toBe(false);
}

/** `convertTable` takes a service's `user_id` as the session subject. */
export async function convertsSessions(client: DbClient, q: Query): Promise<void> {
  await runAdvisoryMigrations(client, { migrations: coreMigrations });
  const at = client.backend === 'postgres' ? 'now()' : '1';
  await q(`INSERT INTO users (id, email, created_at, updated_at) VALUES ('${U1}', 'a@example.test', ${at}, ${at})`);
  await q('DROP TABLE user_sessions');
  await q(`CREATE TABLE user_sessions (sid text PRIMARY KEY, uid text, until ${client.backend === 'postgres' ? 'timestamptz' : 'integer'})`);
  await q(`INSERT INTO user_sessions VALUES ('a', '${U1}', ${at}), ('b', 'idp|x', ${at})`);
  await withTransaction(client, async (tx) => {
    await convertTable(tx, {
      table: 'user_sessions',
      columns: { id: 'sid', user_id: 'uid', expires_at: 'until', ...(client.backend === 'sqlite' ? { created_at: () => 1, updated_at: () => 1 } : {}) },
    });
  });
  expect(await q('SELECT id, subject, user_id FROM user_sessions ORDER BY id')).toEqual([
    { id: 'a', subject: U1, user_id: U1 },
    { id: 'b', subject: 'idp|x', user_id: null },
  ]);
  expect(sessionMigrations.length).toBeGreaterThan(1);
}
