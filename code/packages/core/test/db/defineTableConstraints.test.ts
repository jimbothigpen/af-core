import { eq, sql, type SQL } from 'drizzle-orm';
import { getTableConfig as pgConfig, PgDialect } from 'drizzle-orm/pg-core';
import { getTableConfig as sqliteConfig, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { col, createDbClient, defineTable } from '../../src/db/index.js';
import {
  folders,
  handPgNotes,
  handSqliteNotes,
  notes,
  tree,
} from './defineTableConstraintsFixture.js';

// Compile-time checks: `npm run typecheck` fails when an error below disappears.
const columns = { a: col.text('a'), b: col.text('b') };
const refs = { pg: () => [folders.pg.id] as const, sqlite: () => [folders.sqlite.id] as const };
export function unknownKeys(): void {
  // @ts-expect-error unknown key in an index
  defineTable('t', columns, { indexes: [{ name: 'i', on: ['a', 'nope'] }] });
  // @ts-expect-error unknown key in a unique
  defineTable('t', columns, { uniques: [{ name: 'u', columns: ['nope'] }] });
  // @ts-expect-error unknown key in a primary key
  defineTable('t', columns, { primaryKey: { name: 'p', columns: ['nope'] } });
  // @ts-expect-error unknown key in a foreign key
  defineTable('t', columns, { foreignKeys: [{ name: 'f', columns: ['nope'], references: refs }] });
  // @ts-expect-error unknown column in a partial index condition
  defineTable('t', columns, { indexes: [{ name: 'i', on: ['a'], where: (t) => sql`${t.nope}` }] });
  // @ts-expect-error unknown column in a check
  defineTable('t', columns, { checks: [{ name: 'c', sql: (t) => sql`${t.nope}` }] });
  // @ts-expect-error unknown column in the PostgreSQL extras
  defineTable('t', columns, { pg: (t) => [t.nope] });
  // @ts-expect-error unknown column in the SQLite extras
  defineTable('t', columns, { sqlite: (t) => [t.nope] });
  // @ts-expect-error unknown option
  defineTable('t', columns, { index: [] });
  // @ts-expect-error every name is the caller's
  defineTable('t', columns, { indexes: [{ on: ['a'] }] });
}

type Dialect = PgDialect | SQLiteSyncDialect;
type Config = ReturnType<typeof pgConfig> | ReturnType<typeof sqliteConfig>;

/** The constraints and indexes of a table as plain, comparable data, in name order. */
function describeExtras(config: Config, dialect: Dialect) {
  const text = (v: SQL) => dialect.sqlToQuery(v).sql;
  const named = <T extends { name?: string }>(list: T[]) =>
    list.sort((x, y) => String(x.name).localeCompare(String(y.name)));
  const names = (list: readonly { name: string }[]) => list.map((c) => c.name);
  return {
    indexes: named(
      config.indexes.map(({ config: i }) => {
        const index = i as {
          name?: string;
          unique?: boolean;
          method?: string;
          where?: SQL;
          columns: unknown[];
        };
        return {
          name: index.name,
          unique: index.unique,
          method: index.method,
          where: index.where && text(index.where),
          columns: index.columns.map((c) => {
            const part = c as { name?: string; indexConfig?: unknown; queryChunks?: unknown };
            return part.queryChunks ? text(c as SQL) : { name: part.name, opts: part.indexConfig };
          }),
        };
      }),
    ),
    uniques: named(
      config.uniqueConstraints.map((u) => ({ name: u.getName(), columns: names(u.columns) })),
    ),
    primaryKeys: named(
      config.primaryKeys.map((p) => ({ name: p.getName(), columns: names(p.columns) })),
    ),
    foreignKeys: named(
      config.foreignKeys.map((f) => {
        const ref = f.reference();
        return {
          name: f.getName(),
          columns: names(ref.columns),
          foreignTable: ref.foreignTable,
          foreignColumns: names(ref.foreignColumns),
          onDelete: f.onDelete,
          onUpdate: f.onUpdate,
        };
      }),
    ),
    checks: named(config.checks.map((c) => ({ name: c.name, sql: text(c.value) }))),
  };
}

describe('defineTable constraints and indexes', () => {
  it('declares what drizzle declares by hand on PostgreSQL', () => {
    const dialect = new PgDialect();
    const actual = describeExtras(pgConfig(notes.pg), dialect);
    expect(actual).toEqual(describeExtras(pgConfig(handPgNotes), dialect));
    expect(actual.indexes).toHaveLength(4);
    expect(actual.uniques).toHaveLength(2);
    expect(actual.primaryKeys).toHaveLength(1);
    expect(actual.foreignKeys).toHaveLength(1);
    expect(actual.checks).toHaveLength(1);
    expect(actual.foreignKeys[0]?.foreignTable).toBe(folders.pg);
  });

  it('declares what drizzle declares by hand on SQLite', () => {
    const dialect = new SQLiteSyncDialect();
    const actual = describeExtras(sqliteConfig(notes.sqlite), dialect);
    expect(actual).toEqual(describeExtras(sqliteConfig(handSqliteNotes), dialect));
    expect(actual.indexes).toHaveLength(3);
    expect(actual.uniques).toHaveLength(2);
    expect(actual.primaryKeys).toHaveLength(1);
    expect(actual.foreignKeys).toHaveLength(1);
    expect(actual.checks).toHaveLength(1);
    expect(actual.foreignKeys[0]?.foreignTable).toBe(folders.sqlite);
  });

  it('lets a table refer to itself', () => {
    const [pgKey] = pgConfig(tree.pg).foreignKeys;
    const [liteKey] = sqliteConfig(tree.sqlite).foreignKeys;
    expect(pgKey?.reference().foreignTable).toBe(tree.pg);
    expect(liteKey?.reference().foreignTable).toBe(tree.sqlite);
    expect(pgKey?.onDelete).toBe('no action');
    expect(liteKey?.onDelete).toBe('no action');
  });

  it('queries a declared table on SQLite', async () => {
    const client = await createDbClient({
      backend: 'sqlite',
      sqlitePath: ':memory:',
      env: {},
      sqliteSchema: { notes: notes.sqlite },
    });
    if (client.backend !== 'sqlite') throw new Error('expected sqlite');
    try {
      client.sqlite.exec(`CREATE TABLE notes (
        tenant_id text NOT NULL, id text NOT NULL, folder_id text, slug text NOT NULL,
        rank integer NOT NULL DEFAULT 0, at integer NOT NULL,
        CONSTRAINT notes_pk PRIMARY KEY (tenant_id, id))`);
      const row = { tenantId: 't', id: 'n', slug: 's', at: 1 };
      client.db.insert(notes.sqlite).values(row).run();
      client.db
        .insert(notes.sqlite)
        .values({ ...row, at: 2 })
        .onConflictDoUpdate({
          target: [notes.sqlite.tenantId, notes.sqlite.id],
          set: { at: 2 },
        })
        .run();
      expect(
        client.db.select().from(notes.sqlite).where(eq(notes.sqlite.id, 'n')).all(),
      ).toEqual([{ ...row, folderId: null, rank: 0, at: 2 }]);
    } finally {
      client.close();
    }
  });
});
