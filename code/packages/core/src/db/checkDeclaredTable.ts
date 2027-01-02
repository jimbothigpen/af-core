import { Column, is, SQL, StringChunk } from 'drizzle-orm';
import { getTableConfig as pgGetTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { getTableConfig as sqliteGetTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { DbClient, PgDbClient, SqliteDbClient } from './client.js';

export interface DeclaredTable {
  readonly pg: PgTable;
  readonly sqlite: SQLiteTable;
}

export interface DeclaredTableCheckResult {
  table: string;
  exists: boolean;
  matches: boolean;
  differences: string[];
}

type DefaultSpec =
  | { kind: 'none' }
  | { kind: 'expr' }
  | { kind: 'literal'; value: unknown };

interface ColumnSnapshot {
  name: string;
  type: string;
  notNull: boolean;
  defaultSpec: DefaultSpec;
  identity?: 'always' | 'by default';
  generated?: 'stored' | 'virtual';
  /** Declared SQLite collation, upper case. */
  collation?: string;
}

interface IndexSnapshot {
  name: string | null;
  unique: boolean;
  columns: string[];
  partial: boolean;
  /** Per column, upper case. Compared on SQLite only. */
  collations?: string[];
  nullsNotDistinct?: boolean;
}

interface ForeignKeySnapshot {
  columns: string[];
  /** PostgreSQL only; undefined is the current schema. */
  targetSchema?: string;
  targetTable: string;
  targetColumns: string[];
  onDelete: string;
  onUpdate: string;
}

interface TableSnapshot {
  columns: Map<string, ColumnSnapshot>;
  primaryKey: string[];
  indexes: IndexSnapshot[];
  foreignKeys: ForeignKeySnapshot[];
  checks: Set<string>;
  rowSecurity: boolean;
  autoIncrement: boolean;
  /** The live SQLite index behind the primary key, if it has one. */
  primaryKeyIndexes?: IndexSnapshot[];
}

/** Lower-cases what PostgreSQL folds: everything outside a quoted identifier. */
function foldPgTypeName(raw: string): string {
  return raw
    .trim()
    .split(/("(?:[^"]|"")*")/)
    .map((part, i) => {
      if (i % 2 === 0) return part.toLowerCase().replace(/\s+/g, ' ');
      return /^"[a-z_][a-z0-9_$]*"$/.test(part) ? part.slice(1, -1) : part;
    })
    .join('');
}

const PG_TYPE_ALIASES: Record<string, string> = {
  int: 'integer',
  int4: 'integer',
  serial: 'integer',
  int8: 'bigint',
  bigserial: 'bigint',
  int2: 'smallint',
  smallserial: 'smallint',
  float4: 'real',
  float8: 'double precision',
  bool: 'boolean',
  timestamptz: 'timestamp with time zone',
  timestamp: 'timestamp without time zone',
  timetz: 'time with time zone',
  time: 'time without time zone',
  varchar: 'character varying',
  char: 'character',
  decimal: 'numeric',
  varbit: 'bit varying',
};

function normalizePgTypeName(raw: string): string {
  let s = foldPgTypeName(raw);
  // PostgreSQL records neither the number of dimensions nor a size.
  const array = /(\[\d*\])+$/.exec(s);
  if (array) return `${normalizePgTypeName(s.slice(0, array.index))}[]`;
  if (s.startsWith('"')) return s;
  // The precision sits inside some names: "timestamp (3) with time zone".
  let modifier = '';
  const found = /\s*\(([^)]*)\)/.exec(s);
  if (found) {
    modifier = found[1]!.replace(/\s/g, '');
    s = (s.slice(0, found.index) + s.slice(found.index + found[0].length)).trim();
  }
  let base = PG_TYPE_ALIASES[s] ?? s;
  if (base === 'numeric' && modifier && !modifier.includes(',')) modifier += ',0';
  if (base === 'character' && !modifier) modifier = '1';
  if (!modifier) return base;
  const zone = / (with|without) time zone$/.exec(base);
  if (zone) base = base.slice(0, zone.index);
  return `${base}(${modifier})${zone ? zone[0] : ''}`;
}

/** A type name without its length or precision. */
function pgBaseType(type: string): string {
  return type.replace(/\([\d,]+\)/, '');
}

/**
 * SQLite's documented type affinity rules (https://www.sqlite.org/datatype3.html).
 */
function normalizeSqliteAffinity(rawType: string): string {
  const upper = rawType.trim().toUpperCase();
  if (!upper || upper.includes('BLOB')) return 'blob';
  if (upper.includes('INT')) return 'integer';
  if (upper.includes('CHAR') || upper.includes('CLOB') || upper.includes('TEXT')) return 'text';
  if (upper.includes('REAL') || upper.includes('FLOA') || upper.includes('DOUB')) return 'real';
  return 'numeric';
}

function normalizeAction(action: string | undefined | null): string {
  return (action ?? 'no action').trim().toLowerCase();
}

function pgFkActionFromCode(code: string): string {
  switch (code) {
    case 'c':
      return 'cascade';
    case 'r':
      return 'restrict';
    case 'n':
      return 'set null';
    case 'd':
      return 'set default';
    case 'a':
    default:
      return 'no action';
  }
}

function unquoteSqlString(quoted: string): string {
  return quoted.slice(1, -1).replace(/''/g, "'");
}

const PG_NUMERIC_TYPES = new Set([
  'smallint',
  'integer',
  'bigint',
  'real',
  'double precision',
  'numeric',
]);

/** A PostgreSQL number default, kept as text so that no digit is lost. */
class PgNumber {
  constructor(readonly text: string) {}
  toJSON(): string {
    return this.text;
  }
}

/** A PostgreSQL array default, compared element by element. */
class PgArray {
  constructor(readonly items: unknown[]) {}
  toJSON(): unknown[] {
    return this.items;
  }
}

/** One spelling per decimal value, or null when the input is not a number. */
function canonicalDecimal(text: string): string | null {
  const m = /^([+-])?(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text.trim());
  if (!m || !(m[2] || m[3])) return null;
  const fraction = m[3] ?? '';
  const digits = `${m[2]}${fraction}`.replace(/^0+/, '');
  const significant = digits.replace(/0+$/, '');
  if (!significant) return '0';
  const exponent = Number(m[4] ?? 0) - fraction.length + digits.length - significant.length;
  return `${m[1] === '-' ? '-' : ''}${significant}e${exponent}`;
}

/** Splits at top-level commas, outside quotes and brackets. */
function splitList(body: string, quote: "'" | '"'): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let current = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quoted) {
      if (c === '\\' && quote === '"') current += body[i++]!;
      else if (c === quote) quoted = false;
    } else if (c === quote) quoted = true;
    else if (c === '[' || c === '(' || c === '{') depth++;
    else if (c === ']' || c === ')' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += body[i] ?? '';
  }
  if (current.trim() || parts.length > 0) parts.push(current.trim());
  return parts;
}

