import { getTableConfig as pgConfig, text as pgText } from 'drizzle-orm/pg-core';
import { getTableConfig as sqliteConfig, text as sqliteText } from 'drizzle-orm/sqlite-core';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { col, createDbClient, defineTable } from '../../src/db/index.js';
import {
  defined,
  definedKeys,
  handPerPg,
  handPerSqlite,
  handPg,
  handPgKeys,
  handSqlite,
  handSqliteKeys,
  perDefined,
  type NoteId,
} from './defineTableFixture.js';

// Compile-time checks: `npm run typecheck` fails when a pair differs.
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

type Pg = typeof defined.pg;
type Lite = typeof defined.sqlite;
type PerPg = typeof perDefined.pg;
type PerLite = typeof perDefined.sqlite;
export type Checks = [
  Expect<Equal<Pg['$inferSelect'], typeof handPg.$inferSelect>>,
  Expect<Equal<Pg['$inferInsert'], typeof handPg.$inferInsert>>,
  Expect<Equal<Lite['$inferSelect'], typeof handSqlite.$inferSelect>>,
  Expect<Equal<Lite['$inferInsert'], typeof handSqlite.$inferInsert>>,
  Expect<Equal<PerPg['$inferSelect'], typeof handPerPg.$inferSelect>>,
  Expect<Equal<PerPg['$inferInsert'], typeof handPerPg.$inferInsert>>,
  Expect<Equal<PerLite['$inferSelect'], typeof handPerSqlite.$inferSelect>>,
  Expect<Equal<PerLite['$inferInsert'], typeof handPerSqlite.$inferInsert>>,
  Expect<Equal<(typeof definedKeys.integer.pg)['$inferInsert'], typeof handPgKeys.integer.$inferInsert>>,
  Expect<Equal<(typeof definedKeys.boolean.pg)['$inferInsert'], typeof handPgKeys.boolean.$inferInsert>>,
  Expect<Equal<(typeof definedKeys.timestamp.pg)['$inferInsert'], typeof handPgKeys.timestamp.$inferInsert>>,
  Expect<Equal<(typeof definedKeys.text.pg)['$inferInsert'], typeof handPgKeys.text.$inferInsert>>,
  Expect<Equal<(typeof definedKeys.integer.sqlite)['$inferInsert'], typeof handSqliteKeys.integer.$inferInsert>>,
  Expect<Equal<(typeof definedKeys.boolean.sqlite)['$inferInsert'], typeof handSqliteKeys.boolean.$inferInsert>>,
  Expect<Equal<(typeof definedKeys.timestamp.sqlite)['$inferInsert'], typeof handSqliteKeys.timestamp.$inferInsert>>,
  Expect<Equal<(typeof definedKeys.text.sqlite)['$inferInsert'], typeof handSqliteKeys.text.$inferInsert>>,
  // @ts-expect-error the check itself rejects a type that differs
  Expect<Equal<Pg['$inferSelect']['rank'], string>>,
  // @ts-expect-error and rejects `any`
  Expect<Equal<Pg['$inferSelect']['rank'], any>>,
  // @ts-expect-error per column rejects `any`
  Expect<Equal<PerPg['$inferSelect']['tsv'], any>>,
  // @ts-expect-error per column preserves dialect-specific row types
  Expect<Equal<PerLite['$inferSelect']['isoAt'], Date>>,
  // @ts-expect-error per column preserves PostgreSQL row type too
  Expect<Equal<PerPg['$inferSelect']['isoAt'], string>>,
];

// @ts-expect-error a default must have the column's type
col.integer('n').default('one');
// @ts-expect-error unique() takes the caller's name
col.text('n').unique();
// @ts-expect-error every column is named by the caller
col.text();
// @ts-expect-error per column default must match both sides' enum type
col.per({ pg: () => pgText('s', { enum: ['a', 'b'] }), sqlite: () => sqliteText('s', { enum: ['a', 'b'] }) }).default('c');

const SQL_OF = (v: unknown): unknown =>
  v && typeof v === 'object' && 'queryChunks' in v ? JSON.stringify(v) : v;

function describeColumns(columns: ReturnType<typeof pgConfig>['columns'] | ReturnType<typeof sqliteConfig>['columns']) {
  return columns.map((c) => ({
    name: c.name,
    columnType: c.columnType,
    sqlType: c.getSQLType(),
    notNull: c.notNull,
    hasDefault: c.hasDefault,
    default: SQL_OF(c.default),
    defaultFn: c.defaultFn?.(),
    onUpdateFn: c.onUpdateFn?.(),
    primary: c.primary,
    autoIncrement: 'autoIncrement' in c ? c.autoIncrement : undefined,
    isUnique: c.isUnique,
    uniqueName: c.uniqueName,
  }));
}

