import { AsyncLocalStorage } from 'node:async_hooks';
import { drizzle as drizzlePg, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { Database as BetterSqliteDatabase } from 'better-sqlite3';
import type { Pool, PoolClient } from 'pg';
import type { DbClient, NoServiceSchema, ServiceSchema, SqliteDbClient } from './client.js';
import { connectWithErrorGuard } from './poolClient.js';
import * as pgSchema from './schema.pg.js';
import type * as sqliteSchema from './schema.sqlite.js';

export type IsolationLevel =
  | 'read uncommitted'
  | 'read committed'
  | 'repeatable read'
  | 'serializable';

const ISOLATION_SQL: Record<IsolationLevel, string> = {
  'read uncommitted': 'READ UNCOMMITTED',
  'read committed': 'READ COMMITTED',
  'repeatable read': 'REPEATABLE READ',
  serializable: 'SERIALIZABLE',
};

export interface WithTransactionOptions {
  isolation?: IsolationLevel;
}

export interface PgTransactionClient<TSchema extends ServiceSchema = NoServiceSchema> {
  readonly backend: 'postgres';
  readonly db: NodePgDatabase<typeof pgSchema & TSchema>;
  readonly pool: Pool;
  readonly client: PoolClient;
}

export interface SqliteTransactionClient<TSchema extends ServiceSchema = NoServiceSchema> {
  readonly backend: 'sqlite';
  readonly db: BetterSQLite3Database<typeof sqliteSchema & TSchema>;
  readonly sqlite: BetterSqliteDatabase;
}

export type TransactionClient = PgTransactionClient | SqliteTransactionClient;

export type TransactionClientFor<TClient extends DbClient | TransactionClient> = TClient extends {
  backend: 'postgres';
}
  ? PgTransactionClient<TClient extends { readonly db: NodePgDatabase<infer S> } ? S : NoServiceSchema>
  : TClient extends { backend: 'sqlite' }
    ? SqliteTransactionClient<TClient extends { readonly db: BetterSQLite3Database<infer S> } ? S : NoServiceSchema>
    : TransactionClient;

interface ActiveTxState {
  txClient: TransactionClient;
  savepointSeq: number;
  active: boolean;
}

interface TransactionState {
  txStorage: AsyncLocalStorage<Map<object, ActiveTxState>>;
  txStates: WeakMap<TransactionClient, ActiveTxState>;
  sqliteMutexes: WeakMap<BetterSqliteDatabase, Promise<void>>;
  /** The locks that the current async call chain holds; `held` turns false on release, also for work it left running. */
  lockStorage: AsyncLocalStorage<Map<BetterSqliteDatabase, { held: boolean }>>;
}

// Bump .v2 when the shared state shape changes; separately bundled entries must agree.
const transactionStateKey = Symbol.for('@agent-fabric/core/transaction-state.v2');
const sharedGlobal = globalThis as typeof globalThis & {
  [transactionStateKey]?: TransactionState;
};
const { txStorage, txStates, sqliteMutexes, lockStorage } = sharedGlobal[transactionStateKey] ??= {
  txStorage: new AsyncLocalStorage<Map<object, ActiveTxState>>(),
  txStates: new WeakMap<TransactionClient, ActiveTxState>(),
  sqliteMutexes: new WeakMap<BetterSqliteDatabase, Promise<void>>(),
  lockStorage: new AsyncLocalStorage<Map<BetterSqliteDatabase, { held: boolean }>>(),
};

function resolveIsolationSql(isolation?: IsolationLevel): string | undefined {
  if (isolation === undefined) return undefined;
  const sql = ISOLATION_SQL[isolation];
  if (!sql) {
    throw new Error(`Unsupported transaction isolation level: ${String(isolation)}`);
  }
  return sql;
}

function getRootKey(client: DbClient | TransactionClient): object {
  return client.backend === 'postgres' ? client.pool : client.sqlite;
}

function isTransactionClient(client: DbClient | TransactionClient): client is TransactionClient {
  return client.backend === 'postgres' ? 'client' in client : !('path' in client);
}

async function withSqliteLock<T>(sqlite: BetterSqliteDatabase, fn: () => Promise<T>): Promise<T> {
  if (lockStorage.getStore()?.get(sqlite)?.held) return fn();
  const prev = sqliteMutexes.get(sqlite) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  sqliteMutexes.set(sqlite, prev.then(() => next, () => next));
  await prev;
  const lock = { held: true };
  try {
    return await lockStorage.run(new Map(lockStorage.getStore()).set(sqlite, lock), fn);
  } finally {
    lock.held = false;
    release();
  }
}

/**
 * Runs `fn`, a write outside a transaction, so that it never lands in the
 * transaction of another request on the same SQLite client. Inside a
 * transaction or another lock of the same call chain it runs at once, as it
 * does on PostgreSQL.
 */
export async function withWriteLock<TResult>(
  client: DbClient | TransactionClient,
  fn: () => Promise<TResult> | TResult,
): Promise<TResult> {
  if (isTransactionClient(client)) {
    const txState = txStates.get(client);
    if (txState && !txState.active) {
      throw new Error('The transaction has already ended');
    }
    return fn();
  }
  if (
    client.backend === 'postgres' ||
    txStorage.getStore()?.get(getRootKey(client))?.active
  ) {
    return fn();
  }
  return withSqliteLock((client as SqliteDbClient).sqlite, async () => fn());
}

async function runInSavepoint<T>(
  state: ActiveTxState,
  fn: (tx: TransactionClient) => Promise<T> | T,
): Promise<T> {
  const sp = `tx_sp_${++state.savepointSeq}`;
  const tx = state.txClient;

  if (tx.backend === 'postgres') {
    await tx.client.query(`SAVEPOINT ${sp}`);
    try {
      const result = await fn(tx);
      await tx.client.query(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      await tx.client.query(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => {});
      await tx.client.query(`RELEASE SAVEPOINT ${sp}`).catch(() => {});
      throw error;
    }
  }

  tx.sqlite.exec(`SAVEPOINT ${sp}`);
  try {
    const result = await fn(tx);
    tx.sqlite.exec(`RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch (error) {
    try {
      tx.sqlite.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      tx.sqlite.exec(`RELEASE SAVEPOINT ${sp}`);
    } catch {
      // Preserve the original callback error if rollback fails.
    }
    throw error;
  }
}

/**
 * Runs `fn` inside a database transaction for either PostgreSQL or SQLite.
 * Nested calls (via the `tx` handle or the same root `client` within the
 * async call chain) automatically use SQL savepoints.
 */
export async function withTransaction<TClient extends DbClient | TransactionClient, TResult>(
  client: TClient,
  fn: (tx: TransactionClientFor<TClient>) => Promise<TResult> | TResult,
  options: WithTransactionOptions = {},
): Promise<TResult> {
  const isolationSql = resolveIsolationSql(options.isolation);
  const rootKey = getRootKey(client);
  const currentMap = txStorage.getStore();
  const rawState = currentMap?.get(rootKey);
  const existingState = rawState?.active ? rawState : undefined;

  if (isTransactionClient(client)) {
    const txState = txStates.get(client);
    if (txState) {
      if (!txState.active) {
        throw new Error('The transaction has already ended');
      }
      return runInSavepoint(
        txState,
        fn as (tx: TransactionClient) => Promise<TResult> | TResult,
      );
    }
    if (existingState) {
      return runInSavepoint(
        existingState,
        fn as (tx: TransactionClient) => Promise<TResult> | TResult,
      );
    }
    throw new Error('The transaction has already ended');
  }

  if (existingState) {
    return runInSavepoint(
      existingState,
      fn as (tx: TransactionClient) => Promise<TResult> | TResult,
    );
  }

  const rootClient = client as DbClient;
  const nextMap = new Map(currentMap);

  if (rootClient.backend === 'postgres') {
    const acquired = await connectWithErrorGuard(rootClient.pool);
    const poolClient = acquired.client;
    const beginSql = isolationSql ? `BEGIN ISOLATION LEVEL ${isolationSql}` : 'BEGIN';
    let releaseError: Error | undefined;
    let state: ActiveTxState | undefined;
    try {
      await poolClient.query(beginSql);
      const txClient: PgTransactionClient = {
        backend: 'postgres',
        // The root handle carries the merged core and service schema.
        db: drizzlePg(poolClient, { schema: (rootClient.db._?.fullSchema as typeof pgSchema | undefined) ?? pgSchema }),
        pool: rootClient.pool,
        client: poolClient,
      };
      state = { txClient, savepointSeq: 0, active: true };
      txStates.set(txClient, state);
      nextMap.set(rootKey, state);
      const result = await txStorage.run(nextMap, () =>
        fn(txClient as TransactionClientFor<TClient>),
      );
      await poolClient.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await poolClient.query('ROLLBACK');
      } catch (rollbackErr) {
        releaseError = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
      }
      throw error;
    } finally {
      if (state) state.active = false;
      acquired.release(releaseError);
    }
  }

  return withSqliteLock(rootClient.sqlite, async () => {
    rootClient.sqlite.exec('BEGIN IMMEDIATE');
    const txClient: SqliteTransactionClient = {
      backend: 'sqlite',
      db: rootClient.db,
      sqlite: rootClient.sqlite,
    };
    const state: ActiveTxState = { txClient, savepointSeq: 0, active: true };
    txStates.set(txClient, state);
    nextMap.set(rootKey, state);
    try {
      const result = await txStorage.run(nextMap, () =>
        fn(txClient as TransactionClientFor<TClient>),
      );
      rootClient.sqlite.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        rootClient.sqlite.exec('ROLLBACK');
      } catch {
        // Preserve the original callback error if rollback fails.
      }
      throw error;
    } finally {
      state.active = false;
    }
  });
}

function assertLockKey(key: string): void {
  if (typeof key !== 'string' || key === '') {
    throw new TypeError('Advisory lock key must be a non-empty string');
  }
}

/**
 * Takes a lock on `key` that lasts until the outermost transaction of `tx` ends.
 * On PostgreSQL it is `pg_advisory_xact_lock(hashtext(key))`, which excludes
 * other processes and replicas of the same database. On SQLite it does nothing:
 * `withTransaction` already runs one transaction at a time per client.
 *
 * `tx` must be the handle of an open `withTransaction`; other handles, such as
 * the one `withKeyedWriteLock` passes, would drop the lock at once and are
 * rejected.
 */
export async function acquireAdvisoryLock(tx: TransactionClient, key: string): Promise<void> {
  assertLockKey(key);
  if (!txStates.get(tx)?.active) {
    throw new Error('acquireAdvisoryLock needs the handle of an open transaction from withTransaction');
  }
  if (tx.backend === 'postgres') {
    await tx.client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
  }
}

/**
 * Runs `fn` in a transaction that holds the advisory lock on `key` (see
 * `acquireAdvisoryLock`). A `DbClient` gets a new transaction through
 * `withTransaction`; a transaction handle is used as it is, and the lock stays
 * held after `fn` returns until that transaction ends.
 *
 * Waiting has no timeout and holds a pool connection. Callers that share one
 * transaction share its lock and do not exclude each other. Keep the default
 * `read committed` isolation: a stricter level can take its snapshot before the
 * wait and so miss what the previous holder committed.
 */
export async function withAdvisoryLock<TClient extends DbClient | TransactionClient, TResult>(
  client: TClient,
  key: string,
  fn: (tx: TransactionClientFor<TClient>) => Promise<TResult> | TResult,
): Promise<TResult> {
  assertLockKey(key);
  const run = async (tx: TransactionClientFor<TClient>) => {
    await acquireAdvisoryLock(tx as TransactionClient, key);
    return fn(tx);
  };
  return isTransactionClient(client)
    ? run(client as DbClient | TransactionClient as TransactionClientFor<TClient>)
    : withTransaction(client, run);
}

export interface KeyedWriteLockOptions {
  /** How long to wait for the lock on PostgreSQL. `0` or `Infinity` waits without limit. Default `30000`. */
  timeoutMs?: number;
}

/** `withKeyedWriteLock` did not get the lock within `timeoutMs`; the callback did not run. */
export class KeyedWriteLockTimeoutError extends Error {
  constructor(
    readonly key: string,
    readonly timeoutMs: number,
  ) {
    super(`Timed out after ${timeoutMs}ms waiting for the write lock on key "${key}"`);
    this.name = 'KeyedWriteLockTimeoutError';
  }
}

const DEFAULT_KEYED_LOCK_TIMEOUT_MS = 30_000;
const MAX_LOCK_POLL_MS = 250;
const MAX_TIMER_MS = 2_147_483_647;

interface KeyedLockState {
  tx: PgTransactionClient;
  held: boolean;
}

const keyedLockStateKey = Symbol.for('@agent-fabric/core/keyed-lock-state.v1');
const keyedLockGlobal = globalThis as typeof globalThis & {
  [keyedLockStateKey]?: AsyncLocalStorage<Map<Pool, Map<string, KeyedLockState>>>;
};
const keyedLocks = keyedLockGlobal[keyedLockStateKey] ??= new AsyncLocalStorage();

/** Takes a pool connection, or returns `undefined` when none is free before `deadline`. */
async function connectBefore(pool: Pool, deadline: number) {
  const pending = connectWithErrorGuard(pool);
  if (deadline === Infinity) return pending;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.min(Math.max(deadline - Date.now(), 0), MAX_TIMER_MS));
  });
  try {
    const acquired = await Promise.race([pending, expired]);
    if (!acquired) void pending.then((late) => late.release(), () => {});
    return acquired;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Polls for the session lock and returns the connection that holds it. A waiter
 * gives its connection back between attempts, so waiters do not fill the pool.
 */
async function acquireKeyedLock(pool: Pool, key: string, timeoutMs: number) {
  const deadline = timeoutMs === 0 ? Infinity : Date.now() + timeoutMs;
  let delayMs = 10;
  for (;;) {
    const acquired = await connectBefore(pool, deadline);
    if (!acquired) throw new KeyedWriteLockTimeoutError(key, timeoutMs);
    try {
      const { rows } = await acquired.client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
        [key],
      );
      if (rows[0]?.locked) return acquired;
    } catch (error) {
      acquired.release(error instanceof Error ? error : true);
      throw error;
    }
    acquired.release();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new KeyedWriteLockTimeoutError(key, timeoutMs);
    await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, remainingMs)));
    delayMs = Math.min(delayMs * 2, MAX_LOCK_POLL_MS);
  }
}

/**
 * Runs `fn` while holding a write lock for one record, such as a wiki page. On
 * PostgreSQL it is a session advisory lock on `hashtext(key)`, so it excludes
 * other processes and replicas of the same database. Nested calls with the same
 * pool and key in one async call chain reuse the lock and its connection; await
 * all work before returning. Waiters poll, so they are not served in order.
 *
 * `tx` is the connection that holds the lock, with no open transaction: for an
 * atomic write call `withTransaction(client, ...)` inside `fn`, which takes a
 * second pool connection, and do not pass `tx` to it.
 *
 * SQLite uses the process-local write mutex: all keys share it and `timeoutMs`
 * does not apply.
 */
export async function withKeyedWriteLock<TResult>(
  client: DbClient,
  key: string,
  fn: (tx: TransactionClient) => Promise<TResult> | TResult,
  options: KeyedWriteLockOptions = {},
): Promise<TResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_KEYED_LOCK_TIMEOUT_MS;
  if (!(timeoutMs >= 0)) {
    throw new RangeError(`timeoutMs must be 0 or greater, got ${timeoutMs}`);
  }
  if (client.backend === 'sqlite') {
    return withWriteLock(client, () => fn({ backend: 'sqlite', db: client.db, sqlite: client.sqlite }));
  }
  const held = keyedLocks.getStore()?.get(client.pool)?.get(key);
  if (held?.held) return fn(held.tx);

  const acquired = await acquireKeyedLock(client.pool, key, timeoutMs);
  const connection = acquired.client;
  let releaseError: Error | boolean | undefined;
  try {
    const state: KeyedLockState = {
      tx: {
        backend: 'postgres',
        db: drizzlePg(connection, { schema: (client.db._?.fullSchema as typeof pgSchema | undefined) ?? pgSchema }),
        pool: client.pool,
        client: connection,
      },
      held: true,
    };
    const pools = new Map(keyedLocks.getStore());
    pools.set(client.pool, new Map(pools.get(client.pool)).set(key, state));
    try {
      return await keyedLocks.run(pools, async () => fn(state.tx));
    } finally {
      state.held = false;
    }
  } catch (error) {
    releaseError = error instanceof Error ? error : true;
    throw error;
  } finally {
    try {
      await connection.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
    } catch (unlockError) {
      // Destroying the connection ends the session and so frees the lock. The
      // callback's work is done, so its result still stands.
      releaseError ??= unlockError instanceof Error ? unlockError : true;
    } finally {
      acquired.release(releaseError);
    }
  }
}
