import type { DbClient, PgDbClient, SqliteDbClient } from './client.js';
import {
  checkPgTableShape,
  checkSqliteTableShape,
  TableShapeError,
  type CoreTableName,
} from './tableShape.js';

/**
 * Boot-time migrations guarded by a cross-process lock so that N replicas
 * starting simultaneously cannot race. PostgreSQL uses
 * `pg_advisory_lock(hashtext(lockKey))`; SQLite relies on its single-writer
 * model plus a `ran_migrations` ledger inside an immediate transaction.
 */

export interface Migration {
  /** Stable, ordered identifier recorded in `ran_migrations`. */
  id: string;
  /** Statements executed on PostgreSQL. */
  pg: string[];
  /** Statements executed on SQLite. */
  sqlite: string[];
  /** Optional core table whose shape is verified before the migration runs. */
  targetTable?: CoreTableName;
}

export interface RunMigrationsOptions {
  /** Advisory lock key; defaults to `af_core_migrations`. */
  lockKey?: string;
  migrations?: Migration[];
}

const LEDGER_PG = `
CREATE TABLE IF NOT EXISTS ran_migrations (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
)`;

const LEDGER_SQLITE = `
CREATE TABLE IF NOT EXISTS ran_migrations (
  id text PRIMARY KEY,
  applied_at integer NOT NULL
)`;

