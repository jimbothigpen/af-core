import type { PgTransactionClient, SqliteTransactionClient, TransactionClient } from './transaction.js';
import {
  checkRow,
  collectMisfits,
  converterFailed,
  type CheckedValue,
  type MisfitCollector,
} from './convertCheck.js';
import type { Migration } from './migrate.js';
import { MigrationValueError, userSessionsForm, usersIdentityKey } from './normalize.js';

export type CoreTableName =
  | 'app_config'
  | 'users'
  | 'user_sessions'
  | 'api_keys'
  | 'audit_logs'
  | 'local_users';

export type ColumnMapper =
  | string
  | ((row: Record<string, unknown>) => unknown | Promise<unknown>);

export interface ConvertTableOptions {
  /** Target core table name (`users`, `api_keys`, `audit_logs`, etc.). */
  table: CoreTableName | (string & {});
  /**
   * Mapping of `<core column>` to either `<old column>` or a row converter function.
   * A function runs twice for every row, first to check the value and then to copy it,
   * so it has to return the same for the same row.
   */
  columns: Record<string, ColumnMapper>;
  /** Name for the renamed original table. Defaults to `<table>_before_core`. */
  backupName?: string;
  /** Number of rows to copy per batch. Defaults to `500`. */
  batchSize?: number;
  /**
   * When `true`, foreign keys from other tables pointing to `table` are dropped
   * and recreated on the new core table (altering referencing column types if needed).
   * When `false` (default), `convertTable` throws and names any referencing table.
   */
  rewireForeignKeys?: boolean;
  /**
   * Has no effect: core has one form of each table, with the shared columns.
   * To be removed.
   */
  extended?: boolean;
}

export interface ConvertTableResult {
  table: string;
  backupName: string;
  copiedRows: number;
  renamedIndexes: Array<{ from: string; to: string }>;
  rewiredForeignKeys: Array<{ table: string; constraint: string }>;
}

export interface RevertTableOptions {
  /** Backup table name created by `convertTable`. Defaults to `<table>_before_core`. */
  backupName?: string;
  /** Name to keep the converted core table under. Defaults to `<table>_core`. */
  coreBackupName?: string;
  /**
   * Has no effect: core has one form of each table. To be removed.
   */
  extended?: boolean;
}

export interface RevertTableResult {
  table: string;
  restoredFrom: string;
  coreBackupName: string;
}

interface CoreTableSpec {
  columns: ReadonlySet<string>;
  columnTypesPg: Record<string, string>;
  indexNames: string[];
  /** One of `indexNames`, made by a migration once the rows are copied. */
  indexAfterCopy?: { name: string; migration: Migration };
  pg: string[];
  sqlite: string[];
}

