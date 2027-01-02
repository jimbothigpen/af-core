import { asc, desc, sql, type BuildColumns, type BuildExtraConfigColumns } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import * as lite from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { compareTables } from '../../src/db/index.js';
import { folders, handPgNotes, handSqliteNotes, notes } from './defineTableConstraintsFixture.js';

const basePg = pg.pgTable('t', { a: pg.text('a') });
const baseSqlite = lite.sqliteTable('t', { a: lite.text('a') });

const pgOnly = (declared: pg.PgTable, hand: pg.PgTable) =>
  compareTables({ pg: declared, sqlite: baseSqlite }, { pg: hand, sqlite: baseSqlite });
const sqliteOnly = (declared: lite.SQLiteTable, hand: lite.SQLiteTable) =>
  compareTables({ pg: basePg, sqlite: declared }, { pg: basePg, sqlite: hand });

/** A one-column PostgreSQL table; the property key is `a`. */
const p = (column: pg.PgColumnBuilderBase) => pg.pgTable('t', { a: column });
const s = (column: lite.SQLiteColumnBuilderBase) => lite.sqliteTable('t', { a: column });

const two = () => ({ a: pg.text('a'), b: pg.text('b') });
const pe = (
  extra: (
    t: BuildExtraConfigColumns<'t', ReturnType<typeof two>, 'pg'>,
  ) => pg.PgTableExtraConfigValue[],
) => pg.pgTable('t', two(), extra);
const twoLite = () => ({ a: lite.text('a'), b: lite.text('b') });
const se = (
  extra: (
    t: BuildColumns<'t', ReturnType<typeof twoLite>, 'sqlite'>,
  ) => lite.SQLiteTableExtraConfigValue[],
) => lite.sqliteTable('t', twoLite(), extra);

const parent = pg.pgTable('parent', { id: pg.text('id'), other: pg.text('other') });
const parent2 = pg.pgTable('parent2', { id: pg.text('id'), other: pg.text('other') });
const liteParent = lite.sqliteTable('parent', { id: lite.text('id'), other: lite.text('other') });

type Fk = {
  name?: string;
  column?: 'a' | 'b';
  target?: typeof parent | typeof parent2;
  targetColumn?: 'id' | 'other';
  onDelete?: 'cascade';
  onUpdate?: 'cascade';
};
const fk = ({
  name = 'f',
  column = 'a',
  target = parent,
  targetColumn = 'id',
  onDelete,
  onUpdate,
}: Fk = {}) =>
  pe((t) => {
    const key = pg.foreignKey({
      name,
      columns: [t[column]],
      foreignColumns: [target[targetColumn]],
    });
    if (onDelete) key.onDelete(onDelete);
    if (onUpdate) key.onUpdate(onUpdate);
    return [key];
  });

const mood = pg.pgEnum('mood', ['x', 'y']);
const mood2 = pg.pgEnum('mood', ['y', 'x']);
const custom = (type: string) => pg.customType<{ data: string }>({ dataType: () => type })('a');

type Case<T> = [title: string, declared: T, hand: T, where: string, property: string | string[]];

