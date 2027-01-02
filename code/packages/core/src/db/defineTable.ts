/**
 * Declare a table once and get an ordinary drizzle table for PostgreSQL and one
 * for SQLite. This only builds drizzle objects: no DDL and no data conversion.
 * Every table, column and unique name is the caller's.
 */
import type {
  $Type,
  BuildColumns,
  HasDefault,
  HasRuntimeDefault,
  IsPrimaryKey,
  NotNull,
} from 'drizzle-orm';
import {
  boolean as pgBoolean,
  integer as pgInteger,
  jsonb as pgJsonb,
  pgTable,
  real as pgReal,
  text as pgText,
  timestamp as pgTimestamp,
  uuid as pgUuid,
  type PgColumnBuilderBase,
  type PgTableWithColumns,
} from 'drizzle-orm/pg-core';
import {
  integer as sqliteInteger,
  real as sqliteReal,
  sqliteTable,
  text as sqliteText,
  type SQLiteColumnBuilderBase,
  type SQLiteTableWithColumns,
} from 'drizzle-orm/sqlite-core';

/** The value type of a drizzle column builder, honouring `$type<T>()`. */
type DataOf<B extends PgColumnBuilderBase | SQLiteColumnBuilderBase> = B['_'] extends {
  $type: infer U;
}
  ? U
  : B['_']['data'];

/** A value both sides of a column accept. */
type Value<P extends PgColumnBuilderBase, S extends SQLiteColumnBuilderBase> = DataOf<P> & DataOf<S>;

/** As drizzle: an integer-backed SQLite primary key also has a default. */
type SqlitePrimaryKey<S extends SQLiteColumnBuilderBase> = S['_']['columnType'] extends
  | 'SQLiteInteger'
  | 'SQLiteBoolean'
  | 'SQLiteTimestamp'
  ? IsPrimaryKey<HasDefault<NotNull<S>>>
  : IsPrimaryKey<NotNull<S>>;

/** The modifiers core applies to the drizzle builders of both sides. */
interface Modifiable {
  notNull(): unknown;
  default(value: unknown): unknown;
  $type(): unknown;
  $defaultFn(fn: () => unknown): unknown;
  $onUpdateFn(fn: () => unknown): unknown;
  primaryKey(): unknown;
  unique(name: string): unknown;
}

/**
 * One column of {@link defineTable}. Immutable: each modifier returns a new
 * column, and each table gets its own drizzle builders.
 */
export class DualColumn<P extends PgColumnBuilderBase, S extends SQLiteColumnBuilderBase> {
  constructor(
    readonly buildPg: () => P,
    readonly buildSqlite: () => S,
  ) {}

  private both<P2 extends PgColumnBuilderBase, S2 extends SQLiteColumnBuilderBase>(
    apply: (builder: Modifiable) => unknown,
  ): DualColumn<P2, S2> {
    // drizzle's modifiers return `this` with a narrower type, which cannot be
    // expressed over an open type parameter: each caller states the result.
    return new DualColumn<P2, S2>(
      () => apply(this.buildPg() as unknown as Modifiable) as P2,
      () => apply(this.buildSqlite() as unknown as Modifiable) as S2,
    );
  }

  notNull(): DualColumn<NotNull<P>, NotNull<S>> {
    return this.both((b) => b.notNull());
  }

  default(value: Value<P, S>): DualColumn<HasDefault<P>, HasDefault<S>> {
    return this.both((b) => b.default(value));
  }

  $type<T>(): DualColumn<$Type<P, T>, $Type<S, T>> {
    return this.both((b) => b.$type());
  }

  $defaultFn(
    fn: () => Value<P, S>,
  ): DualColumn<HasRuntimeDefault<HasDefault<P>>, HasRuntimeDefault<HasDefault<S>>> {
    return this.both((b) => b.$defaultFn(fn));
  }

  $onUpdateFn(fn: () => Value<P, S>): DualColumn<HasDefault<P>, HasDefault<S>> {
    return this.both((b) => b.$onUpdateFn(fn));
  }

  primaryKey(): DualColumn<IsPrimaryKey<NotNull<P>>, SqlitePrimaryKey<S>> {
    return this.both((b) => b.primaryKey());
  }

  unique(name: string): DualColumn<P, S> {
    return this.both((b) => b.unique(name));
  }

