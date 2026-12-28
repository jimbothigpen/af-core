import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { ConnectionOptions } from 'node:tls';
import { getEnvInt, getEnvOrFile } from '../config/env.js';
import { assertHaTopology } from './topology.js';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Database as BetterSqliteDatabase } from 'better-sqlite3';
import type { Pool, PoolConfig } from 'pg';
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

export type DbSslMode = 'disable' | 'require' | 'verify-full';

export interface PgPoolOptions {
  /** Max connections in the pool (default 10; env `DB_POOL_MAX`). */
  max?: number;
  /** Connection timeout in ms (default 10000; env `DB_CONNECT_TIMEOUT_MS`). */
  connectTimeoutMs?: number;
  /** Idle client timeout in ms (default 30000; env `DB_IDLE_TIMEOUT_MS`). */
  idleTimeoutMs?: number;
  /** Statement timeout in ms, 0 = off (default 0; env `DB_STATEMENT_TIMEOUT_MS`). */
  statementTimeoutMs?: number;
  /** SSL mode or TLS options (env `DB_SSL` = disable | require | verify-full, `DB_SSL_CA_FILE`). */
  ssl?: boolean | DbSslMode | ConnectionOptions;
}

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
  backend?: DbBackend | 'pg' | 'postgresql';
  databaseUrl?: string;
  readUrl?: string;
  /** Connection parts (used only when no `databaseUrl` / `DATABASE_URL` is set). */
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  /** SQLite file path; defaults to `${DATA_DIR}/data/db.sqlite`. */
  sqlitePath?: string;
  dataDir?: string;
  /** Max connections for the primary pool (kept for backwards compatibility; prefer `pool.max`). */
  poolMax?: number;
  /** PostgreSQL pool limits and SSL options. */
  pool?: PgPoolOptions;
  /** Called when an idle pool client emits an `error` event. Defaults to `console.warn`. */
  onPoolError?: (error: Error, role: 'primary' | 'read') => void;
  /** Disable read-replica wiring even when `DATABASE_READ_URL` is set. */
  useReadReplica?: boolean;
  /**
   * Refuse to open SQLite when `HA_MODE`/`REPLICAS>1` requires a shared store.
   * Defaults to `true`; set `false` only for tests or migration tooling.
   */
  assertHa?: boolean;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function normalizeBackend(raw: string): DbBackend | undefined {
  switch (raw.trim().toLowerCase()) {
    case 'postgres':
    case 'postgresql':
    case 'pg':
      return 'postgres';
    case 'sqlite':
      return 'sqlite';
    default:
      return undefined;
  }
}

function hasOptionAddressParts(options: CreateDbClientOptions): boolean {
  return (
    nonEmpty(options.host) !== undefined ||
    options.port !== undefined ||
    nonEmpty(options.database) !== undefined ||
    nonEmpty(options.user) !== undefined ||
    nonEmpty(options.password) !== undefined
  );
}

function hasEnvAddressParts(env: NodeJS.ProcessEnv): boolean {
  return (
    nonEmpty(getEnvOrFile('DB_HOST', env)) !== undefined ||
    nonEmpty(getEnvOrFile('DB_PORT', env)) !== undefined ||
    nonEmpty(getEnvOrFile('DB_NAME', env)) !== undefined ||
    nonEmpty(getEnvOrFile('DB_USER', env)) !== undefined ||
    nonEmpty(getEnvOrFile('DB_PASSWORD', env)) !== undefined
  );
}

export function resolveBackend(env: NodeJS.ProcessEnv = process.env, options: CreateDbClientOptions = {}): DbBackend {
  if (options.backend !== undefined) {
    const explicit = normalizeBackend(String(options.backend));
    if (!explicit) {
      throw new Error(`Unknown database backend: ${String(options.backend)}`);
    }
    if (explicit === 'sqlite' && ((options.databaseUrl && options.databaseUrl.trim() !== '') || hasOptionAddressParts(options))) {
      throw new Error('Cannot set both databaseUrl/connection parts and backend=sqlite');
    }
    return explicit;
  }

  const rawEnvBackend = nonEmpty(getEnvOrFile('DB_BACKEND', env));
  const url = options.databaseUrl ?? getEnvOrFile('DATABASE_URL', env);
  const hasUrl = Boolean(url && url.trim() !== '');
  const hasParts = hasOptionAddressParts(options) || hasEnvAddressParts(env);

  if (rawEnvBackend !== undefined) {
    const normalized = normalizeBackend(rawEnvBackend);
    if (!normalized) {
      throw new Error(`Unknown DB_BACKEND: ${rawEnvBackend}`);
    }
    if (normalized === 'sqlite' && (hasUrl || hasParts)) {
      throw new Error('DATABASE_URL or connection parts cannot be set together with DB_BACKEND=sqlite');
    }
    return normalized;
  }

  return hasUrl || hasParts ? 'postgres' : 'sqlite';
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

function parsePort(raw: string | number | undefined, source: string): number | undefined {
  if (raw === undefined) return undefined;
  const num = typeof raw === 'number' ? raw : Number(raw.trim());
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`Invalid ${source}: ${String(raw)}`);
  }
  return num;
}

