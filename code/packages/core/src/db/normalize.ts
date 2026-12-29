/**
 * Migrations that bring core's tables to the database rules
 * (`docs/adoption/database.md`). One per table, so every per-part migration list
 * can carry the ones it needs. Each accepts an absent table and a table that
 * already has the current form. None drops a value: `check` counts the values
 * that do not fit before the runner changes anything.
 */
import type { SqliteDbClient } from './client.js';
import type { Migration } from './migrate.js';
import { checkPgTableShape, checkSqliteTableShape, type CoreTableName } from './tableShape.js';
import type { PgTransactionClient, TransactionClient } from './transaction.js';

export interface MigrationMisfit {
  table: string;
  column: string;
  /** Number of values that do not fit. */
  count: number;
  /** What the values have to fit. */
  expected: string;
  /** Column of the source table, when it has another name. */
  source?: string;
  /** The first ten rows with such a value. Never the value itself: it can be a secret. */
  rows?: MigrationMisfitRow[];
}

export interface MigrationMisfitRow {
  /** Primary key of the row, or its position when there is none that can be shown. */
  key: string;
  /** Type of the value. */
  type: string;
  length?: number;
}

function describeMisfit(m: MigrationMisfit): string {
  const column = m.source ? `${m.table}.${m.column} (from "${m.source}")` : `${m.table}.${m.column}`;
  const shown = m.rows && m.rows.length < m.count ? ` (first ${m.rows.length} rows)` : '';
  const rows = (m.rows ?? []).map(
    (r) => `\n    ${r.key}: ${r.length === undefined ? r.type : `${r.type} of length ${r.length}`}`,
  );
  return `- ${column}: ${m.count} value${m.count === 1 ? ' does' : 's do'} not fit ${m.expected}${shown}${rows.join('')}`;
}

export class MigrationValueError extends Error {
  readonly misfits: MigrationMisfit[];

  constructor(misfits: MigrationMisfit[]) {
    super(
      `Migration stopped, nothing was changed:\n${misfits.map(describeMisfit).join('\n')}`,
    );
    this.name = 'MigrationValueError';
    this.misfits = misfits;
  }
}

/** Canonical lower-case form only: a cast would rewrite any other form and break text references. */
const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const MAX_EPOCH_MS = 253_402_300_799_999;
const SQLITE_NOW_MS = `(CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))`;

/** `flag` is a yes/no column: `integer` 0 or 1 on SQLite, `boolean` already on PostgreSQL. */
type Kind = 'uuid' | 'jsonb' | 'epoch_ms' | 'flag';

// --- PostgreSQL -------------------------------------------------------------

type PgTx = PgTransactionClient;

async function pgRows<R>(tx: PgTx, sql: string, values: unknown[] = []): Promise<R[]> {
  return (await tx.client.query(sql, values)).rows as R[];
}

/** Read from the catalog: `information_schema` is too slow to ask this often under the migration lock. */
async function pgColumns(tx: PgTx, table: string): Promise<Map<string, { type: string; nullable: boolean }>> {
  const rows = await pgRows<{ column_name: string; data_type: string; is_nullable: boolean }>(
    tx,
    `SELECT attname AS column_name, format_type(atttypid, NULL) AS data_type, NOT attnotnull AS is_nullable
     FROM pg_attribute
     WHERE attrelid = to_regclass(quote_ident(current_schema()) || '.' || quote_ident($1))
       AND attnum > 0 AND NOT attisdropped`,
    [table],
  );
  return new Map(rows.map((r) => [r.column_name, { type: r.data_type, nullable: r.is_nullable }]));
}

async function pgCount(tx: PgTx, table: string, where: string): Promise<number> {
  const [row] = await pgRows<{ n: string }>(tx, `SELECT count(*) AS n FROM ${table} WHERE ${where}`);
  return Number(row?.n ?? 0);
}

async function pgCheck(tx: PgTx, table: string, wanted: Record<string, Kind>): Promise<MigrationMisfit[]> {
  const columns = await pgColumns(tx, table);
  const misfits: MigrationMisfit[] = [];
  for (const [column, kind] of Object.entries(wanted)) {
    const type = columns.get(column)?.type;
    if (type === undefined) continue;
    let where: string | undefined;
    if (kind === 'uuid' && type === 'text') where = `"${column}" !~ '${UUID_PATTERN}'`;
    if (kind === 'epoch_ms' && type === 'bigint') where = `"${column}" NOT BETWEEN 0 AND ${MAX_EPOCH_MS}`;
    if (kind === 'jsonb' && type === 'text') {
      await tx.client.query(`CREATE OR REPLACE FUNCTION pg_temp.af_is_json(v text) RETURNS boolean LANGUAGE plpgsql AS
        $$ BEGIN PERFORM v::jsonb; RETURN true; EXCEPTION WHEN data_exception OR program_limit_exceeded THEN RETURN false; END $$`);
      where = `"${column}" IS NOT NULL AND NOT pg_temp.af_is_json("${column}")`;
    }
    if (!where) continue;
    const count = await pgCount(tx, table, where);
    if (count > 0) misfits.push({ table, column, count, expected: kind === 'epoch_ms' ? 'timestamptz' : kind });
  }
  return misfits;
}

