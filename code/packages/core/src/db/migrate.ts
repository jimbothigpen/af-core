import { AsyncLocalStorage } from 'node:async_hooks';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { createLogger } from '../ops/logger.js';
import type { DbBackend, DbClient, PgDbClient, SqliteDbClient } from './client.js';
import { connectWithErrorGuard } from './poolClient.js';
import {
  checkPgTableShape,
  checkSqliteTableShape,
  TableShapeError,
  type CoreTableName,
} from './tableShape.js';
import { withWriteLock, type TransactionClient } from './transaction.js';
import * as pgSchema from './schema.pg.js';
import {
  apiKeysForm,
  appConfigForm,
  auditLogsForm,
  eventCursorsForm,
  eventMarksForm,
  eventsForm,
  eventWebhookDeliveriesForm,
  eventWebhooksForm,
  idempotencyForm,
  localUsersForm,
  MigrationValueError,
  userSessionsForm,
  usersForm,
  usersIdentityKey,
  type MigrationMisfit,
} from './normalize.js';

/**
 * Boot-time migrations guarded by a cross-process lock so that N replicas
 * starting simultaneously cannot race. PostgreSQL uses
 * `pg_advisory_lock(hashtext(lockKey))`; SQLite relies on its single-writer
 * model plus the `ran_migrations` table of applied migrations inside an immediate transaction.
 */

export interface Migration {
  /** Stable, ordered identifier recorded in `ran_migrations`. */
  id: string;
  /** Statements executed on PostgreSQL. */
  pg: string[];
  /** Statements executed on SQLite. */
  sqlite: string[];
  /**
   * When `true`, SQLite disables `PRAGMA foreign_keys` outside the migration
   * transaction, verifies `PRAGMA foreign_key_check` before `COMMIT` (rolling
   * back if any violation is found), and restores the previous
   * `PRAGMA foreign_keys` setting in `finally`.
   */
  sqliteForeignKeysOff?: boolean;
  /** Optional core table whose shape is verified before the migration runs. */
  targetTable?: CoreTableName;
  run?: (tx: TransactionClient, context: { backend: DbBackend; env: NodeJS.ProcessEnv }) => unknown;
  /**
   * Counts present values that would not fit. The runner asks every pending
   * migration before it changes anything. Synchronous on SQLite.
   */
  check?: (tx: TransactionClient) => MigrationMisfit[] | Promise<MigrationMisfit[]>;
  /**
   * When this column already exists (a table converted to the current form),
   * the migration is recorded as applied without running its statements.
   */
  satisfiedBy?: { table: string; column: string };
}

export interface RunMigrationsOptions {
  /** Advisory lock key; defaults to `af_core_migrations`. */
  lockKey?: string;
  migrations?: Migration[];
  env?: NodeJS.ProcessEnv;
  dryRun?: boolean;
}

const APPLIED_PG = `
CREATE TABLE IF NOT EXISTS ran_migrations (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now(),
  tenant_id text NOT NULL DEFAULT 'default',
  created_at timestamptz NOT NULL DEFAULT now()
)`;

const appliedSqlite = (table: string): string => `
CREATE TABLE IF NOT EXISTS ${table} (
  id text PRIMARY KEY,
  applied_at integer NOT NULL,
  tenant_id text NOT NULL DEFAULT 'default',
  created_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
)`;

/**
 * A migration step failed and was rolled back. `code` is the database's error
 * code, when it has one, and `cause` is the original error.
 */
export class MigrationError extends Error {
  readonly migrationId: string;
  readonly code?: string;