function resolvePgAddress(
  options: CreateDbClientOptions,
  env: NodeJS.ProcessEnv,
): Pick<PoolConfig, 'connectionString' | 'host' | 'port' | 'database' | 'user' | 'password'> {
  const connectionString = nonEmpty(options.databaseUrl ?? getEnvOrFile('DATABASE_URL', env));
  const host = nonEmpty(options.host) ?? nonEmpty(getEnvOrFile('DB_HOST', env));
  const port =
    options.port !== undefined
      ? parsePort(options.port, 'options.port')
      : parsePort(nonEmpty(getEnvOrFile('DB_PORT', env)), 'DB_PORT');
  const database = nonEmpty(options.database) ?? nonEmpty(getEnvOrFile('DB_NAME', env));
  const user = nonEmpty(options.user) ?? nonEmpty(getEnvOrFile('DB_USER', env));
  const password = options.password !== undefined ? options.password : nonEmpty(getEnvOrFile('DB_PASSWORD', env));

  const hasParts =
    host !== undefined || port !== undefined || database !== undefined || user !== undefined || password !== undefined;

  if (connectionString !== undefined && hasParts) {
    throw new Error('Cannot set both DATABASE_URL/databaseUrl and connection parts (host, port, database, user, password)');
  }
  if (connectionString !== undefined) {
    return { connectionString };
  }
  if (hasParts) {
    return {
      ...(host !== undefined ? { host } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(database !== undefined ? { database } : {}),
      ...(user !== undefined ? { user } : {}),
      ...(password !== undefined ? { password } : {}),
    };
  }
  throw new Error('DB_BACKEND=postgres requires DATABASE_URL (or DATABASE_URL_FILE) or connection parts');
}

function readSslCaFile(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new Error(`Failed to read DB_SSL_CA_FILE: ${path}`);
  }
}

const SSL_ADDRESS_PARAMS = ['sslmode', 'ssl', 'sslrootcert', 'sslcert', 'sslkey'] as const;

function findSslAddressParams(connectionString: string): string[] {
  const found = new Set<string>();
  try {
    const parsed = new URL(connectionString);
    for (const key of parsed.searchParams.keys()) {
      const lower = key.toLowerCase();
      if ((SSL_ADDRESS_PARAMS as readonly string[]).includes(lower)) {
        found.add(lower);
      }
    }
    return [...found];
  } catch {
    // Fallback for libpq key=value connection strings (e.g. "host=localhost sslmode=disable")
    const pattern = /(?:^|[?&\s])(sslmode|ssl|sslrootcert|sslcert|sslkey)\s*=/gi;
    for (const match of connectionString.matchAll(pattern)) {
      if (match[1]) {
        found.add(match[1].toLowerCase());
      }
    }
    return [...found];
  }
}

function assertNoSslAddressConflict(
  options: CreateDbClientOptions,
  env: NodeJS.ProcessEnv,
  mainConnectionString: string | undefined,
  readConnectionString: string | undefined,
): void {
  const sslSource =
    options.pool?.ssl !== undefined
      ? 'pool.ssl'
      : nonEmpty(getEnvOrFile('DB_SSL', env)) !== undefined
        ? 'DB_SSL'
        : undefined;
  if (sslSource === undefined) return;

  if (mainConnectionString !== undefined) {
    const params = findSslAddressParams(mainConnectionString);
    if (params.length > 0) {
      const addrName = options.databaseUrl !== undefined ? 'databaseUrl' : 'DATABASE_URL';
      throw new Error(`Cannot set ${sslSource} together with ${params.join(', ')} in ${addrName}`);
    }
  }

  if (readConnectionString !== undefined) {
    const params = findSslAddressParams(readConnectionString);
    if (params.length > 0) {
      const addrName = options.readUrl !== undefined ? 'readUrl' : 'DATABASE_READ_URL';
      throw new Error(`Cannot set ${sslSource} together with ${params.join(', ')} in ${addrName}`);
    }
  }
}

function mapSslMode(mode: string, caPath: string | undefined, source: string): boolean | ConnectionOptions {
  switch (mode.trim().toLowerCase()) {
    case 'disable':
      return false;
    case 'require':
      return caPath
        ? { rejectUnauthorized: true, ca: readSslCaFile(caPath), checkServerIdentity: () => undefined }
        : { rejectUnauthorized: false };
    case 'verify-full':
      return { rejectUnauthorized: true, ...(caPath ? { ca: readSslCaFile(caPath) } : {}) };
    default:
      throw new Error(`Invalid ${source}: "${mode}" (expected disable, require, or verify-full)`);
  }
}