/** The `{...}` text form of an array. */
function parsePgArrayText(text: string, elementType: string): PgArray | null {
  if (!text.startsWith('{') || !text.endsWith('}')) return null;
  const items = splitList(text.slice(1, -1), '"').map((item) => {
    if (item.startsWith('{')) return parsePgArrayText(item, elementType);
    if (item.startsWith('"')) return pgScalar(item.slice(1, -1).replace(/\\(.)/g, '$1'), elementType);
    return /^null$/i.test(item) ? null : pgScalar(item, elementType);
  });
  return new PgArray(items);
}

/** The value of a quoted literal of the given type. */
function pgScalar(text: string, type: string): unknown {
  const base = pgBaseType(type);
  if (base === 'jsonb' || base === 'json') {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  if (base === 'timestamp with time zone' || base === 'timestamp without time zone') {
    const ms = Date.parse(text);
    if (!Number.isNaN(ms)) return new Date(ms);
  }
  // PostgreSQL prints a negative or large number as '-1'::integer.
  if (PG_NUMERIC_TYPES.has(base) && canonicalDecimal(text) !== null) return new PgNumber(text);
  return text;
}

const PG_CAST = String.raw`(?:::(?:"(?:[^"]|"")*"|[a-zA-Z0-9_.\s[\]]|\(\d+(?:,\s*\d+)?\))+)*`;
const PG_STRING_DEFAULT = new RegExp(`^('(?:[^']|'')*')${PG_CAST}$`);
const PG_ARRAY_DEFAULT = new RegExp(String.raw`^ARRAY\[(.*)\]${PG_CAST}$`, 's');

function parsePgDefault(raw: string | null, normalizedType: string): DefaultSpec {
  if (raw === null) return { kind: 'none' };
  let trimmed = raw.trim();
  if (trimmed.startsWith('(') && trimmed.endsWith(')')) {
    const inner = trimmed.slice(1, -1).trim();
    if (/^-?\d+(?:\.\d+)?$/.test(inner)) {
      trimmed = inner;
    }
  }
  const isArray = normalizedType.endsWith('[]');
  const elementType = isArray ? normalizedType.slice(0, -2) : normalizedType;
  const arrayMatch = isArray ? PG_ARRAY_DEFAULT.exec(trimmed) : null;
  if (arrayMatch) {
    const items: unknown[] = [];
    for (const element of splitList(arrayMatch[1]!, "'")) {
      const nested = element.startsWith('ARRAY[');
      const spec = parsePgDefault(element, nested ? normalizedType : elementType);
      if (spec.kind === 'literal') items.push(spec.value);
      else if (/^NULL(::.*)?$/i.test(element)) items.push(null);
      else return { kind: 'expr' };
    }
    return { kind: 'literal', value: new PgArray(items) };
  }
  const strMatch = PG_STRING_DEFAULT.exec(trimmed);
  if (strMatch) {
    const unquoted = unquoteSqlString(strMatch[1]!);
    if (isArray) {
      return { kind: 'literal', value: parsePgArrayText(unquoted, elementType) ?? unquoted };
    }
    return { kind: 'literal', value: pgScalar(unquoted, normalizedType) };
  }
  const boolMatch = /^(true|false)(?:::[a-zA-Z0-9_.\s]+)?$/i.exec(trimmed);
  if (boolMatch) {
    return { kind: 'literal', value: boolMatch[1]!.toLowerCase() === 'true' };
  }
  const numMatch = /^(-?\d+(?:\.\d+)?)(?:::[a-zA-Z0-9_.\s]+)?$/.exec(trimmed);
  if (numMatch) {
    return { kind: 'literal', value: new PgNumber(numMatch[1]!) };
  }
  return { kind: 'expr' };
}

function parseSqliteDefault(raw: string | null): DefaultSpec {
  if (raw === null) return { kind: 'none' };
  const trimmed = raw.trim();
  if (/^'(?:[^']|'')*'$/.test(trimmed)) {
    return { kind: 'literal', value: unquoteSqlString(trimmed) };
  }
  if (/^(true|false)$/i.test(trimmed)) {
    return { kind: 'literal', value: trimmed.toLowerCase() === 'true' };
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return { kind: 'literal', value: Number(trimmed) };
  }
  return { kind: 'expr' };
}

