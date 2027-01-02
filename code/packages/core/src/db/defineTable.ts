/**
 * Declare a table once and get an ordinary drizzle table for PostgreSQL and one
 * for SQLite. This only builds drizzle objects: no DDL and no data conversion.
 * Every table, column, constraint and index name is the caller's.
 */
import type {
  $Type,
  BuildColumns,
  BuildExtraConfigColumns,
  Column,
  HasDefault,
  HasRuntimeDefault,
  IsPrimaryKey,
  NotNull,
  SQL,
} from 'drizzle-orm';
import {
  boolean as pgBoolean,
  check as pgCheck,
  foreignKey as pgForeignKey,
  index as pgIndex,
  integer as pgInteger,
  jsonb as pgJsonb,
  pgTable,
  primaryKey as pgPrimaryKey,
  real as pgReal,
  text as pgText,
  timestamp as pgTimestamp,
  unique as pgUnique,
  uniqueIndex as pgUniqueIndex,
  uuid as pgUuid,
  type AnyPgColumn,
  type PgColumnBuilderBase,
  type PgTableExtraConfigValue,
  type PgTableWithColumns,
} from 'drizzle-orm/pg-core';
import {
  check as sqliteCheck,
  foreignKey as sqliteForeignKey,
  index as sqliteIndex,
  integer as sqliteInteger,
  primaryKey as sqlitePrimaryKey,
  real as sqliteReal,
  sqliteTable,
  text as sqliteText,
  unique as sqliteUnique,
  uniqueIndex as sqliteUniqueIndex,
  type AnySQLiteColumn,
  type SQLiteColumnBuilderBase,
  type SQLiteTableExtraConfigValue,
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

/** At least one, as drizzle requires of a constraint or index. */
type NonEmpty<T> = readonly [T, ...T[]];

/** The column keys of a {@link defineTable} call. */
type Key<C extends DualColumns> = keyof C & string;

/** One side's columns as `where` and `sql` see them. */
type SideColumns<C extends DualColumns> = { readonly [K in keyof C]: Column };

type ReferentialAction = 'cascade' | 'restrict' | 'no action' | 'set null' | 'set default';

/**
 * Constraints and indexes of {@link defineTable}. Everything but `pg` and
 * `sqlite` applies to both tables.
 */
export interface DualTableExtras<N extends string, C extends DualColumns> {
  readonly indexes?: readonly {
    readonly name: string;
    readonly on: NonEmpty<Key<C>>;
    readonly unique?: boolean;
    /** Makes the index partial. */
    readonly where?: (t: SideColumns<C>) => SQL;
  }[];
  readonly uniques?: readonly {
    readonly name: string;
    readonly columns: NonEmpty<Key<C>>;
  }[];
  readonly primaryKey?: {
    readonly name: string;
    readonly columns: NonEmpty<Key<C>>;
  };
  readonly foreignKeys?: readonly {
    readonly name: string;
    readonly columns: NonEmpty<Key<C>>;
    /**
     * Read when drizzle reads the key, so a table may refer to itself; as with
     * drizzle, annotate the return type then: `(): [AnyPgColumn] => [t.pg.id]`.
     */
    readonly references: {
      readonly pg: () => NonEmpty<AnyPgColumn>;
      readonly sqlite: () => NonEmpty<AnySQLiteColumn>;
    };
    readonly onDelete?: ReferentialAction;
    readonly onUpdate?: ReferentialAction;
  }[];
  readonly checks?: readonly {
    readonly name: string;
    readonly sql: (t: SideColumns<C>) => SQL;
  }[];
  /** More drizzle `pg-core` extras, for the PostgreSQL table only. */
  readonly pg?: (
    t: BuildExtraConfigColumns<N, PgBuilders<C>, 'pg'>,
  ) => PgTableExtraConfigValue[];
  /** More drizzle `sqlite-core` extras, for the SQLite table only. */
  readonly sqlite?: (
    t: BuildColumns<N, SqliteBuilders<C>, 'sqlite'>,
  ) => SQLiteTableExtraConfigValue[];
}

/** The drizzle functions of one dialect that build its extras. */
interface ExtrasKit {
  index(name: string): { on(...columns: unknown[]): { where(condition: SQL): unknown } };
  uniqueIndex: ExtrasKit['index'];
  unique(name: string): { on(...columns: unknown[]): unknown };
  primaryKey(config: { name: string; columns: unknown[] }): unknown;
  foreignKey(config: { name: string; columns: unknown[]; foreignColumns: unknown }): {
    onDelete(action: ReferentialAction): unknown;
    onUpdate(action: ReferentialAction): unknown;
  };
  check(name: string, condition: SQL): unknown;
}

// Each dialect types its functions over its own columns; the keys that select
// the columns are already checked by `DualTableExtras`.
const pgKit = {
  index: pgIndex,
  uniqueIndex: pgUniqueIndex,
  unique: pgUnique,
  primaryKey: pgPrimaryKey,
  foreignKey: pgForeignKey,
  check: pgCheck,
} as unknown as ExtrasKit;

const sqliteKit = {
  index: sqliteIndex,
  uniqueIndex: sqliteUniqueIndex,
  unique: sqliteUnique,
  primaryKey: sqlitePrimaryKey,
  foreignKey: sqliteForeignKey,
  check: sqliteCheck,
} as unknown as ExtrasKit;

/** The extras both tables share, built for one side. */
function commonExtras<N extends string, C extends DualColumns>(
  kit: ExtrasKit,
  side: 'pg' | 'sqlite',
  extras: DualTableExtras<N, C>,
  t: SideColumns<C>,
): unknown[] {
  const pick = (keys: readonly Key<C>[]) => keys.map((key) => t[key]);
  const { indexes = [], uniques = [], primaryKey, foreignKeys = [], checks = [] } = extras;
  return [
    ...indexes.map((i) => {
      const built = (i.unique ? kit.uniqueIndex : kit.index)(i.name).on(...pick(i.on));
      return i.where ? built.where(i.where(t)) : built;
    }),
    ...uniques.map((u) => kit.unique(u.name).on(...pick(u.columns))),
    ...(primaryKey
      ? [kit.primaryKey({ name: primaryKey.name, columns: pick(primaryKey.columns) })]
      : []),
    ...foreignKeys.map((f) => {
      const key = kit.foreignKey({
        name: f.name,
        columns: pick(f.columns),
        // drizzle reads this when it reads the key, not here.
        get foreignColumns() {
          return f.references[side]();
        },
      });
      if (f.onDelete) key.onDelete(f.onDelete);
      if (f.onUpdate) key.onUpdate(f.onUpdate);
      return key;
    }),
    ...checks.map((c) => kit.check(c.name, c.sql(t))),
  ];
}

export function defineTable<N extends string, C extends DualColumns>(
  name: N,
  columns: C,
  extras: DualTableExtras<N, NoInfer<C>> = {},
): DefinedTable<N, C> {
  const entries = Object.entries(columns);
  const pg = Object.fromEntries(entries.map(([key, c]) => [key, c.buildPg()])) as PgBuilders<C>;
  const sqlite = Object.fromEntries(
    entries.map(([key, c]) => [key, c.buildSqlite()]),
  ) as SqliteBuilders<C>;
  return {
    pg: pgTable<N, PgBuilders<C>>(
      name,
      pg,
      (t) =>
        [
          ...commonExtras(pgKit, 'pg', extras, t as unknown as SideColumns<C>),
          ...(extras.pg?.(t) ?? []),
        ] as PgTableExtraConfigValue[],
    ),
    sqlite: sqliteTable<N, SqliteBuilders<C>>(
      name,
      sqlite,
      (t) =>
        [
          ...commonExtras(sqliteKit, 'sqlite', extras, t as unknown as SideColumns<C>),
          ...(extras.sqlite?.(t) ?? []),
        ] as SQLiteTableExtraConfigValue[],
    ),
  };
}
