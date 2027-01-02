/**
 * Prove that a {@link defineTable} declaration equals the hand-written drizzle
 * tables it is meant to replace, before those are deleted.
 */
import { Column, ColumnBuilder, SQL, getTableColumns, is } from 'drizzle-orm';
import { toCamelCase, toSnakeCase } from 'drizzle-orm/casing';
import {
  PgDialect,
  getTableConfig as getPgTableConfig,
  isPgEnum,
  type PgTable,
} from 'drizzle-orm/pg-core';
import {
  SQLiteSyncDialect,
  getTableConfig as getSqliteTableConfig,
  type SQLiteTable,
} from 'drizzle-orm/sqlite-core';

interface DialectTables {
  readonly pg: PgTable;
  readonly sqlite: SQLiteTable;
}

type Render = (value: SQL) => { sql: string; params: unknown[] };

/** Properties of one column, constraint or index, each as comparable text. */
type Props = Record<string, string>;

interface Item {
  readonly name: string;
  readonly props: Props;
}

/** A value as text: equal text means an equal value. Functions show presence only. */
function describe(value: unknown, render: Render): string {
  const next = (v: unknown) => describe(v, render);
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${value}n`;
  // A PostgreSQL enum type is itself a function.
  if (isPgEnum(value)) {
    return `enum ${next({ name: value.enumName, schema: value.schema, values: value.enumValues })}`;
  }
  if (typeof value === 'function') return 'function';
  if (typeof value !== 'object' || value === null) return String(value);
  if (is(value, SQL)) {
    const query = render(value);
    return `sql ${JSON.stringify(query.sql)} params ${next(query.params)}`;
  }
  if (is(value, Column)) return `column ${JSON.stringify(value.name)}`;
  // The element type of a PostgreSQL array column.
  if (is(value, ColumnBuilder)) {
    return next(columnConfig((value as unknown as { config: object }).config));
  }
  if (value instanceof Date) return `Date(${String(value.getTime())})`;
  if (value instanceof Uint8Array) return `bytes(${Buffer.from(value).toString('hex')})`;
  if (Array.isArray(value)) return `[${value.map(next).join(', ')}]`;
  if (value instanceof Set) return `Set ${next([...value])}`;
  if (value instanceof Map) return `Map ${next([...value])}`;
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}: ${next(v)}`);
  const prototype = Object.getPrototypeOf(value) as object | null;
  const text = `{${entries.join(', ')}}`;
  if (prototype === Object.prototype || prototype === null) return text;
  // A class instance may keep its value private.
  return `${prototype.constructor.name}(${JSON.stringify(String(value))}) ${text}`;
}

/** A column's builder config without what only repeats another setting. */
function columnConfig(config: object): Record<string, unknown> {
  const result: Record<string, unknown> = { ...(config as Record<string, unknown>) };
  delete result['hasDefault'];
  // Follows from the column class.
  delete result['dataType'];
  // drizzle fills in a unique name whether or not the column is unique.
  if (!result['isUnique']) {
    delete result['uniqueName'];
    delete result['uniqueType'];
  }
  // drizzle calls a generated expression given as a thunk; so does this.
  const generated = result['generated'] as { as: unknown } | undefined;
  if (generated && typeof generated.as === 'function' && !isPgEnum(generated.as)) {
    result['generated'] = { ...generated, as: (generated.as as () => unknown)() };
  }
  return result;
}

/** The names the difference lines use for column config keys. */
const COLUMN_LABELS: Record<string, string> = {
  name: 'database name',
  columnType: 'column class',
  primaryKey: 'primary',
  isUnique: 'unique',
  uniqueName: 'unique name',
  enumValues: 'enum values',
  defaultFn: '$defaultFn',
  onUpdateFn: '$onUpdateFn',
};

interface KeyedColumn {
  readonly key: string;
  readonly column: Column;
}

function columnProps({ key, column }: KeyedColumn, render: Render): Props {
  const config = columnConfig((column as unknown as { config: object }).config);
  // A name taken from the key is rewritten by a client's `casing` option; that
  // matters only if casing would change it.
  const { name } = column;
  const renamable = toSnakeCase(name) !== name || toCamelCase(name) !== name;
  config['keyAsName'] = column.keyAsName && renamable;
  const props: Props = { 'property key': describe(key, render) };
  props['SQL type'] = describe(column.getSQLType(), render);
  for (const [field, value] of Object.entries(config)) {
    const label = COLUMN_LABELS[field] ?? field;
    if (field === 'defaultFn' || field === 'onUpdateFn') {
      props[label] = value === undefined ? 'absent' : 'present';
    } else if (value !== undefined) {
      props[label] = describe(value, render);
    }
  }
  return props;
}