function declaredDefaultSpec(value: unknown): DefaultSpec {
  if (value === undefined) return { kind: 'none' };
  if (is(value, SQL)) return { kind: 'expr' };
  return { kind: 'literal', value };
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  return keysA.every(
    (k) =>
      Object.prototype.hasOwnProperty.call(b, k) &&
      deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
}

function literalsEqual(declared: unknown, actual: unknown): boolean {
  if (actual instanceof PgArray) {
    return (
      Array.isArray(declared) &&
      declared.length === actual.items.length &&
      declared.every((v, i) => literalsEqual(v, actual.items[i]))
    );
  }
  if (actual instanceof PgNumber) {
    if (!['number', 'bigint', 'string'].includes(typeof declared)) return false;
    const expected = canonicalDecimal(String(declared));
    return expected !== null && expected === canonicalDecimal(actual.text);
  }
  if (declared instanceof Date) {
    if (actual instanceof Date) return declared.getTime() === actual.getTime();
    if (typeof actual === 'number') return declared.getTime() === actual;
    if (typeof actual === 'string') {
      const ms = Date.parse(actual);
      return !Number.isNaN(ms) && declared.getTime() === ms;
    }
    return false;
  }
  if (typeof declared === 'boolean') {
    if (typeof actual === 'boolean') return declared === actual;
    if (typeof actual === 'number') return (declared && actual === 1) || (!declared && actual === 0);
    return false;
  }
  if (typeof declared === 'object' && declared !== null) {
    if (typeof actual === 'string') {
      try {
        return deepEqual(declared, JSON.parse(actual));
      } catch {
        return false;
      }
    }
    return deepEqual(declared, actual);
  }
  return Object.is(declared, actual);
}

/**
 * The column, and any collation, of an index entry. drizzle states `desc()` and
 * `collate` as SQL around a column; other expressions stay `(expr)`.
 */
function declaredIndexColumn(entry: unknown): { name: string; collation?: string } {
  if (is(entry, SQL)) {
    let column: Column | undefined;
    let rest = '';
    for (const chunk of entry.queryChunks) {
      if (is(chunk, StringChunk)) rest += chunk.value.join('');
      else if (is(chunk, Column) && !column) column = chunk;
      else return { name: '(expr)' };
    }
    const m =
      /^\s*(?:collate\s+"?(\w+)"?)?(?:\s*\b(?:asc|desc))?(?:\s*\bnulls\s+(?:first|last))?\s*$/i.exec(
        rest,
      );
    return column && m ? { name: column.name, collation: m[1] } : { name: '(expr)' };
  }
  const name = (entry as { name?: unknown }).name;
  return { name: typeof name === 'string' ? name : '(expr)' };
}

/** The collation a column type such as `text collate nocase` states. */
function typeCollation(sqlType: string): string {
  return /\bcollate\s+["'`[]?(\w+)/i.exec(sqlType)?.[1] ?? 'binary';
}

function buildDeclaredSnapshot(
  backend: 'postgres' | 'sqlite',
  declared: DeclaredTable,
): { table: string; schema: string | undefined; snapshot: TableSnapshot } {
  if (backend === 'postgres') {
    const cfg = pgGetTableConfig(declared.pg);
    const columns = new Map<string, ColumnSnapshot>();
    const pkCols: string[] = [];
    const indexes: IndexSnapshot[] = [];

    for (const col of cfg.columns) {
      const identity = (col as { generatedIdentity?: { type: 'always' | 'byDefault' } })
        .generatedIdentity?.type;
      const generated = col.generated ? 'stored' : undefined;
      columns.set(col.name, {
        name: col.name,
        type: declaredPgType(col),
        notNull: col.notNull,
        // A serial column's sequence default is part of its type.
        defaultSpec: generated
          ? { kind: 'none' }
          : /serial/i.test(col.getSQLType())
            ? { kind: 'expr' }
            : declaredDefaultSpec(col.default),
        identity: identity === 'byDefault' ? 'by default' : identity,
        generated,
      });
      if (col.primary) pkCols.push(col.name);
      if (col.isUnique && col.uniqueName) {
        indexes.push({
          name: col.uniqueName,
          unique: true,
          columns: [col.name],
          partial: false,
          nullsNotDistinct: col.uniqueType === 'not distinct',
        });
      }
    }

    const primaryKey =
      cfg.primaryKeys.length > 0 ? cfg.primaryKeys[0]!.columns.map((c) => c.name) : pkCols;

    for (const u of cfg.uniqueConstraints) {
      indexes.push({
        name: u.getName() ?? null,
        unique: true,
        columns: u.columns.map((c) => c.name),
        partial: false,
        nullsNotDistinct: u.nullsNotDistinct,
      });
    }
    for (const idx of cfg.indexes) {
      indexes.push({
        name: idx.config.name ?? null,
        unique: Boolean(idx.config.unique),
        columns: idx.config.columns.map((c) => declaredIndexColumn(c).name),
        partial: Boolean(idx.config.where),
      });
    }

    const foreignKeys: ForeignKeySnapshot[] = cfg.foreignKeys.map((fk) => {
      const ref = fk.reference();
      return {
        columns: ref.columns.map((c) => c.name),
        targetSchema: pgGetTableConfig(ref.foreignTable).schema,
        targetTable: pgGetTableConfig(ref.foreignTable).name,
        targetColumns: ref.foreignColumns.map((c) => c.name),
        onDelete: normalizeAction(fk.onDelete),
        onUpdate: normalizeAction(fk.onUpdate),
      };
    });

    const checks = new Set(cfg.checks.map((c) => c.name));

    return {
      table: cfg.name,
      schema: cfg.schema,
      snapshot: {
        columns,
        primaryKey,
        indexes,
        foreignKeys,
        checks,
        rowSecurity: cfg.enableRLS || cfg.policies.length > 0,
        autoIncrement: false,
      },
    };
  }

  const cfg = sqliteGetTableConfig(declared.sqlite);
  const columns = new Map<string, ColumnSnapshot>();
  const pkCols: string[] = [];
  const indexes: IndexSnapshot[] = [];
  const collationOf = (name: string): string =>
    typeCollation(cfg.columns.find((c) => c.name === name)?.getSQLType() ?? '').toUpperCase();
  const uniqueOn = (name: string | null, names: string[]): IndexSnapshot => ({
    name,
    unique: true,
    columns: names,
    partial: false,
    collations: names.map(collationOf),
  });
  let autoIncrement = false;

  for (const col of cfg.columns) {
    const generated = col.generated ? (col.generated.mode ?? 'virtual') : undefined;
    columns.set(col.name, {
      name: col.name,
      type: normalizeSqliteAffinity(col.getSQLType()),
      notNull: col.notNull,
      defaultSpec: generated ? { kind: 'none' } : declaredDefaultSpec(col.default),
      generated,
      collation: typeCollation(col.getSQLType()).toUpperCase(),
    });
    if (col.primary) pkCols.push(col.name);
    if ((col as { autoIncrement?: boolean }).autoIncrement) autoIncrement = true;
    if (col.isUnique && col.uniqueName) {
      indexes.push(uniqueOn(col.uniqueName, [col.name]));
    }
  }

  const primaryKey =
    cfg.primaryKeys.length > 0 ? cfg.primaryKeys[0]!.columns.map((c) => c.name) : pkCols;

  for (const u of cfg.uniqueConstraints) {
    indexes.push(
      uniqueOn(
        u.getName() ?? null,
        u.columns.map((c) => c.name),
      ),
    );
  }
  for (const idx of cfg.indexes) {
    const entries = idx.config.columns.map(declaredIndexColumn);
    indexes.push({
      name: idx.config.name ?? null,
      unique: Boolean(idx.config.unique),
      columns: entries.map((e) => e.name),
      partial: Boolean(idx.config.where),
      collations: entries.map((e) => e.collation?.toUpperCase() ?? collationOf(e.name)),
    });
  }

  const foreignKeys: ForeignKeySnapshot[] = cfg.foreignKeys.map((fk) => {
    const ref = fk.reference();
    return {
      columns: ref.columns.map((c) => c.name),
      targetTable: sqliteGetTableConfig(ref.foreignTable).name,
      targetColumns: ref.foreignColumns.map((c) => c.name),
      onDelete: normalizeAction(fk.onDelete),
      onUpdate: normalizeAction(fk.onUpdate),
    };
  });

  const checks = new Set(cfg.checks.map((c) => c.name));

  return {
    table: cfg.name,
    schema: undefined,
    snapshot: {
      columns,
      primaryKey,
      indexes,
      foreignKeys,
      checks,
      rowSecurity: false,
      autoIncrement,
    },
  };
}

function declaredPgType(col: ReturnType<typeof pgGetTableConfig>['columns'][number]): string {
  let base: unknown = col;
  let suffix = '';
  while ((base as { baseColumn?: unknown }).baseColumn) {
    base = (base as { baseColumn: unknown }).baseColumn;
    suffix = '[]';
  }
  // An enum's name is an identifier, whose case PostgreSQL keeps when quoted.
  const enumName = (base as { enum?: { enumName?: string } }).enum?.enumName;
  if (enumName === undefined) return normalizePgTypeName(col.getSQLType());
  return `${foldPgTypeName(`"${enumName.replace(/"/g, '""')}"`)}${suffix}`;
}