/** A foreign key from another table would block the type change of the referenced `id`. */
async function pgCheckReferences(tx: PgTx, table: string): Promise<MigrationMisfit[]> {
  if ((await pgColumns(tx, table)).get('id')?.type !== 'text') return [];
  const rows = await pgRows<{ source: string; name: string }>(
    tx,
    `SELECT conrelid::regclass::text AS source, conname AS name FROM pg_constraint
     WHERE contype = 'f' AND confrelid = to_regclass($1)`,
    [table],
  );
  return rows.map((r) => ({
    table,
    column: 'id',
    count: 1,
    expected: `uuid while foreign key "${r.name}" of "${r.source}" references it as text (drop it first)`,
  }));
}

/** Adds a NOT NULL column, filled from `backfill` for the rows already there. */
async function pgAddColumn(tx: PgTx, table: string, column: string, type: 'text' | 'timestamptz', backfill?: string): Promise<void> {
  const columns = await pgColumns(tx, table);
  if (columns.size === 0 || columns.has(column)) return;
  const fallback = type === 'text' ? `'default'` : 'now()';
  await tx.client.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${type} NOT NULL DEFAULT ${fallback}`);
  if (backfill) await tx.client.query(`UPDATE ${table} SET ${column} = COALESCE(${backfill}, ${fallback})`);
}

async function pgToUuidId(tx: PgTx, table: string): Promise<void> {
  if ((await pgColumns(tx, table)).get('id')?.type === 'text') {
    await tx.client.query(`ALTER TABLE ${table} ALTER COLUMN id TYPE uuid USING id::uuid`);
  }
  if ((await pgColumns(tx, table)).has('id')) {
    await tx.client.query(`ALTER TABLE ${table} ALTER COLUMN id SET DEFAULT gen_random_uuid()`);
  }
}

async function pgToJsonb(tx: PgTx, table: string, column: string, fallback?: string): Promise<void> {
  if ((await pgColumns(tx, table)).get(column)?.type !== 'text') return;
  await tx.client.query(`ALTER TABLE ${table} ALTER COLUMN ${column} DROP DEFAULT`);
  await tx.client.query(`ALTER TABLE ${table} ALTER COLUMN ${column} TYPE jsonb USING ${column}::jsonb`);
  if (fallback) await tx.client.query(`ALTER TABLE ${table} ALTER COLUMN ${column} SET DEFAULT '${fallback}'::jsonb`);
}

/** Renames an index of `table`; one of the same name on another table (a backup) stays. */
async function pgRenameIndex(tx: PgTx, table: string, from: string, to: string): Promise<void> {
  const [row] = await pgRows<{ own: boolean; next: string | null }>(
    tx,
    `SELECT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass($1) AND indrelid = to_regclass($3)) AS own,
            to_regclass($2)::text AS next`,
    [from, to, table],
  );
  if (!row?.own) return;
  await tx.client.query(row.next ? `DROP INDEX ${from}` : `ALTER INDEX ${from} RENAME TO ${to}`);
}

async function pgHasCoreUsers(tx: PgTx): Promise<boolean> {
  return (await pgColumns(tx, 'users')).get('id')?.type === 'uuid';
}

/** Adds the foreign key on `user_id` when core's `users` is there and every present value names a row. */
async function pgAddUserKey(tx: PgTx, table: string): Promise<void> {
  if (!(await pgHasCoreUsers(tx))) return;
  const [existing] = await pgRows(
    tx,
    `SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
     WHERE c.contype = 'f' AND c.conrelid = to_regclass($1) AND a.attname = 'user_id'`,
    [table],
  );
  if (existing) return;
  const orphans = await pgCount(tx, table, `user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = ${table}.user_id)`);
  if (orphans > 0) return;
  await tx.client.query(
    `ALTER TABLE ${table} ADD CONSTRAINT ${table}_user_id_fkey FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE`,
  );
}

// --- SQLite -----------------------------------------------------------------

type Sqlite = SqliteDbClient['sqlite'];

function sqliteColumns(sqlite: Sqlite, table: string): Set<string> {
  return new Set((sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((r) => r.name));
}

function sqliteCount(sqlite: Sqlite, table: string, where: string): number {
  return (sqlite.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
}

/** SQLite keeps ids and times as before; JSON text has to be readable and a flag has to be 0 or 1. */
function sqliteCheck(sqlite: Sqlite, table: string, wanted: Record<string, Kind>): MigrationMisfit[] {
  const columns = sqliteColumns(sqlite, table);
  const misfits: MigrationMisfit[] = [];
  for (const [column, kind] of Object.entries(wanted)) {
    if ((kind !== 'jsonb' && kind !== 'flag') || !columns.has(column)) continue;
    const wrong = kind === 'jsonb' ? `NOT json_valid("${column}")` : `"${column}" NOT IN (0, 1)`;
    const count = sqliteCount(sqlite, table, `"${column}" IS NOT NULL AND ${wrong}`);
    if (count > 0) misfits.push({ table, column, count, expected: kind === 'flag' ? '0 or 1' : kind });
  }
  return misfits;
}

/**
 * Rebuilds `table` from its own `CREATE TABLE` text after `edit`, keeping rows,
 * rowids, indexes, triggers and the AUTOINCREMENT high-water mark.
 */
export function sqliteRewriteTable(sqlite: Sqlite, table: string, edit: (sql: string) => string): void {
  const master = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as
    | { sql: string }
    | undefined;
  if (!master) return;
  const edited = edit(master.sql);
  if (edited === master.sql) return;
  const objects = sqlite
    .prepare("SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND tbl_name = ? AND sql IS NOT NULL")
    .all(table) as Array<{ sql: string }>;
  const hasSequence = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").get();
  const sequence = hasSequence
    ? (sqlite.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(table) as { seq: number } | undefined)
    : undefined;
  const columns = [...sqliteColumns(sqlite, table)].map((c) => `"${c}"`).join(', ');
  const temp = `${table}_af_rewrite`;

  sqlite.pragma('legacy_alter_table = ON');
  try {
    sqlite.exec(edited.replace(/^CREATE TABLE\s+(?:"[^"]+"|[^\s(]+)/i, `CREATE TABLE "${temp}"`));
    sqlite.exec(`INSERT INTO "${temp}" (rowid, ${columns}) SELECT rowid, ${columns} FROM "${table}"`);
    sqlite.exec(`DROP TABLE "${table}"`);
    sqlite.exec(`ALTER TABLE "${temp}" RENAME TO "${table}"`);
    for (const object of objects) sqlite.exec(object.sql);
    if (sequence) sqlite.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(sequence.seq, table);
  } finally {
    sqlite.pragma('legacy_alter_table = OFF');
  }
}

/** Adds a NOT NULL time column with "now" as default, filled from `backfill` for the rows already there. */
function sqliteAddTime(sqlite: Sqlite, table: string, column: string, backfill?: string): void {
  const columns = sqliteColumns(sqlite, table);
  if (columns.size === 0 || columns.has(column)) return;
  const added = `${column} integer NOT NULL DEFAULT 0`;
  sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${added}`);
  sqlite.exec(`UPDATE ${table} SET ${column} = COALESCE(${backfill ?? 'NULL'}, ${SQLITE_NOW_MS})`);
  sqliteRewriteTable(sqlite, table, (sql) => sql.replace(added, `${column} integer NOT NULL DEFAULT ${SQLITE_NOW_MS}`));
}

