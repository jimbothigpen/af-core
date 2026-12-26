import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { getEnvOrFile } from '../config/env.js';
import { assertHaTopology } from './topology.js';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Database as BetterSqliteDatabase } from 'better-sqlite3';
import type { Pool } from 'pg';
import * as pgSchema from './schema.pg.js';
import * as sqliteSchema from './schema.sqlite.js';

/**
 * Dual-backend database client.
 *
 * PostgreSQL is the primary backend and is selected whenever `DATABASE_URL` is
 * present (inline or via `DATABASE_URL_FILE`) or `DB_BACKEND=postgres`. Only
 * when neither is configured does the standalone SQLite fallback activate, so
 * a hosted deployment never opens — or even imports — the native SQLite
 * driver.
 */

export type DbBackend = 'postgres' | 'sqlite';

export interface PgDbClient {
  readonly backend: 'postgres';
  readonly db: NodePgDatabase<typeof pgSchema>;
  readonly pool: Pool;
  /** Read-replica handle when `DATABASE_READ_URL` is set, else `null`. */
  readonly readDb: NodePgDatabase<typeof pgSchema> | null;
  readonly readPool: Pool | null;
  close(): Promise<void>;
}

export interface SqliteDbClient {
  readonly backend: 'sqlite';
  readonly db: BetterSQLite3Database<typeof sqliteSchema>;
  readonly sqlite: BetterSqliteDatabase;
  readonly path: string;
  close(): void;
}

export type DbClient = PgDbClient | SqliteDbClient;

export interface CreateDbClientOptions {
  env?: NodeJS.ProcessEnv;
  /** Explicit backend override; wins over the environment. */
  backend?: DbBackend;
  databaseUrl?: string;
  readUrl?: string;
  /** SQLite file path; defaults to `${DATA_DIR}/data/db.sqlite`. */
  sqlitePath?: string;
  dataDir?: string;
  /** Max connections for the primary pool. */
  poolMax?: number;
  /** Disable read-replica wiring even when `DATABASE_READ_URL` is set. */
  useReadReplica?: boolean;
  /**
   * Refuse to open SQLite when `HA_MODE`/`REPLICAS>1` requires a shared store.
   * Defaults to `true`; set `false` only for tests or migration tooling.
   */
  assertHa?: boolean;
}

export function resolveBackend(env: NodeJS.ProcessEnv = process.env, options: CreateDbClientOptions = {}): DbBackend {
  if (options.backend !== undefined) {
    const explicit = String(options.backend).trim().toLowerCase();
    if (explicit !== 'postgres' && explicit !== 'sqlite') {
      throw new Error(`Unknown database backend: ${String(options.backend)}`);
    }
    if (explicit === 'sqlite' && options.databaseUrl && options.databaseUrl.trim() !== '') {
      throw new Error('Cannot set both databaseUrl and backend=sqlite');
    }
    return explicit;
  }

  const rawEnvBackend = env.DB_BACKEND?.trim().toLowerCase();
  const url = options.databaseUrl ?? getEnvOrFile('DATABASE_URL', env);
  const hasUrl = Boolean(url && url.trim() !== '');

  if (rawEnvBackend !== undefined && rawEnvBackend !== '') {
    if (rawEnvBackend !== 'postgres' && rawEnvBackend !== 'sqlite') {
      throw new Error(`Unknown DB_BACKEND: ${env.DB_BACKEND}`);
    }
    if (rawEnvBackend === 'sqlite' && hasUrl) {
      throw new Error('DATABASE_URL cannot be set together with DB_BACKEND=sqlite');
    }
    return rawEnvBackend;
  }

  return hasUrl ? 'postgres' : 'sqlite';
}

export function resolveSqlitePath(env: NodeJS.ProcessEnv = process.env, options: CreateDbClientOptions = {}): string {
  if (options.sqlitePath) {
    if (options.sqlitePath === ':memory:') return ':memory:';
    // turbopackIgnore: the SQLite path is a runtime value (never a bundler input).
    return isAbsolute(options.sqlitePath) ? options.sqlitePath : resolve(/* turbopackIgnore: true */ options.sqlitePath);
  }
  const dataDir = options.dataDir ?? getEnvOrFile('DATA_DIR', env) ?? process.cwd();
  return resolve(/* turbopackIgnore: true */ join(dataDir, 'data', 'db.sqlite'));
}

async function createPgClient(options: CreateDbClientOptions, env: NodeJS.ProcessEnv): Promise<PgDbClient> {
  const connectionString = options.databaseUrl ?? getEnvOrFile('DATABASE_URL', env);
  if (!connectionString || connectionString.trim() === '') {
    throw new Error('DB_BACKEND=postgres requires DATABASE_URL (or DATABASE_URL_FILE)');
  }
  const { default: pg } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');

  const pool = new pg.Pool({ connectionString, max: options.poolMax ?? 10 });
  const db = drizzle(pool, { schema: pgSchema });

  const readConnectionString =
    options.useReadReplica === false ? undefined : (options.readUrl ?? getEnvOrFile('DATABASE_READ_URL', env));

  let readPool: Pool | null = null;
  let readDb: NodePgDatabase<typeof pgSchema> | null = null;
  if (readConnectionString && readConnectionString.trim() !== '' && readConnectionString !== connectionString) {
    readPool = new pg.Pool({ connectionString: readConnectionString, max: options.poolMax ?? 10 });
    readDb = drizzle(readPool, { schema: pgSchema });
  }

  return {
    backend: 'postgres',
    db,
    pool,
    readDb,
    readPool,
    async close() {
      await Promise.all([pool.end(), readPool?.end() ?? Promise.resolve()]);
    },
  };
}

async function createSqliteClient(options: CreateDbClientOptions, env: NodeJS.ProcessEnv): Promise<SqliteDbClient> {
  const path = resolveSqlitePath(env, options);
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }

  const { default: BetterSqlite } = await import('better-sqlite3');
  const { drizzle } = await import('drizzle-orm/better-sqlite3');

  const sqlite = new BetterSqlite(path);
  try {
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('foreign_keys = ON');
    sqlite.pragma('busy_timeout = 5000');
  } catch (error) {
    sqlite.close();
    throw error;
  }

  return {
    backend: 'sqlite',
    db: drizzle(sqlite, { schema: sqliteSchema }),
    sqlite,
    path,
    close() {
      sqlite.close();
    },
  };
}

/**
 * Creates the appropriate client for the current environment. SQLite is never
 * imported or opened when PostgreSQL is configured.
 */
export async function createDbClient(options: CreateDbClientOptions = {}): Promise<DbClient> {
  const env = options.env ?? process.env;
  const backend = resolveBackend(env, options);
  if (options.assertHa !== false) {
    assertHaTopology({ backend, env });
  }
  return backend === 'postgres' ? createPgClient(options, env) : createSqliteClient(options, env);
}

export { pgSchema, sqliteSchema };