  /** Change the PostgreSQL side only, e.g. `.pg((b) => b.defaultNow())`. */
  pg<P2 extends PgColumnBuilderBase>(change: (builder: P) => P2): DualColumn<P2, S> {
    return new DualColumn(() => change(this.buildPg()), this.buildSqlite);
  }

  /** Change the SQLite side only. */
  sqlite<S2 extends SQLiteColumnBuilderBase>(change: (builder: S) => S2): DualColumn<P, S2> {
    return new DualColumn(this.buildPg, () => change(this.buildSqlite()));
  }
}

function column<P extends PgColumnBuilderBase, S extends SQLiteColumnBuilderBase>(
  buildPg: () => P,
  buildSqlite: () => S,
): DualColumn<P, S> {
  return new DualColumn(buildPg, buildSqlite);
}

/** Column kinds, each as its PostgreSQL type and its SQLite storage. */
export const col = {
  /** `uuid` / `text`. */
  uuid: <N extends string>(name: N) =>
    column(
      () => pgUuid(name),
      () => sqliteText(name),
    ),
  /** `text` / `text`. */
  text: <N extends string>(name: N) =>
    column(
      () => pgText(name),
      () => sqliteText(name),
    ),
  /** `integer` / `integer`. */
  integer: <N extends string>(name: N) =>
    column(
      () => pgInteger(name),
      () => sqliteInteger(name),
    ),
  /** `real` / `real`. */
  real: <N extends string>(name: N) =>
    column(
      () => pgReal(name),
      () => sqliteReal(name),
    ),
  /** `boolean` / `integer` in boolean mode. */
  boolean: <N extends string>(name: N) =>
    column(
      () => pgBoolean(name),
      () => sqliteInteger(name, { mode: 'boolean' }),
    ),
  /** `timestamp with time zone` / `integer` milliseconds, both read as `Date`. */
  timestamp: <N extends string>(name: N) =>
    column(
      () => pgTimestamp(name, { withTimezone: true, mode: 'date' }),
      () => sqliteInteger(name, { mode: 'timestamp_ms' }),
    ),
  /** `jsonb` / `text` in JSON mode, both typed `T`. */
  json: <T, N extends string = string>(name: N) =>
    column(
      () => pgJsonb(name).$type<T>(),
      () => sqliteText(name, { mode: 'json' }).$type<T>(),
    ),
  /** Column built from dialect-specific drizzle builders, called once per table. */
  per: <P extends PgColumnBuilderBase, S extends SQLiteColumnBuilderBase>(builders: {
    pg: () => P;
    sqlite: () => S;
  }): DualColumn<P, S> => column(builders.pg, builders.sqlite),
};

/** The columns argument of {@link defineTable}. */
export type DualColumns = Record<
  string,
  {
    readonly buildPg: () => PgColumnBuilderBase;
    readonly buildSqlite: () => SQLiteColumnBuilderBase;
  }
>;

type PgBuilders<C extends DualColumns> = { [K in keyof C]: ReturnType<C[K]['buildPg']> };
type SqliteBuilders<C extends DualColumns> = { [K in keyof C]: ReturnType<C[K]['buildSqlite']> };

export interface DefinedTable<N extends string, C extends DualColumns> {
  readonly pg: PgTableWithColumns<{
    name: N;
    schema: undefined;
    columns: BuildColumns<N, PgBuilders<C>, 'pg'>;
    dialect: 'pg';
  }>;
  readonly sqlite: SQLiteTableWithColumns<{
    name: N;
    schema: undefined;
    columns: BuildColumns<N, SqliteBuilders<C>, 'sqlite'>;
    dialect: 'sqlite';
  }>;
}

export function defineTable<N extends string, C extends DualColumns>(
  name: N,
  columns: C,
): DefinedTable<N, C> {
  const entries = Object.entries(columns);
  const pg = Object.fromEntries(entries.map(([key, c]) => [key, c.buildPg()])) as PgBuilders<C>;
  const sqlite = Object.fromEntries(
    entries.map(([key, c]) => [key, c.buildSqlite()]),
  ) as SqliteBuilders<C>;
  return {
    pg: pgTable<N, PgBuilders<C>>(name, pg),
    sqlite: sqliteTable<N, SqliteBuilders<C>>(name, sqlite),
  };
}