/** An enum in a named schema is qualified only when the live type is not in it. */
function declaredEnumSchema(
  col: ReturnType<typeof pgGetTableConfig>['columns'][number],
): string | undefined {
  let base: unknown = col;
  while ((base as { baseColumn?: unknown }).baseColumn) {
    base = (base as { baseColumn: unknown }).baseColumn;
  }
  return (base as { enum?: { schema?: string } }).enum?.schema;
}

/** JSON text of a default; a bigint has none of its own. */
function showValue(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? String(v) : v));
}

function compareSnapshots(
  backend: 'postgres' | 'sqlite',
  declared: TableSnapshot,
  actual: TableSnapshot,
): string[] {
  const differences: string[] = [];
  const declaredPkSet = new Set(declared.primaryKey);

  for (const [name, dCol] of declared.columns) {
    const aCol = actual.columns.get(name);
    if (!aCol) {
      differences.push(`missing column "${name}" (expected ${dCol.type})`);
      continue;
    }
    if (aCol.identity !== dCol.identity) {
      differences.push(
        `column "${name}" is ${aCol.identity ? `identity ${aCol.identity}` : 'not an identity column'}, expected ${dCol.identity ? `identity ${dCol.identity}` : 'no identity'}`,
      );
    }
    if (aCol.generated !== dCol.generated) {
      differences.push(
        `column "${name}" is ${aCol.generated ? `generated (${aCol.generated})` : 'not generated'}, expected ${dCol.generated ? `generated (${dCol.generated})` : 'a plain column'}`,
      );
    }
    if (aCol.type !== dCol.type) {
      differences.push(`column "${name}" has type ${aCol.type}, expected ${dCol.type}`);
    }
    if (!(backend === 'sqlite' && declaredPkSet.has(name)) && aCol.notNull !== dCol.notNull) {
      differences.push(
        `column "${name}" is ${aCol.notNull ? 'NOT NULL' : 'nullable'}, expected ${dCol.notNull ? 'NOT NULL' : 'nullable'}`,
      );
    }
    if (aCol.generated || dCol.generated) {
      // A generated column's expression is not a default.
    } else if (dCol.defaultSpec.kind === 'none' && aCol.defaultSpec.kind !== 'none') {
      differences.push(`column "${name}" has unexpected SQL default`);
    } else if (dCol.defaultSpec.kind !== 'none' && aCol.defaultSpec.kind === 'none') {
      differences.push(`column "${name}" is missing expected SQL default`);
    } else if (dCol.defaultSpec.kind === 'literal') {
      if (aCol.defaultSpec.kind === 'expr') {
        differences.push(
          `column "${name}" has non-literal SQL default, expected ${showValue(dCol.defaultSpec.value)}`,
        );
      } else if (
        aCol.defaultSpec.kind === 'literal' &&
        !literalsEqual(dCol.defaultSpec.value, aCol.defaultSpec.value)
      ) {
        differences.push(
          `column "${name}" has default ${showValue(aCol.defaultSpec.value)}, expected ${showValue(dCol.defaultSpec.value)}`,
        );
      }
    }
  }

  for (const [name, aCol] of actual.columns) {
    if (!declared.columns.has(name)) {
      differences.push(`unexpected column "${name}" (${aCol.type})`);
    }
  }

  if (declared.primaryKey.join(',') !== actual.primaryKey.join(',')) {
    differences.push(
      `primary key columns [${actual.primaryKey.join(', ')}] do not match expected [${declared.primaryKey.join(', ')}]`,
    );
  }

  if (declared.autoIncrement !== actual.autoIncrement) {
    differences.push(
      actual.autoIncrement
        ? 'primary key has AUTOINCREMENT, which is not declared'
        : 'primary key is missing the declared AUTOINCREMENT',
    );
  }

  const compareUniqueness = (aIdx: IndexSnapshot, dIdx: IndexSnapshot, label: string) => {
    if (!aIdx.unique || !dIdx.unique) return;
    if (Boolean(aIdx.nullsNotDistinct) !== Boolean(dIdx.nullsNotDistinct)) {
      differences.push(
        `${label} has NULLS ${aIdx.nullsNotDistinct ? 'NOT ' : ''}DISTINCT, expected NULLS ${dIdx.nullsNotDistinct ? 'NOT ' : ''}DISTINCT`,
      );
    }
    aIdx.collations?.forEach((collation, i) => {
      const expected = dIdx.collations?.[i] ?? 'BINARY';
      if (aIdx.columns[i] !== '(expr)' && collation !== expected) {
        differences.push(
          `${label} uses collation ${collation} on "${aIdx.columns[i]}", expected ${expected}`,
        );
      }
    });
  };

  // SQLite's index on a primary key uses the column's collation.
  for (const key of actual.primaryKeyIndexes ?? []) {
    const expected = key.columns.map((name) => declared.columns.get(name)?.collation ?? 'BINARY');
    compareUniqueness(key, { ...key, collations: expected }, 'primary key');
  }

  // Indexes and unique constraints
  const remainingDeclaredIdx = [...declared.indexes];
  const unmatchedActualIdx: IndexSnapshot[] = [];

  for (const aIdx of actual.indexes) {
    if (aIdx.name !== null) {
      const matchPos = remainingDeclaredIdx.findIndex((d) => d.name === aIdx.name);
      if (matchPos !== -1) {
        const dIdx = remainingDeclaredIdx.splice(matchPos, 1)[0]!;
        if (aIdx.unique !== dIdx.unique) {
          differences.push(
            `index "${aIdx.name}" has unique=${aIdx.unique}, expected unique=${dIdx.unique}`,
          );
        }
        if (aIdx.columns.join(',') !== dIdx.columns.join(',')) {
          differences.push(
            `index "${aIdx.name}" has columns [${aIdx.columns.join(', ')}], expected [${dIdx.columns.join(', ')}]`,
          );
        }
        if (aIdx.partial !== dIdx.partial) {
          differences.push(
            `index "${aIdx.name}" has partial=${aIdx.partial}, expected partial=${dIdx.partial}`,
          );
        }
        compareUniqueness(aIdx, dIdx, `index "${aIdx.name}"`);
      } else {
        unmatchedActualIdx.push(aIdx);
      }
    } else {
      unmatchedActualIdx.push(aIdx);
    }
  }

  // SQLite autoindexes (name === null) match by (unique: true, columns, partial: false)
  const stillUnmatchedActualIdx: IndexSnapshot[] = [];
  for (const aIdx of unmatchedActualIdx) {
    if (aIdx.name === null) {
      const matchPos = remainingDeclaredIdx.findIndex(
        (d) =>
          d.unique === aIdx.unique &&
          d.partial === aIdx.partial &&
          d.columns.join(',') === aIdx.columns.join(','),
      );
      if (matchPos !== -1) {
        const dIdx = remainingDeclaredIdx.splice(matchPos, 1)[0]!;
        compareUniqueness(aIdx, dIdx, `unique constraint [${aIdx.columns.join(', ')}]`);
        continue;
      }
    }
    stillUnmatchedActualIdx.push(aIdx);
  }

  for (const dIdx of remainingDeclaredIdx) {
    differences.push(
      `missing index or unique constraint "${dIdx.name ?? '(unnamed)'}" (${dIdx.unique ? 'unique ' : ''}[${dIdx.columns.join(', ')}])`,
    );
  }
  for (const aIdx of stillUnmatchedActualIdx) {
    differences.push(
      `unexpected index or unique constraint "${aIdx.name ?? '(auto)'}" (${aIdx.unique ? 'unique ' : ''}[${aIdx.columns.join(', ')}])`,
    );
  }

  // Foreign keys
  const fkSig = (fk: ForeignKeySnapshot) =>
    `${fk.columns.join(',')}->${fk.targetSchema ? `${fk.targetSchema}.` : ''}${fk.targetTable}(${fk.targetColumns.join(',')})`;
  const remainingDeclaredFk = [...declared.foreignKeys];
  for (const aFk of actual.foreignKeys) {
    const sig = fkSig(aFk);
    const matchPos = remainingDeclaredFk.findIndex((d) => fkSig(d) === sig);
    if (matchPos === -1) {
      differences.push(`unexpected foreign key on ${sig}`);
    } else {
      const dFk = remainingDeclaredFk.splice(matchPos, 1)[0]!;
      if (aFk.onDelete !== dFk.onDelete || aFk.onUpdate !== dFk.onUpdate) {
        differences.push(
          `foreign key on ${sig} has onDelete=${aFk.onDelete}, onUpdate=${aFk.onUpdate}, expected onDelete=${dFk.onDelete}, onUpdate=${dFk.onUpdate}`,
        );
      }
    }
  }
  for (const dFk of remainingDeclaredFk) {
    differences.push(`missing foreign key on ${fkSig(dFk)}`);
  }

  // Checks (by name)
  for (const name of declared.checks) {
    if (!actual.checks.has(name)) {
      differences.push(`missing check constraint "${name}"`);
    }
  }
  for (const name of actual.checks) {
    if (!declared.checks.has(name)) {
      differences.push(`unexpected check constraint "${name}"`);
    }
  }

  if (declared.rowSecurity !== actual.rowSecurity) {
    differences.push(
      actual.rowSecurity
        ? 'table has row level security enabled, which is not declared'
        : 'table is missing the declared row level security',
    );
  }

  return differences;
}

