import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import type { DbBackend, DbClient, PgDbClient, SqliteDbClient } from './client.js';
import type { TransactionClient } from './transaction.js';
import * as pgSchema from './schema.pg.js';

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
  run?: (tx: TransactionClient, context: { backend: DbBackend; env: NodeJS.ProcessEnv }) => void | Promise<void>;
}

export interface RunMigrationsOptions {
  /** Advisory lock key; defaults to `af_core_migrations`. */
  lockKey?: string;
  migrations?: Migration[];
  env?: NodeJS.ProcessEnv;
  dryRun?: boolean;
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

export interface MigrationResult {
  applied: string[];
  skipped: string[];
  pending?: string[];
}

export async function pendingMigrations(client: DbClient, migrations: Migration[]): Promise<string[]> {
  let ids: string[];
  if (client.backend === 'postgres') {
    const exists = await client.pool.query<{ ledger: string | null }>("SELECT to_regclass('ran_migrations')::text AS ledger");
    ids = exists.rows[0]?.ledger
      ? (await client.pool.query<{ id: string }>('SELECT id FROM ran_migrations')).rows.map((row) => row.id)
      : [];
  } else {
    const exists = client.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ran_migrations'").get();
    ids = exists
      ? client.sqlite.prepare<[], { id: string }>('SELECT id FROM ran_migrations').all().map((row) => row.id)
      : [];
  }
  const done = new Set(ids);
  return migrations.filter((migration) => !done.has(migration.id)).map((migration) => migration.id);
}

async function runPgMigrations(client: PgDbClient, options: RunMigrationsOptions): Promise<MigrationResult> {
  const lockKey = options.lockKey ?? 'af_core_migrations';
  const migrations = options.migrations ?? coreMigrations;
  const connection = await client.pool.connect();
  try {
    await connection.query('SELECT pg_advisory_lock(hashtext($1))', [lockKey]);
    await connection.query('BEGIN');
    try {
      await connection.query("SELECT pg_advisory_xact_lock(0, hashtext('af_core_ran_migrations'))");
      await connection.query(LEDGER_PG);
      await connection.query('COMMIT');
    } catch (error) {
      await connection.query('ROLLBACK');
      throw error;
    }
    const { rows } = await connection.query<{ id: string }>('SELECT id FROM ran_migrations');
    const done = new Set(rows.map((row) => row.id));

    const applied: string[] = [];
    const skipped: string[] = [];
    for (const migration of migrations) {
      if (done.has(migration.id)) {
        skipped.push(migration.id);
        continue;
      }
      await connection.query('BEGIN');
      try {
        for (const statement of migration.pg) await connection.query(statement);
        if (migration.run) {
          await migration.run({
            backend: 'postgres',
            db: drizzlePg(connection, { schema: pgSchema }),
            pool: client.pool,
            client: connection,
          }, { backend: 'postgres', env: options.env ?? process.env });
        }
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
    for (const migration of migrations) {
      if (done.has(migration.id)) {
        skipped.push(migration.id);
        continue;
      }
      for (const statement of migration.sqlite) sqlite.exec(statement);
      const result = migration.run?.(
        { backend: 'sqlite', db: client.db, sqlite },
        { backend: 'sqlite', env: options.env ?? process.env },
      );
      if (result && typeof result.then === 'function') {
        void Promise.resolve(result).catch(() => {});
        throw new Error(`SQLite migration ${migration.id} run must be synchronous`);
      }
      insert.run(migration.id, Date.now());
      applied.push(migration.id);
    }
  });

  apply.immediate();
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
  if (options.dryRun) {
    const migrations = options.migrations ?? coreMigrations;
    const pending = await pendingMigrations(client, migrations);
    const pendingIds = new Set(pending);
    return { applied: [], skipped: migrations.filter((migration) => !pendingIds.has(migration.id)).map((migration) => migration.id), pending };
  }
  return client.backend === 'postgres' ? runPgMigrations(client, options) : runSqliteMigrations(client, options);
}