const pgCases: Case<pg.PgTable>[] = [
  ['table name', p(pg.text('a')), pg.pgTable('u', { a: pg.text('a') }), 'table t', 'name'],
  ['schema', p(pg.text('a')), pg.pgSchema('other').table('t', { a: pg.text('a') }), 'table t', 'schema'],
  ['property key', p(pg.text('a')), pg.pgTable('t', { b: pg.text('a') }), 'column a', 'property key'],
  ['database name', p(pg.text('a')), p(pg.text('b')), 'column a', 'database name'],
  ['SQL type', p(pg.varchar('a', { length: 1 })), p(pg.varchar('a', { length: 2 })), 'column a', ['SQL type', 'length']],
  ['custom SQL type', p(custom('citext')), p(custom('ltree')), 'column a', 'SQL type'],
  ['column class', p(pg.text('a')), p(pg.varchar('a')), 'column a', ['column class', 'SQL type']],
  ['string vs date', p(pg.date('a', { mode: 'string' })), p(pg.date('a', { mode: 'date' })), 'column a', 'column class'],
  ['precision', p(pg.timestamp('a', { precision: 3 })), p(pg.timestamp('a', { precision: 6 })), 'column a', ['precision', 'SQL type']],
  ['timezone', p(pg.timestamp('a', { withTimezone: true })), p(pg.timestamp('a')), 'column a', ['withTimezone', 'SQL type']],
  ['notNull', p(pg.text('a').notNull()), p(pg.text('a')), 'column a', 'notNull'],
  ['primary', p(pg.text('a').notNull().primaryKey()), p(pg.text('a').notNull()), 'column a', 'primary'],
  ['unique', p(pg.text('a').unique()), p(pg.text('a')), 'column a', ['unique', 'unique name']],
  ['unique name', p(pg.text('a').unique('x')), p(pg.text('a').unique('y')), 'column a', 'unique name'],
  ['unique nulls', p(pg.text('a').unique('x', { nulls: 'not distinct' })), p(pg.text('a').unique('x')), 'column a', 'uniqueType'],
  ['enum values', p(pg.text('a', { enum: ['x'] })), p(pg.text('a', { enum: ['y'] })), 'column a', 'enum values'],
  ['enum type', p(mood('a')), p(mood2('a')), 'column a', 'enum'],
  ['default value', p(pg.text('a').default('x')), p(pg.text('a').default('y')), 'column a', 'default'],
  ['default null', p(pg.text('a').default(sql`null`)), p(pg.text('a')), 'column a', 'default'],
  ['default SQL', p(pg.text('a').default(sql`lower('A')`)), p(pg.text('a').default(sql`upper('A')`)), 'column a', 'default'],
  ['default SQL parameter', p(pg.text('a').default(sql`lower(${'A'})`)), p(pg.text('a').default(sql`lower(${'B'})`)), 'column a', 'default'],
  ['default json', p(pg.jsonb('a').default({ k: 1 })), p(pg.jsonb('a').default({ k: 2 })), 'column a', 'default'],
  ['$defaultFn', p(pg.text('a').$defaultFn(() => 'x')), p(pg.text('a')), 'column a', '$defaultFn'],
  ['$onUpdateFn', p(pg.text('a').$onUpdateFn(() => 'x')), p(pg.text('a')), 'column a', '$onUpdateFn'],
  ['generated', p(pg.text('a').generatedAlwaysAs(() => sql`'x'`)), p(pg.text('a').generatedAlwaysAs(() => sql`'y'`)), 'column a', 'generated'],
  ['identity', p(pg.integer('a').generatedAlwaysAsIdentity()), p(pg.integer('a').generatedByDefaultAsIdentity()), 'column a', 'generatedIdentity'],
  ['array element', p(pg.varchar('a', { enum: ['x'] }).array()), p(pg.varchar('a', { enum: ['y'] }).array()), 'column a', 'baseBuilder'],
  ['name taken from key', pg.pgTable('t', { aB: pg.text('aB') }), pg.pgTable('t', { aB: pg.text() }), 'column aB', 'keyAsName'],

  ['index name', pe((t) => [pg.index('i').on(t.a)]), pe((t) => [pg.index('j').on(t.a)]), 'index i', 'name'],
  ['index column order', pe((t) => [pg.index('i').on(t.a, t.b)]), pe((t) => [pg.index('i').on(t.b, t.a)]), 'index i', 'columns'],
  ['index expression', pe((t) => [pg.index('i').on(sql`lower(${t.a})`)]), pe((t) => [pg.index('i').on(sql`upper(${t.a})`)]), 'index i', 'columns'],
  ['index sort order', pe((t) => [pg.index('i').on(t.a.desc())]), pe((t) => [pg.index('i').on(t.a)]), 'index i', 'columns'],
  ['index nulls order', pe((t) => [pg.index('i').on(t.a.nullsFirst())]), pe((t) => [pg.index('i').on(t.a)]), 'index i', 'columns'],
  ['index unique', pe((t) => [pg.uniqueIndex('i').on(t.a)]), pe((t) => [pg.index('i').on(t.a)]), 'index i', 'unique'],
  ['index where', pe((t) => [pg.index('i').on(t.a).where(sql`${t.a} > 'x'`)]), pe((t) => [pg.index('i').on(t.a)]), 'index i', 'where'],
  ['index using', pe((t) => [pg.index('i').using('hash', t.a)]), pe((t) => [pg.index('i').using('btree', t.a)]), 'index i', 'using'],
  ['unique constraint name', pe((t) => [pg.unique('u').on(t.a)]), pe((t) => [pg.unique('v').on(t.a)]), 'unique constraint u', 'name'],
  ['unique constraint columns', pe((t) => [pg.unique('u').on(t.a, t.b)]), pe((t) => [pg.unique('u').on(t.b, t.a)]), 'unique constraint u', 'columns'],
  ['unique constraint nulls', pe((t) => [pg.unique('u').on(t.a).nullsNotDistinct()]), pe((t) => [pg.unique('u').on(t.a)]), 'unique constraint u', 'nullsNotDistinct'],
  ['primary key name', pe((t) => [pg.primaryKey({ name: 'k', columns: [t.a, t.b] })]), pe((t) => [pg.primaryKey({ name: 'l', columns: [t.a, t.b] })]), 'primary key k', 'name'],
  ['primary key column order', pe((t) => [pg.primaryKey({ name: 'k', columns: [t.a, t.b] })]), pe((t) => [pg.primaryKey({ name: 'k', columns: [t.b, t.a] })]), 'primary key k', 'columns'],
  ['foreign key name', fk(), fk({ name: 'g' }), 'foreign key f', 'name'],
  ['foreign key columns', fk(), fk({ column: 'b' }), 'foreign key f', 'columns'],
  ['foreign key target table', fk(), fk({ target: parent2 }), 'foreign key f', 'target table'],
  ['foreign key target columns', fk(), fk({ targetColumn: 'other' }), 'foreign key f', 'target columns'],
  ['foreign key onDelete', fk({ onDelete: 'cascade' }), fk(), 'foreign key f', 'onDelete'],
  ['foreign key onUpdate', fk({ onUpdate: 'cascade' }), fk(), 'foreign key f', 'onUpdate'],
  ['check name', pe((t) => [pg.check('c', sql`${t.a} > 'x'`)]), pe((t) => [pg.check('d', sql`${t.a} > 'x'`)]), 'check c', 'name'],
  ['check SQL', pe((t) => [pg.check('c', sql`${t.a} > 'x'`)]), pe((t) => [pg.check('c', sql`${t.a} > 'y'`)]), 'check c', 'sql'],
  ['policy', pe(() => [pg.pgPolicy('r', { using: sql`true` })]), pe(() => [pg.pgPolicy('r', { using: sql`false` })]), 'policy r', 'using'],
  ['row level security', pg.pgTable('t', { a: pg.text('a') }).enableRLS(), p(pg.text('a')), 'table t', 'row level security'],
];