function propDifferences(where: string, declared: Props, hand: Props): string[] {
  return [...new Set([...Object.keys(declared), ...Object.keys(hand)])]
    .filter((property) => declared[property] !== hand[property])
    .map(
      (property) =>
        `${where}: ${property}: declared ${declared[property] ?? 'none'}, ` +
        `hand-written ${hand[property] ?? 'none'}`,
    );
}

/**
 * Pair two unordered lists, trying each test in turn, so that the closest
 * matches are taken first.
 */
function pairUp<T>(
  declared: readonly T[],
  hand: readonly T[],
  tests: readonly ((a: T, b: T) => boolean)[],
): { pairs: [T, T][]; declaredOnly: T[]; handOnly: T[] } {
  const pairs: [T, T][] = [];
  let declaredOnly = [...declared];
  const handOnly = [...hand];
  for (const test of tests) {
    declaredOnly = declaredOnly.filter((a) => {
      const at = handOnly.findIndex((b) => test(a, b));
      if (at < 0) return true;
      pairs.push([a, ...handOnly.splice(at, 1)] as [T, T]);
      return false;
    });
  }
  return { pairs, declaredOnly, handOnly };
}

function onlyOneSide(where: string, side: 'declared' | 'hand-written'): string {
  return side === 'declared'
    ? `${where}: declared present, hand-written missing`
    : `${where}: declared missing, hand-written present`;
}

function compareColumns(
  table: string,
  declared: readonly KeyedColumn[],
  hand: readonly KeyedColumn[],
  render: Render,
): string[] {
  const { pairs, declaredOnly, handOnly } = pairUp(declared, hand, [
    (a, b) => a.key === b.key && a.column.name === b.column.name,
    (a, b) => a.column.name === b.column.name,
    (a, b) => a.key === b.key,
  ]);
  const where = (c: KeyedColumn) => `${table} column ${c.key}`;
  return [
    ...pairs.flatMap(([a, b]) =>
      propDifferences(where(a), columnProps(a, render), columnProps(b, render)),
    ),
    ...declaredOnly.map((c) => onlyOneSide(where(c), 'declared')),
    ...handOnly.map((c) => onlyOneSide(where(c), 'hand-written')),
  ];
}

/** Compare constraints or indexes of one kind, whatever order they are in. */
function compareItems(
  table: string,
  kind: string,
  declared: readonly Item[],
  hand: readonly Item[],
): string[] {
  const all = (item: Item) => JSON.stringify([item.name, item.props]);
  const rest = (item: Item) => JSON.stringify(item.props);
  const { pairs, declaredOnly, handOnly } = pairUp(declared, hand, [
    (a, b) => all(a) === all(b),
    (a, b) => a.name === b.name,
    (a, b) => rest(a) === rest(b),
  ]);
  const where = (item: Item) => `${table} ${kind} ${item.name}`;
  return [
    ...pairs.flatMap(([a, b]) =>
      propDifferences(where(a), { name: a.name, ...a.props }, { name: b.name, ...b.props }),
    ),
    ...declaredOnly.map((item) => onlyOneSide(where(item), 'declared')),
    ...handOnly.map((item) => onlyOneSide(where(item), 'hand-written')),
  ];
}

/** Every property of a drizzle object but its `name` and owning `table`. */
function item(name: string | undefined, source: object, render: Render): Item {
  const props: Props = {};
  for (const [property, value] of Object.entries(source)) {
    if (property === 'name' || property === 'table' || value === undefined) continue;
    props[property === 'method' ? 'using' : property === 'value' ? 'sql' : property] = describe(
      value,
      render,
    );
  }
  return { name: name ?? '(unnamed)', props };
}

type TableConfig = ReturnType<typeof getPgTableConfig> | ReturnType<typeof getSqliteTableConfig>;

