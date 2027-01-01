import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { ConnectionOptions } from 'node:tls';
import { getEnvInt, getEnvOrFile } from '../config/env.js';
import { resolveRedisConfig } from '../cache/config.js';
import { noteLocalState } from '../config/localState.js';
import { assertHaTopology, resolveHaTopology } from './topology.js';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Database as BetterSqliteDatabase } from 'better-sqlite3';
import type { Pool, PoolConfig } from 'pg';
import * as pgSchema from './schema.pg.js';
import * as sqliteSchema from './schema.sqlite.js';
import type {
  PgTransactionClient,
  SqliteTransactionClient,
  TransactionClient,
  WithTransactionOptions,
} from './transaction.js';
import { redactDbError } from './errors.js';

/**
 * Dual-backend database client.
 *
 * PostgreSQL is the primary backend and is selected whenever `DATABASE_URL` is
 * present (inline or via `DATABASE_URL_FILE`) or `DB_BACKEND=postgres`. Only
 * when neither is configured does the standalone SQLite fallback activate, for
 * development and tests; with `NODE_ENV=production` it is refused. A PostgreSQL
 * deployment never opens — or even imports — the native SQLite driver.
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
  /** Let the process exit while pool clients are idle (`pg` default `false`). */
  allowExitOnIdle?: boolean;
}

/** A service's own Drizzle tables and relations, keyed by export name. */
export type ServiceSchema = Record<string, unknown>;

/** The default: a client with core's schema only. */
export type NoServiceSchema = Record<never, never>;

export interface PgDbClient<TSchema extends ServiceSchema = NoServiceSchema> {
  readonly backend: 'postgres';
  readonly db: NodePgDatabase<typeof pgSchema & TSchema>;
  readonly pool: Pool;
  /** Read-replica handle when `DATABASE_READ_URL` is set, else `null`. */
  readonly readDb: NodePgDatabase<typeof pgSchema & TSchema> | null;
  readonly readPool: Pool | null;
  close(): Promise<void>;
}

export interface SqliteDbClient<TSchema extends ServiceSchema = NoServiceSchema> {
  readonly backend: 'sqlite';
  readonly db: BetterSQLite3Database<typeof sqliteSchema & TSchema>;
  readonly sqlite: BetterSqliteDatabase;
  readonly path: string;
  close(): void;
}

export type DbClient<
  TPgSchema extends ServiceSchema = NoServiceSchema,
  TSqliteSchema extends ServiceSchema = NoServiceSchema,
> = PgDbClient<TPgSchema> | SqliteDbClient<TSqliteSchema>;

export interface CreateDbClientOptions<
  TPgSchema extends ServiceSchema = NoServiceSchema,
  TSqliteSchema extends ServiceSchema = NoServiceSchema,
> {
  /**
   * The service's PostgreSQL Drizzle schema, merged with core's on `db`,
   * `readDb` and transactions. A key that core uses for something else is refused.
   */
  pgSchema?: TPgSchema;
  /** As `pgSchema`, for the SQLite backend. */
  sqliteSchema?: TSqliteSchema;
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
   * Require PostgreSQL and Redis when `HA_MODE`/`REPLICAS>1` declare several replicas.
   * Defaults to `true`; set `false` only for tests or migration tooling.
   */
  assertHa?: boolean;
}