const sqliteCases: Case<lite.SQLiteTable>[] = [
  ['table name', s(lite.text('a')), lite.sqliteTable('u', { a: lite.text('a') }), 'table t', 'name'],
  ['property key', s(lite.text('a')), lite.sqliteTable('t', { b: lite.text('a') }), 'column a', 'property key'],
  ['database name', s(lite.text('a')), s(lite.text('b')), 'column a', 'database name'],
  ['SQL type', s(lite.text('a', { length: 1 })), s(lite.text('a', { length: 2 })), 'column a', ['SQL type', 'length']],
  ['timestamp vs timestamp_ms', s(lite.integer('a', { mode: 'timestamp' })), s(lite.integer('a', { mode: 'timestamp_ms' })), 'column a', 'mode'],
  ['boolean', s(lite.integer('a', { mode: 'boolean' })), s(lite.integer('a')), 'column a', ['column class', 'mode']],
  ['json', s(lite.text('a', { mode: 'json' })), s(lite.text('a')), 'column a', 'column class'],
  ['notNull', s(lite.text('a').notNull()), s(lite.text('a')), 'column a', 'notNull'],
  ['autoIncrement', s(lite.integer('a').primaryKey({ autoIncrement: true })), s(lite.integer('a').primaryKey()), 'column a', 'autoIncrement'],
  ['unique name', s(lite.text('a').unique('x')), s(lite.text('a').unique('y')), 'column a', 'unique name'],
  ['enum values', s(lite.text('a', { enum: ['x'] })), s(lite.text('a', { enum: ['x', 'y'] })), 'column a', 'enum values'],
  ['default', s(lite.integer('a').default(0)), s(lite.integer('a').default(1)), 'column a', 'default'],
  ['$defaultFn', s(lite.text('a').$defaultFn(() => 'x')), s(lite.text('a')), 'column a', '$defaultFn'],
  ['$onUpdateFn', s(lite.text('a').$onUpdateFn(() => 'x')), s(lite.text('a')), 'column a', '$onUpdateFn'],
  ['index sort order', se((t) => [lite.index('i').on(desc(t.a))]), se((t) => [lite.index('i').on(asc(t.a))]), 'index i', 'columns'],
  ['index column order', se((t) => [lite.index('i').on(t.a, t.b)]), se((t) => [lite.index('i').on(t.b, t.a)]), 'index i', 'columns'],
  ['index unique', se((t) => [lite.uniqueIndex('i').on(t.a)]), se((t) => [lite.index('i').on(t.a)]), 'index i', 'unique'],
  ['index where', se((t) => [lite.index('i').on(t.a).where(sql`${t.a} > 'x'`)]), se((t) => [lite.index('i').on(t.a)]), 'index i', 'where'],
  ['unique constraint', se((t) => [lite.unique('u').on(t.a, t.b)]), se((t) => [lite.unique('u').on(t.b, t.a)]), 'unique constraint u', 'columns'],
  ['primary key', se((t) => [lite.primaryKey({ name: 'k', columns: [t.a, t.b] })]), se((t) => [lite.primaryKey({ name: 'k', columns: [t.b, t.a] })]), 'primary key k', 'columns'],
  [
    'foreign key',
    se((t) => [lite.foreignKey({ name: 'f', columns: [t.a], foreignColumns: [liteParent.id] }).onDelete('cascade')]),
    se((t) => [lite.foreignKey({ name: 'f', columns: [t.a], foreignColumns: [liteParent.id] })]),
    'foreign key f',
    'onDelete',
  ],
  ['check', se((t) => [lite.check('c', sql`${t.a} > 'x'`)]), se((t) => [lite.check('c', sql`${t.a} > 'y'`)]), 'check c', 'sql'],
];