/** The constraints and indexes of a table, by kind. */
function tableItems(config: TableConfig, render: Render): Record<string, Item[]> {
  const names = (columns: readonly { name: string }[]) =>
    describe(
      columns.map((c) => c.name),
      render,
    );
  return {
    index: config.indexes.map((i) => {
      const { columns, ...rest } = i.config as unknown as {
        columns: unknown[];
        name?: string;
      };
      const built = item(rest.name, rest, render);
      // PostgreSQL keeps each column's order apart from the column; SQLite
      // states an order as SQL.
      built.props['columns'] = describe(
        columns.map((c) => {
          if (is(c, SQL) || is(c, Column)) return c;
          const { name, indexConfig } = c as { name: string; indexConfig: object };
          return { name, ...indexConfig };
        }),
        render,
      );
      // drizzle leaves a flag unset or false for the same thing.
      for (const flag of ['unique', 'only', 'concurrently']) {
        if (built.props[flag] === 'false') delete built.props[flag];
      }
      return built;
    }),
    'unique constraint': config.uniqueConstraints.map((u) => ({
      name: u.getName() ?? '(unnamed)',
      props: {
        columns: names(u.columns),
        nullsNotDistinct: String((u as { nullsNotDistinct?: boolean }).nullsNotDistinct ?? false),
      },
    })),
    'primary key': config.primaryKeys.map((k) => ({
      name: k.getName(),
      props: { columns: names(k.columns) },
    })),
    'foreign key': config.foreignKeys.map((f) => {
      const { columns, foreignColumns, foreignTable } = f.reference();
      const target = (
        'schema' in config
          ? getPgTableConfig(foreignTable as PgTable)
          : getSqliteTableConfig(foreignTable as SQLiteTable)
      ) as { name: string; schema?: string };
      return {
        name: f.getName(),
        props: {
          columns: names(columns),
          'target table': describe(
            target.schema ? `${target.schema}.${target.name}` : target.name,
            render,
          ),
          'target columns': names(foreignColumns),
          onDelete: f.onDelete ?? 'no action',
          onUpdate: f.onUpdate ?? 'no action',
        },
      };
    }),
    check: config.checks.map((c) => item(c.name, { value: c.value }, render)),
    policy: ('policies' in config ? config.policies : []).map((p) => item(p.name, p, render)),
  };
}

function compareDialect(
  dialect: 'pg' | 'sqlite',
  declared: { config: TableConfig; columns: KeyedColumn[] },
  hand: { config: TableConfig; columns: KeyedColumn[] },
  render: Render,
): string[] {
  const table = `${dialect} table ${declared.config.name}`;
  const tableProps = (config: TableConfig): Props => ({
    name: describe(config.name, render),
    ...('schema' in config
      ? {
          schema: describe(config.schema, render),
          'row level security': String(config.enableRLS),
        }
      : {}),
  });
  const handItems = tableItems(hand.config, render);
  return [
    ...propDifferences(table, tableProps(declared.config), tableProps(hand.config)),
    ...compareColumns(table, declared.columns, hand.columns, render),
    ...Object.entries(tableItems(declared.config, render)).flatMap(([kind, items]) =>
      compareItems(table, kind, items, handItems[kind] ?? []),
    ),
  ];
}

const keyed = (table: PgTable | SQLiteTable): KeyedColumn[] =>
  Object.entries(getTableColumns(table)).map(([key, column]) => ({ key, column }));

/**
 * The differences between declared and hand-written tables, one line each;
 * empty when they are equal. Reads drizzle's table config for both dialects:
 * table, columns and their property keys, indexes, constraints and policies.
 * The order in which columns, indexes and constraints are declared is not a
 * difference; column order inside a key or index is.
 *
 * Function bodies cannot be compared. For `$defaultFn`, `$onUpdateFn` and a
 * `customType`'s `toDriver` and `fromDriver`, only their presence is: check by
 * hand that they do the same. Relations and `.$type<T>()` are not compared.
 */
export function compareTables(declared: DialectTables, handWritten: DialectTables): string[] {
  const pg = new PgDialect();
  const sqlite = new SQLiteSyncDialect();
  const pgSide = (table: PgTable) => ({ config: getPgTableConfig(table), columns: keyed(table) });
  const sqliteSide = (table: SQLiteTable) => ({
    config: getSqliteTableConfig(table),
    columns: keyed(table),
  });
  return [
    ...compareDialect('pg', pgSide(declared.pg), pgSide(handWritten.pg), (v) => pg.sqlToQuery(v)),
    ...compareDialect('sqlite', sqliteSide(declared.sqlite), sqliteSide(handWritten.sqlite), (v) =>
      sqlite.sqlToQuery(v),
    ),
  ];
}