function sqliteAddTenant(sqlite: Sqlite, table: string): void {
  const columns = sqliteColumns(sqlite, table);
  if (columns.size === 0) return;
  if (!columns.has('tenant_id')) {
    sqlite.exec(`ALTER TABLE ${table} ADD COLUMN tenant_id text NOT NULL DEFAULT 'default'`);
    return;
  }
  sqliteRewriteTable(sqlite, table, (sql) =>
    sql.replace(/\btenant_id text NOT NULL(?! DEFAULT)/i, `tenant_id text NOT NULL DEFAULT 'default'`),
  );
}

/** Adds the `CHECK` of a yes/no column. */
function sqliteCheckFlag(sqlite: Sqlite, table: string, column: string): void {
  sqliteRewriteTable(sqlite, table, (sql) =>
    sql.replace(new RegExp(`\\b${column} integer NOT NULL DEFAULT [01](?! CHECK)`, 'i'), `$& CHECK (${column} IN (0, 1))`),
  );
}

function sqliteRenameIndex(sqlite: Sqlite, table: string, from: string, to: string): void {
  const find = sqlite.prepare("SELECT sql, tbl_name FROM sqlite_master WHERE type = 'index' AND name = ?");
  const old = find.get(from) as { sql: string; tbl_name: string } | undefined;
  if (old?.tbl_name !== table) return;
  const exists = find.get(to);
  sqlite.exec(`DROP INDEX ${from}`);
  if (!exists) sqlite.exec(old.sql.replace(from, to));
}