const CORE_TABLE_SPECS: Record<CoreTableName, CoreTableSpec> = {
  app_config: {
    columns: new Set(['key', 'value', 'is_secret', 'tenant_id', 'created_at', 'updated_at']),
    columnTypesPg: {
      key: 'text',
      value: 'text',
      is_secret: 'boolean',
      tenant_id: 'text',
      created_at: 'timestamptz',
      updated_at: 'timestamptz',
    },
    indexNames: [],
    pg: [
      `CREATE TABLE IF NOT EXISTS app_config (
        key text NOT NULL,
        value text NOT NULL,
        is_secret boolean NOT NULL DEFAULT false,
        tenant_id text NOT NULL DEFAULT 'default',
        updated_at timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, key)
      )`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS app_config (
        key text NOT NULL,
        value text NOT NULL,
        is_secret integer NOT NULL DEFAULT 0 CHECK (is_secret IN (0, 1)),
        tenant_id text NOT NULL DEFAULT 'default',
        updated_at integer NOT NULL,
        created_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)),
        PRIMARY KEY (tenant_id, key)
      )`,
    ],
  },
  users: {
    columns: new Set([
      'id',
      'email',
      'username',
      'display_name',
      'password_hash',
      'issuer',
      'oidc_subject',
      'groups',
      'session_version',
      'preferences',
      'last_login_at',
      'role',
      'is_active',
      'tenant_id',
      'created_at',
      'updated_at',
    ]),
    columnTypesPg: {
      id: 'uuid',
      email: 'text',
      username: 'text',
      display_name: 'text',
      password_hash: 'text',
      issuer: 'text',
      oidc_subject: 'text',
      groups: 'jsonb',
      session_version: 'integer',
      preferences: 'jsonb',
      last_login_at: 'timestamptz',
      role: 'text',
      is_active: 'boolean',
      tenant_id: 'text',
      created_at: 'timestamptz',
      updated_at: 'timestamptz',
    },
    indexNames: ['users_tenant_id_email_key', 'users_issuer_oidc_subject_key'],
    indexAfterCopy: { name: 'users_issuer_oidc_subject_key', migration: usersIdentityKey },
    pg: [
      `CREATE TABLE IF NOT EXISTS users (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email text,
        username text,
        display_name text,
        password_hash text,
        issuer text,
        oidc_subject text,
        groups jsonb NOT NULL DEFAULT '[]',
        session_version integer NOT NULL DEFAULT 1,
        preferences jsonb NOT NULL DEFAULT '{}',
        last_login_at timestamptz,
        role text NOT NULL DEFAULT 'user',
        is_active boolean NOT NULL DEFAULT true,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS users_tenant_id_email_key ON users (tenant_id, email)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS users (
        id text PRIMARY KEY,
        email text,
        username text,
        display_name text,
        password_hash text,
        issuer text,
        oidc_subject text,
        groups text NOT NULL DEFAULT '[]',
        session_version integer NOT NULL DEFAULT 1,
        preferences text NOT NULL DEFAULT '{}',
        last_login_at integer,
        role text NOT NULL DEFAULT 'user',
        is_active integer NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        tenant_id text NOT NULL DEFAULT 'default',
        created_at integer NOT NULL,
        updated_at integer NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS users_tenant_id_email_key ON users (tenant_id, email)`,
    ],
  },
  user_sessions: {
    columns: new Set(['id', 'subject', 'user_id', 'updated_at', 'data', 'expires_at', 'tenant_id', 'created_at']),
    columnTypesPg: {
      id: 'text',
      subject: 'text',
      user_id: 'uuid',
      updated_at: 'timestamptz',
      data: 'jsonb',
      expires_at: 'timestamptz',
      tenant_id: 'text',
      created_at: 'timestamptz',
    },
    indexNames: ['user_sessions_user_id_idx', 'user_sessions_subject_tenant_id_idx'],
    pg: [
      `CREATE TABLE IF NOT EXISTS user_sessions (
        id text PRIMARY KEY,
        subject text NOT NULL,
        user_id uuid,
        data jsonb,
        expires_at timestamptz NOT NULL,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS user_sessions_user_id_idx ON user_sessions (user_id)`,
      `CREATE INDEX IF NOT EXISTS user_sessions_subject_tenant_id_idx ON user_sessions (subject, tenant_id)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS user_sessions (
        id text PRIMARY KEY,
        subject text NOT NULL,
        user_id text,
        data text,
        expires_at integer NOT NULL,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)),
        updated_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
      )`,
      `CREATE INDEX IF NOT EXISTS user_sessions_user_id_idx ON user_sessions (user_id)`,
      `CREATE INDEX IF NOT EXISTS user_sessions_subject_tenant_id_idx ON user_sessions (subject, tenant_id)`,
    ],
  },
  api_keys: {
    columns: new Set([
      'id',
      'user_id',
      'name',
      'key_hash',
      'key_prefix',
      'rate_limit_rpm',
      'last_used_at',
      'revoked_at',
      'scopes',
      'expires_at',
      'created_by',
      'hash_kind',
      'tenant_id',
      'created_at',
      'updated_at',
    ]),
    columnTypesPg: {
      id: 'uuid',
      user_id: 'uuid',
      name: 'text',
      key_hash: 'text',
      key_prefix: 'text',
      rate_limit_rpm: 'integer',
      last_used_at: 'timestamptz',
      revoked_at: 'timestamptz',
      scopes: 'jsonb',
      expires_at: 'timestamptz',
      created_by: 'text',
      hash_kind: 'text',
      tenant_id: 'text',
      created_at: 'timestamptz',
      updated_at: 'timestamptz',
    },
    indexNames: ['api_keys_key_hash_key', 'api_keys_key_prefix_idx'],
    pg: [
      `CREATE TABLE IF NOT EXISTS api_keys (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid REFERENCES users (id) ON DELETE CASCADE,
        name text NOT NULL,
        key_hash text NOT NULL,
        key_prefix text NOT NULL,
        rate_limit_rpm integer,
        last_used_at timestamptz,
        revoked_at timestamptz,
        scopes jsonb NOT NULL DEFAULT '[]',
        expires_at timestamptz,
        created_by text,
        hash_kind text,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS api_keys_key_hash_key ON api_keys (key_hash)`,
      `CREATE INDEX IF NOT EXISTS api_keys_key_prefix_idx ON api_keys (key_prefix)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS api_keys (
        id text PRIMARY KEY,
        user_id text REFERENCES users (id) ON DELETE CASCADE,
        name text NOT NULL,
        key_hash text NOT NULL,
        key_prefix text NOT NULL,
        rate_limit_rpm integer,
        last_used_at integer,
        revoked_at integer,
        scopes text NOT NULL DEFAULT '[]',
        expires_at integer,
        created_by text,
        hash_kind text,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at integer NOT NULL,
        updated_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS api_keys_key_hash_key ON api_keys (key_hash)`,
      `CREATE INDEX IF NOT EXISTS api_keys_key_prefix_idx ON api_keys (key_prefix)`,
    ],
  },
  audit_logs: {
    columns: new Set([
      'id',
      'actor',
      'auth_method',
      'resource_type',
      'resource_id',
      'action',
      'summary',
      'detail',
      'ip',
      'user_agent',
      'detail_data',
      'tenant_id',
      'created_at',
    ]),
    columnTypesPg: {
      id: 'uuid',
      actor: 'text',
      auth_method: 'text',
      resource_type: 'text',
      resource_id: 'text',
      action: 'text',
      summary: 'text',
      detail: 'text',
      ip: 'text',
      user_agent: 'text',
      detail_data: 'jsonb',
      tenant_id: 'text',
      created_at: 'timestamptz',
    },
    indexNames: ['audit_logs_created_at_idx', 'audit_logs_tenant_id_created_at_id_idx'],
    pg: [
      `CREATE TABLE IF NOT EXISTS audit_logs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        actor text,
        auth_method text,
        resource_type text,
        resource_id text,
        action text NOT NULL,
        summary text,
        detail text,
        ip text,
        user_agent text,
        detail_data jsonb,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx ON audit_logs (created_at)`,
      `CREATE INDEX IF NOT EXISTS audit_logs_tenant_id_created_at_id_idx ON audit_logs (tenant_id, created_at, id)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS audit_logs (
        id text PRIMARY KEY,
        actor text,
        auth_method text,
        resource_type text,
        resource_id text,
        action text NOT NULL,
        summary text,
        detail text,
        ip text,
        user_agent text,
        detail_data text,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at integer NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx ON audit_logs (created_at)`,
      `CREATE INDEX IF NOT EXISTS audit_logs_tenant_id_created_at_id_idx ON audit_logs (tenant_id, created_at, id)`,
    ],
  },
  local_users: {
    columns: new Set([
      'id',
      'tenant_id',
      'username',
      'email',
      'display_name',
      'password_hash',
      'role',
      'is_active',
      'password_changed_at',
      'session_version',
      'preferences',
      'created_at',
      'updated_at',
    ]),
    columnTypesPg: {
      id: 'uuid',
      tenant_id: 'text',
      username: 'text',
      email: 'text',
      display_name: 'text',
      password_hash: 'text',
      role: 'text',
      is_active: 'boolean',
      password_changed_at: 'timestamptz',
      session_version: 'integer',
      preferences: 'jsonb',
      created_at: 'timestamptz',
      updated_at: 'timestamptz',
    },
    indexNames: ['local_users_tenant_id_username_key', 'local_users_tenant_id_idx'],
    pg: [
      `CREATE TABLE IF NOT EXISTS local_users (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id text NOT NULL DEFAULT 'default',
        username text NOT NULL,
        email text,
        display_name text,
        password_hash text NOT NULL,
        role text NOT NULL DEFAULT 'user',
        is_active boolean NOT NULL DEFAULT true,
        password_changed_at timestamptz,
        session_version integer NOT NULL DEFAULT 1,
        preferences jsonb NOT NULL DEFAULT '{}',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS local_users_tenant_id_username_key ON local_users (tenant_id, username)`,
      `CREATE INDEX IF NOT EXISTS local_users_tenant_id_idx ON local_users (tenant_id)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS local_users (
        id text PRIMARY KEY,
        tenant_id text NOT NULL DEFAULT 'default',
        username text NOT NULL,
        email text,
        display_name text,
        password_hash text NOT NULL,
        role text NOT NULL DEFAULT 'user',
        is_active integer NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        password_changed_at integer,
        session_version integer NOT NULL DEFAULT 1,
        preferences text NOT NULL DEFAULT '{}',
        created_at integer NOT NULL,
        updated_at integer NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS local_users_tenant_id_username_key ON local_users (tenant_id, username)`,
      `CREATE INDEX IF NOT EXISTS local_users_tenant_id_idx ON local_users (tenant_id)`,
    ],
  },
};

/** Converts a UUID (or UUID-like value) to text, preserving `null`/`undefined` as `null`. */
export function uuidToText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

/** Converts an ISO-8601 string, timestamp number, or `Date` to a `Date` (or `null`). */
export function isoTextToTimestamp(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error('Invalid Date value for timestamp conversion');
    }
    return value;
  }
  if (typeof value === 'number') {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) {
      throw new Error(`Invalid numeric timestamp: ${value}`);
    }
    return d;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      throw new Error('Empty string cannot be converted to timestamp');
    }
    const ms = Date.parse(trimmed);
    if (Number.isNaN(ms)) {
      throw new Error(`Invalid ISO timestamp string: ${value}`);
    }
    return new Date(ms);
  }
  throw new Error(`Unsupported value for isoTextToTimestamp: ${typeof value}`);
}

/** Converts a `text[]` array or `jsonb` value to a JSON text string, preserving `null`. */
export function toJsonText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

/** Converts a boolean or `0`/`1` value to a JS boolean (or `null`). */
export function toBoolean(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 't') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'f') return false;
  }
  throw new Error(`Cannot convert value to boolean: ${String(value)}`);
}

/** Converts a boolean or `0`/`1` value to `1` or `0` (or `null`). */
export function booleanToInt(value: unknown): 0 | 1 | null {
  const b = toBoolean(value);
  return b === null ? null : b ? 1 : 0;
}

/** Converts `0`/`1` or boolean to a JS boolean (or `null`). */
export function intToBoolean(value: unknown): boolean | null {
  return toBoolean(value);
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function getCoreTableSpec(table: string): CoreTableSpec {
  const spec = CORE_TABLE_SPECS[table as CoreTableName];
  if (!spec) {
    const supported = Object.keys(CORE_TABLE_SPECS).join(', ');
    throw new Error(`Unknown core table "${table}". Expected one of: ${supported}`);
  }
  return spec;
}

/**
 * A session's subject is what a service used to keep in `user_id`: without a `subject`
 * mapping it is taken from there, and `user_id` is then filled from core's users.
 */
function resolveColumns(table: string, columns: Record<string, ColumnMapper>): Record<string, ColumnMapper> {
  if (table !== 'user_sessions' || columns.subject || !columns.user_id) return columns;
  const { user_id: subject, ...rest } = columns;
  return { ...rest, subject };
}

/** A value for a `jsonb` column as JSON text; a string is taken as JSON text already. */
function toColumnValue(spec: CoreTableSpec, column: string, value: unknown): unknown {
  if (spec.columnTypesPg[column] !== 'jsonb' || value === null) return value;
  if (typeof value !== 'string') return JSON.stringify(value);
  try {
    JSON.parse(value);
  } catch {
    throw new Error(`Value for column "${column}" is not JSON text`);
  }
  return value;
}

function validateConvertOptions(options: ConvertTableOptions): {
  spec: CoreTableSpec;
  table: string;
  backupName: string;
  batchSize: number;
  coreColumns: string[];
  columns: Record<string, ColumnMapper>;
} {
  const { table } = options;
  const columns = resolveColumns(table, options.columns);
  const spec = getCoreTableSpec(table);
  const backupName = options.backupName ?? `${table}_before_core`;
  const batchSize = options.batchSize ?? 500;

  if (!backupName || backupName === table) {
    throw new Error(`Invalid backupName "${backupName}" for table "${table}"`);
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(`batchSize must be a positive integer, got ${batchSize}`);
  }

  const coreColumns = Object.keys(columns);
  if (coreColumns.length === 0) {
    throw new Error(`columns mapping for "${table}" must not be empty`);
  }
  for (const col of coreColumns) {
    if (!spec.columns.has(col)) {
      throw new Error(`Column "${col}" does not exist in core table "${table}"`);
    }
  }

  return { spec, table, backupName, batchSize, coreColumns, columns };
}

function mapValue(
  row: Record<string, unknown>,
  coreCol: string,
  mapper: ColumnMapper,
  /** Values that a directly named column takes instead of the driver's. */
  exact: Record<string, unknown>,
): unknown {
  if (typeof mapper === 'string') {
    return mapper in exact && coreCol.endsWith('_at') ? exact[mapper] : row[mapper];
  }
  return mapper(row);
}

interface PgFkInfo {
  constraint_name: string;
  table_name: string;
  local_columns: string[];
  foreign_columns: string[];
  confupdtype: string;
  confdeltype: string;
  condeferrable: boolean;
  condeferred: boolean;
}

const PG_FK_ACTION: Record<string, string> = {
  a: 'NO ACTION',
  r: 'RESTRICT',
  c: 'CASCADE',
  n: 'SET NULL',
  d: 'SET DEFAULT',
};

function normalizePgTypeName(dataType: string, udtName: string): string {
  if (udtName === 'timestamptz') return 'timestamptz';
  if (udtName === 'int4') return 'integer';
  if (udtName === 'bool') return 'boolean';
  if (udtName === 'uuid') return 'uuid';
  if (udtName === 'text') return 'text';
  return dataType.toLowerCase();
}

function buildRenamedIndexName(backupName: string, indexName: string): string {
  const candidate = `${backupName}_${indexName}`;
  return candidate.length <= 63 ? candidate : candidate.slice(0, 63);
}

const CONVERT_META_TABLE = '_af_convert_meta';

interface PgSavedFk {
  tableName: string;
  constraintName: string;
  localColumns: string[];
  foreignColumns: string[];
  onUpdate: string;
  onDelete: string;
  deferrable?: boolean;
  deferred?: boolean;
  columnTypes: Array<{ column: string; type: string }>;
}

function formatPgDeferClause(deferrable?: boolean, deferred?: boolean): string {
  if (!deferrable) return '';
  return deferred ? ' DEFERRABLE INITIALLY DEFERRED' : ' DEFERRABLE INITIALLY IMMEDIATE';
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as PromiseLike<unknown>).then === 'function'
  );
}

function assertSyncConvertersForSqlite(
  coreColumns: string[],
  columns: Record<string, ColumnMapper>,
): void {
  for (const coreCol of coreColumns) {
    const mapper = columns[coreCol];
    if (typeof mapper === 'function' && mapper.constructor?.name === 'AsyncFunction') {
      throw new Error(
        `Async column converter for "${coreCol}" is not supported on SQLite`,
      );
    }
  }
}

class AsyncConverterError extends Error {
  constructor(column: string) {
    super(`Async column converter for "${column}" is not supported on SQLite`);
  }
}

function mapRowSqlite(
  row: Record<string, unknown>,
  coreColumns: string[],
  columns: Record<string, ColumnMapper>,
): unknown[] {
  const values: unknown[] = [];
  for (const coreCol of coreColumns) {
    const mapper = columns[coreCol]!;
    let raw: unknown;
    if (typeof mapper === 'string') {
      raw = row[mapper];
    } else {
      raw = mapper(row);
      if (isThenable(raw)) {
        Promise.resolve(raw).catch(() => {});
        throw new AsyncConverterError(coreCol);
      }
    }
    if (raw === undefined) raw = null;
    if (raw instanceof Date) {
      raw = raw.getTime();
    } else if (typeof raw === 'boolean') {
      raw = raw ? 1 : 0;
    }
    values.push(raw);
  }
  return values;
}

function findSqliteReferencingFks(
  sqlite: SqliteTransactionClient['sqlite'],
  targetTable: string,
  excludedTables: Set<string>,
): Array<{ table: string; from: string; to: string }> {
  const otherTables = sqlite
    .prepare<[], { name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL`,
    )
    .all()
    .filter((t) => !excludedTables.has(t.name));

  const refs: Array<{ table: string; from: string; to: string }> = [];
  for (const other of otherTables) {
    const fks = sqlite.prepare(`PRAGMA foreign_key_list(${quoteIdent(other.name)})`).all() as Array<{
      table: string;
      from: string;
      to: string;
    }>;
    for (const fk of fks) {
      if (fk.table === targetTable) {
        refs.push({ table: other.name, from: fk.from, to: fk.to });
      }
    }
  }
  return refs;
}

function assertSqliteFkCheckPasses(
  sqlite: SqliteTransactionClient['sqlite'],
  tables: string[],
  context: string,
): void {
  for (const tbl of tables) {
    const fkErrors = sqlite.prepare(`PRAGMA foreign_key_check(${quoteIdent(tbl)})`).all();
    if (fkErrors.length > 0) {
      throw new Error(`Foreign key check failed on SQLite table "${tbl}" ${context}`);
    }
  }
}

/**
 * Checks every value before the first change. Throws `MigrationValueError`, which
 * names the column and the rows, never a value.
 */
async function checkValuesPg(
  tx: PgTransactionClient,
  validated: ReturnType<typeof validateConvertOptions>,
): Promise<void> {
  const { spec, table, batchSize, coreColumns, columns } = validated;
  const qTable = quoteIdent(table);
  // No row may arrive between the check and the copy.
  await tx.client.query(`LOCK TABLE ${qTable} IN ACCESS EXCLUSIVE MODE`);
  const { rows: meta } = await tx.client.query<{ name: string; type: string; key_position: number | null }>(
    `SELECT a.attname::text AS name, t.typname::text AS type,
            array_position(i.indkey::int2[], a.attnum) AS key_position
     FROM pg_attribute a
     JOIN pg_type t ON t.oid = a.atttypid
     LEFT JOIN pg_index i ON i.indrelid = a.attrelid AND i.indisprimary
     WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped`,
    [qTable],
  );
  const primaryKey = meta
    .filter((c) => c.key_position !== null)
    .sort((a, b) => a.key_position! - b.key_position!)
    .map((c) => c.name);
  const types = new Map(meta.map((c) => [c.name, c.type]));
  const collector = collectMisfits('postgres', spec, table, coreColumns, columns, primaryKey, types);
  const directTimes = directTimeColumns(spec, coreColumns, columns);
  const timeColumns = directTimes.map((source, i) => `, ${quoteIdent(source)}::text AS af_time_${i}`).join('');

  let lastRow = '(0,0)';
  while (true) {
    const { rows: batch } = await tx.client.query<Record<string, unknown>>(
      // The Tid Range Scan returns rows in TID order; ORDER BY ctid would sort every remaining row per batch.
      `SELECT *, ctid::text AS af_row${timeColumns} FROM ${qTable} WHERE ctid > $2::tid LIMIT $1`,
      [batchSize, lastRow],
    );
    if (batch.length === 0) break;
    lastRow = String(batch[batch.length - 1]!.af_row);
    for (const row of batch) {
      const position = `ctid=${String(row.af_row)}`;
      const exact = takeExactTimes(row, directTimes);
      const values: CheckedValue[] = [];
      for (const coreCol of coreColumns) {
        const mapper = columns[coreCol]!;
        if (typeof mapper === 'string') {
          const value = mapValue(row, coreCol, mapper, exact);
          values.push({ value: value === undefined ? null : value });
          continue;
        }
        try {
          let value = mapValue(row, coreCol, mapper, exact);
          if (isThenable(value)) value = await value;
          values.push({ value: value === undefined ? null : value });
        } catch (error) {
          // A database error has aborted the transaction: nothing more can be read.
          const fromDatabase = typeof error === 'object' && error !== null && 'severity' in error;
          if (typeof mapper !== 'function' || fromDatabase) throw error;
          values.push(converterFailed(error));
        }
      }
      checkRow(collector, row, position, values);
    }
  }
  throwOnMisfits(collector);
}

function throwOnMisfits(collector: MisfitCollector): void {
  const misfits = collector.misfits();
  if (misfits.length > 0) throw new MigrationValueError(misfits);
}

/** Source columns that are copied as they are into a time column. */
function directTimeColumns(
  spec: CoreTableSpec,
  coreColumns: string[],
  columns: Record<string, ColumnMapper>,
): string[] {
  return coreColumns.flatMap((column) => {
    const source = columns[column];
    return typeof source === 'string' && spec.columnTypesPg[column] === 'timestamptz' ? [source] : [];
  });
}

const EMPTY_EXACT: Record<string, unknown> = Object.freeze({});

/** Takes the helper columns of a batch query off the row and returns the times as text. */
function takeExactTimes(row: Record<string, unknown>, directTimes: string[]): Record<string, unknown> {
  if (directTimes.length === 0) {
    delete row.af_row;
    return EMPTY_EXACT;
  }
  const exact: Record<string, unknown> = {};
  directTimes.forEach((source, i) => {
    exact[source] = row[`af_time_${i}`];
    delete row[`af_time_${i}`];
  });
  delete row.af_row;
  return exact;
}

async function convertTablePg(
  tx: PgTransactionClient,
  options: ConvertTableOptions,
  validated: ReturnType<typeof validateConvertOptions>,
): Promise<ConvertTableResult> {
  const { spec, table, backupName, batchSize, coreColumns } = validated;
  const qTable = quoteIdent(table);
  const qBackup = quoteIdent(backupName);

  const { rows: existsRows } = await tx.client.query<{ exists: boolean }>(
    `SELECT to_regclass($1) IS NOT NULL AS exists`,
    [qTable],
  );
  if (!existsRows[0]?.exists) {
    throw new Error(`Source table "${table}" does not exist`);
  }

  const { rows: backupExistsRows } = await tx.client.query<{ exists: boolean }>(
    `SELECT to_regclass($1) IS NOT NULL AS exists`,
    [qBackup],
  );
  if (backupExistsRows[0]?.exists) {
    throw new Error(`Backup table "${backupName}" already exists`);
  }

  // Inspect incoming foreign keys from other tables
  const { rows: fkRows } = await tx.client.query<PgFkInfo>(
    `SELECT
       c.conname AS constraint_name,
       rel.relname AS table_name,
       ARRAY(
         SELECT a.attname::text
         FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
         ORDER BY k.ord
       ) AS local_columns,
       ARRAY(
         SELECT a.attname::text
         FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum
         ORDER BY k.ord
       ) AS foreign_columns,
       c.confupdtype::text AS confupdtype,
       c.confdeltype::text AS confdeltype,
       c.condeferrable AS condeferrable,
       c.condeferred AS condeferred
     FROM pg_constraint c
     JOIN pg_class rel ON rel.oid = c.conrelid
     WHERE c.contype = 'f'
       AND c.confrelid = to_regclass($1)
       AND c.conrelid <> c.confrelid`,
    [qTable],
  );

  if (fkRows.length > 0 && !options.rewireForeignKeys) {
    const first = fkRows[0]!;
    throw new Error(
      `Cannot convert table "${table}": foreign key "${first.constraint_name}" on table "${first.table_name}" references it`,
    );
  }

  await checkValuesPg(tx, validated);

  const savedFks: PgSavedFk[] = [];
  const rewiredForeignKeys: Array<{ table: string; constraint: string }> = [];
  for (const fk of fkRows) {
    const columnTypes: Array<{ column: string; type: string }> = [];
    for (const localCol of fk.local_columns) {
      const { rows: typeRows } = await tx.client.query<{ formatted_type: string }>(
        `SELECT pg_catalog.format_type(a.atttypid, a.atttypmod) AS formatted_type
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         WHERE c.oid = to_regclass($1)
           AND a.attname = $2
           AND NOT a.attisdropped`,
        [quoteIdent(fk.table_name), localCol],
      );
      if (typeRows[0]?.formatted_type) {
        columnTypes.push({ column: localCol, type: typeRows[0].formatted_type });
      }
    }
    savedFks.push({
      tableName: fk.table_name,
      constraintName: fk.constraint_name,
      localColumns: fk.local_columns,
      foreignColumns: fk.foreign_columns,
      onUpdate: PG_FK_ACTION[fk.confupdtype] ?? 'NO ACTION',
      onDelete: PG_FK_ACTION[fk.confdeltype] ?? 'NO ACTION',
      deferrable: fk.condeferrable,
      deferred: fk.condeferred,
      columnTypes,
    });

    await tx.client.query(
      `ALTER TABLE ${quoteIdent(fk.table_name)} DROP CONSTRAINT ${quoteIdent(fk.constraint_name)}`,
    );
    rewiredForeignKeys.push({ table: fk.table_name, constraint: fk.constraint_name });
  }

  // Rename old table to backupName
  await tx.client.query(`ALTER TABLE ${qTable} RENAME TO ${qBackup}`);

  // Rename clashing indexes/constraints on backupName
  const { rows: idxRows } = await tx.client.query<{
    index_name: string;
    constraint_name: string | null;
  }>(
    `SELECT
       idx.relname AS index_name,
       con.conname AS constraint_name
     FROM pg_index i
     JOIN pg_class tbl ON tbl.oid = i.indrelid
     JOIN pg_class idx ON idx.oid = i.indexrelid
     LEFT JOIN pg_constraint con ON con.conindid = i.indexrelid
     WHERE tbl.oid = to_regclass($1)
       AND NOT i.indisprimary`,
    [qBackup],
  );

  const clashingNames = new Set(spec.indexNames);
  const renamedIndexes: Array<{ from: string; to: string }> = [];
  for (const idx of idxRows) {
    if (!clashingNames.has(idx.index_name)) continue;
    const newName = buildRenamedIndexName(backupName, idx.index_name);
    if (idx.constraint_name) {
      await tx.client.query(
        `ALTER TABLE ${qBackup} RENAME CONSTRAINT ${quoteIdent(idx.constraint_name)} TO ${quoteIdent(newName)}`,
      );
    } else {
      await tx.client.query(`ALTER INDEX ${quoteIdent(idx.index_name)} RENAME TO ${quoteIdent(newName)}`);
    }
    renamedIndexes.push({ from: idx.index_name, to: newName });
  }

  // Rename any remaining clashing indexes on other tables (e.g. <table>_core from an earlier revert)
  if (spec.indexNames.length > 0) {
    const { rows: otherIdxRows } = await tx.client.query<{
      table_name: string;
      index_name: string;
      constraint_name: string | null;
    }>(
      `SELECT
         tbl.relname AS table_name,
         idx.relname AS index_name,
         con.conname AS constraint_name
       FROM pg_index i
       JOIN pg_class tbl ON tbl.oid = i.indrelid
       JOIN pg_class idx ON idx.oid = i.indexrelid
       JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
       LEFT JOIN pg_constraint con ON con.conindid = i.indexrelid
       WHERE ns.nspname = current_schema()
         AND idx.relname = ANY($1)
         AND tbl.relname <> $2`,
      [spec.indexNames, backupName],
    );
    for (const idx of otherIdxRows) {
      const newName = buildRenamedIndexName(idx.table_name, idx.index_name);
      if (idx.constraint_name) {
        await tx.client.query(
          `ALTER TABLE ${quoteIdent(idx.table_name)} RENAME CONSTRAINT ${quoteIdent(idx.constraint_name)} TO ${quoteIdent(newName)}`,
        );
      } else {
        await tx.client.query(`ALTER INDEX ${quoteIdent(idx.index_name)} RENAME TO ${quoteIdent(newName)}`);
      }
    }
  }

  // Create core table and its indexes
  for (const stmt of spec.pg) {
    await tx.client.query(stmt);
  }

  // Verify all core indexes exist on the newly created table
  if (spec.indexNames.length > 0) {
    const { rows: verifiedIdxRows } = await tx.client.query<{ index_name: string }>(
      `SELECT idx.relname AS index_name
       FROM pg_index i
       JOIN pg_class tbl ON tbl.oid = i.indrelid
       JOIN pg_class idx ON idx.oid = i.indexrelid
       WHERE tbl.oid = to_regclass($1)
         AND idx.relname = ANY($2)`,
      [qTable, spec.indexNames],
    );
    const verifiedSet = new Set(verifiedIdxRows.map((r) => r.index_name));
    const missing = spec.indexNames.filter((name) => name !== spec.indexAfterCopy?.name && !verifiedSet.has(name));
    if (missing.length > 0) {
      throw new Error(
        `Missing core indexes on "${table}" after conversion: ${missing.join(', ')}`,
      );
    }
  }

  // Copy rows in batches
  const { rows: countBeforeRows } = await tx.client.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM ${qBackup}`,
  );
  const expectedCount = Number(countBeforeRows[0]?.count ?? 0);

  const quotedCols = coreColumns.map(quoteIdent).join(', ');
  // A `Date` holds milliseconds only: a time that is copied as it is travels as text and keeps its microseconds.
  const directTimes = directTimeColumns(spec, coreColumns, validated.columns);
  const timeColumns = directTimes.map((source, i) => `, ${quoteIdent(source)}::text AS af_time_${i}`).join('');
  let lastRow = '(0,0)';
  while (true) {
    const { rows: batch } = await tx.client.query<Record<string, unknown>>(
      `SELECT *, ctid::text AS af_row${timeColumns} FROM ${qBackup} WHERE ctid > $2::tid LIMIT $1`,
      [batchSize, lastRow],
    );
    if (batch.length === 0) break;
    lastRow = String(batch[batch.length - 1]!.af_row);

    const params: unknown[] = [];
    const valueTuples: string[] = [];
    let paramIdx = 1;
    for (const row of batch) {
      const exact = takeExactTimes(row, directTimes);
      const mapped: unknown[] = [];
      for (const coreCol of coreColumns) {
        const mapper = validated.columns[coreCol]!;
        let value = mapValue(row, coreCol, mapper, exact);
        if (isThenable(value)) value = await value;
        if (value === undefined) value = null;
        mapped.push(toColumnValue(spec, coreCol, value));
      }
      const placeholders = mapped.map(() => `$${paramIdx++}`);
      valueTuples.push(`(${placeholders.join(', ')})`);
      params.push(...mapped);
    }

    await tx.client.query(
      `INSERT INTO ${qTable} (${quotedCols}) VALUES ${valueTuples.join(', ')}`,
      params,
    );
  }

  const { rows: countAfterRows } = await tx.client.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM ${qTable}`,
  );
  const actualCount = Number(countAfterRows[0]?.count ?? 0);
  if (actualCount !== expectedCount) {
    throw new Error(
      `Row count mismatch converting "${table}": expected ${expectedCount}, got ${actualCount}`,
    );
  }

  // Rewire foreign keys onto the new core table, converting column types if needed
  for (const fk of fkRows) {
    const qRefTable = quoteIdent(fk.table_name);
    for (let i = 0; i < fk.local_columns.length; i++) {
      const localCol = fk.local_columns[i]!;
      const foreignCol = fk.foreign_columns[i]!;
      const targetType = spec.columnTypesPg[foreignCol];
      if (!targetType) continue;

      const { rows: colInfo } = await tx.client.query<{ data_type: string; udt_name: string }>(
        `SELECT data_type, udt_name
         FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = $1
           AND column_name = $2`,
        [fk.table_name, localCol],
      );
      const currentType = colInfo[0]
        ? normalizePgTypeName(colInfo[0].data_type, colInfo[0].udt_name)
        : undefined;
      if (currentType && currentType !== targetType) {
        const qLocalCol = quoteIdent(localCol);
        await tx.client.query(
          `ALTER TABLE ${qRefTable} ALTER COLUMN ${qLocalCol} TYPE ${targetType} USING ${qLocalCol}::${targetType}`,
        );
      }
    }

    const localList = fk.local_columns.map(quoteIdent).join(', ');
    const foreignList = fk.foreign_columns.map(quoteIdent).join(', ');
    const onUpdate = PG_FK_ACTION[fk.confupdtype] ?? 'NO ACTION';
    const onDelete = PG_FK_ACTION[fk.confdeltype] ?? 'NO ACTION';
    const deferClause = formatPgDeferClause(fk.condeferrable, fk.condeferred);
    await tx.client.query(
      `ALTER TABLE ${qRefTable} ADD CONSTRAINT ${quoteIdent(fk.constraint_name)}
       FOREIGN KEY (${localList}) REFERENCES ${qTable} (${foreignList})
       ON UPDATE ${onUpdate} ON DELETE ${onDelete}${deferClause}`,
    );
  }

  if (savedFks.length > 0) {
    await tx.client.query(
      `CREATE TABLE IF NOT EXISTS ${quoteIdent(CONVERT_META_TABLE)} (
         table_name text NOT NULL,
         backup_name text NOT NULL,
         meta_json text NOT NULL,
         PRIMARY KEY (table_name, backup_name)
       )`,
    );
    await tx.client.query(
      `INSERT INTO ${quoteIdent(CONVERT_META_TABLE)} (table_name, backup_name, meta_json)
       VALUES ($1, $2, $3)
       ON CONFLICT (table_name, backup_name) DO UPDATE SET meta_json = EXCLUDED.meta_json`,
      [table, backupName, JSON.stringify({ fks: savedFks })],
    );
  }

  await spec.indexAfterCopy?.migration.run!(tx, { backend: 'postgres', env: process.env });

  // Fills `user_id` from core's users and adds its foreign key where they are there.
  if (table === 'user_sessions') await userSessionsForm.run!(tx, { backend: 'postgres', env: process.env });

  return {
    table,
    backupName,
    copiedRows: actualCount,
    renamedIndexes,
    rewiredForeignKeys,
  };
}

function rewriteSqliteCreateIndex(sql: string, newIndexName: string, tableName: string): string {
  const match = /^(\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?)(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[^\s(]+)(\s+ON\s+)(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[^\s(]+)(.*)$/is.exec(
    sql,
  );
  if (!match) {
    throw new Error(`Unable to rewrite SQLite index DDL: ${sql}`);
  }
  return `${match[1]}${quoteIdent(newIndexName)}${match[2]}${quoteIdent(tableName)}${match[3]}`;
}

/** The SQLite form of `checkValuesPg`. */
function checkValuesSqlite(
  sqlite: SqliteTransactionClient['sqlite'],
  validated: ReturnType<typeof validateConvertOptions>,
): void {
  const { spec, table, batchSize, coreColumns, columns } = validated;
  const qTable = quoteIdent(table);
  const meta = sqlite.prepare(`PRAGMA table_info(${qTable})`).all() as Array<{ name: string; pk: number }>;
  const primaryKey = meta.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  const collector = collectMisfits('sqlite', spec, table, coreColumns, columns, primaryKey, new Map());
  const selectFirst = sqlite.prepare(
    `SELECT rowid AS af_rowid, * FROM ${qTable} ORDER BY rowid LIMIT ?`,
  );
  const selectAfter = sqlite.prepare(
    `SELECT rowid AS af_rowid, * FROM ${qTable} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
  );

  let lastRowid: number | bigint | undefined;
  while (true) {
    const batch = (lastRowid === undefined
      ? selectFirst.all(batchSize)
      : selectAfter.all(lastRowid, batchSize)) as Array<Record<string, unknown>>;
    if (batch.length === 0) break;
    for (const row of batch) {
      const position = `rowid=${String(row.af_rowid)}`;
      lastRowid = row.af_rowid as number | bigint;
      delete row.af_rowid;
      const values: CheckedValue[] = [];
      for (const coreCol of coreColumns) {
        const mapper = columns[coreCol]!;
        if (typeof mapper === 'string') {
          let value = row[mapper];
          if (value === undefined) value = null;
          if (value instanceof Date) {
            value = value.getTime();
          } else if (typeof value === 'boolean') {
            value = value ? 1 : 0;
          }
          values.push({ value });
          continue;
        }
        try {
          let value = mapper(row);
          if (isThenable(value)) {
            Promise.resolve(value).catch(() => {});
            throw new AsyncConverterError(coreCol);
          }
          if (value === undefined) value = null;
          if (value instanceof Date) {
            value = value.getTime();
          } else if (typeof value === 'boolean') {
            value = value ? 1 : 0;
          }
          values.push({ value });
        } catch (error) {
          if (error instanceof AsyncConverterError || typeof mapper !== 'function') throw error;
          values.push(converterFailed(error));
        }
      }
      checkRow(collector, row, position, values);
    }
  }
  throwOnMisfits(collector);
}

function convertTableSqlite(
  tx: SqliteTransactionClient,
  options: ConvertTableOptions,
  validated: ReturnType<typeof validateConvertOptions>,
): ConvertTableResult {
  const { spec, table, backupName, batchSize, coreColumns } = validated;
  assertSyncConvertersForSqlite(coreColumns, validated.columns);

  const qTable = quoteIdent(table);
  const qBackup = quoteIdent(backupName);
  const sqlite = tx.sqlite;

  const exists = sqlite
    .prepare<[string], { name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
  if (!exists) {
    throw new Error(`Source table "${table}" does not exist`);
  }

  const backupExists = sqlite
    .prepare<[string], { name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(backupName);
  if (backupExists) {
    throw new Error(`Backup table "${backupName}" already exists`);
  }

  // Check incoming foreign keys from other tables
  const referencingFks = findSqliteReferencingFks(
    sqlite,
    table,
    new Set([table, backupName, CONVERT_META_TABLE]),
  );
  const rewiredForeignKeys = referencingFks.map((fk) => ({
    table: fk.table,
    constraint: `${fk.table}_${fk.from}_fkey`,
  }));

  if (referencingFks.length > 0) {
    if (!options.rewireForeignKeys) {
      const first = referencingFks[0]!;
      throw new Error(
        `Cannot convert table "${table}": foreign key on table "${first.table}" (${first.from} -> ${table}.${first.to}) references it`,
      );
    }
    const fkEnabled = Boolean(sqlite.pragma('foreign_keys', { simple: true }));
    if (fkEnabled) {
      throw new Error(
        `Cannot convert table "${table}" with rewireForeignKeys: true while SQLite PRAGMA foreign_keys is ON; set sqliteForeignKeysOff: true on the Migration`,
      );
    }
  }

  checkValuesSqlite(sqlite, validated);

  const useLegacyAlter = referencingFks.length > 0;
  const referencingTableNames = [...new Set(referencingFks.map((fk) => fk.table))];

  sqlite.exec('SAVEPOINT af_convert_table');
  try {
    if (useLegacyAlter) {
      sqlite.pragma('legacy_alter_table = ON');
    }
    try {
      // Rename old table to backupName (with legacy_alter_table=ON, REFERENCES <table> in other tables stay untouched)
      sqlite.exec(`ALTER TABLE ${qTable} RENAME TO ${qBackup}`);

      // Rename clashing indexes on backupName
      const idxRows = sqlite
        .prepare<[string], { name: string; sql: string }>(
          `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`,
        )
        .all(backupName);

      const clashingNames = new Set(spec.indexNames);
      const renamedIndexes: Array<{ from: string; to: string }> = [];
      for (const idx of idxRows) {
        if (!clashingNames.has(idx.name)) continue;
        const newName = buildRenamedIndexName(backupName, idx.name);
        sqlite.exec(`DROP INDEX ${quoteIdent(idx.name)}`);
        sqlite.exec(rewriteSqliteCreateIndex(idx.sql, newName, backupName));
        renamedIndexes.push({ from: idx.name, to: newName });
      }

      // Rename any remaining clashing indexes on other tables (e.g. <table>_core from an earlier revert)
      for (const idxName of spec.indexNames) {
        const clash = sqlite
          .prepare<[string, string], { name: string; tbl_name: string; sql: string | null }>(
            `SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name = ? AND tbl_name != ?`,
          )
          .get(idxName, backupName);
        if (clash && clash.sql) {
          const newName = buildRenamedIndexName(clash.tbl_name, clash.name);
          sqlite.exec(`DROP INDEX ${quoteIdent(clash.name)}`);
          sqlite.exec(rewriteSqliteCreateIndex(clash.sql, newName, clash.tbl_name));
        }
      }

      // Create core table and its indexes
      for (const stmt of spec.sqlite) {
        sqlite.exec(stmt);
      }

      // Verify all core indexes exist on the new table
      if (spec.indexNames.length > 0) {
        const createdIdxRows = sqlite
          .prepare<[string], { name: string }>(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?`,
          )
          .all(table);
        const createdSet = new Set(createdIdxRows.map((r) => r.name));
        const missing = spec.indexNames.filter((name) => name !== spec.indexAfterCopy?.name && !createdSet.has(name));
        if (missing.length > 0) {
          throw new Error(
            `Missing core indexes on "${table}" after conversion: ${missing.join(', ')}`,
          );
        }
      }

      // Copy rows in batches
      const expectedRow = sqlite.prepare(`SELECT COUNT(*) AS count FROM ${qBackup}`).get() as { count: number };
      const expectedCount = expectedRow.count;

      const quotedCols = coreColumns.map(quoteIdent).join(', ');
      const singlePlaceholders = `(${coreColumns.map(() => '?').join(', ')})`;
      const maxRowsPerInsert = Math.max(1, Math.floor(900 / coreColumns.length));
      const selectFirst = sqlite.prepare(`SELECT rowid AS af_rowid, * FROM ${qBackup} ORDER BY rowid LIMIT ?`);
      const selectAfter = sqlite.prepare(`SELECT rowid AS af_rowid, * FROM ${qBackup} WHERE rowid > ? ORDER BY rowid LIMIT ?`);
      const inserts = new Map<number, { run: (...params: unknown[]) => unknown }>();

      let lastRowid: number | bigint | undefined;
      while (true) {
        const batch = (lastRowid === undefined
          ? selectFirst.all(batchSize)
          : selectAfter.all(lastRowid, batchSize)) as Array<Record<string, unknown>>;
        if (batch.length === 0) break;

        for (let i = 0; i < batch.length; i += maxRowsPerInsert) {
          const chunk = batch.slice(i, i + maxRowsPerInsert);
          const params: unknown[] = [];
          const tuples: string[] = [];
          for (const row of chunk) {
            lastRowid = row.af_rowid as number | bigint;
            delete row.af_rowid;
            const mapped = mapRowSqlite(row, coreColumns, validated.columns);
            params.push(...mapped.map((value, col) => toColumnValue(spec, coreColumns[col]!, value)));
            tuples.push(singlePlaceholders);
          }
          let insert = inserts.get(chunk.length);
          if (!insert) {
            insert = sqlite.prepare(
              `INSERT INTO ${qTable} (${quotedCols}) VALUES ${tuples.join(', ')}`,
            ) as unknown as { run: (...args: unknown[]) => unknown };
            inserts.set(chunk.length, insert);
          }
          insert.run(...params);
        }
      }

      const actualRow = sqlite.prepare(`SELECT COUNT(*) AS count FROM ${qTable}`).get() as { count: number };
      if (actualRow.count !== expectedCount) {
        throw new Error(
          `Row count mismatch converting "${table}": expected ${expectedCount}, got ${actualRow.count}`,
        );
      }

      if (useLegacyAlter) {
        assertSqliteFkCheckPasses(sqlite, [...referencingTableNames, table], `after converting "${table}"`);
      }

      spec.indexAfterCopy?.migration.run!(tx, { backend: 'sqlite', env: process.env });

      if (table === 'user_sessions') userSessionsForm.run!(tx, { backend: 'sqlite', env: process.env });

      sqlite.exec('RELEASE SAVEPOINT af_convert_table');
      return {
        table,
        backupName,
        copiedRows: actualRow.count,
        renamedIndexes,
        rewiredForeignKeys,
      };
    } finally {
      if (useLegacyAlter) {
        sqlite.pragma('legacy_alter_table = OFF');
      }
    }
  } catch (err) {
    sqlite.exec('ROLLBACK TO SAVEPOINT af_convert_table');
    sqlite.exec('RELEASE SAVEPOINT af_convert_table');
    throw err;
  }
}

/**
 * Moves a service's existing table to core's schema inside a migration transaction.
 * Renames the old table to `backupName`, creates core's table, copies rows in batches,
 * and verifies identical row counts.
 *
 * Returns `ConvertTableResult` synchronously on SQLite and `Promise<ConvertTableResult>` on PostgreSQL.
 */
export function convertTable(
  tx: SqliteTransactionClient,
  options: ConvertTableOptions,
): ConvertTableResult;
export function convertTable(
  tx: PgTransactionClient,
  options: ConvertTableOptions,
): Promise<ConvertTableResult>;
export function convertTable(
  tx: TransactionClient,
  options: ConvertTableOptions,
): ConvertTableResult | Promise<ConvertTableResult>;
export function convertTable(
  tx: TransactionClient,
  options: ConvertTableOptions,
): ConvertTableResult | Promise<ConvertTableResult> {
  const validated = validateConvertOptions(options);
  return tx.backend === 'postgres'
    ? convertTablePg(tx, options, validated)
    : convertTableSqlite(tx, options, validated);
}

async function revertTablePg(
  tx: PgTransactionClient,
  table: string,
  spec: CoreTableSpec,
  backupName: string,
  coreBackupName: string,
): Promise<RevertTableResult> {
  const qTable = quoteIdent(table);
  const qBackup = quoteIdent(backupName);
  const qCoreBackup = quoteIdent(coreBackupName);

  const { rows } = await tx.client.query<{
    has_table: boolean;
    has_backup: boolean;
    has_core_backup: boolean;
    has_meta: boolean;
  }>(
    `SELECT
       to_regclass($1) IS NOT NULL AS has_table,
       to_regclass($2) IS NOT NULL AS has_backup,
       to_regclass($3) IS NOT NULL AS has_core_backup,
       to_regclass($4) IS NOT NULL AS has_meta`,
    [qTable, qBackup, qCoreBackup, quoteIdent(CONVERT_META_TABLE)],
  );
  const state = rows[0]!;
  if (!state.has_table) throw new Error(`Table "${table}" does not exist`);
  if (!state.has_backup) throw new Error(`Backup table "${backupName}" does not exist`);
  if (state.has_core_backup) throw new Error(`Core backup table "${coreBackupName}" already exists`);

  let savedFks: PgSavedFk[] = [];
  if (state.has_meta) {
    const { rows: metaRows } = await tx.client.query<{ meta_json: string }>(
      `SELECT meta_json FROM ${quoteIdent(CONVERT_META_TABLE)} WHERE table_name = $1 AND backup_name = $2`,
      [table, backupName],
    );
    if (metaRows[0]?.meta_json) {
      const parsed = JSON.parse(metaRows[0].meta_json) as { fks?: PgSavedFk[] };
      savedFks = parsed.fks ?? [];
    }
  }

  for (const fk of savedFks) {
    await tx.client.query(
      `ALTER TABLE ${quoteIdent(fk.tableName)} DROP CONSTRAINT IF EXISTS ${quoteIdent(fk.constraintName)}`,
    );
  }

  await tx.client.query(`ALTER TABLE ${qTable} RENAME TO ${qCoreBackup}`);

  // Rename clashing indexes on <table>_core so original index names are free for the restored table
  if (spec.indexNames.length > 0) {
    const { rows: coreIdxRows } = await tx.client.query<{
      index_name: string;
      constraint_name: string | null;
    }>(
      `SELECT idx.relname AS index_name, con.conname AS constraint_name
       FROM pg_index i
       JOIN pg_class tbl ON tbl.oid = i.indrelid
       JOIN pg_class idx ON idx.oid = i.indexrelid
       LEFT JOIN pg_constraint con ON con.conindid = i.indexrelid
       WHERE tbl.oid = to_regclass($1)
         AND NOT i.indisprimary
         AND idx.relname = ANY($2)`,
      [qCoreBackup, spec.indexNames],
    );
    for (const idx of coreIdxRows) {
      const newName = buildRenamedIndexName(coreBackupName, idx.index_name);
      if (idx.constraint_name) {
        await tx.client.query(
          `ALTER TABLE ${qCoreBackup} RENAME CONSTRAINT ${quoteIdent(idx.constraint_name)} TO ${quoteIdent(newName)}`,
        );
      } else {
        await tx.client.query(`ALTER INDEX ${quoteIdent(idx.index_name)} RENAME TO ${quoteIdent(newName)}`);
      }
    }
  }

  await tx.client.query(`ALTER TABLE ${qBackup} RENAME TO ${qTable}`);

  // Restore original index names on the restored table
  if (spec.indexNames.length > 0) {
    const renamedMap = new Map<string, string>();
    for (const origName of spec.indexNames) {
      renamedMap.set(buildRenamedIndexName(backupName, origName), origName);
    }
    const { rows: restoredIdxRows } = await tx.client.query<{
      index_name: string;
      constraint_name: string | null;
    }>(
      `SELECT idx.relname AS index_name, con.conname AS constraint_name
       FROM pg_index i
       JOIN pg_class tbl ON tbl.oid = i.indrelid
       JOIN pg_class idx ON idx.oid = i.indexrelid
       LEFT JOIN pg_constraint con ON con.conindid = i.indexrelid
       WHERE tbl.oid = to_regclass($1)
         AND NOT i.indisprimary
         AND idx.relname = ANY($2)`,
      [qTable, Array.from(renamedMap.keys())],
    );
    for (const idx of restoredIdxRows) {
      const origName = renamedMap.get(idx.index_name);
      if (!origName) continue;
      if (idx.constraint_name) {
        await tx.client.query(
          `ALTER TABLE ${qTable} RENAME CONSTRAINT ${quoteIdent(idx.constraint_name)} TO ${quoteIdent(origName)}`,
        );
      } else {
        await tx.client.query(`ALTER INDEX ${quoteIdent(idx.index_name)} RENAME TO ${quoteIdent(origName)}`);
      }
    }
  }

  // Restore original column types and foreign keys pointing back to the restored table
  for (const fk of savedFks) {
    const qRefTable = quoteIdent(fk.tableName);
    for (const colType of fk.columnTypes) {
      const { rows: curRows } = await tx.client.query<{ formatted_type: string }>(
        `SELECT pg_catalog.format_type(a.atttypid, a.atttypmod) AS formatted_type
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         WHERE c.oid = to_regclass($1)
           AND a.attname = $2
           AND NOT a.attisdropped`,
        [qRefTable, colType.column],
      );
      if (curRows[0]?.formatted_type && curRows[0].formatted_type !== colType.type) {
        const qCol = quoteIdent(colType.column);
        await tx.client.query(
          `ALTER TABLE ${qRefTable} ALTER COLUMN ${qCol} TYPE ${colType.type} USING ${qCol}::${colType.type}`,
        );
      }
    }
    const localList = fk.localColumns.map(quoteIdent).join(', ');
    const foreignList = fk.foreignColumns.map(quoteIdent).join(', ');
    const deferClause = formatPgDeferClause(fk.deferrable, fk.deferred);
    await tx.client.query(
      `ALTER TABLE ${qRefTable} ADD CONSTRAINT ${quoteIdent(fk.constraintName)}
       FOREIGN KEY (${localList}) REFERENCES ${qTable} (${foreignList})
       ON UPDATE ${fk.onUpdate} ON DELETE ${fk.onDelete}${deferClause}`,
    );
  }

  if (state.has_meta && savedFks.length > 0) {
    await tx.client.query(
      `DELETE FROM ${quoteIdent(CONVERT_META_TABLE)} WHERE table_name = $1 AND backup_name = $2`,
      [table, backupName],
    );
  }

  return { table, restoredFrom: backupName, coreBackupName };
}

function revertTableSqlite(
  tx: SqliteTransactionClient,
  table: string,
  spec: CoreTableSpec,
  backupName: string,
  coreBackupName: string,
): RevertTableResult {
  const sqlite = tx.sqlite;
  const qTable = quoteIdent(table);
  const qBackup = quoteIdent(backupName);
  const qCoreBackup = quoteIdent(coreBackupName);

  const hasTable = sqlite
    .prepare<[string], { name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
  const hasBackup = sqlite
    .prepare<[string], { name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(backupName);
  const hasCoreBackup = sqlite
    .prepare<[string], { name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(coreBackupName);

  if (!hasTable) throw new Error(`Table "${table}" does not exist`);
  if (!hasBackup) throw new Error(`Backup table "${backupName}" does not exist`);
  if (hasCoreBackup) throw new Error(`Core backup table "${coreBackupName}" already exists`);

  const referencingFks = findSqliteReferencingFks(
    sqlite,
    table,
    new Set([table, backupName, coreBackupName, CONVERT_META_TABLE]),
  );
  const referencingTableNames = [...new Set(referencingFks.map((fk) => fk.table))];
  const useLegacyAlter = referencingTableNames.length > 0;

  if (useLegacyAlter) {
    const fkEnabled = Boolean(sqlite.pragma('foreign_keys', { simple: true }));
    if (fkEnabled) {
      throw new Error(
        `Cannot revert table "${table}" while referencing tables (${referencingTableNames.join(', ')}) exist and SQLite PRAGMA foreign_keys is ON; set sqliteForeignKeysOff: true on the Migration`,
      );
    }
  }

  sqlite.exec('SAVEPOINT af_revert_table');
  try {
    if (useLegacyAlter) {
      sqlite.pragma('legacy_alter_table = ON');
    }
    try {
      sqlite.exec(`ALTER TABLE ${qTable} RENAME TO ${qCoreBackup}`);

      // Rename clashing indexes on <table>_core so original index names are free
      const clashingNames = new Set(spec.indexNames);
      const coreIdxRows = sqlite
        .prepare<[string], { name: string; sql: string }>(
          `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`,
        )
        .all(coreBackupName);
      for (const idx of coreIdxRows) {
        if (!clashingNames.has(idx.name)) continue;
        const newName = buildRenamedIndexName(coreBackupName, idx.name);
        sqlite.exec(`DROP INDEX ${quoteIdent(idx.name)}`);
        sqlite.exec(rewriteSqliteCreateIndex(idx.sql, newName, coreBackupName));
      }

      sqlite.exec(`ALTER TABLE ${qBackup} RENAME TO ${qTable}`);

      // Restore original index names on the restored table
      const renamedMap = new Map<string, string>();
      for (const origName of spec.indexNames) {
        renamedMap.set(buildRenamedIndexName(backupName, origName), origName);
      }
      const restoredIdxRows = sqlite
        .prepare<[string], { name: string; sql: string }>(
          `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`,
        )
        .all(table);
      for (const idx of restoredIdxRows) {
        const origName = renamedMap.get(idx.name);
        if (!origName) continue;
        sqlite.exec(`DROP INDEX ${quoteIdent(idx.name)}`);
        sqlite.exec(rewriteSqliteCreateIndex(idx.sql, origName, table));
      }

      if (useLegacyAlter) {
        assertSqliteFkCheckPasses(sqlite, [...referencingTableNames, table], `after reverting "${table}"`);
      }

      sqlite.exec('RELEASE SAVEPOINT af_revert_table');
      return { table, restoredFrom: backupName, coreBackupName };
    } finally {
      if (useLegacyAlter) {
        sqlite.pragma('legacy_alter_table = OFF');
      }
    }
  } catch (err) {
    sqlite.exec('ROLLBACK TO SAVEPOINT af_revert_table');
    sqlite.exec('RELEASE SAVEPOINT af_revert_table');
    throw err;
  }
}

/**
 * Reverts a `convertTable` migration by moving the current core table to
 * `<table>_core` and restoring `<table>_before_core` back to `<table>`.
 *
 * Returns `RevertTableResult` synchronously on SQLite and `Promise<RevertTableResult>` on PostgreSQL.
 */
export function revertTable(
  tx: SqliteTransactionClient,
  table: CoreTableName | (string & {}),
  options?: RevertTableOptions,
): RevertTableResult;
export function revertTable(
  tx: PgTransactionClient,
  table: CoreTableName | (string & {}),
  options?: RevertTableOptions,
): Promise<RevertTableResult>;
export function revertTable(
  tx: TransactionClient,
  table: CoreTableName | (string & {}),
  options?: RevertTableOptions,
): RevertTableResult | Promise<RevertTableResult>;
export function revertTable(
  tx: TransactionClient,
  table: CoreTableName | (string & {}),
  options: RevertTableOptions = {},
): RevertTableResult | Promise<RevertTableResult> {
  const spec = getCoreTableSpec(table);
  const backupName = options.backupName ?? `${table}_before_core`;
  const coreBackupName = options.coreBackupName ?? `${table}_core`;

  return tx.backend === 'postgres'
    ? revertTablePg(tx, table, spec, backupName, coreBackupName)
    : revertTableSqlite(tx, table, spec, backupName, coreBackupName);
}