async function readPgSnapshot(
  client: PgDbClient,
  table: string,
  schema: string | undefined,
  enumSchemas: ReadonlyMap<string, string>,
): Promise<{ snapshot: TableSnapshot; currentSchema: string } | null> {
  const relRes = await client.pool.query<{
    oid: number;
    relrowsecurity: boolean;
    current_schema: string;
  }>(
    `SELECT c.oid::int AS oid, c.relrowsecurity, current_schema()::text AS current_schema
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = COALESCE($1, current_schema())
       AND c.relname = $2
       AND c.relkind IN ('r', 'p')`,
    [schema ?? null, table],
  );
  if (relRes.rows.length === 0) return null;
  const { oid, relrowsecurity, current_schema: currentSchema } = relRes.rows[0]!;

  const colRes = await client.pool.query<{
    attnum: number;
    attname: string;
    attnotnull: boolean;
    type_name: string;
    default_expr: string | null;
    identity: string;
    generated: string;
    type_schema: string;
    base_type: string;
  }>(
    `SELECT
       a.attnum::int AS attnum,
       a.attname,
       a.attnotnull,
       pg_catalog.format_type(a.atttypid, a.atttypmod) AS type_name,
       pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_expr,
       a.attidentity::text AS identity,
       a.attgenerated::text AS generated,
       tn.nspname::text AS type_schema,
       bt.typname::text AS base_type
     FROM pg_catalog.pg_attribute a
     JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
     JOIN pg_catalog.pg_type bt
       ON bt.oid = CASE WHEN t.typcategory = 'A' AND t.typelem <> 0 THEN t.typelem ELSE t.oid END
     JOIN pg_catalog.pg_namespace tn ON tn.oid = bt.typnamespace
     LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY a.attnum`,
    [oid],
  );

  const columns = new Map<string, ColumnSnapshot>();
  const attnumToName = new Map<number, string>();
  for (const row of colRes.rows) {
    let type = normalizePgTypeName(row.type_name);
    const enumSchema = enumSchemas.get(row.attname);
    if (enumSchema !== undefined) {
      const name = foldPgTypeName(`"${row.base_type.replace(/"/g, '""')}"`);
      const qualifier = row.type_schema === enumSchema ? '' : `${row.type_schema}.`;
      type = `${qualifier}${name}${type.endsWith('[]') ? '[]' : ''}`;
    }
    const generated = row.generated === 's' ? 'stored' : row.generated === 'v' ? 'virtual' : undefined;
    attnumToName.set(row.attnum, row.attname);
    columns.set(row.attname, {
      name: row.attname,
      type,
      notNull: row.attnotnull,
      defaultSpec: generated ? { kind: 'none' } : parsePgDefault(row.default_expr, type),
      identity: row.identity === 'a' ? 'always' : row.identity === 'd' ? 'by default' : undefined,
      generated,
    });
  }

  const idxRes = await client.pool.query<{
    name: string;
    indisunique: boolean;
    indisprimary: boolean;
    indkey: string;
    is_partial: boolean;
    nulls_not_distinct: boolean;
  }>(
    `SELECT
       ic.relname AS name,
       i.indisunique,
       i.indisprimary,
       i.indkey::text AS indkey,
       (i.indpred IS NOT NULL) AS is_partial,
       -- Absent before PostgreSQL 15.
       COALESCE((to_jsonb(i) ->> 'indnullsnotdistinct')::boolean, false) AS nulls_not_distinct
     FROM pg_catalog.pg_index i
     JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
     WHERE i.indrelid = $1`,
    [oid],
  );

  let primaryKey: string[] = [];
  const indexes: IndexSnapshot[] = [];
  for (const row of idxRes.rows) {
    const cols = row.indkey
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((numStr) => {
        const num = Number(numStr);
        return num === 0 ? '(expr)' : (attnumToName.get(num) ?? `(attnum:${num})`);
      });
    if (row.indisprimary) {
      primaryKey = cols;
    } else {
      indexes.push({
        name: row.name,
        unique: row.indisunique,
        columns: cols,
        partial: row.is_partial,
        nullsNotDistinct: row.nulls_not_distinct,
      });
    }
  }

  const conRes = await client.pool.query<{
    conname: string;
    contype: string;
    conkey: number[] | null;
    target_table: string | null;
    target_schema: string | null;
    confkey: number[] | null;
    confdeltype: string;
    confupdtype: string;
    target_cols: string[] | null;
  }>(
    `SELECT
       c.conname,
       c.contype::text AS contype,
       c.conkey::int[] AS conkey,
       ft.relname AS target_table,
       fn.nspname AS target_schema,
       c.confkey::int[] AS confkey,
       c.confdeltype::text AS confdeltype,
       c.confupdtype::text AS confupdtype,
       CASE WHEN c.contype = 'f' THEN (
         SELECT ARRAY(
           SELECT fa.attname::text
           FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_catalog.pg_attribute fa ON fa.attrelid = c.confrelid AND fa.attnum = k.attnum
           ORDER BY k.ord
         )
       ) ELSE NULL END AS target_cols
     FROM pg_catalog.pg_constraint c
     LEFT JOIN pg_catalog.pg_class ft ON ft.oid = c.confrelid
     LEFT JOIN pg_catalog.pg_namespace fn ON fn.oid = ft.relnamespace
     WHERE c.conrelid = $1 AND c.contype IN ('f', 'c')`,
    [oid],
  );

  const foreignKeys: ForeignKeySnapshot[] = [];
  const checks = new Set<string>();
  for (const row of conRes.rows) {
    if (row.contype === 'c') {
      checks.add(row.conname);
    } else if (row.contype === 'f' && row.target_table) {
      foreignKeys.push({
        columns: (row.conkey ?? []).map((n) => attnumToName.get(n) ?? `(attnum:${n})`),
        targetSchema: row.target_schema ?? undefined,
        targetTable: row.target_table,
        targetColumns: row.target_cols ?? [],
        onDelete: pgFkActionFromCode(row.confdeltype),
        onUpdate: pgFkActionFromCode(row.confupdtype),
      });
    }
  }

  return {
    currentSchema,
    snapshot: {
      columns,
      primaryKey,
      indexes,
      foreignKeys,
      checks,
      rowSecurity: relrowsecurity,
      autoIncrement: false,
    },
  };
}