describe('defineTable', () => {
  it('builds the PostgreSQL table drizzle would build by hand', () => {
    expect(pgConfig(defined.pg).name).toBe('notes');
    expect(describeColumns(pgConfig(defined.pg).columns)).toEqual(
      describeColumns(pgConfig(handPg).columns),
    );
  });

  it('builds the SQLite table drizzle would build by hand', () => {
    expect(sqliteConfig(defined.sqlite).name).toBe('notes');
    const hand = describeColumns(sqliteConfig(handSqlite).columns);
    // `stamp` has a PostgreSQL-only default, so SQLite has none.
    expect(describeColumns(sqliteConfig(defined.sqlite).columns)).toEqual(hand);
  });

  it('leaves a column unchanged when a modifier derives another from it', () => {
    const base = col.text('a');
    const strict = base.notNull().default('x');
    const table = defineTable('t', { a: base });
    const other = defineTable('u', { a: strict });
    expect(pgConfig(table.pg).columns[0]).toMatchObject({ notNull: false, hasDefault: false });
    expect(sqliteConfig(other.sqlite).columns[0]).toMatchObject({ notNull: true, default: 'x' });
  });

  it('builds col.per columns matching hand-written tables in both dialects', () => {
    expect(pgConfig(perDefined.pg).name).toBe('per_items');
    expect(describeColumns(pgConfig(perDefined.pg).columns)).toEqual(
      describeColumns(pgConfig(handPerPg).columns),
    );
    expect(sqliteConfig(perDefined.sqlite).name).toBe('per_items');
    expect(describeColumns(sqliteConfig(perDefined.sqlite).columns)).toEqual(
      describeColumns(sqliteConfig(handPerSqlite).columns),
    );
  });

  it('calls col.per factories once per table so one column works in two tables', () => {
    let pgCalls = 0;
    let sqliteCalls = 0;
    const shared = col
      .per({
        pg: () => {
          pgCalls += 1;
          return pgText('shared');
        },
        sqlite: () => {
          sqliteCalls += 1;
          return sqliteText('shared');
        },
      })
      .notNull();
    const t1 = defineTable('t1', { shared });
    expect(pgCalls).toBe(1);
    expect(sqliteCalls).toBe(1);
    const t2 = defineTable('t2', { shared });
    expect(pgCalls).toBe(2);
    expect(sqliteCalls).toBe(2);
    expect(pgConfig(t1.pg).columns[0]?.table).toBe(t1.pg);
    expect(pgConfig(t2.pg).columns[0]?.table).toBe(t2.pg);
    expect(sqliteConfig(t1.sqlite).columns[0]?.table).toBe(t1.sqlite);
    expect(sqliteConfig(t2.sqlite).columns[0]?.table).toBe(t2.sqlite);
  });

  it('inserts and selects on SQLite through a createDbClient handle', async () => {
    const client = await createDbClient({
      backend: 'sqlite',
      sqlitePath: ':memory:',
      env: {},
      sqliteSchema: { notes: defined.sqlite },
    });
    if (client.backend !== 'sqlite') throw new Error('expected sqlite');
    try {
      client.sqlite.exec(`CREATE TABLE notes (
        id text PRIMARY KEY, body text NOT NULL, slug text CONSTRAINT notes_slug_key UNIQUE,
        rank integer NOT NULL DEFAULT 7, score real, done integer NOT NULL DEFAULT 0,
        meta text NOT NULL DEFAULT '{}', extra text, token text NOT NULL, touched integer,
        created_at integer NOT NULL, seen_at integer DEFAULT 0, stamp text NOT NULL)`);
      const id = '11111111-1111-4111-8111-111111111111' as NoteId;
      const at = new Date('2026-05-04T03:02:01.123Z');
      client.db.insert(defined.sqlite).values({ id, body: 'hi', at, stamp: 's', extra: ['a'] }).run();
      const rows = client.db.select().from(defined.sqlite).where(eq(defined.sqlite.id, id)).all();
      expect(rows).toEqual([
        {
          id, body: 'hi', slug: null, rank: 7, score: null, done: false, meta: {}, extra: ['a'],
          token: 'generated', touched: 1, at, seen: new Date(0), stamp: 's',
        },
      ]);
    } finally {
      client.close();
    }
  });
});