  constructor(migrationId: string, cause: unknown) {
    super(`Migration ${migrationId} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'MigrationError';
    this.migrationId = migrationId;
    const { code } = (cause ?? {}) as { code?: unknown };
    if (typeof code === 'string') this.code = code;
  }
}

function stepError(migrationId: string, error: unknown): unknown {
  return error instanceof TableShapeError ? error : new MigrationError(migrationId, error);
}

/** Names what failed. The message and `detail` are left out: they can hold row data. */
function logMigrationError(error: MigrationError): void {
  const { table, constraint } = (error.cause ?? {}) as { table?: string; constraint?: string };
  createLogger('af-core').error('Migration failed', {
    migrationId: error.migrationId,
    code: error.code,
    table,
    constraint,
  });
}

/** Gives a `ran_migrations` table made by an earlier release its current form. */
async function upgradeAppliedPg(connection: { query: (sql: string) => Promise<{ rows: unknown[] }> }): Promise<void> {
  const { rows } = await connection.query(`SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'ran_migrations' AND column_name = 'created_at'`);
  if (rows.length > 0) return;
  await connection.query(`ALTER TABLE ran_migrations ADD COLUMN IF NOT EXISTS tenant_id text NOT NULL DEFAULT 'default'`);
  await connection.query('ALTER TABLE ran_migrations ADD COLUMN created_at timestamptz NOT NULL DEFAULT now()');
  await connection.query('UPDATE ran_migrations SET created_at = applied_at');
}

function ensureAppliedSqlite(sqlite: SqliteDbClient['sqlite']): void {
  sqlite.exec(appliedSqlite('ran_migrations'));
  const columns = sqlite.prepare<[], { name: string }>('PRAGMA table_info(ran_migrations)').all();
  if (columns.some((column) => column.name === 'created_at')) return;
  sqlite.exec(appliedSqlite('ran_migrations_new'));
  sqlite.exec(`INSERT INTO ran_migrations_new (id, applied_at, created_at)
    SELECT id, applied_at, applied_at FROM ran_migrations`);
  sqlite.exec('DROP TABLE ran_migrations');
  sqlite.exec('ALTER TABLE ran_migrations_new RENAME TO ran_migrations');
}

const APP_CONFIG_PG = `CREATE TABLE IF NOT EXISTS app_config (
        key text PRIMARY KEY,
        value text NOT NULL,
        is_secret boolean NOT NULL DEFAULT false,
        tenant_id text NOT NULL DEFAULT 'default',
        updated_at timestamptz NOT NULL DEFAULT now()
      )`;

const APP_CONFIG_SQLITE = `CREATE TABLE IF NOT EXISTS app_config (
        key text PRIMARY KEY,
        value text NOT NULL,
        is_secret integer NOT NULL DEFAULT 0,
        tenant_id text NOT NULL DEFAULT 'default',
        updated_at integer NOT NULL
      )`;

const migration0004TenantAppConfig: Migration = {
  id: '0004_tenant_app_config',
  satisfiedBy: { table: 'app_config', column: 'created_at' },
  pg: [
    `LOCK TABLE app_config IN ACCESS EXCLUSIVE MODE`,
    `DO $$
      DECLARE
        pk_name text;
      BEGIN
        SELECT conname INTO pk_name
        FROM pg_constraint
        WHERE conrelid = to_regclass('app_config')
          AND contype = 'p';
        IF pk_name IS NOT NULL THEN
          EXECUTE format('ALTER TABLE app_config DROP CONSTRAINT %I', pk_name);
        END IF;
      END $$`,
    `ALTER TABLE app_config ADD PRIMARY KEY (tenant_id, key)`,
  ],
  sqlite: [],
  run(tx) {
    rebuildSqliteTablePreservingCustomObjects(tx, {
      table: 'app_config',
      migrationId: '0004_tenant_app_config',
      rebuild: (sqlite) => {
        sqlite.exec(`CREATE TABLE app_config_tenant (
            key text NOT NULL,
            value text NOT NULL,
            is_secret integer NOT NULL DEFAULT 0,
            tenant_id text NOT NULL DEFAULT 'default',
            updated_at integer NOT NULL,
            PRIMARY KEY (tenant_id, key)
          )`);
        sqlite.exec(`INSERT INTO app_config_tenant (key, value, is_secret, tenant_id, updated_at)
            SELECT key, value, is_secret, tenant_id, updated_at FROM app_config`);
        sqlite.exec(`DROP TABLE app_config`);
        sqlite.exec(`ALTER TABLE app_config_tenant RENAME TO app_config`);
      },
    });
  },
};

const migration0006Idempotency: Migration = {
  id: '0006_idempotency',
  pg: [
    `CREATE TABLE IF NOT EXISTS af_idempotency (
        key text PRIMARY KEY,
        token text NOT NULL,
        fingerprint text NOT NULL,
        reply text,
        expires_at timestamptz NOT NULL
      )`,
    `CREATE INDEX IF NOT EXISTS af_idempotency_expires_at_idx ON af_idempotency (expires_at)`,
  ],
  sqlite: [
    `CREATE TABLE IF NOT EXISTS af_idempotency (
        key text PRIMARY KEY,
        token text NOT NULL,
        fingerprint text NOT NULL,
        reply text,
        expires_at integer NOT NULL
      )`,
    `CREATE INDEX IF NOT EXISTS af_idempotency_expires_at_idx ON af_idempotency (expires_at)`,
  ],
};

const migration0007Events: Migration = {
  id: '0007_events',
  pg: [
    `CREATE TABLE IF NOT EXISTS af_events (
        id bigserial PRIMARY KEY,
        event_id uuid NOT NULL,
        tenant_id text NOT NULL,
        name text NOT NULL,
        subject text,
        data jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS af_events_event_id_key ON af_events (event_id)`,
    `CREATE INDEX IF NOT EXISTS af_events_tenant_name_id_idx ON af_events (tenant_id, name, id)`,
    `CREATE TABLE IF NOT EXISTS af_event_marks (
        tenant_id text NOT NULL,
        name text NOT NULL,
        pruned_through_id bigint NOT NULL,
        PRIMARY KEY (tenant_id, name)
      )`,
  ],
  sqlite: [
    `CREATE TABLE IF NOT EXISTS af_events (
        id integer PRIMARY KEY AUTOINCREMENT,
        event_id text NOT NULL,
        tenant_id text NOT NULL,
        name text NOT NULL,
        subject text,
        data text NOT NULL,
        created_at integer NOT NULL
      )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS af_events_event_id_key ON af_events (event_id)`,
    `CREATE INDEX IF NOT EXISTS af_events_tenant_name_id_idx ON af_events (tenant_id, name, id)`,
    `CREATE TABLE IF NOT EXISTS af_event_marks (
        tenant_id text NOT NULL,
        name text NOT NULL,
        pruned_through_id integer NOT NULL,
        PRIMARY KEY (tenant_id, name)
      )`,
  ],
};

const migration0008EventWebhooks: Migration = {
  id: '0008_event_webhooks',
  pg: [
    `CREATE TABLE IF NOT EXISTS af_event_webhooks (
        id text NOT NULL,
        tenant_id text NOT NULL DEFAULT 'default',
        subject text,
        key_id text,
        principal text NOT NULL,
        name text NOT NULL,
        arguments jsonb NOT NULL,
        url text NOT NULL,
        secret_key text NOT NULL,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL,
        PRIMARY KEY (id)
      )`,
    `CREATE INDEX IF NOT EXISTS af_event_webhooks_name_idx ON af_event_webhooks (name)`,
    `CREATE INDEX IF NOT EXISTS af_event_webhooks_expires_at_idx ON af_event_webhooks (expires_at)`,
  ],
  sqlite: [
    `CREATE TABLE IF NOT EXISTS af_event_webhooks (
        id text NOT NULL,
        tenant_id text NOT NULL DEFAULT 'default',
        subject text,
        key_id text,
        principal text NOT NULL,
        name text NOT NULL,
        arguments text NOT NULL,
        url text NOT NULL,
        secret_key text NOT NULL,
        expires_at integer NOT NULL,
        created_at integer NOT NULL,
        PRIMARY KEY (id)
      )`,
    `CREATE INDEX IF NOT EXISTS af_event_webhooks_name_idx ON af_event_webhooks (name)`,
    `CREATE INDEX IF NOT EXISTS af_event_webhooks_expires_at_idx ON af_event_webhooks (expires_at)`,
  ],
};

const migration0009EventCursors: Migration = {
  id: '0009_event_cursors',
  pg: [
    `CREATE TABLE IF NOT EXISTS af_event_cursors (
        tenant_id text NOT NULL DEFAULT 'default',
        name text NOT NULL,
        cursor text,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, name)
      )`,
  ],
  sqlite: [
    `CREATE TABLE IF NOT EXISTS af_event_cursors (
        tenant_id text NOT NULL DEFAULT 'default',
        name text NOT NULL,
        cursor text,
        updated_at integer NOT NULL,
        PRIMARY KEY (tenant_id, name)
      )`,
  ],
};

const migration0010EventWebhookDeliveries: Migration = {
  id: '0010_event_webhook_deliveries',
  pg: [
    `CREATE TABLE IF NOT EXISTS af_event_webhook_deliveries (
        subscription_id text NOT NULL,
        event_id text NOT NULL,
        cursor text,
        claimed_by text NOT NULL,
        claimed_until bigint NOT NULL,
        delivered_at bigint,
        created_at bigint NOT NULL,
        PRIMARY KEY (subscription_id, event_id)
      )`,
    `CREATE INDEX IF NOT EXISTS af_event_webhook_deliveries_sub_created_idx ON af_event_webhook_deliveries (subscription_id, created_at)`,
    `ALTER TABLE af_event_webhooks ADD COLUMN IF NOT EXISTS start_cursor text`,
  ],
  sqlite: [
    `CREATE TABLE IF NOT EXISTS af_event_webhook_deliveries (
        subscription_id text NOT NULL,
        event_id text NOT NULL,
        cursor text,
        claimed_by text NOT NULL,
        claimed_until integer NOT NULL,
        delivered_at integer,
        created_at integer NOT NULL,
        PRIMARY KEY (subscription_id, event_id)
      )`,
    `CREATE INDEX IF NOT EXISTS af_event_webhook_deliveries_sub_created_idx ON af_event_webhook_deliveries (subscription_id, created_at)`,
  ],
  run(tx) {
    if (tx.backend === 'sqlite') {
      addMissingSqliteColumns(tx, 'af_event_webhooks', [
        { name: 'start_cursor', definition: 'text' },
      ]);
    }
  },
};

const migration0011AgentDecisions: Migration = {
  id: '0011_agent_decisions',
  pg: [
    `CREATE TABLE IF NOT EXISTS af_agent_decisions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id text NOT NULL DEFAULT 'default',
        agent text NOT NULL,
        version integer NOT NULL,
        subject text NOT NULL,
        input text NOT NULL,
        proposal jsonb,
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('none', 'pending', 'applied', 'rejected', 'expired')),
        decided_by text,
        decided_at timestamptz,
        expires_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
    `CREATE INDEX IF NOT EXISTS af_agent_decisions_tenant_id_created_at_idx ON af_agent_decisions (tenant_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS af_agent_decisions_agent_created_at_idx ON af_agent_decisions (agent, created_at)`,
    `CREATE INDEX IF NOT EXISTS af_agent_decisions_expires_at_idx ON af_agent_decisions (expires_at)`,
  ],
  sqlite: [
    `CREATE TABLE IF NOT EXISTS af_agent_decisions (
        id text PRIMARY KEY,
        tenant_id text NOT NULL DEFAULT 'default',
        agent text NOT NULL,
        version integer NOT NULL,
        subject text NOT NULL,
        input text NOT NULL,
        proposal text,
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('none', 'pending', 'applied', 'rejected', 'expired')),
        decided_by text,
        decided_at integer,
        expires_at integer,
        created_at integer NOT NULL,
        updated_at integer NOT NULL
      )`,
    `CREATE INDEX IF NOT EXISTS af_agent_decisions_tenant_id_created_at_idx ON af_agent_decisions (tenant_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS af_agent_decisions_agent_created_at_idx ON af_agent_decisions (agent, created_at)`,
    `CREATE INDEX IF NOT EXISTS af_agent_decisions_expires_at_idx ON af_agent_decisions (expires_at)`,
  ],
};