interface SqlToken {
  /** A `word` may be a keyword; a `name` or string is quoted. */
  kind: 'word' | 'quoted' | 'other';
  text: string;
}

/** Splits SQLite DDL, dropping comments, so that quoted text is never read as SQL. */
function tokenizeSqlite(ddl: string): SqlToken[] {
  const re =
    /(--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|\s+)|('(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\])|([A-Za-z0-9_$\u0080-\uffff]+)|([\s\S])/g;
  const tokens: SqlToken[] = [];
  for (const [, skipped, quoted, word, other] of ddl.matchAll(re)) {
    if (skipped !== undefined) continue;
    if (quoted !== undefined) {
      const close = quoted.slice(-1);
      const body = quoted.slice(1, -1);
      tokens.push({
        kind: 'quoted',
        text: close === ']' ? body : body.replaceAll(close + close, close),
      });
    } else if (word !== undefined) {
      tokens.push({ kind: 'word', text: word });
    } else {
      tokens.push({ kind: 'other', text: other! });
    }
  }
  return tokens;
}

function isKeyword(token: SqlToken | undefined, keyword: string): boolean {
  return token?.kind === 'word' && token.text.toUpperCase() === keyword;
}

function extractSqliteCheckNames(tokens: SqlToken[]): Set<string> {
  const names = new Set<string>();
  tokens.forEach((token, i) => {
    const name = tokens[i + 1];
    if (isKeyword(token, 'CONSTRAINT') && isKeyword(tokens[i + 2], 'CHECK') && name) {
      names.add(name.text);
    }
  });
  return names;
}

function quoteSqliteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function readSqliteSnapshot(client: SqliteDbClient, table: string): TableSnapshot | null {
  const masterRow = client.sqlite
    .prepare<[string], { name: string; sql: string | null }>(
      `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
    )
    .get(table);
  if (!masterRow) return null;

  const colRows = client.sqlite
    .prepare<
      [],
      {
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
        hidden: number;
      }
    >(
      // table_info leaves out generated columns.
      `PRAGMA table_xinfo(${quoteSqliteIdent(table)})`,
    )
    .all();

  const columns = new Map<string, ColumnSnapshot>();
  const pkEntries: Array<{ pk: number; name: string }> = [];
  for (const row of colRows) {
    // A virtual table's hidden columns are not part of its declaration.
    if (row.hidden === 1) continue;
    columns.set(row.name, {
      name: row.name,
      type: normalizeSqliteAffinity(row.type),
      notNull: row.notnull !== 0,
      defaultSpec: parseSqliteDefault(row.dflt_value),
      generated: row.hidden === 2 ? 'virtual' : row.hidden === 3 ? 'stored' : undefined,
    });
    if (row.pk > 0) {
      pkEntries.push({ pk: row.pk, name: row.name });
    }
  }
  pkEntries.sort((a, b) => a.pk - b.pk);
  const primaryKey = pkEntries.map((e) => e.name);

  const idxRows = client.sqlite
    .prepare<[], { name: string; unique: number; origin: string; partial: number }>(
      `PRAGMA index_list(${quoteSqliteIdent(table)})`,
    )
    .all();

  const indexes: IndexSnapshot[] = [];
  const primaryKeyIndexes: IndexSnapshot[] = [];
  for (const idx of idxRows) {
    const infoRows = client.sqlite
      .prepare<[], { seqno: number; name: string | null; coll: string; key: number }>(
        `PRAGMA index_xinfo(${quoteSqliteIdent(idx.name)})`,
      )
      .all()
      .filter((r) => r.key === 1);
    infoRows.sort((a, b) => a.seqno - b.seqno);
    const snapshot: IndexSnapshot = {
      name: idx.origin === 'u' || idx.name.startsWith('sqlite_autoindex_') ? null : idx.name,
      unique: idx.unique !== 0,
      columns: infoRows.map((r) => r.name ?? '(expr)'),
      partial: idx.partial !== 0,
      collations: infoRows.map((r) => r.coll.toUpperCase()),
    };
    (idx.origin === 'pk' ? primaryKeyIndexes : indexes).push(snapshot);
  }

  const fkRows = client.sqlite
    .prepare<
      [],
      {
        id: number;
        seq: number;
        table: string;
        from: string;
        to: string | null;
        on_update: string;
        on_delete: string;
      }
    >(`PRAGMA foreign_key_list(${quoteSqliteIdent(table)})`)
    .all();

  const fkGroups = new Map<number, typeof fkRows>();
  for (const row of fkRows) {
    const list = fkGroups.get(row.id) ?? [];
    list.push(row);
    fkGroups.set(row.id, list);
  }
  const foreignKeys: ForeignKeySnapshot[] = [];
  for (const group of fkGroups.values()) {
    group.sort((a, b) => a.seq - b.seq);
    const first = group[0]!;
    foreignKeys.push({
      columns: group.map((r) => r.from),
      targetTable: first.table,
      targetColumns: group.map((r) => r.to ?? r.from),
      onDelete: normalizeAction(first.on_delete),
      onUpdate: normalizeAction(first.on_update),
    });
  }

  const tokens = tokenizeSqlite(masterRow.sql ?? '');

  return {
    columns,
    primaryKey,
    indexes,
    primaryKeyIndexes,
    foreignKeys,
    checks: extractSqliteCheckNames(tokens),
    rowSecurity: false,
    // A reserved word, so an unquoted occurrence is the clause itself.
    autoIncrement: tokens.some((t) => isKeyword(t, 'AUTOINCREMENT')),
  };
}

/**
 * Checks, strictly read-only, that a {@link defineTable} declaration matches
 * the table in its migrated PostgreSQL or SQLite database, reporting every
 * difference without altering anything.
 *
 * What the check does not compare (an empty result does not prove these):
 *
 * - The expression text of check constraints, partial index `WHERE`
 *   predicates, generated columns and non-literal SQL defaults: only their
 *   presence is compared.
 * - Index expressions, sort order, method, operator class and included columns.
 * - On SQLite, check constraints without a name.
 * - Runtime-only `$defaultFn` and `$onUpdateFn` hooks.
 * - Column types on SQLite beyond type affinity.
 * - On SQLite, whether a primary key column is nullable.
 * - The names of primary keys, foreign keys and SQLite unique constraints, and
 *   whether a uniqueness is a constraint or a unique index.
 * - Collations on PostgreSQL, and on SQLite those of columns and of non-unique
 *   indexes that no unique index or primary key uses.
 * - Identity sequence options, the values of an enum type, and the number of
 *   dimensions or size of a PostgreSQL array.
 * - Deferrability of constraints, SQLite `ON CONFLICT` clauses, `STRICT` and
 *   `WITHOUT ROWID`.
 * - Row level security policies and `FORCE ROW LEVEL SECURITY` (only whether it
 *   is enabled), triggers, and exclusion constraints without an index.
 */
export async function checkDeclaredTable(
  client: DbClient,
  declared: DeclaredTable,
): Promise<DeclaredTableCheckResult> {
  const { table, schema, snapshot: declaredSnapshot } = buildDeclaredSnapshot(
    client.backend,
    declared,
  );
  let actualSnapshot: TableSnapshot | null;
  if (client.backend === 'postgres') {
    const enumSchemas = new Map<string, string>();
    for (const col of pgGetTableConfig(declared.pg).columns) {
      const enumSchema = declaredEnumSchema(col);
      if (enumSchema !== undefined) enumSchemas.set(col.name, enumSchema);
    }
    const live = await readPgSnapshot(client, table, schema, enumSchemas);
    actualSnapshot = live?.snapshot ?? null;
    // A key into the current schema is shown without it, as declared.
    for (const fk of [...declaredSnapshot.foreignKeys, ...(actualSnapshot?.foreignKeys ?? [])]) {
      if (fk.targetSchema === live?.currentSchema) fk.targetSchema = undefined;
    }
  } else {
    actualSnapshot = readSqliteSnapshot(client, table);
  }

  if (!actualSnapshot) {
    return {
      table,
      exists: false,
      matches: false,
      differences: [`table "${table}" does not exist`],
    };
  }

  const differences = compareSnapshots(client.backend, declaredSnapshot, actualSnapshot);
  return {
    table,
    exists: true,
    matches: differences.length === 0,
    differences,
  };
}