function mergeSchema<TCore extends ServiceSchema, TService extends ServiceSchema>(
  core: TCore,
  service: TService | undefined,
  option: 'pgSchema' | 'sqliteSchema',
): TCore & TService {
  const clashes = Object.entries(service ?? {})
    .filter(([key, value]) => Object.hasOwn(core, key) && core[key] !== value)
    .map(([key]) => key);
  if (clashes.length > 0) {
    throw new Error(`${option} reuses core schema keys: ${clashes.join(', ')}`);
  }
  return { ...core, ...service } as TCore & TService;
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

/** HA needs both PostgreSQL and Redis. The cache settings are read only then. */
function assertHaBackends(backend: DbBackend, env: NodeJS.ProcessEnv): void {
  const cache = resolveHaTopology(env).required ? resolveRedisConfig(env).backend : undefined;
  assertHaTopology({ backend, cache, env });
}

/**
 * Start check for a service with a database. In production it throws when HA is
 * required without PostgreSQL and Redis, and warns when the settings select
 * SQLite, which is on local disk. `createDbClient` does both too.
 */
export function assertProductionDatabase(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return;
  const backend = resolveBackend(env);
  assertHaBackends(backend, env);
  if (backend === 'sqlite') noteLocalState(env, 'database');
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

/**
 * The SSL parameters (`sslmode`, `ssl`, `sslrootcert`, `sslcert`, `sslkey`) set in a
 * PostgreSQL URL or key=value connection string, lower-cased. `createDbClient`
 * refuses an address with any of them together with `pool.ssl` or `DB_SSL`.
 */
export function findSslAddressParams(connectionString: string): string[] {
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
): Pick<
  PoolConfig,
  'max' | 'connectionTimeoutMillis' | 'idleTimeoutMillis' | 'statement_timeout' | 'ssl' | 'allowExitOnIdle'
> {
  const max = options.pool?.max ?? options.poolMax ?? getEnvInt('DB_POOL_MAX', 10, env);
  const connectionTimeoutMillis = options.pool?.connectTimeoutMs ?? getEnvInt('DB_CONNECT_TIMEOUT_MS', 10_000, env);
  const idleTimeoutMillis = options.pool?.idleTimeoutMs ?? getEnvInt('DB_IDLE_TIMEOUT_MS', 30_000, env);
  const statementTimeoutMs = options.pool?.statementTimeoutMs ?? getEnvInt('DB_STATEMENT_TIMEOUT_MS', 0, env);
  const ssl = resolvePgSsl(options, env);
  const allowExitOnIdle = options.pool?.allowExitOnIdle;

  return {
    max,
    connectionTimeoutMillis,
    idleTimeoutMillis,
    ...(statementTimeoutMs > 0 ? { statement_timeout: statementTimeoutMs } : {}),
    ...(ssl !== undefined ? { ssl } : {}),
    ...(allowExitOnIdle !== undefined ? { allowExitOnIdle } : {}),
  };
}

async function createPgClient<TSchema extends ServiceSchema>(
  options: CreateDbClientOptions<TSchema, ServiceSchema>,
  env: NodeJS.ProcessEnv,
): Promise<PgDbClient<TSchema>> {
  const schema = mergeSchema(pgSchema, options.pgSchema, 'pgSchema');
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
      console.warn(`[db] ${role} pool error: ${redactDbError(error)}`);
    });

  const pool = new pg.Pool({ ...address, ...poolSettings });
  pool.on('error', (error: Error) => handlePoolError(error, 'primary'));
  const db = drizzle(pool, { schema });

  let readPool: Pool | null = null;
  let readDb: NodePgDatabase<typeof schema> | null = null;
  if (readConnectionString !== undefined && readConnectionString !== address.connectionString) {
    readPool = new pg.Pool({ connectionString: readConnectionString, ...poolSettings });
    readPool.on('error', (error: Error) => handlePoolError(error, 'read'));
    readDb = drizzle(readPool, { schema });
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

const SQLITE_WAL_RETRY_INTERVAL_MS = 50;
const SQLITE_WAL_RETRY_TIMEOUT_MS = 5000;

function isSqliteBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  const { code } = error as { code?: unknown };
  return typeof code === 'string' && (code === 'SQLITE_BUSY' || code.startsWith('SQLITE_BUSY_'));
}

async function ensureWalMode(sqlite: BetterSqliteDatabase): Promise<void> {
  const deadline = Date.now() + SQLITE_WAL_RETRY_TIMEOUT_MS;
  for (;;) {
    try {
      const mode = sqlite.pragma('journal_mode', { simple: true });
      if (typeof mode === 'string' && mode.toLowerCase() === 'wal') {
        return;
      }
      sqlite.pragma('journal_mode = WAL');
      return;
    } catch (error) {
      if (!isSqliteBusyError(error) || Date.now() >= deadline) {
        throw error;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, SQLITE_WAL_RETRY_INTERVAL_MS));
    }
  }
}

