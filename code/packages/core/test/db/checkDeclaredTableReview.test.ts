import { desc, sql } from 'drizzle-orm';
import { customType, integer, sqliteTable, text, uniqueIndex, index } from 'drizzle-orm/sqlite-core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkDeclaredTable,
  col,
  createDbClient,
  defineTable,
  type DeclaredTable,
  type SqliteDbClient,
} from '../../src/db/index.js';

const only = (sqlite: unknown) => ({ sqlite }) as unknown as DeclaredTable;

describe('checkDeclaredTable review cases (SQLite)', () => {
  let dir: string;
  let client: SqliteDbClient;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'af-check-review-'));
    const created = await createDbClient({
      backend: 'sqlite',
      sqlitePath: join(dir, 'test.sqlite'),
      assertHa: false,
    });
    if (created.backend !== 'sqlite') throw new Error('Expected sqlite client');
    client = created;
  });

  afterEach(() => {
    client?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function check(ddl: string, table: DeclaredTable) {
    client.sqlite.exec(ddl);
    return checkDeclaredTable(client, table);
  }

  async function differs(ddl: string, table: DeclaredTable, pattern: RegExp) {
    const res = await check(ddl, table);
    expect(res.matches).toBe(false);
    expect(res.differences.join('\n')).toMatch(pattern);
  }

  async function same(ddl: string, table: DeclaredTable) {
    expect((await check(ddl, table)).differences).toEqual([]);
  }

  it('reports an undeclared generated column', async () => {
    await differs(
      'CREATE TABLE t (a INTEGER, b INTEGER GENERATED ALWAYS AS (a + 1) VIRTUAL)',
      only(sqliteTable('t', { a: integer('a') })),
      /unexpected column "b"/,
    );
  });

  const generated = (mode: 'virtual' | 'stored') =>
    only(
      sqliteTable('t', {
        a: integer('a'),
        b: integer('b').generatedAlwaysAs(sql`a + 1`, { mode }),
      }),
    );

  it.each(['virtual', 'stored'] as const)('matches a %s generated column', async (mode) => {
    await same(
      `CREATE TABLE t (a INTEGER, b INTEGER GENERATED ALWAYS AS (a + 1) ${mode.toUpperCase()})`,
      generated(mode),
    );
  });

  it('reports a declared generated column that is plain', async () => {
    await differs('CREATE TABLE t (a INTEGER, b INTEGER)', generated('virtual'), /"b".*generated/);
  });

  it('reports a generated column stored differently', async () => {
    await differs(
      'CREATE TABLE t (a INTEGER, b INTEGER AS (a + 1) VIRTUAL)',
      generated('stored'),
      /"b".*generated/,
    );
  });

  const autoinc = (autoIncrement: boolean) =>
    only(sqliteTable('t', { id: integer('id').primaryKey({ autoIncrement }) }));

  it('reports a missing AUTOINCREMENT', async () => {
    await differs('CREATE TABLE t (id integer primary key)', autoinc(true), /autoincrement/i);
  });

  it('reports an undeclared AUTOINCREMENT', async () => {
    await differs(
      'CREATE TABLE t (id integer primary key autoincrement)',
      autoinc(false),
      /autoincrement/i,
    );
  });

  it('matches AUTOINCREMENT, ignoring the word in comments and strings', async () => {
    await same('CREATE TABLE t (id integer primary key AUTOINCREMENT)', autoinc(true));
    client.sqlite.exec('DROP TABLE t');
    await same(
      'CREATE TABLE t (id integer primary key /* autoincrement */) -- autoincrement',
      autoinc(false),
    );
  });

  const uniq = defineTable('t', { a: col.text('a') }, { uniques: [{ name: 't_a', columns: ['a'] }] });

  it.each([
    ['column collation', 'CREATE TABLE t (a TEXT COLLATE NOCASE, UNIQUE (a))'],
    ['index collation', 'CREATE TABLE t (a TEXT); CREATE UNIQUE INDEX t_a ON t (a COLLATE NOCASE)'],
    ['inherited collation', 'CREATE TABLE t (a TEXT COLLATE RTRIM); CREATE UNIQUE INDEX t_a ON t (a)'],
  ])('reports a non-default %s on a declared unique', async (_label, ddl) => {
    await differs(ddl, uniq, /collation/);
  });

  it('reports a non-default collation on a text primary key', async () => {
    await differs(
      'CREATE TABLE t (a TEXT COLLATE NOCASE PRIMARY KEY)',
      defineTable('t', { a: col.text('a').primaryKey() }),
      /collation/,
    );
  });

  it('matches a collation declared by index expression or column type', async () => {
    await same(
      'CREATE TABLE t (a TEXT); CREATE UNIQUE INDEX t_a ON t (a COLLATE NOCASE)',
      only(
        sqliteTable('t', { a: text('a') }, (t) => [
          uniqueIndex('t_a').on(sql`${t.a} collate nocase`),
        ]),
      ),
    );
    client.sqlite.exec('DROP TABLE t');
    const nocase = customType<{ data: string }>({ dataType: () => 'text collate nocase' });
    await same(
      'CREATE TABLE t (a TEXT COLLATE NOCASE UNIQUE)',
      only(sqliteTable('t', { a: nocase('a').unique('t_a') })),
    );
  });

  it.each([
    ['a line comment', 'CREATE TABLE t (a INTEGER -- CONSTRAINT c CHECK (a > 0)\n)'],
    ['a block comment', 'CREATE TABLE t (a INTEGER /* CONSTRAINT c CHECK (a > 0) */)'],
    ['a string', "CREATE TABLE t (a INTEGER, b TEXT DEFAULT 'CONSTRAINT c CHECK (a > 0)')"],
    ['a quoted name', 'CREATE TABLE t (a INTEGER, "CONSTRAINT c CHECK" TEXT)'],
  ])('does not see a named check inside %s', async (_label, ddl) => {
    await differs(
      ddl,
      only(
        defineTable('t', { a: col.integer('a') }, { checks: [{ name: 'c', sql: (t) => sql`${t.a} > 0` }] })
          .sqlite,
      ),
      /missing check constraint "c"/,
    );
  });

  it('still reads real named checks around comments and strings', async () => {
    await same(
      "CREATE TABLE t (a INTEGER DEFAULT '--', CONSTRAINT /* x */ 'c' -- y\n CHECK (a > 0))",
      defineTable(
        't',
        { a: col.integer('a').sqlite((b) => b.default(sql`'--'`)) },
        { checks: [{ name: 'c', sql: (t) => sql`${t.a} > 0` }] },
      ),
    );
  });

  it('matches indexes that sort a column descending', async () => {
    await same(
      'CREATE TABLE t (a INTEGER, b INTEGER); CREATE INDEX t_ab ON t (a DESC, b ASC)',
      only(
        sqliteTable('t', { a: integer('a'), b: integer('b') }, (t) => [
          index('t_ab').on(desc(t.a), sql`${t.b} asc`),
        ]),
      ),
    );
  });
});
