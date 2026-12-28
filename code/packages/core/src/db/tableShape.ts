import type { DbClient, SqliteDbClient } from './client.js';

export interface PgRowQueryExecutor {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

export type CoreTableName = 'users' | 'api_keys' | 'audit_logs';

export interface TableShapeCheckResult {
  table: CoreTableName;
  exists: boolean;
  matches: boolean;
  differences: string[];
}

export class TableShapeError extends Error {
  readonly table: CoreTableName;
  readonly differences: string[];

  constructor(table: CoreTableName, differences: string[]) {
    super(
      `Table "${table}" does not match core shape (${differences.length} difference${differences.length === 1 ? '' : 's'}):\n- ${differences.join('\n- ')}`,
    );
    this.name = 'TableShapeError';
    this.table = table;
    this.differences = differences;
  }
}

interface ColumnSpec {
  pg: string;
  sqlite: string;
  /** PostgreSQL type before the migrations to the database rules; accepted only by the runner. */
  legacyPg?: string;
}

interface TableShapeSpec {
  base: Record<string, ColumnSpec>;
  extended: Record<string, ColumnSpec>;
}

export const CORE_TABLE_SHAPES: Record<CoreTableName, TableShapeSpec> = {
  users: {
    base: {
      id: { pg: 'uuid', sqlite: 'text' },
      email: { pg: 'text', sqlite: 'text' },
      username: { pg: 'text', sqlite: 'text' },
      display_name: { pg: 'text', sqlite: 'text' },
      password_hash: { pg: 'text', sqlite: 'text' },
      role: { pg: 'text', sqlite: 'text' },
      is_active: { pg: 'boolean', sqlite: 'integer' },
      tenant_id: { pg: 'text', sqlite: 'text' },
      created_at: { pg: 'timestamptz', sqlite: 'integer' },
      updated_at: { pg: 'timestamptz', sqlite: 'integer' },
    },
    extended: {
      issuer: { pg: 'text', sqlite: 'text' },
      oidc_subject: { pg: 'text', sqlite: 'text' },
      groups: { pg: 'jsonb', sqlite: 'text', legacyPg: 'text' },
      session_version: { pg: 'integer', sqlite: 'integer' },
      preferences: { pg: 'jsonb', sqlite: 'text', legacyPg: 'text' },
      last_login_at: { pg: 'timestamptz', sqlite: 'integer' },
    },
  },
  api_keys: {
    base: {
      id: { pg: 'uuid', sqlite: 'text', legacyPg: 'text' },
      user_id: { pg: 'uuid', sqlite: 'text' },
      name: { pg: 'text', sqlite: 'text' },
      key_hash: { pg: 'text', sqlite: 'text' },
      key_prefix: { pg: 'text', sqlite: 'text' },
      rate_limit_rpm: { pg: 'integer', sqlite: 'integer' },
      last_used_at: { pg: 'timestamptz', sqlite: 'integer' },
      revoked_at: { pg: 'timestamptz', sqlite: 'integer' },
      tenant_id: { pg: 'text', sqlite: 'text' },
      created_at: { pg: 'timestamptz', sqlite: 'integer' },
    },
    extended: {
      scopes: { pg: 'jsonb', sqlite: 'text', legacyPg: 'text' },
      expires_at: { pg: 'timestamptz', sqlite: 'integer' },
      created_by: { pg: 'text', sqlite: 'text' },
      hash_kind: { pg: 'text', sqlite: 'text' },
      updated_at: { pg: 'timestamptz', sqlite: 'integer' },
    },
  },
  audit_logs: {
    base: {
      id: { pg: 'uuid', sqlite: 'text' },
      actor: { pg: 'text', sqlite: 'text' },
      auth_method: { pg: 'text', sqlite: 'text' },
      resource_type: { pg: 'text', sqlite: 'text' },
      resource_id: { pg: 'text', sqlite: 'text' },
      action: { pg: 'text', sqlite: 'text' },
      summary: { pg: 'text', sqlite: 'text' },
      detail: { pg: 'text', sqlite: 'text' },
      tenant_id: { pg: 'text', sqlite: 'text' },
      created_at: { pg: 'timestamptz', sqlite: 'integer' },
    },
    extended: {
      ip: { pg: 'text', sqlite: 'text' },
      user_agent: { pg: 'text', sqlite: 'text' },
      detail_data: { pg: 'jsonb', sqlite: 'text' },
    },
  },
};

function getTableSpec(table: CoreTableName): TableShapeSpec {
  const spec = CORE_TABLE_SHAPES[table];
  if (!spec) {
    throw new Error(`Unknown core table: ${String(table)}`);
  }
  return spec;
}

function normalizePgType(dataType: string, udtName: string): string {
  const dt = dataType.trim().toLowerCase();
  const udt = udtName.trim().toLowerCase();
  if (udt === 'uuid' || dt === 'uuid') return 'uuid';
  if (udt === 'text' || dt === 'text') return 'text';
  if (udt === 'int4' || dt === 'integer') return 'integer';
  if (udt === 'bool' || dt === 'boolean') return 'boolean';
  if (udt === 'timestamptz' || dt === 'timestamp with time zone') return 'timestamptz';
  if (udt === 'jsonb' || dt === 'jsonb') return 'jsonb';
  if (dt === 'array' && udt.startsWith('_')) return `${udt.slice(1)}[]`;
  return udt || dt || '(unknown)';
}

function normalizeSqliteType(rawType: string): string {
  const normalized = rawType.trim().toLowerCase();
  if (!normalized) return '(none)';
  if (normalized === 'int') return 'integer';
  return normalized;
}

function compareColumns(
  table: CoreTableName,
  backend: 'pg' | 'sqlite',
  actualColumns: Map<string, string>,
  acceptLegacy = false,
): TableShapeCheckResult {
  const spec = getTableSpec(table);
  const differences: string[] = [];

  for (const [col, types] of Object.entries(spec.base)) {
    const expected = types[backend];
    const actual = actualColumns.get(col);
    if (actual === undefined) {
      differences.push(`missing column "${col}" (expected ${expected})`);
    } else if (actual !== expected && !(acceptLegacy && backend === 'pg' && actual === types.legacyPg)) {
      differences.push(`column "${col}" has type ${actual}, expected ${expected}`);
    }
  }

  for (const [col, types] of Object.entries(spec.extended)) {
    const expected = types[backend];
    const actual = actualColumns.get(col);
    if (actual !== undefined && actual !== expected && !(acceptLegacy && backend === 'pg' && actual === types.legacyPg)) {
      differences.push(`column "${col}" has type ${actual}, expected ${expected}`);
    }
  }

  for (const [col, actual] of actualColumns.entries()) {
    if (acceptLegacy && table === 'audit_logs' && col === 'detail_json' && actual === 'text') continue;
    if (!(col in spec.base) && !(col in spec.extended)) {
      differences.push(`unexpected column "${col}" (${actual})`);
    }
  }

  return {
    table,
    exists: true,
    matches: differences.length === 0,
    differences,
  };
}

/**
 * Synchronous SQLite table-shape check for use inside `better-sqlite3` transactions.
 */
export function checkSqliteTableShape(
  sqlite: SqliteDbClient['sqlite'],
  table: CoreTableName,
  acceptLegacy = false,
): TableShapeCheckResult {
  getTableSpec(table);
  const existsRow = sqlite
    .prepare<[string], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  if (!existsRow) {
    return { table, exists: false, matches: true, differences: [] };
  }

  const rows = sqlite
    .prepare<[], { name: string; type: string }>(`PRAGMA table_info("${table}")`)
    .all();
  const actualColumns = new Map<string, string>();
  for (const row of rows) {
    actualColumns.set(row.name, normalizeSqliteType(row.type));
  }

  return compareColumns(table, 'sqlite', actualColumns, acceptLegacy);
}

/**
 * PostgreSQL table-shape check using a query executor (pool or locked connection).
 */
export async function checkPgTableShape(
  executor: PgRowQueryExecutor,
  table: CoreTableName,
  acceptLegacy = false,
): Promise<TableShapeCheckResult> {
  getTableSpec(table);
  const existsRes = await executor.query<{ exists: number }>(
    `SELECT 1 AS exists FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1`,
    [table],
  );
  if (existsRes.rows.length === 0) {
    return { table, exists: false, matches: true, differences: [] };
  }

  const colRes = await executor.query<{ column_name: string; data_type: string; udt_name: string }>(
    `SELECT column_name, data_type, udt_name
     FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = $1
     ORDER BY ordinal_position`,
    [table],
  );
  const actualColumns = new Map<string, string>();
  for (const row of colRes.rows) {
    actualColumns.set(row.column_name, normalizePgType(row.data_type, row.udt_name));
  }

  return compareColumns(table, 'pg', actualColumns, acceptLegacy);
}

/**
 * Compares an existing `users`, `api_keys`, or `audit_logs` table against
 * core's expected columns and types. Non-existent tables return `exists: false`
 * and `matches: true`.
 */
export async function checkTableShape(client: DbClient, table: CoreTableName): Promise<TableShapeCheckResult> {
  if (client.backend === 'postgres') {
    return checkPgTableShape(client.pool, table);
  }
  return checkSqliteTableShape(client.sqlite, table);
}
