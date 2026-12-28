/**
 * The value check of `convertTable`: which values do not fit their core column.
 * A value is described by its type and length only, it can be a secret.
 */
import type { MigrationMisfit, MigrationMisfitRow } from './normalize.js';
import { parseUtcDateToMs } from './normalizeColumns.js';

const SHOWN_ROWS = 10;
/** The forms `normalizeColumns` takes, so that a cast rewrites no id. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BOOLEAN_TEXT = new Set(['true', 't', 'yes', 'y', 'on', '1', 'false', 'f', 'no', 'n', 'off', '0']);
/** Types of a source column whose values are times already, in whatever text form the session writes. */
const PG_TIME_TYPES = new Set(['timestamptz', 'timestamp', 'date']);
const INT4_MAX = 2_147_483_647;

/** What the check needs to know of a core table. */
export interface CheckedTableSpec {
  columnTypesPg: Record<string, string>;
  /** The `CREATE TABLE` statement comes first. */
  pg: string[];
}

/** A value on its way into a core column, or the name of the error its converter threw. */
export type CheckedValue = { value: unknown } | { threw: string };

export function converterFailed(error: unknown): CheckedValue {
  return { threw: error instanceof Error ? error.name : typeof error };
}

export interface MisfitCollector {
  add(row: Record<string, unknown>, position: string, column: number, checked: CheckedValue): void;
  misfits(): MigrationMisfit[];
}

function notNullColumns(spec: CheckedTableSpec): Set<string> {
  const columns = new Set<string>();
  for (const match of spec.pg[0]!.matchAll(/^\s*([a-z_]+) [a-z]+\b.*\b(?:NOT NULL|PRIMARY KEY)\b/gm)) {
    columns.add(match[1]!);
  }
  return columns;
}

/** PostgreSQL stores no NUL character, neither in `text` nor inside `jsonb`. */
function hasNul(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\0');
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, entry]) => key.includes('\0') || hasNul(entry));
}

function isJson(value: unknown, backend: 'postgres' | 'sqlite'): boolean {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    const parsed: unknown = JSON.parse(text);
    return backend === 'sqlite' || !hasNul(parsed);
  } catch {
    return false;
  }
}

function fits(value: unknown, type: string, backend: 'postgres' | 'sqlite'): boolean {
  switch (type) {
    case 'uuid':
      // SQLite keeps ids as free text.
      return backend === 'sqlite' ? value !== '' : typeof value === 'string' && UUID_PATTERN.test(value);
    case 'timestamptz':
      if (value instanceof Date) return !Number.isNaN(value.getTime());
      if (typeof value === 'string') return parseUtcDateToMs(value) !== null;
      // PostgreSQL takes no number as a time.
      return backend === 'sqlite' && Number.isFinite(Number(value));
    case 'jsonb':
      return isJson(value, backend);
    case 'boolean':
      if (backend === 'sqlite') return ['0', '1'].includes(String(value));
      return typeof value === 'boolean' || BOOLEAN_TEXT.has(String(value).trim().toLowerCase());
    case 'integer': {
      if (typeof value === 'boolean' || !/^\s*[+-]?\d+\s*$/.test(String(value))) return false;
      return Math.abs(Number(value)) <= INT4_MAX;
    }
    default:
      return backend === 'sqlite' || typeof value !== 'string' || !value.includes('\0');
  }
}

function describeValue(checked: CheckedValue): Omit<MigrationMisfitRow, 'key'> {
  if ('threw' in checked) return { type: `converter threw ${checked.threw}` };
  const { value } = checked;
  if (value === null) return { type: 'null' };
  if (typeof value === 'string') return { type: 'string', length: value.length };
  if (value instanceof Date) return { type: 'Date' };
  if (ArrayBuffer.isView(value)) return { type: 'bytes', length: value.byteLength };
  if (Array.isArray(value)) return { type: 'array', length: value.length };
  if (typeof value === 'object') return { type: 'object' };
  return { type: typeof value, length: String(value).length };
}

export function collectMisfits(
  backend: 'postgres' | 'sqlite',
  spec: CheckedTableSpec,
  table: string,
  coreColumns: string[],
  columns: Record<string, unknown>,
  primaryKey: string[],
  /** Types of the source columns, where the database has strict ones. */
  sourceTypes: Map<string, string>,
): MisfitCollector {
  const found = new Map<string, MigrationMisfit>();
  const notNull = notNullColumns(spec);

  /** The primary key, without any part that would print the bad value; the row's position when nothing is left. */
  function rowKey(row: Record<string, unknown>, position: string, column: string, checked: CheckedValue): string {
    const source = columns[column];
    const bad = 'value' in checked && checked.value !== null ? String(checked.value) : undefined;
    const parts = primaryKey
      .filter((name) => name !== source && (bad === undefined || String(row[name]) !== bad))
      .map((name) => `${name}=${typeof row[name] === 'string' ? JSON.stringify(row[name]) : String(row[name])}`);
    return parts.length > 0 ? parts.join(', ') : position;
  }

  return {
    add(row, position, index, checked) {
      const column = coreColumns[index]!;
      const type = spec.columnTypesPg[column]!;
      const source = columns[column];
      let expected: string;
      if ('threw' in checked) {
        expected = 'its converter';
      } else if (checked.value === null) {
        if (!notNull.has(column)) return;
        // A uuid that is missing is a bad id; any other column only says that it is required.
        expected = type === 'uuid' ? 'uuid' : 'a value (the column is NOT NULL)';
      } else {
        const typed = typeof source === 'string' && PG_TIME_TYPES.has(sourceTypes.get(source) ?? '');
        if ((type === 'timestamptz' && typed) || fits(checked.value, type, backend)) return;
        expected = type;
      }
      const key = `${column} ${expected}`;
      let misfit = found.get(key);
      if (!misfit) {
        const renamed = typeof source === 'string' && source !== column ? { source } : {};
        misfit = { table, column, count: 0, expected, ...renamed, rows: [] };
        found.set(key, misfit);
      }
      misfit.count++;
      if (misfit.rows!.length < SHOWN_ROWS) {
        misfit.rows!.push({ key: rowKey(row, position, column, checked), ...describeValue(checked) });
      }
    },
    misfits: () =>
      [...found.values()].sort((a, b) => coreColumns.indexOf(a.column) - coreColumns.indexOf(b.column)),
  };
}

/** Checks the values of one row, one for each core column in the order of the mapping. */
export function checkRow(
  collector: MisfitCollector,
  row: Record<string, unknown>,
  position: string,
  values: CheckedValue[],
): void {
  values.forEach((checked, column) => collector.add(row, position, column, checked));
}