async function createSqliteClient<TSchema extends ServiceSchema>(
  options: CreateDbClientOptions<ServiceSchema, TSchema>,
  env: NodeJS.ProcessEnv,
): Promise<SqliteDbClient<TSchema>> {
  const schema = mergeSchema(sqliteSchema, options.sqliteSchema, 'sqliteSchema');
  const path = resolveSqlitePath(env, options);
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }

  const { default: BetterSqlite } = await import('better-sqlite3');
  const { drizzle } = await import('drizzle-orm/better-sqlite3');

  const sqlite = new BetterSqlite(path);
  try {
    sqlite.pragma('busy_timeout = 5000');
    await ensureWalMode(sqlite);
    sqlite.pragma('foreign_keys = ON');
  } catch (error) {
    sqlite.close();
    throw error;
  }

  return {
    backend: 'sqlite',
    db: drizzle(sqlite, { schema }),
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
export async function createDbClient<
  TPgSchema extends ServiceSchema = NoServiceSchema,
  TSqliteSchema extends ServiceSchema = NoServiceSchema,
>(options: CreateDbClientOptions<TPgSchema, TSqliteSchema> = {}): Promise<DbClient<TPgSchema, TSqliteSchema>> {
  const env = options.env ?? process.env;
  const backend = resolveBackend(env, options);
  if (options.assertHa !== false) {
    assertHaBackends(backend, env);
  }
  if (backend === 'sqlite') noteLocalState(env, 'database');
  return backend === 'postgres' ? createPgClient(options, env) : createSqliteClient(options, env);
}

/**
 * A view of `client` whose `close()` does nothing, for code that closes the client
 * it is given. The owner still closes the original.
 */
export function borrowDbClient<TClient extends DbClient<ServiceSchema, ServiceSchema>>(client: TClient): TClient {
  const close = client.backend === 'postgres' ? async () => {} : () => {};
  return { ...client, close };
}

export type CreateDbSingletonOptions<
  TPgSchema extends ServiceSchema = NoServiceSchema,
  TSqliteSchema extends ServiceSchema = NoServiceSchema,
> = CreateDbClientOptions<TPgSchema, TSqliteSchema> & {
  /** Names the shared connection: helpers with the same key in one process share it. */
  globalKey: string;
  /** Opens the client instead of `createDbClient(options)`; the other client options are then not used. */
  open?: () => Promise<DbClient<TPgSchema, TSqliteSchema>>;
};

export interface DbSingleton<
  TPgSchema extends ServiceSchema = NoServiceSchema,
  TSqliteSchema extends ServiceSchema = NoServiceSchema,
> {
  /** Opens the client once; concurrent and later calls get the same one. A failed open is retried on the next call. */
  connectDb(): Promise<DbClient<TPgSchema, TSqliteSchema>>;
  /** Closes the client, also one that is still opening. Close errors are logged, not thrown. */
  closeDbConnections(): Promise<void>;
  /** The connected client. Like every accessor below, it throws before `connectDb()` has resolved. */
  getCoreDbClient(): DbClient<TPgSchema, TSqliteSchema>;
  getSqliteInstance(): BetterSqliteDatabase;
  getSqliteDb(): SqliteDbClient<TSqliteSchema>['db'];
  getPgPool(): Pool;
  /** The read-replica pool, or the primary pool without a replica. */
  getPgReadPool(): Pool;
  getPgDb(): PgDbClient<TPgSchema>['db'];
  /** The read-replica handle, or the primary handle without a replica. */
  getPgReadDb(): PgDbClient<TPgSchema>['db'];
  /** The Drizzle handle of a PostgreSQL transaction, typed with the service schema. */
  getTxPgDb(tx: TransactionClient | PgTransactionClient<TPgSchema>): PgDbClient<TPgSchema>['db'];
  getTxSqliteDb(tx: TransactionClient | SqliteTransactionClient<TSqliteSchema>): SqliteDbClient<TSqliteSchema>['db'];
  /** `withTransaction` on the connected client. */
  withDbTransaction<TResult>(
    fn: (tx: PgTransactionClient<TPgSchema> | SqliteTransactionClient<TSqliteSchema>) => Promise<TResult> | TResult,
    options?: WithTransactionOptions,
  ): Promise<TResult>;
}

/**
 * One database connection per process for a service. The state lives on
 * `globalThis`, so Next.js hot reload and separate route bundles share it.
 */
export function createDbSingleton<
  TPgSchema extends ServiceSchema = NoServiceSchema,
  TSqliteSchema extends ServiceSchema = NoServiceSchema,
>(options: CreateDbSingletonOptions<TPgSchema, TSqliteSchema>): DbSingleton<TPgSchema, TSqliteSchema> {
  type Client = DbClient<TPgSchema, TSqliteSchema>;
  interface State {
    client: Client | null;
    connect: Promise<Client> | null;
  }

  const { globalKey } = options;
  const open = options.open ?? (() => createDbClient<TPgSchema, TSqliteSchema>(options));
  const key = Symbol.for(globalKey);
  const shared = globalThis as typeof globalThis & { [key: symbol]: State | undefined };
  const state: State = (shared[key] ??= { client: null, connect: null });

  function connectDb(): Promise<Client> {
    if (state.connect) return state.connect;
    const pending: Promise<Client> = (async () => open())().then(
      (client) => {
        // A close that ran meanwhile owns this client; do not publish it.
        if (state.connect === pending) state.client = client;
        return client;
      },
      (error: unknown) => {
        if (state.connect === pending) state.connect = null;
        throw error;
      },
    );
    state.connect = pending;
    return pending;
  }

  async function closeDbConnections(): Promise<void> {
    const { client, connect } = state;
    state.client = null;
    state.connect = null;
    // A failed open has nothing to close; its error goes to the connectDb caller.
    const opened = client ?? (await connect?.catch(() => null));
    try {
      await opened?.close();
    } catch (error) {
      console.warn(`[db] close failed: ${redactDbError(error)}`);
    }
  }

  function getCoreDbClient(): Client {
    if (!state.client) {
      throw new Error(`Database "${globalKey}" is not connected: await connectDb() first`);
    }
    return state.client;
  }

  function sqliteClient(): SqliteDbClient<TSqliteSchema> {
    const client = getCoreDbClient();
    if (client.backend !== 'sqlite') {
      throw new Error(`Database "${globalKey}" uses ${client.backend}, not sqlite`);
    }
    return client;
  }

  function pgClient(): PgDbClient<TPgSchema> {
    const client = getCoreDbClient();
    if (client.backend !== 'postgres') {
      throw new Error(`Database "${globalKey}" uses ${client.backend}, not postgres`);
    }
    return client;
  }

  function txDb(tx: { readonly backend: DbBackend; readonly db: unknown }, backend: DbBackend): unknown {
    getCoreDbClient();
    if (tx.backend !== backend) {
      throw new Error(`Transaction of database "${globalKey}" uses ${tx.backend}, not ${backend}`);
    }
    return tx.db;
  }

  return {
    connectDb,
    closeDbConnections,
    getCoreDbClient,
    getSqliteInstance: () => sqliteClient().sqlite,
    getSqliteDb: () => sqliteClient().db,
    getPgPool: () => pgClient().pool,
    getPgReadPool: () => pgClient().readPool ?? pgClient().pool,
    getPgDb: () => pgClient().db,
    getPgReadDb: () => pgClient().readDb ?? pgClient().db,
    getTxPgDb: (tx) => txDb(tx, 'postgres') as PgDbClient<TPgSchema>['db'],
    getTxSqliteDb: (tx) => txDb(tx, 'sqlite') as SqliteDbClient<TSqliteSchema>['db'],
    async withDbTransaction(fn, transactionOptions) {
      const client = getCoreDbClient();
      // Loaded on use: transaction.js imports the PostgreSQL driver.
      const { withTransaction } = await import('./transaction.js');
      // TypeScript cannot relate the generic service schemas to core's transaction types.
      return withTransaction(
        client as unknown as DbClient,
        fn as unknown as (tx: TransactionClient) => Promise<Awaited<ReturnType<typeof fn>>>,
        transactionOptions,
      );
    },
  };
}

export { pgSchema, sqliteSchema };