/** Core schema shared by every `af-*` service. */
export const coreMigrations: Migration[] = [
  {
    id: '0001_core_tables',
    pg: [
      `CREATE TABLE IF NOT EXISTS app_config (
        key text PRIMARY KEY,
        value text NOT NULL,
        is_secret boolean NOT NULL DEFAULT false,
        tenant_id text NOT NULL DEFAULT 'default',
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS users (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email text NOT NULL,
        username text,
        display_name text,
        password_hash text,
        role text NOT NULL DEFAULT 'user',
        is_active boolean NOT NULL DEFAULT true,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS users_email_key ON users (email)`,
      `CREATE TABLE IF NOT EXISTS user_sessions (
        id text PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        data text,
        expires_at timestamptz NOT NULL,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS user_sessions_user_id_idx ON user_sessions (user_id)`,
      `CREATE TABLE IF NOT EXISTS api_keys (
        id text PRIMARY KEY,
        user_id uuid REFERENCES users (id) ON DELETE CASCADE,
        name text NOT NULL,
        key_hash text NOT NULL,
        key_prefix text NOT NULL,
        rate_limit_rpm integer,
        last_used_at timestamptz,
        revoked_at timestamptz,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS api_keys_key_hash_key ON api_keys (key_hash)`,
      `CREATE INDEX IF NOT EXISTS api_keys_prefix_idx ON api_keys (key_prefix)`,
      `CREATE TABLE IF NOT EXISTS audit_logs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        actor text,
        auth_method text,
        resource_type text,
        resource_id text,
        action text NOT NULL,
        summary text,
        detail text,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx ON audit_logs (created_at)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS app_config (
        key text PRIMARY KEY,
        value text NOT NULL,
        is_secret integer NOT NULL DEFAULT 0,
        tenant_id text NOT NULL DEFAULT 'default',
        updated_at integer NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS users (
        id text PRIMARY KEY,
        email text NOT NULL,
        username text,
        display_name text,
        password_hash text,
        role text NOT NULL DEFAULT 'user',
        is_active integer NOT NULL DEFAULT 1,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at integer NOT NULL,
        updated_at integer NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS users_email_key ON users (email)`,
      `CREATE TABLE IF NOT EXISTS user_sessions (
        id text PRIMARY KEY,
        user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        data text,
        expires_at integer NOT NULL,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at integer NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS user_sessions_user_id_idx ON user_sessions (user_id)`,
      `CREATE TABLE IF NOT EXISTS api_keys (
        id text PRIMARY KEY,
        user_id text REFERENCES users (id) ON DELETE CASCADE,
        name text NOT NULL,
        key_hash text NOT NULL,
        key_prefix text NOT NULL,
        rate_limit_rpm integer,
        last_used_at integer,
        revoked_at integer,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at integer NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS api_keys_key_hash_key ON api_keys (key_hash)`,
      `CREATE INDEX IF NOT EXISTS api_keys_prefix_idx ON api_keys (key_prefix)`,
      `CREATE TABLE IF NOT EXISTS audit_logs (
        id text PRIMARY KEY,
        actor text,
        auth_method text,
        resource_type text,
        resource_id text,
        action text NOT NULL,
        summary text,
        detail text,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at integer NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx ON audit_logs (created_at)`,
    ],
  },
  {
    id: '0002_local_users',
    pg: [
      `CREATE TABLE IF NOT EXISTS local_users (
        id text PRIMARY KEY,
        tenant_id text NOT NULL DEFAULT 'default',
        username text NOT NULL,
        email text,
        display_name text,
        password_hash text NOT NULL,
        role text NOT NULL DEFAULT 'user',
        is_active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS local_users_tenant_username_key ON local_users (tenant_id, username)`,
      `CREATE INDEX IF NOT EXISTS local_users_tenant_idx ON local_users (tenant_id)`,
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
        is_active integer NOT NULL DEFAULT 1,
        created_at integer NOT NULL,
        updated_at integer NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS local_users_tenant_username_key ON local_users (tenant_id, username)`,
      `CREATE INDEX IF NOT EXISTS local_users_tenant_idx ON local_users (tenant_id)`,
    ],
  },
  {
    id: '0003_local_user_revocation',
    pg: [
      `CREATE TABLE IF NOT EXISTS local_users (
        id text PRIMARY KEY,
        tenant_id text NOT NULL DEFAULT 'default',
        username text NOT NULL,
        email text,
        display_name text,
        password_hash text NOT NULL,
        role text NOT NULL DEFAULT 'user',
        is_active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS local_users_tenant_username_key ON local_users (tenant_id, username)`,
      `CREATE INDEX IF NOT EXISTS local_users_tenant_idx ON local_users (tenant_id)`,
      `ALTER TABLE local_users ADD COLUMN IF NOT EXISTS password_changed_at timestamptz`,
      `ALTER TABLE local_users ADD COLUMN IF NOT EXISTS session_version integer NOT NULL DEFAULT 1`,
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
        is_active integer NOT NULL DEFAULT 1,
        created_at integer NOT NULL,
        updated_at integer NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS local_users_tenant_username_key ON local_users (tenant_id, username)`,
      `CREATE INDEX IF NOT EXISTS local_users_tenant_idx ON local_users (tenant_id)`,
      `ALTER TABLE local_users ADD COLUMN password_changed_at integer`,
      `ALTER TABLE local_users ADD COLUMN session_version integer NOT NULL DEFAULT 1`,
    ],
  },
];

/**
 * Opt-in migrations extending core's `users` table with OIDC, session-version,
 * preferences, nullable email, and `(tenant_id, email)` uniqueness.
 */
export const usersMigrations: Migration[] = [
  {
    id: '0004_users_shared_columns',
    targetTable: 'users',
    pg: [
      `ALTER TABLE users ALTER COLUMN email DROP NOT NULL`,
      `DROP INDEX IF EXISTS users_email_key`,
      `CREATE UNIQUE INDEX IF NOT EXISTS users_tenant_email_key ON users (tenant_id, email)`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS issuer text`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS oidc_subject text`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS groups text NOT NULL DEFAULT '[]'`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version integer NOT NULL DEFAULT 1`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS preferences text NOT NULL DEFAULT '{}'`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at timestamptz`,
    ],
    sqlite: [
      `CREATE TABLE users_new (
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
        is_active integer NOT NULL DEFAULT 1,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at integer NOT NULL,
        updated_at integer NOT NULL
      )`,
      `INSERT INTO users_new (id, email, username, display_name, password_hash, role, is_active, tenant_id, created_at, updated_at)
       SELECT id, email, username, display_name, password_hash, role, is_active, tenant_id, created_at, updated_at FROM users`,
      `DROP TABLE users`,
      `ALTER TABLE users_new RENAME TO users`,
      `CREATE UNIQUE INDEX IF NOT EXISTS users_tenant_email_key ON users (tenant_id, email)`,
    ],
  },
];

/**
 * Opt-in migrations extending core's `api_keys` table with scopes, expiration,
 * creator attribution, and hash kind.
 */
export const apiKeysMigrations: Migration[] = [
  {
    id: '0005_api_keys_shared_columns',
    targetTable: 'api_keys',
    pg: [
      `ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS scopes text NOT NULL DEFAULT '[]'`,
      `ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS expires_at timestamptz`,
      `ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS created_by text`,
      `ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS hash_kind text`,
    ],
    sqlite: [
      `ALTER TABLE api_keys ADD COLUMN scopes text NOT NULL DEFAULT '[]'`,
      `ALTER TABLE api_keys ADD COLUMN expires_at integer`,
      `ALTER TABLE api_keys ADD COLUMN created_by text`,
      `ALTER TABLE api_keys ADD COLUMN hash_kind text`,
    ],
  },
];

/**
 * Opt-in migrations extending core's `audit_logs` table with client IP,
 * user-agent, and structured JSON detail.
 */
export const auditMigrations: Migration[] = [
  {
    id: '0006_audit_logs_shared_columns',
    targetTable: 'audit_logs',
    pg: [
      `ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS ip text`,
      `ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS user_agent text`,
      `ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS detail_json text`,
    ],
    sqlite: [
      `ALTER TABLE audit_logs ADD COLUMN ip text`,
      `ALTER TABLE audit_logs ADD COLUMN user_agent text`,
      `ALTER TABLE audit_logs ADD COLUMN detail_json text`,
    ],
  },
];

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

async function runPgMigrations(client: PgDbClient, options: RunMigrationsOptions): Promise<MigrationResult> {
  const lockKey = options.lockKey ?? 'af_core_migrations';
  const migrations = options.migrations ?? coreMigrations;
  const connection = await client.pool.connect();
  try {
    await connection.query('SELECT pg_advisory_lock(hashtext($1))', [lockKey]);
    await connection.query(LEDGER_PG);
    const { rows } = await connection.query<{ id: string }>('SELECT id FROM ran_migrations');
    const done = new Set(rows.map((row) => row.id));

    const applied: string[] = [];
    const skipped: string[] = [];
    const checkedTables = new Set<CoreTableName>();
    for (const migration of migrations) {
      if (done.has(migration.id)) {
        skipped.push(migration.id);
        continue;
      }
      if (migration.targetTable && !checkedTables.has(migration.targetTable)) {
        const shape = await checkPgTableShape(connection, migration.targetTable);
        if (!shape.matches) {
          throw new TableShapeError(migration.targetTable, shape.differences);
        }
        checkedTables.add(migration.targetTable);
      }
      await connection.query('BEGIN');
      try {
        for (const statement of migration.pg) await connection.query(statement);
        await connection.query('INSERT INTO ran_migrations (id) VALUES ($1)', [migration.id]);
        await connection.query('COMMIT');
        applied.push(migration.id);
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      }
    }
    return { applied, skipped };
  } finally {
    try {
      await connection.query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey]);
    } finally {
      connection.release();
    }
  }
}