/** One line per listed property, and no others. A setting that shows in two
 * properties, such as a length and the SQL type, lists both. */
function expectOnly(lines: string[], dialect: string, where: string, property: string | string[]) {
  const table = where === 'table t' ? `${dialect} table t` : `${dialect} table t ${where}`;
  const found = lines.map((line) => {
    expect(line).toMatch(/: declared .+, hand-written .+$/);
    expect(line.startsWith(`${table}: `)).toBe(true);
    return line.slice(table.length + 2).split(': declared ')[0];
  });
  expect(found.sort()).toEqual([property].flat().sort());
}

describe('compareTables', () => {
  it('finds no difference between a declaration and its hand-written tables', () => {
    expect(compareTables(notes, { pg: handPgNotes, sqlite: handSqliteNotes })).toEqual([]);
    expect(compareTables(folders, folders)).toEqual([]);
  });

  it('ignores the order of columns, indexes and constraints', () => {
    const one = pg.pgTable('t', { a: pg.text('a'), b: pg.text('b') }, (t) => [
      pg.index('i').on(t.a),
      pg.index('j').on(t.b),
      pg.check('c', sql`true`),
      pg.check('d', sql`false`),
    ]);
    const other = pg.pgTable('t', { b: pg.text('b'), a: pg.text('a') }, (t) => [
      pg.check('d', sql`false`),
      pg.index('j').on(t.b),
      pg.check('c', sql`true`),
      pg.index('i').on(t.a),
    ]);
    expect(pgOnly(one, other)).toEqual([]);
  });

  it('names dialect, table, column and both values', () => {
    expect(pgOnly(p(pg.text('a').notNull()), p(pg.text('a')))).toEqual([
      'pg table t column a: notNull: declared true, hand-written false',
    ]);
  });

  it.each(pgCases)('pg: %s', (_title, declared, hand, where, property) => {
    expectOnly(pgOnly(declared, hand), 'pg', where, property);
  });

  it.each(sqliteCases)('sqlite: %s', (_title, declared, hand, where, property) => {
    expectOnly(sqliteOnly(declared, hand), 'sqlite', where, property);
  });

  it('reports what only one side has', () => {
    expect(pgOnly(pe(() => []), pg.pgTable('t', { a: pg.text('a') }))).toEqual([
      'pg table t column b: declared present, hand-written missing',
    ]);
    expect(pgOnly(pe(() => []), pe((t) => [pg.index('i').on(t.a)]))).toEqual([
      'pg table t index i: declared missing, hand-written present',
    ]);
  });
});