function sqliteUserColumn(sql: string): string {
  return sql.replace(/(["`]?)\buser_id\1\s+text\b[^,)]*(?:\([^)]*\)[^,)]*)?/i, 'user_id text REFERENCES users (id) ON DELETE CASCADE');
}

function sqliteHasUserKey(sqlite: Sqlite, table: string): boolean {
  return (sqlite.prepare(`PRAGMA foreign_key_list("${table}")`).all() as Array<{ from: string }>).some((k) => k.from === 'user_id');
}

// --- Migrations -------------------------------------------------------------

interface TableStep {
  id: string;
  table: string;
  wanted?: Record<string, Kind>;
  extraCheck?: {
    pg?: (tx: PgTx) => Promise<MigrationMisfit[]>;
    sqlite?: (sqlite: Sqlite) => MigrationMisfit[];
  };
  pg: (tx: PgTx) => Promise<void>;
  sqlite: (sqlite: Sqlite) => void;
  sqliteForeignKeysOff?: boolean;
  /** A table with a shape of its own is not checked: the runner reports the shape instead. */
  shape?: CoreTableName;
}

function tableMigration(step: TableStep): Migration {
  const { table, wanted = {} } = step;
  const check = (tx: TransactionClient): MigrationMisfit[] | Promise<MigrationMisfit[]> => {
    if (tx.backend === 'sqlite') {
      if (step.shape && !checkSqliteTableShape(tx.sqlite, step.shape, true).matches) return [];
      return [...sqliteCheck(tx.sqlite, table, wanted), ...(step.extraCheck?.sqlite?.(tx.sqlite) ?? [])];
    }
    return (async () => {
      if (step.shape && !(await checkPgTableShape(tx.client, step.shape, true)).matches) return [];
      return [...(await pgCheck(tx, table, wanted)), ...((await step.extraCheck?.pg?.(tx)) ?? [])];
    })();
  };
  const apply = (misfits: MigrationMisfit[]): void => {
    if (misfits.length > 0) throw new MigrationValueError(misfits);
  };
  return {
    id: step.id,
    pg: [],
    sqlite: [],
    ...(step.sqliteForeignKeysOff ? { sqliteForeignKeysOff: true } : {}),
    check,
    ...(step.shape ? { targetTable: step.shape } : {}),
    run(tx) {
      if (tx.backend === 'sqlite') {
        apply(check(tx) as MigrationMisfit[]);
        if (sqliteColumns(tx.sqlite, table).size > 0) step.sqlite(tx.sqlite);
        return undefined;
      }
      return (async () => {
        if ((await pgColumns(tx, table)).size === 0) return;
        await tx.client.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
        apply(await check(tx));
        await step.pg(tx);
      })();
    },
  };
}

export const appConfigForm = tableMigration({
  id: '0011_app_config_form',
  table: 'app_config',
  wanted: { is_secret: 'flag' },
  pg: (tx) => pgAddColumn(tx, 'app_config', 'created_at', 'timestamptz', 'updated_at'),
  sqlite(sqlite) {
    sqliteCheckFlag(sqlite, 'app_config', 'is_secret');
    sqliteAddTime(sqlite, 'app_config', 'created_at', 'updated_at');
  },
  sqliteForeignKeysOff: true,
});

export const localUsersForm = tableMigration({
  id: '0012_local_users_form',
  table: 'local_users',
  wanted: { id: 'uuid', is_active: 'flag' },
  extraCheck: { pg: (tx) => pgCheckReferences(tx, 'local_users') },
  async pg(tx) {
    await pgToUuidId(tx, 'local_users');
    await pgRenameIndex(tx, 'local_users', 'local_users_tenant_idx', 'local_users_tenant_id_idx');
    await pgRenameIndex(tx, 'local_users', 'local_users_tenant_username_key', 'local_users_tenant_id_username_key');
  },
  sqliteForeignKeysOff: true,
  sqlite(sqlite) {
    sqliteCheckFlag(sqlite, 'local_users', 'is_active');
    sqliteRenameIndex(sqlite, 'local_users', 'local_users_tenant_idx', 'local_users_tenant_id_idx');
    sqliteRenameIndex(sqlite, 'local_users', 'local_users_tenant_username_key', 'local_users_tenant_id_username_key');
  },
});

export const usersForm = tableMigration({
  id: '0013_users_form',
  table: 'users',
  shape: 'users',
  wanted: { groups: 'jsonb', preferences: 'jsonb', is_active: 'flag' },
  async pg(tx) {
    await pgToJsonb(tx, 'users', 'groups', '[]');
    await pgToJsonb(tx, 'users', 'preferences', '{}');
    await pgRenameIndex(tx, 'users', 'users_tenant_email_key', 'users_tenant_id_email_key');
  },
  sqliteForeignKeysOff: true,
  sqlite(sqlite) {
    sqliteCheckFlag(sqlite, 'users', 'is_active');
    sqliteRenameIndex(sqlite, 'users', 'users_tenant_email_key', 'users_tenant_id_email_key');
  },
});

/**
 * Of the rows that share an identity, one keeps it: an enabled one first, then
 * the latest sign-in, then the oldest row. The others keep every value and
 * reference; their `issuer` gets `#duplicate-user:<id>` appended, which no real
 * issuer can contain (an issuer URL has no fragment).
 */
const SET_ASIDE_DUPLICATE_IDENTITIES = `
  UPDATE users SET issuer = issuer || '#duplicate-user:' || CAST(id AS text)
  WHERE id IN (
    SELECT id FROM (
      SELECT id, row_number() OVER (
        PARTITION BY issuer, oidc_subject
        ORDER BY is_active DESC, last_login_at DESC NULLS LAST, created_at, id
      ) AS position
      FROM users WHERE issuer IS NOT NULL AND oidc_subject IS NOT NULL
    ) AS ranked
    WHERE position > 1
  )`;

const IDENTITY_KEY = 'CREATE UNIQUE INDEX IF NOT EXISTS users_issuer_oidc_subject_key ON users (issuer, oidc_subject)';

/** One `users` row for each `(issuer, oidc_subject)`. */
export const usersIdentityKey: Migration = {
  id: '0024_users_identity_key',
  targetTable: 'users',
  pg: [],
  sqlite: [],
  run(tx) {
    if (tx.backend === 'sqlite') {
      if (!sqliteColumns(tx.sqlite, 'users').has('oidc_subject')) return undefined;
      tx.sqlite.exec(SET_ASIDE_DUPLICATE_IDENTITIES);
      tx.sqlite.exec(IDENTITY_KEY);
      return undefined;
    }
    return (async () => {
      if (!(await pgColumns(tx, 'users')).has('oidc_subject')) return;
      // No sign-in may add a duplicate between the update and the index.
      await tx.client.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');
      await tx.client.query(SET_ASIDE_DUPLICATE_IDENTITIES);
      await tx.client.query(IDENTITY_KEY);
    })();
  },
};

/**
 * A `user_id` that the change would lose: it is not in `subject` and names no user.
 * Without `subject` every value is copied there first, so nothing can be lost.
 */
const LOST_SESSION_USER = 'user_id IS NOT NULL AND user_id::text <> subject';

export const userSessionsForm = tableMigration({
  id: '0014_user_sessions_form',
  table: 'user_sessions',
  wanted: { data: 'jsonb' },
  extraCheck: {
    async pg(tx) {
      const columns = await pgColumns(tx, 'user_sessions');
      if (!columns.has('subject')) return [];
      const known = (await pgHasCoreUsers(tx))
        ? `AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id::text = user_sessions.user_id::text)`
        : '';
      const count = await pgCount(tx, 'user_sessions', `${LOST_SESSION_USER} ${known}`);
      return count > 0 ? [{ table: 'user_sessions', column: 'user_id', count, expected: 'users.id' }] : [];
    },
  },
  async pg(tx) {
    const columns = await pgColumns(tx, 'user_sessions');
    if (!columns.has('subject')) {
      await tx.client.query('ALTER TABLE user_sessions ADD COLUMN subject text');
      await tx.client.query('UPDATE user_sessions SET subject = user_id::text');
      await tx.client.query('ALTER TABLE user_sessions ALTER COLUMN subject SET NOT NULL');
    }
    await tx.client.query('ALTER TABLE user_sessions ALTER COLUMN user_id DROP NOT NULL');
    if (columns.get('user_id')?.type !== 'uuid') {
      await tx.client.query(`ALTER TABLE user_sessions ALTER COLUMN user_id TYPE uuid
        USING CASE WHEN user_id ~ '${UUID_PATTERN}' THEN user_id::uuid END`);
    }
    if (await pgHasCoreUsers(tx)) {
      await tx.client.query(`UPDATE user_sessions SET user_id = NULL
        WHERE user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = user_sessions.user_id)`);
      await tx.client.query(`UPDATE user_sessions SET user_id = u.id FROM users u
        WHERE user_sessions.user_id IS NULL AND u.id::text = user_sessions.subject`);
    } else {
      await tx.client.query('UPDATE user_sessions SET user_id = NULL');
    }
    await pgAddUserKey(tx, 'user_sessions');
    await pgToJsonb(tx, 'user_sessions', 'data');
    await pgAddColumn(tx, 'user_sessions', 'updated_at', 'timestamptz', 'created_at');
    await tx.client.query('CREATE INDEX IF NOT EXISTS user_sessions_subject_tenant_id_idx ON user_sessions (subject, tenant_id)');
  },
  sqlite(sqlite) {
    if (!sqliteColumns(sqlite, 'user_sessions').has('subject')) {
      sqlite.exec(`ALTER TABLE user_sessions ADD COLUMN subject text NOT NULL DEFAULT ''`);
      sqlite.exec('UPDATE user_sessions SET subject = user_id');
      sqliteRewriteTable(sqlite, 'user_sessions', (sql) => sql.replace(`subject text NOT NULL DEFAULT ''`, 'subject text NOT NULL'));
    }
    const users = sqliteColumns(sqlite, 'users').has('id');
    sqliteRewriteTable(sqlite, 'user_sessions', (sql) =>
      users
        ? sqliteHasUserKey(sqlite, 'user_sessions') ? sql : sqliteUserColumn(sql)
        : sql.replace(/\buser_id text NOT NULL/i, 'user_id text'),
    );
    sqlite.exec(
      users
        ? `UPDATE user_sessions SET user_id = (SELECT u.id FROM users u WHERE u.id = user_sessions.subject)`
        : 'UPDATE user_sessions SET user_id = NULL',
    );
    sqliteAddTime(sqlite, 'user_sessions', 'updated_at', 'created_at');
    sqlite.exec('CREATE INDEX IF NOT EXISTS user_sessions_subject_tenant_id_idx ON user_sessions (subject, tenant_id)');
  },
  sqliteForeignKeysOff: true,
});

export const apiKeysForm = tableMigration({
  id: '0015_api_keys_form',
  table: 'api_keys',
  shape: 'api_keys',
  wanted: { id: 'uuid', user_id: 'uuid', scopes: 'jsonb' },
  extraCheck: { pg: (tx) => pgCheckReferences(tx, 'api_keys') },
  async pg(tx) {
    await pgToUuidId(tx, 'api_keys');
    if ((await pgColumns(tx, 'api_keys')).get('user_id')?.type === 'text') {
      await tx.client.query('ALTER TABLE api_keys ALTER COLUMN user_id TYPE uuid USING user_id::uuid');
    }
    await pgAddUserKey(tx, 'api_keys');
    await pgToJsonb(tx, 'api_keys', 'scopes', '[]');
    await pgAddColumn(tx, 'api_keys', 'updated_at', 'timestamptz', 'COALESCE(revoked_at, last_used_at, created_at)');
    await pgRenameIndex(tx, 'api_keys', 'api_keys_prefix_idx', 'api_keys_key_prefix_idx');
  },
  sqlite(sqlite) {
    const orphans = () => sqliteCount(sqlite, 'api_keys', 'user_id IS NOT NULL AND user_id NOT IN (SELECT id FROM users)');
    if (sqliteColumns(sqlite, 'users').has('id') && !sqliteHasUserKey(sqlite, 'api_keys') && orphans() === 0) {
      sqliteRewriteTable(sqlite, 'api_keys', sqliteUserColumn);
    }
    sqliteAddTime(sqlite, 'api_keys', 'updated_at', 'COALESCE(revoked_at, last_used_at, created_at)');
    sqliteRenameIndex(sqlite, 'api_keys', 'api_keys_prefix_idx', 'api_keys_key_prefix_idx');
  },
  sqliteForeignKeysOff: true,
});

/** Both columns exist only when `detail_json` was added beside a current-form table. */
const DETAIL_CONFLICT = 'detail_json IS NOT NULL AND detail_data IS NOT NULL';

export const auditLogsForm = tableMigration({
  id: '0016_audit_logs_form',
  table: 'audit_logs',
  shape: 'audit_logs',
  wanted: { detail_json: 'jsonb' },
  extraCheck: {
    async pg(tx) {
      const columns = await pgColumns(tx, 'audit_logs');
      if (!columns.has('detail_json') || !columns.has('detail_data')) return [];
      const count = await pgCount(tx, 'audit_logs', DETAIL_CONFLICT);
      return count > 0 ? [{ table: 'audit_logs', column: 'detail_json', count, expected: 'beside detail_data' }] : [];
    },
    sqlite(sqlite) {
      const columns = sqliteColumns(sqlite, 'audit_logs');
      if (!columns.has('detail_json') || !columns.has('detail_data')) return [];
      const count = sqliteCount(sqlite, 'audit_logs', DETAIL_CONFLICT);
      return count > 0 ? [{ table: 'audit_logs', column: 'detail_json', count, expected: 'beside detail_data' }] : [];
    },
  },
  async pg(tx) {
    const columns = await pgColumns(tx, 'audit_logs');
    if (columns.has('detail_json') && columns.has('detail_data')) {
      await tx.client.query('UPDATE audit_logs SET detail_data = detail_json::jsonb WHERE detail_json IS NOT NULL');
      await tx.client.query('ALTER TABLE audit_logs DROP COLUMN detail_json');
    } else if (columns.has('detail_json')) {
      await tx.client.query('ALTER TABLE audit_logs RENAME COLUMN detail_json TO detail_data');
      await pgToJsonb(tx, 'audit_logs', 'detail_data');
    }
    await pgRenameIndex(tx, 'audit_logs', 'audit_logs_tenant_created_id_idx', 'audit_logs_tenant_id_created_at_id_idx');
  },
  sqlite(sqlite) {
    const columns = sqliteColumns(sqlite, 'audit_logs');
    if (columns.has('detail_json') && columns.has('detail_data')) {
      sqlite.exec('UPDATE audit_logs SET detail_data = detail_json WHERE detail_json IS NOT NULL');
      sqlite.exec('ALTER TABLE audit_logs DROP COLUMN detail_json');
    } else if (columns.has('detail_json')) {
      sqlite.exec('ALTER TABLE audit_logs RENAME COLUMN detail_json TO detail_data');
    }
    sqliteRenameIndex(sqlite, 'audit_logs', 'audit_logs_tenant_created_id_idx', 'audit_logs_tenant_id_created_at_id_idx');
  },
});

export const idempotencyForm = tableMigration({
  id: '0017_idempotency_form',
  table: 'af_idempotency',
  async pg(tx) {
    await pgAddColumn(tx, 'af_idempotency', 'tenant_id', 'text');
    await pgAddColumn(tx, 'af_idempotency', 'created_at', 'timestamptz');
    await pgAddColumn(tx, 'af_idempotency', 'updated_at', 'timestamptz');
  },
  sqlite(sqlite) {
    sqliteAddTenant(sqlite, 'af_idempotency');
    sqliteAddTime(sqlite, 'af_idempotency', 'created_at');
    sqliteAddTime(sqlite, 'af_idempotency', 'updated_at');
  },
  sqliteForeignKeysOff: true,
});

export const eventsForm = tableMigration({
  id: '0018_events_form',
  table: 'af_events',
  async pg(tx) {
    await tx.client.query(`ALTER TABLE af_events ALTER COLUMN tenant_id SET DEFAULT 'default'`);
    // `bigserial` becomes an identity column; the next id stays the same, so no cursor is reused.
    const [id] = await pgRows<{ is_identity: string; sequence: string | null }>(
      tx,
      `SELECT is_identity, pg_get_serial_sequence('af_events', 'id') AS sequence FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'af_events' AND column_name = 'id'`,
    );
    if (id?.is_identity === 'NO' && id.sequence) {
      const [last] = await pgRows<{ last_value: string; is_called: boolean }>(tx, `SELECT last_value, is_called FROM ${id.sequence}`);
      await tx.client.query('ALTER TABLE af_events ALTER COLUMN id DROP DEFAULT');
      await tx.client.query(`DROP SEQUENCE ${id.sequence}`);
      await tx.client.query('ALTER TABLE af_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY');
      await tx.client.query(`SELECT setval(pg_get_serial_sequence('af_events', 'id'), $1, $2)`, [last!.last_value, last!.is_called]);
    }
    await pgRenameIndex(tx, 'af_events', 'af_events_tenant_name_id_idx', 'af_events_tenant_id_name_id_idx');
  },
  sqlite(sqlite) {
    sqliteAddTenant(sqlite, 'af_events');
    sqliteRenameIndex(sqlite, 'af_events', 'af_events_tenant_name_id_idx', 'af_events_tenant_id_name_id_idx');
  },
  sqliteForeignKeysOff: true,
});

export const eventMarksForm = tableMigration({
  id: '0019_event_marks_form',
  table: 'af_event_marks',
  async pg(tx) {
    await tx.client.query(`ALTER TABLE af_event_marks ALTER COLUMN tenant_id SET DEFAULT 'default'`);
    await pgAddColumn(tx, 'af_event_marks', 'created_at', 'timestamptz');
    await pgAddColumn(tx, 'af_event_marks', 'updated_at', 'timestamptz');
  },
  sqlite(sqlite) {
    sqliteAddTenant(sqlite, 'af_event_marks');
    sqliteAddTime(sqlite, 'af_event_marks', 'created_at');
    sqliteAddTime(sqlite, 'af_event_marks', 'updated_at');
  },
  sqliteForeignKeysOff: true,
});

export const eventCursorsForm = tableMigration({
  id: '0020_event_cursors_form',
  table: 'af_event_cursors',
  pg: (tx) => pgAddColumn(tx, 'af_event_cursors', 'created_at', 'timestamptz', 'updated_at'),
  sqlite: (sqlite) => sqliteAddTime(sqlite, 'af_event_cursors', 'created_at', 'updated_at'),
  sqliteForeignKeysOff: true,
});

export const eventWebhooksForm = tableMigration({
  id: '0021_event_webhooks_form',
  table: 'af_event_webhooks',
  async pg(tx) {
    await tx.client.query('ALTER TABLE af_event_webhooks ALTER COLUMN created_at SET DEFAULT now()');
    await pgAddColumn(tx, 'af_event_webhooks', 'updated_at', 'timestamptz', 'created_at');
  },
  sqlite: (sqlite) => sqliteAddTime(sqlite, 'af_event_webhooks', 'updated_at', 'created_at'),
  sqliteForeignKeysOff: true,
});

const DELIVERY_TIMES: Record<string, Kind> = { claimed_until: 'epoch_ms', delivered_at: 'epoch_ms', created_at: 'epoch_ms' };
const DELIVERY_TENANT = `UPDATE af_event_webhook_deliveries SET tenant_id = COALESCE(
  (SELECT w.tenant_id FROM af_event_webhooks w WHERE w.id = af_event_webhook_deliveries.subscription_id), 'default')`;

export const eventWebhookDeliveriesForm = tableMigration({
  id: '0022_event_webhook_deliveries_form',
  table: 'af_event_webhook_deliveries',
  wanted: DELIVERY_TIMES,
  async pg(tx) {
    const table = 'af_event_webhook_deliveries';
    const columns = await pgColumns(tx, table);
    if (!columns.has('tenant_id')) {
      await pgAddColumn(tx, table, 'tenant_id', 'text');
      if ((await pgColumns(tx, 'af_event_webhooks')).size > 0) await tx.client.query(DELIVERY_TENANT);
    }
    for (const column of Object.keys(DELIVERY_TIMES)) {
      if (columns.get(column)?.type !== 'bigint') continue;
      await tx.client.query(`ALTER TABLE ${table} ALTER COLUMN ${column} TYPE timestamptz USING to_timestamp(${column} / 1000.0)`);
    }
    if (columns.has('claimed_until')) await tx.client.query(`ALTER TABLE ${table} RENAME COLUMN claimed_until TO claimed_until_at`);
    await tx.client.query(`ALTER TABLE ${table} ALTER COLUMN created_at SET DEFAULT now()`);
    await pgAddColumn(tx, table, 'updated_at', 'timestamptz', 'COALESCE(delivered_at, created_at)');
    await pgRenameIndex(tx, table, `${table}_sub_created_idx`, `${table}_subscription_id_created_at_idx`);
  },
  sqlite(sqlite) {
    const table = 'af_event_webhook_deliveries';
    const columns = sqliteColumns(sqlite, table);
    if (!columns.has('tenant_id')) {
      sqliteAddTenant(sqlite, table);
      if (sqliteColumns(sqlite, 'af_event_webhooks').size > 0) sqlite.exec(DELIVERY_TENANT);
    }
    if (columns.has('claimed_until')) sqlite.exec(`ALTER TABLE ${table} RENAME COLUMN claimed_until TO claimed_until_at`);
    sqliteAddTime(sqlite, table, 'updated_at', 'COALESCE(delivered_at, created_at)');
    sqliteRenameIndex(sqlite, table, `${table}_sub_created_idx`, `${table}_subscription_id_created_at_idx`);
  },
  sqliteForeignKeysOff: true,
});

export const appSecretsForm = tableMigration({
  id: '0002_app_secrets_form',
  table: 'app_secrets',
  async pg(tx) {
    if ((await pgColumns(tx, 'app_secrets')).has('value')) {
      await tx.client.query('ALTER TABLE app_secrets RENAME COLUMN value TO encrypted_value');
    }
    await pgAddColumn(tx, 'app_secrets', 'updated_at', 'timestamptz', 'COALESCE(deleted_at, created_at)');
    await pgRenameIndex(tx, 'app_secrets', 'app_secrets_active_idx', 'app_secrets_tenant_id_key_idx');
  },
  sqlite(sqlite) {
    if (sqliteColumns(sqlite, 'app_secrets').has('value')) {
      sqlite.exec('ALTER TABLE app_secrets RENAME COLUMN value TO encrypted_value');
    }
    sqliteAddTime(sqlite, 'app_secrets', 'updated_at', 'COALESCE(deleted_at, created_at)');
    sqliteRenameIndex(sqlite, 'app_secrets', 'app_secrets_active_idx', 'app_secrets_tenant_id_key_idx');
  },
  sqliteForeignKeysOff: true,
});

/** The full-text bookkeeping table is shared, so its change has one id for every indexed table. */
export function fullTextMetaForm(table: string): Migration {
  return tableMigration({
    id: 'fulltext_meta_form_v2',
    table,
    wanted: { columns_json: 'jsonb' },
    async pg(tx) {
      if ((await pgColumns(tx, table)).has('columns_json')) {
        await tx.client.query(`ALTER TABLE ${table} RENAME COLUMN columns_json TO columns`);
        await pgToJsonb(tx, table, 'columns');
      }
      await pgAddColumn(tx, table, 'tenant_id', 'text');
      await pgAddColumn(tx, table, 'created_at', 'timestamptz');
      await pgAddColumn(tx, table, 'updated_at', 'timestamptz');
    },
    sqlite(sqlite) {
      if (sqliteColumns(sqlite, table).has('columns_json')) {
        sqlite.exec(`ALTER TABLE ${table} RENAME COLUMN columns_json TO columns`);
      }
      sqliteAddTenant(sqlite, table);
      sqliteAddTime(sqlite, table, 'created_at');
      sqliteAddTime(sqlite, table, 'updated_at');
    },
    sqliteForeignKeysOff: true,
  });
}
