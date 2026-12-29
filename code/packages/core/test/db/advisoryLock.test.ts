import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDbClient, type PgDbClient, type SqliteDbClient } from '../../src/db/client.js';
import {
  acquireAdvisoryLock,
  withAdvisoryLock,
  withKeyedWriteLock,
  withTransaction,
  type TransactionClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

const databaseUrl = getTestDatabaseUrl();
if (!databaseUrl) logPgSkip('advisory locks');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A pool with one connection that records the statements it runs. */
function recordingPg() {
  const queries: Array<[string, unknown[] | undefined]> = [];
  const connection = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      queries.push([sql, values]);
      return { rows: [] };
    }),
    release: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
  };
  const connect = vi.fn(async () => connection);
  const client = { backend: 'postgres', pool: { connect }, db: {} } as unknown as PgDbClient;
  return { client, queries, connect };
}

const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtext($1))';

describe('advisory lock (PostgreSQL statements)', () => {
  it('takes a transaction-scoped lock inside its own transaction', async () => {
    const { client, queries, connect } = recordingPg();
    await expect(withAdvisoryLock(client, 'dag:1', () => 7)).resolves.toBe(7);
    expect(queries).toEqual([['BEGIN', undefined], [LOCK_SQL, ['dag:1']], ['COMMIT', undefined]]);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('runs on a given transaction without another transaction or savepoint', async () => {
    const { client, queries, connect } = recordingPg();
    await withTransaction(client, async (tx) => {
      await withAdvisoryLock(tx, 'dag:1', (inner) => expect(inner).toBe(tx));
      await acquireAdvisoryLock(tx, 'dag:2');
    });
    expect(queries.map(([sql]) => sql)).toEqual(['BEGIN', LOCK_SQL, LOCK_SQL, 'COMMIT']);
    expect(connect).toHaveBeenCalledTimes(1);
  });
});

describe('advisory lock (SQLite)', () => {
  let client: SqliteDbClient;
  const rows = () => client.sqlite.prepare('SELECT id FROM item ORDER BY id').all().map((row) => (row as { id: number }).id);
  const insert = (tx: TransactionClient, id: number) => {
    if (tx.backend !== 'sqlite') throw new Error('expected sqlite');
    tx.sqlite.prepare('INSERT INTO item VALUES (?)').run(id);
  };

  beforeEach(async () => {
    client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', assertHa: false }) as SqliteDbClient;
    client.sqlite.exec('CREATE TABLE item (id integer)');
  });
  afterEach(async () => { await client.close(); });

  it('commits the callback result and rolls back on failure', async () => {
    await expect(withAdvisoryLock(client, 'k', (tx) => {
      insert(tx, 1);
      expect(client.sqlite.inTransaction).toBe(true);
      return 'done';
    })).resolves.toBe('done');
    const failure = new Error('boom');
    await expect(withAdvisoryLock(client, 'k', (tx) => {
      insert(tx, 2);
      throw failure;
    })).rejects.toBe(failure);
    expect(rows()).toEqual([1]);
    expect(client.sqlite.inTransaction).toBe(false);
  });

  it('runs on a given transaction and leaves it to commit', async () => {
    await withTransaction(client, async (tx) => {
      await acquireAdvisoryLock(tx, 'k');
      await withAdvisoryLock(tx, 'k', (inner) => {
        expect(inner).toBe(tx);
        insert(inner, 1);
      });
      expect(client.sqlite.inTransaction).toBe(true);
    });
    expect(rows()).toEqual([1]);
  });

  it('serializes concurrent callers', async () => {
    const events: string[] = [];
    const run = (id: number) => withAdvisoryLock(client, 'k', async () => {
      events.push(`start${id}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`end${id}`);
    });
    const direct = (id: number) => withTransaction(client, async (tx) => {
      await acquireAdvisoryLock(tx, 'k');
      events.push(`start${id}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`end${id}`);
    });
    await Promise.all([run(1), direct(2), run(3)]);
    expect(events).toEqual(['start1', 'end1', 'start2', 'end2', 'start3', 'end3']);
  });

  it.each(['', undefined as unknown as string])('rejects the key %j before doing anything', async (key) => {
    const fn = vi.fn();
    await expect(withAdvisoryLock(client, key, fn)).rejects.toThrow('non-empty');
    await withTransaction(client, async (tx) => {
      await expect(acquireAdvisoryLock(tx, key)).rejects.toThrow('non-empty');
      await expect(withAdvisoryLock(tx, key, fn)).rejects.toThrow('non-empty');
    });
    expect(fn).not.toHaveBeenCalled();
  });

  it('rejects a handle that has no open transaction', async () => {
    const fn = vi.fn();
    let ended!: TransactionClient;
    await withTransaction(client, (tx) => { ended = tx; });
    await expect(acquireAdvisoryLock(ended, 'k')).rejects.toThrow('open transaction');
    await expect(withAdvisoryLock(ended, 'k', fn)).rejects.toThrow('open transaction');
    await withKeyedWriteLock(client, 'k', async (tx) => {
      await expect(acquireAdvisoryLock(tx, 'k')).rejects.toThrow('open transaction');
    });
    await expect(acquireAdvisoryLock(client as unknown as TransactionClient, 'k')).rejects.toThrow('open transaction');
    expect(fn).not.toHaveBeenCalled();
  });
});

describe.skipIf(!databaseUrl)('advisory lock (PostgreSQL)', () => {
  let schema: PgTestSchema;
  let clients: PgDbClient[];
  beforeAll(async () => {
    schema = await createPgTestSchema(databaseUrl!, 'xact_lock');
    clients = await Promise.all([schema.createClient(), schema.createClient()]);
  });
  afterAll(async () => {
    await Promise.all(clients?.map((client) => client.close()) ?? []);
    await schema?.drop();
  });

  /** Holds `key` on the first client until `release` is called. */
  async function hold(key: string) {
    const held = deferred();
    const gate = deferred();
    const done = withAdvisoryLock(clients[0]!, key, async () => {
      held.resolve();
      await gate.promise;
    });
    await held.promise;
    return { release: gate.resolve, done };
  }

  async function waitForWaiter() {
    await vi.waitFor(async () => {
      const { rows } = await clients[0]!.pool.query(
        "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
      );
      expect(rows.length).toBeGreaterThan(0);
    });
  }

  it('makes another client wait until the holder commits', async () => {
    const holder = await hold(`${schema.schemaName}:a`);
    let entered = false;
    const waiter = withAdvisoryLock(clients[1]!, `${schema.schemaName}:a`, () => { entered = true; });
    await waitForWaiter();
    expect(entered).toBe(false);
    holder.release();
    await Promise.all([holder.done, waiter]);
    expect(entered).toBe(true);
  });

  it('does not block another key', async () => {
    const holder = await hold(`${schema.schemaName}:b`);
    await expect(withAdvisoryLock(clients[1]!, `${schema.schemaName}:c`, () => 'free')).resolves.toBe('free');
    holder.release();
    await holder.done;
  });

  it('keeps the lock until the outer transaction ends and frees it on rollback', async () => {
    const key = `${schema.schemaName}:d`;
    const probe = () => withTransaction(clients[1]!, async (tx) => {
      const { rows } = await tx.client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked',
        [key],
      );
      return rows[0]!.locked;
    });
    const failure = new Error('rollback');
    await expect(withTransaction(clients[0]!, async (tx) => {
      await withAdvisoryLock(tx, key, () => {});
      expect(await probe()).toBe(false);
      throw failure;
    })).rejects.toBe(failure);
    expect(await probe()).toBe(true);
  });
});