function runSqliteMigrations(client: SqliteDbClient, options: RunMigrationsOptions): MigrationResult {
  const migrations = options.migrations ?? coreMigrations;
  const sqlite = client.sqlite;
  const applied: string[] = [];
  const skipped: string[] = [];

  const apply = sqlite.transaction(() => {
    sqlite.exec(LEDGER_SQLITE);
    const done = new Set(
      sqlite
        .prepare<[], { id: string }>('SELECT id FROM ran_migrations')
        .all()
        .map((row) => row.id),
    );
    const insert = sqlite.prepare('INSERT INTO ran_migrations (id, applied_at) VALUES (?, ?)');
    const checkedTables = new Set<CoreTableName>();
    for (const migration of migrations) {
      if (done.has(migration.id)) {
        skipped.push(migration.id);
        continue;
      }
      if (migration.targetTable && !checkedTables.has(migration.targetTable)) {
        const shape = checkSqliteTableShape(sqlite, migration.targetTable);
        if (!shape.matches) {
          throw new TableShapeError(migration.targetTable, shape.differences);
        }
        checkedTables.add(migration.targetTable);
      }
      for (const statement of migration.sqlite) sqlite.exec(statement);
      insert.run(migration.id, Date.now());
      applied.push(migration.id);
    }
  });

  const foreignKeysEnabled = sqlite.pragma('foreign_keys', { simple: true }) === 1;
  if (foreignKeysEnabled) {
    sqlite.pragma('foreign_keys = OFF');
  }
  try {
    apply.immediate();
  } finally {
    if (foreignKeysEnabled) {
      sqlite.pragma('foreign_keys = ON');
    }
  }
  return { applied, skipped };
}

/**
 * Applies pending migrations under an advisory lock. Safe to call from every
 * replica on boot; only the lock holder applies, the rest observe the ledger.
 */
export async function runAdvisoryMigrations(
  client: DbClient,
  options: RunMigrationsOptions = {},
): Promise<MigrationResult> {
  return client.backend === 'postgres' ? runPgMigrations(client, options) : runSqliteMigrations(client, options);
}
