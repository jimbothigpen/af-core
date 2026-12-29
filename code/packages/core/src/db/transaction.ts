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