function resolvePgSsl(options: CreateDbClientOptions, env: NodeJS.ProcessEnv): boolean | ConnectionOptions | undefined {
  const caPath = nonEmpty(getEnvOrFile('DB_SSL_CA_FILE', env));
  const optSsl = options.pool?.ssl;
  if (optSsl !== undefined) {
    if (typeof optSsl === 'string') {
      return mapSslMode(optSsl, caPath, 'pool.ssl');
    }
    return optSsl;
  }

  const envSsl = nonEmpty(getEnvOrFile('DB_SSL', env));
  if (envSsl !== undefined) {
    return mapSslMode(envSsl, caPath, 'DB_SSL');
  }
  if (caPath !== undefined) {
    return { rejectUnauthorized: true, ca: readSslCaFile(caPath) };
  }
  return undefined;
}

function resolvePoolSettings(
  options: CreateDbClientOptions,
  env: NodeJS.ProcessEnv,
): Pick<PoolConfig, 'max' | 'connectionTimeoutMillis' | 'idleTimeoutMillis' | 'statement_timeout' | 'ssl'> {
  const max = options.pool?.max ?? options.poolMax ?? getEnvInt('DB_POOL_MAX', 10, env);
  const connectionTimeoutMillis = options.pool?.connectTimeoutMs ?? getEnvInt('DB_CONNECT_TIMEOUT_MS', 10_000, env);
  const idleTimeoutMillis = options.pool?.idleTimeoutMs ?? getEnvInt('DB_IDLE_TIMEOUT_MS', 30_000, env);
  const statementTimeoutMs = options.pool?.statementTimeoutMs ?? getEnvInt('DB_STATEMENT_TIMEOUT_MS', 0, env);
  const ssl = resolvePgSsl(options, env);

  return {
    max,
    connectionTimeoutMillis,
    idleTimeoutMillis,
    ...(statementTimeoutMs > 0 ? { statement_timeout: statementTimeoutMs } : {}),
    ...(ssl !== undefined ? { ssl } : {}),
  };
}

const OLD_ADDRESS_PARTS = ['DATABASE_HOST', 'DATABASE_PORT', 'DATABASE_NAME', 'DATABASE_USER', 'DATABASE_PASSWORD'];
const SSL_MODES = ['disable', 'require', 'verify-full'];

function without(env: NodeJS.ProcessEnv, names: readonly string[]): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const name of names) {
    delete copy[name];
    delete copy[`${name}_FILE`];
  }
  return copy;
}

/**
 * Old names were not read before, so they must not make a working setup fail: the
 * old address parts give way to `databaseUrl`, and `DATABASE_SSL_MODE` is left
 * out when core does not know its value or an address already sets TLS.
 */
function dropUnusableOldNames(options: CreateDbClientOptions, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = nonEmpty(options.databaseUrl) !== undefined ? without(env, OLD_ADDRESS_PARTS) : env;
  if (nonEmpty(result.DB_SSL) !== undefined || result.DB_SSL_FILE) return result;
  const mode = nonEmpty(getEnvOrFile('DB_SSL', result));
  if (mode === undefined) return result;

  const addresses = [
    options.databaseUrl ?? getEnvOrFile('DATABASE_URL', result),
    options.useReadReplica === false ? undefined : (options.readUrl ?? getEnvOrFile('DATABASE_READ_URL', result)),
  ];
  const usable =
    SSL_MODES.includes(mode.toLowerCase()) &&
    !addresses.some((address) => address !== undefined && findSslAddressParams(address).length > 0);
  if (usable) return result;
  console.warn('[db] DATABASE_SSL_MODE is ignored: unknown mode, or the database address already sets TLS');
  return without(result, ['DATABASE_SSL_MODE']);
}

async function createPgClient(options: CreateDbClientOptions, rawEnv: NodeJS.ProcessEnv): Promise<PgDbClient> {
  const env = dropUnusableOldNames(options, rawEnv);
  const address = resolvePgAddress(options, env);
  const readConnectionString =
    options.useReadReplica === false ? undefined : nonEmpty(options.readUrl ?? getEnvOrFile('DATABASE_READ_URL', env));
  assertNoSslAddressConflict(options, env, address.connectionString, readConnectionString);

  const poolSettings = resolvePoolSettings(options, env);
  const { default: pg } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');

  const handlePoolError =
    options.onPoolError ??
    ((error: Error, role: 'primary' | 'read') => {
      console.warn(`[db] ${role} pool error: ${error.message}`);
    });

  const pool = new pg.Pool({ ...address, ...poolSettings });
  pool.on('error', (error: Error) => handlePoolError(error, 'primary'));
  const db = drizzle(pool, { schema: pgSchema });

  let readPool: Pool | null = null;
  let readDb: NodePgDatabase<typeof pgSchema> | null = null;
  if (readConnectionString !== undefined && readConnectionString !== address.connectionString) {
    readPool = new pg.Pool({ connectionString: readConnectionString, ...poolSettings });
    readPool.on('error', (error: Error) => handlePoolError(error, 'read'));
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