const migration0002LocalUsers: Migration = {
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
};

const migration0003LocalUserRevocation: Migration = {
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
};

const baseMigrations: Migration[] = [
  {
    id: '0001_core_tables',
    pg: [
      APP_CONFIG_PG,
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
      APP_CONFIG_SQLITE,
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
  migration0002LocalUsers,
  migration0003LocalUserRevocation,
  migration0004TenantAppConfig,
  {
    id: '0005_user_sessions_text_user_id',
    satisfiedBy: { table: 'user_sessions', column: 'subject' },
    pg: [
      `LOCK TABLE user_sessions IN ACCESS EXCLUSIVE MODE`,
      `DO $$
      DECLARE
        fk_name text;
      BEGIN
        SELECT conname INTO fk_name
        FROM pg_constraint
        WHERE conrelid = to_regclass('user_sessions')
          AND contype = 'f';
        WHILE fk_name IS NOT NULL LOOP
          EXECUTE format('ALTER TABLE user_sessions DROP CONSTRAINT %I', fk_name);
          SELECT conname INTO fk_name
          FROM pg_constraint
          WHERE conrelid = to_regclass('user_sessions')
            AND contype = 'f';
        END LOOP;
      END $$`,
      `ALTER TABLE user_sessions ALTER COLUMN user_id TYPE text USING user_id::text`,
    ],
    sqlite: [],
    run(tx) {
      rebuildSqliteTablePreservingCustomObjects(tx, {
        table: 'user_sessions',
        migrationId: '0005_user_sessions_text_user_id',
        excludeIndexes: new Set(['user_sessions_user_id_idx']),
        rebuild: (sqlite) => {
          sqlite.exec(`CREATE TABLE user_sessions_text_user_id (
            id text PRIMARY KEY,
            user_id text NOT NULL,
            data text,
            expires_at integer NOT NULL,
            tenant_id text NOT NULL DEFAULT 'default',
            created_at integer NOT NULL
          )`);
          sqlite.exec(`INSERT INTO user_sessions_text_user_id (id, user_id, data, expires_at, tenant_id, created_at)
            SELECT id, user_id, data, expires_at, tenant_id, created_at FROM user_sessions`);
          sqlite.exec(`DROP TABLE user_sessions`);
          sqlite.exec(`ALTER TABLE user_sessions_text_user_id RENAME TO user_sessions`);
          sqlite.exec(`CREATE INDEX IF NOT EXISTS user_sessions_user_id_idx ON user_sessions (user_id)`);
        },
      });
    },
  },
  migration0006Idempotency,
  migration0007Events,
  migration0008EventWebhooks,
  migration0009EventCursors,
  migration0010EventWebhookDeliveries,
];

/** Migrations for `af_events`, `af_event_marks`, and `af_event_cursors`. */
export const eventMigrations: Migration[] = [
  migration0007Events,
  migration0009EventCursors,
  eventsForm,
  eventMarksForm,
  eventCursorsForm,
];

/** Migrations for `af_event_webhooks` and `af_event_webhook_deliveries`. */
export const eventWebhookMigrations: Migration[] = [
  migration0008EventWebhooks,
  migration0010EventWebhookDeliveries,
  eventWebhooksForm,
  eventWebhookDeliveriesForm,
];

const localUsersPreferences: Migration = {
  id: '0023_local_users_preferences',
  pg: [],
  sqlite: [],
  run(tx) {
    if (tx.backend === 'sqlite') {
      addMissingSqliteColumns(tx, 'local_users', [{ name: 'preferences', definition: `text NOT NULL DEFAULT '{}'` }]);
      return undefined;
    }
    return (async () => {
      await tx.client.query(`ALTER TABLE local_users ADD COLUMN IF NOT EXISTS preferences jsonb NOT NULL DEFAULT '{}'`);
    })();
  },
};

/** Migrations for `local_users`. `createDbApiKeyStore` reads this table, also in services with users of their own. */
export const localUsersMigrations: Migration[] = [
  migration0002LocalUsers,
  migration0003LocalUserRevocation,
  localUsersForm,
  localUsersPreferences,
];

/** Migrations for `af_idempotency`. */
export const idempotencyMigrations: Migration[] = [migration0006Idempotency, idempotencyForm];

/** Migrations for `app_config` (settings store). */
export const settingsMigrations: Migration[] = [
  {
    id: '0001_settings',
    pg: [APP_CONFIG_PG],
    sqlite: [APP_CONFIG_SQLITE],
  },
  migration0004TenantAppConfig,
  appConfigForm,
];

/** Migrations for `user_sessions` (no foreign key to `users`). */
export const sessionMigrations: Migration[] = [
  {
    id: '0001_sessions',
    pg: [
      `CREATE TABLE IF NOT EXISTS user_sessions (
        id text PRIMARY KEY,
        user_id text NOT NULL,
        data text,
        expires_at timestamptz NOT NULL,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS user_sessions_user_id_idx ON user_sessions (user_id)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS user_sessions (
        id text PRIMARY KEY,
        user_id text NOT NULL,
        data text,
        expires_at integer NOT NULL,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at integer NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS user_sessions_user_id_idx ON user_sessions (user_id)`,
    ],
  },
  userSessionsForm,
];

const USERS_MANAGED_INDEXES = new Set(['users_email_key', 'users_tenant_email_key']);

function rebuildSqliteTablePreservingCustomObjects(
  tx: TransactionClient,
  options: {
    table: string;
    migrationId: string;
    excludeIndexes?: ReadonlySet<string>;
    rebuild: (sqlite: SqliteDbClient['sqlite']) => void;
  },
): void {
  if (tx.backend !== 'sqlite') return;
  const sqlite = tx.sqlite;

  // Save custom indexes and triggers before DROP TABLE destroys them.
  const customIndexes = sqlite
    .prepare<[string], { name: string; sql: string }>(
      `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`,
    )
    .all(options.table)
    .filter((idx) => !options.excludeIndexes?.has(idx.name));

  const customTriggers = sqlite
    .prepare<[string], { name: string; sql: string }>(
      `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND sql IS NOT NULL`,
    )
    .all(options.table);

  sqlite.pragma('legacy_alter_table = ON');
  try {
    options.rebuild(sqlite);

    for (const idx of customIndexes) {
      try {
        sqlite.exec(idx.sql);
      } catch (err) {
        throw new Error(
          `Failed to recreate custom index "${idx.name}" on "${options.table}" during ${options.migrationId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    for (const trg of customTriggers) {
      try {
        sqlite.exec(trg.sql);
      } catch (err) {
        throw new Error(
          `Failed to recreate custom trigger "${trg.name}" on "${options.table}" during ${options.migrationId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } finally {
    sqlite.pragma('legacy_alter_table = OFF');
  }
}

const USERS_EXTENDED_COLUMNS = [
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
] as const;

function addMissingSqliteColumns(
  tx: TransactionClient,
  table: string,
  columns: Array<{ name: string; definition: string }>,
): void {
  if (tx.backend !== 'sqlite') return;
  const existing = new Set(
    tx.sqlite
      .prepare<[], { name: string }>(`PRAGMA table_info("${table}")`)
      .all()
      .map((row) => row.name),
  );
  for (const col of columns) {
    if (!existing.has(col.name)) {
      tx.sqlite.exec(`ALTER TABLE "${table}" ADD COLUMN ${col.name} ${col.definition}`);
    }
  }
}

/**
 * Opt-in migrations extending core's `users` table with OIDC, session-version,
 * preferences, nullable email, `(tenant_id, email)` uniqueness, and
 * `(issuer, oidc_subject)` uniqueness.
 */
export const usersMigrations: Migration[] = [
  {
    id: '0004_users_shared_columns',
    targetTable: 'users',
    sqliteForeignKeysOff: true,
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
    sqlite: [],
    run(tx) {
      rebuildSqliteTablePreservingCustomObjects(tx, {
        table: 'users',
        migrationId: '0004_users_shared_columns',
        excludeIndexes: USERS_MANAGED_INDEXES,
        rebuild: (sqlite) => {
          const existingCols = new Set(
            sqlite
              .prepare<[], { name: string }>(`PRAGMA table_info("users")`)
              .all()
              .map((row) => row.name),
          );

          sqlite.exec(`CREATE TABLE users_new (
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
          )`);

          const copyCols = USERS_EXTENDED_COLUMNS.filter((col) => existingCols.has(col)).join(', ');
          sqlite.exec(`INSERT INTO users_new (${copyCols}) SELECT ${copyCols} FROM users`);
          sqlite.exec(`DROP TABLE users`);
          sqlite.exec(`ALTER TABLE users_new RENAME TO users`);
          sqlite.exec(`CREATE UNIQUE INDEX IF NOT EXISTS users_tenant_email_key ON users (tenant_id, email)`);
        },
      });
    },
  },
  usersForm,
  usersIdentityKey,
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
    sqlite: [],
    run(tx) {
      addMissingSqliteColumns(tx, 'api_keys', [
        { name: 'scopes', definition: `text NOT NULL DEFAULT '[]'` },
        { name: 'expires_at', definition: 'integer' },
        { name: 'created_by', definition: 'text' },
        { name: 'hash_kind', definition: 'text' },
      ]);
    },
  },
  apiKeysForm,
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
    sqlite: [],
    run(tx) {
      addMissingSqliteColumns(tx, 'audit_logs', [
        { name: 'ip', definition: 'text' },
        { name: 'user_agent', definition: 'text' },
        { name: 'detail_json', definition: 'text' },
      ]);
    },
  },
  {
    id: '0007_audit_logs_tenant_created_id_idx',
    targetTable: 'audit_logs',
    pg: [
      `CREATE INDEX IF NOT EXISTS audit_logs_tenant_created_id_idx ON audit_logs (tenant_id, created_at, id)`,
    ],
    sqlite: [
      `CREATE INDEX IF NOT EXISTS audit_logs_tenant_created_id_idx ON audit_logs (tenant_id, created_at, id)`,
    ],
  },
  auditLogsForm,
];

const without = (migrations: Migration[], form: Migration): Migration[] => migrations.filter((m) => m !== form);

export const agentDecisionsMigrations: Migration[] = [migration0011AgentDecisions];

/**
 * Core schema shared by every `af-*` service, in one form: `users`, `api_keys`
 * and `audit_logs` carry the shared columns.
 */
export const coreMigrations: Migration[] = [
  ...baseMigrations,
  ...without(without(usersMigrations, usersForm), usersIdentityKey),
  ...without(apiKeysMigrations, apiKeysForm),
  ...without(auditMigrations, auditLogsForm),
  appConfigForm,
  localUsersForm,
  usersForm,
  userSessionsForm,
  apiKeysForm,
  auditLogsForm,
  idempotencyForm,
  eventsForm,
  eventMarksForm,
  eventCursorsForm,
  eventWebhooksForm,
  eventWebhookDeliveriesForm,
  migration0011AgentDecisions,
  localUsersPreferences,
  usersIdentityKey,
];

export interface MigrationResult {
  applied: string[];
  skipped: string[];
  pending?: string[];
}

export async function pendingMigrations(client: DbClient, migrations: Migration[]): Promise<string[]> {
  let ids: string[];
  if (client.backend === 'postgres') {
    const exists = await client.pool.query<{ name: string | null }>("SELECT to_regclass('ran_migrations')::text AS name");
    ids = exists.rows[0]?.name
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

interface MigrationLockState {
  tx: TransactionClient;
  held: boolean;
}

const migrationLockStateKey = Symbol.for('@agent-fabric/core/migration-lock-state.v1');
const migrationLockGlobal = globalThis as typeof globalThis & {
  [migrationLockStateKey]?: AsyncLocalStorage<Map<object, Map<string, MigrationLockState>>>;
};
const migrationLocks = migrationLockGlobal[migrationLockStateKey] ??= new AsyncLocalStorage();

/**
 * Holds a named PostgreSQL session lock across all awaited callback steps.
 * Nested calls and runAdvisoryMigrations with the same pool and lockKey reuse
 * the connection. The callback handle is not an open transaction: migrations
 * retain their own per-step transactions. Await all work before returning.
 * SQLite uses the process-local write mutex, not a cross-process schema lock.
 */
export async function withMigrationLock<T>(
  client: DbClient,
  lockKey: string,
  fn: (tx: TransactionClient) => T | Promise<T>,
): Promise<T> {
  if (client.backend === 'sqlite') {
    return withWriteLock(client, () => fn({ backend: 'sqlite', db: client.db, sqlite: client.sqlite }));
  }
  const held = migrationLocks.getStore()?.get(client.pool)?.get(lockKey);
  if (held?.held) return fn(held.tx);
  const acquired = await connectWithErrorGuard(client.pool);
  const connection = acquired.client;
  let releaseError: boolean | Error | undefined;
  try {
    await connection.query('SET statement_timeout = 0');
    await connection.query('SELECT pg_advisory_lock(hashtext($1))', [lockKey]);
    const tx: TransactionClient = {
      backend: 'postgres',
      db: drizzlePg(connection, { schema: pgSchema }),
      pool: client.pool,
      client: connection,
    };
    const state: MigrationLockState = { tx, held: true };
    const pools = new Map(migrationLocks.getStore());
    pools.set(client.pool, new Map(pools.get(client.pool)).set(lockKey, state));
    try {
      return await migrationLocks.run(pools, () => fn(tx));
    } finally {
      state.held = false;
    }
  } catch (error) {
    releaseError = error instanceof Error ? error : true;
    throw error;
  } finally {
    try {
      await connection.query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey]);
    } catch (unlockErr) {
      if (!releaseError) {
        releaseError = unlockErr instanceof Error ? unlockErr : true;
        throw unlockErr;
      }
    } finally {
      if (!releaseError) {
        try {
          await connection.query('RESET statement_timeout');
        } catch (resetErr) {
          releaseError = resetErr instanceof Error ? resetErr : true;
        }
      }
      acquired.release(releaseError);
    }
  }
}

async function runPgMigrations(client: PgDbClient, options: RunMigrationsOptions): Promise<MigrationResult> {
  const migrations = options.migrations ?? coreMigrations;
  return withMigrationLock(client, options.lockKey ?? 'af_core_migrations', async (tx) => {
    if (tx.backend !== 'postgres') throw new Error('Expected PostgreSQL migration connection');
    const connection = tx.client;
    const found = await connection.query<{ name: string | null }>("SELECT to_regclass('ran_migrations')::text AS name");
    const before = new Set(
      found.rows[0]?.name
        ? (await connection.query<{ id: string }>('SELECT id FROM ran_migrations')).rows.map((row) => row.id)
        : [],
    );
    const misfits: MigrationMisfit[] = [];
    for (const migration of new Set(migrations)) {
      if (!before.has(migration.id) && migration.check) misfits.push(...(await migration.check(tx)));
    }
    if (misfits.length > 0) throw new MigrationValueError(misfits);
    await connection.query('BEGIN');
    try {
      await connection.query("SELECT pg_advisory_xact_lock(0, hashtext('af_core_ran_migrations'))");
      await connection.query(APPLIED_PG);
      await upgradeAppliedPg(connection);
      await connection.query('COMMIT');
    } catch (error) {
      await connection.query('ROLLBACK');
      throw error;
    }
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
        const shape = await checkPgTableShape(connection, migration.targetTable, true);
        if (!shape.matches) {
          throw new TableShapeError(migration.targetTable, shape.differences);
        }
        checkedTables.add(migration.targetTable);
      }
      await connection.query('BEGIN');
      try {
        const satisfied = migration.satisfiedBy
          ? (await connection.query(
              `SELECT 1 FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
              [migration.satisfiedBy.table, migration.satisfiedBy.column],
            )).rows.length > 0
          : false;
        if (!satisfied) {
          for (const statement of migration.pg) await connection.query(statement);
          await migration.run?.(tx, { backend: 'postgres', env: options.env ?? process.env });
        }
        await connection.query('INSERT INTO ran_migrations (id) VALUES ($1)', [migration.id]);
        await connection.query('COMMIT');
        done.add(migration.id);
        applied.push(migration.id);
      } catch (error) {
        await connection.query('ROLLBACK');
        throw stepError(migration.id, error);
      }
    }
    return { applied, skipped };
  });
}

function runSqliteMigrations(client: SqliteDbClient, options: RunMigrationsOptions): MigrationResult {
  const migrations = options.migrations ?? coreMigrations;
  const sqlite = client.sqlite;
  const applied: string[] = [];
  const skipped: string[] = [];

  const hasApplied = Boolean(
    sqlite
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ran_migrations'")
      .get(),
  );
  const done = hasApplied
    ? new Set(
        sqlite
          .prepare<[], { id: string }>('SELECT id FROM ran_migrations')
          .all()
          .map((row) => row.id),
      )
    : new Set<string>();
  const checkedTables = new Set<CoreTableName>();

  const misfits: MigrationMisfit[] = [];
  for (const migration of new Set(migrations)) {
    if (!done.has(migration.id) && migration.check) {
      misfits.push(...(migration.check({ backend: 'sqlite', db: client.db, sqlite }) as MigrationMisfit[]));
    }
  }
  if (misfits.length > 0) throw new MigrationValueError(misfits);

  for (const migration of migrations) {
    if (done.has(migration.id)) {
      skipped.push(migration.id);
      continue;
    }

    const fkWasOn = Boolean(sqlite.pragma('foreign_keys', { simple: true }));
    const disableFk = Boolean(migration.sqliteForeignKeysOff && fkWasOn);
    if (disableFk) {
      sqlite.pragma('foreign_keys = OFF');
    }

    // Set once the step itself starts, so a failure to get the write lock is not blamed on it.
    let inStep = false;
    try {
      let wasApplied = false;
      const applyOne = sqlite.transaction(() => {
        ensureAppliedSqlite(sqlite);
        // Re-check inside the IMMEDIATE write lock so concurrent processes
        // that read `ran_migrations` before committing do not re-apply.
        if (sqlite.prepare('SELECT 1 FROM ran_migrations WHERE id = ?').get(migration.id)) {
          return;
        }
        inStep = true;
        if (migration.targetTable && !checkedTables.has(migration.targetTable)) {
          const shape = checkSqliteTableShape(sqlite, migration.targetTable, true);
          if (!shape.matches) {
            throw new TableShapeError(migration.targetTable, shape.differences);
          }
          checkedTables.add(migration.targetTable);
        }
        const satisfied = migration.satisfiedBy
          ? Boolean(
              sqlite
                .prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?')
                .get(migration.satisfiedBy.table, migration.satisfiedBy.column),
            )
          : false;
        if (!satisfied) for (const statement of migration.sqlite) sqlite.exec(statement);
        const result = satisfied ? undefined : migration.run?.(
          { backend: 'sqlite', db: client.db, sqlite },
          { backend: 'sqlite', env: options.env ?? process.env },
        );
        if (result && typeof (result as { then?: unknown }).then === 'function') {
          void Promise.resolve(result).catch(() => {});
          throw new Error(`SQLite migration ${migration.id} run must be synchronous`);
        }
        if (migration.sqliteForeignKeysOff) {
          const fkViolations = sqlite.prepare('PRAGMA foreign_key_check').all() as Array<{
            table: string;
            rowid: number;
            parent: string;
            fkid: number;
          }>;
          if (fkViolations.length > 0) {
            const details = fkViolations
              .slice(0, 5)
              .map((v) => `${v.table}(rowid=${v.rowid} -> ${v.parent})`)
              .join(', ');
            throw new Error(
              `SQLite migration ${migration.id} failed PRAGMA foreign_key_check: ${details}`,
            );
          }
        }
        sqlite.prepare('INSERT INTO ran_migrations (id, applied_at) VALUES (?, ?)').run(migration.id, Date.now());
        wasApplied = true;
      });

      applyOne.immediate();
      done.add(migration.id);
      if (wasApplied) {
        applied.push(migration.id);
      } else {
        skipped.push(migration.id);
      }
    } catch (error) {
      throw inStep ? stepError(migration.id, error) : error;
    } finally {
      if (disableFk) {
        sqlite.pragma('foreign_keys = ON');
      }
    }
  }
  return { applied, skipped };
}

/**
 * Applies pending migrations under an advisory lock. Safe to call from every
 * replica on boot; only the lock holder applies, the rest see them as applied.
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
  try {
    return client.backend === 'postgres' ? await runPgMigrations(client, options) : runSqliteMigrations(client, options);
  } catch (error) {
    if (error instanceof MigrationError) logMigrationError(error);
    throw error;
  }
}
