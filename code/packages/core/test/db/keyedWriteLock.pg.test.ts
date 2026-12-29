import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbClient, type PgDbClient } from '../../src/db/client.js';
import { KeyedWriteLockTimeoutError, withKeyedWriteLock } from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

const databaseUrl = getTestDatabaseUrl();
if (!databaseUrl) logPgSkip('withKeyedWriteLock');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A pool whose connections share advisory locks, owned per session as in PostgreSQL. */
function fakePg({ max = Infinity, failUnlock = false, failLock = false } = {}) {
  const locks = new Map<string, object>();
  const queries: string[] = [];
  const releases: unknown[] = [];
  const waiting: Array<() => void> = [];
  let open = 0;
  let connects = 0;
  const connect = async () => {
    if (open >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    open += 1;
    connects += 1;
    const session = {
      on() {},
      removeListener() {},
      async query(sql: string, values: string[] = []) {
        queries.push(sql);
        const key = values[0]!;
        if (sql.includes('pg_try_advisory_lock')) {
          if (failLock) throw new Error('lock query failed');
          const locked = !locks.has(key);
          if (locked) locks.set(key, session);
          return { rows: [{ locked }] };
        }
        if (sql.includes('pg_advisory_unlock')) {
          if (failUnlock) throw new Error('unlock failed');
          if (locks.get(key) === session) locks.delete(key);
        }
        return { rows: [] };
      },
      release(error?: unknown) {
        releases.push(error);
        // Destroying a connection ends its session, which drops its locks.
        if (error) for (const [key, owner] of locks) if (owner === session) locks.delete(key);
        open -= 1;
        waiting.shift()?.();
      },
    };
    return session;
  };
  const client = { backend: 'postgres', pool: { connect }, db: {} } as unknown as PgDbClient;
  return { client, locks, queries, releases, connect, open: () => open, connects: () => connects };
}

describe('withKeyedWriteLock (SQLite)', () => {
  it('serializes callers, re-enters, and releases after a failure', async () => {
    const client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', assertHa: false });
    const events: string[] = [];
    try {
      await Promise.all([1, 2].map((id) => withKeyedWriteLock(client, 'page', async (tx) => {
        expect(tx.backend).toBe('sqlite');
        events.push(`start${id}`);
        await withKeyedWriteLock(client, 'page', () => Promise.resolve());
        events.push(`end${id}`);
      })));
      expect(events).toEqual(['start1', 'end1', 'start2', 'end2']);
      await expect(withKeyedWriteLock(client, 'page', () => { throw new Error('boom'); })).rejects.toThrow('boom');
      await expect(withKeyedWriteLock(client, 'page', () => 7)).resolves.toBe(7);
    } finally {
      await client.close();
    }
  });
});

describe('withKeyedWriteLock (mock PostgreSQL)', () => {
  it('runs different keys concurrently', async () => {
    const pg = fakePg();
    const a = deferred();
    const b = deferred();
    // Each callback waits for the other one to start, so serialization would hang.
    await Promise.all([
      withKeyedWriteLock(pg.client, 'a', async () => { a.resolve(); await b.promise; }),
      withKeyedWriteLock(pg.client, 'b', async () => { b.resolve(); await a.promise; }),
    ]);
    expect(pg.open()).toBe(0);
  });

  it('serializes the same key', async () => {
    const pg = fakePg();
    const events: string[] = [];
    await Promise.all([1, 2].map((id) => withKeyedWriteLock(pg.client, 'page', async () => {
      events.push(`start${id}`);
      await new Promise((resolve) => setTimeout(resolve, 30));
      events.push(`end${id}`);
    })));
    expect(events).toEqual(['start1', 'end1', 'start2', 'end2']);
    expect(pg.locks.size).toBe(0);
    expect(pg.open()).toBe(0);
  });

  it('re-enters on the same pool and key with the same connection', async () => {
    const pg = fakePg({ max: 1 });
    const result = await withKeyedWriteLock(pg.client, 'page', async (outer) =>
      withKeyedWriteLock(pg.client, 'page', (inner) => {
        expect(inner).toBe(outer);
        return 42;
      }, { timeoutMs: 20 }));
    expect(result).toBe(42);
    expect(pg.connects()).toBe(1);
    expect(pg.queries.filter((sql) => sql.includes('pg_advisory_unlock'))).toHaveLength(1);
  });

  it('locks again for work that outlives the lock of its call chain', async () => {
    const pg = fakePg();
    const gate = deferred();
    let late!: Promise<unknown>;
    await withKeyedWriteLock(pg.client, 'page', () => {
      late = gate.promise.then(() => withKeyedWriteLock(pg.client, 'page', () => pg.locks.size));
    });
    gate.resolve();
    await expect(late).resolves.toBe(1);
    expect(pg.connects()).toBe(2);
  });

  it('throws a timeout error when the lock is held past timeoutMs', async () => {
    const pg = fakePg();
    const held = deferred();
    const done = deferred();
    const holder = withKeyedWriteLock(pg.client, 'page', async () => { held.resolve(); await done.promise; });
    await held.promise;
    let ran = false;
    const error = await withKeyedWriteLock(pg.client, 'page', () => { ran = true; }, { timeoutMs: 40 })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(KeyedWriteLockTimeoutError);
    expect(error).toMatchObject({ key: 'page', timeoutMs: 40 });
    expect((error as Error).message).toContain('"page"');
    expect(ran).toBe(false);
    // Only the holder keeps a connection.
    expect(pg.open()).toBe(1);
    done.resolve();
    await holder;
    expect(pg.open()).toBe(0);
  });

  it.each([0, Infinity])('waits without a timeout for timeoutMs %s', async (timeoutMs) => {
    const pg = fakePg();
    const held = deferred();
    const done = deferred();
    const holder = withKeyedWriteLock(pg.client, 'page', async () => { held.resolve(); await done.promise; });
    await held.promise;
    const waiter = withKeyedWriteLock(pg.client, 'page', () => 'ran', { timeoutMs });
    await new Promise((resolve) => setTimeout(resolve, 40));
    done.resolve();
    await expect(waiter).resolves.toBe('ran');
    await holder;
  });

  it('times out while the pool has no free connection, and returns the late one', async () => {
    const pg = fakePg({ max: 1 });
    const session = await pg.connect();
    await expect(withKeyedWriteLock(pg.client, 'page', () => 1, { timeoutMs: 20 }))
      .rejects.toBeInstanceOf(KeyedWriteLockTimeoutError);
    session.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(pg.open()).toBe(0);
  });

  it.each([-1, NaN])('rejects timeoutMs %s before connecting', async (timeoutMs) => {
    const pg = fakePg();
    await expect(withKeyedWriteLock(pg.client, 'page', () => 1, { timeoutMs })).rejects.toThrow(RangeError);
    expect(pg.connects()).toBe(0);
  });

  it('unlocks and destroys the connection when the callback fails', async () => {
    const pg = fakePg();
    const failure = new Error('write failed');
    await expect(withKeyedWriteLock(pg.client, 'page', () => { throw failure; })).rejects.toBe(failure);
    expect(pg.queries.filter((sql) => sql.includes('pg_advisory_unlock'))).toHaveLength(1);
    expect(pg.releases).toEqual([failure]);
    expect(pg.locks.size).toBe(0);
  });

  it('destroys the connection when locking fails', async () => {
    const pg = fakePg({ failLock: true });
    await expect(withKeyedWriteLock(pg.client, 'page', () => 1)).rejects.toThrow('lock query failed');
    expect(pg.releases).toEqual([expect.any(Error)]);
  });

  it('keeps the result and destroys the connection when unlock fails', async () => {
    const pg = fakePg({ failUnlock: true });
    await expect(withKeyedWriteLock(pg.client, 'page', () => 'written')).resolves.toBe('written');
    expect(pg.releases).toEqual([expect.any(Error)]);
    expect(pg.locks.size).toBe(0);
  });
});

describe.skipIf(!databaseUrl)('withKeyedWriteLock (PostgreSQL)', () => {
  let schema: PgTestSchema;
  let clients: Awaited<ReturnType<PgTestSchema['createClient']>>[];
  beforeAll(async () => {
    schema = await createPgTestSchema(databaseUrl!, 'keyed_lock');
    clients = await Promise.all([schema.createClient({ pool: { max: 1 } }), schema.createClient({ pool: { max: 1 } })]);
  });
  afterAll(async () => {
    await Promise.all((clients ?? []).map((client) => client.close()));
    await schema?.drop();
  });

  it('excludes the same key across pools, times out, and allows other keys', async () => {
    const [first, second] = clients;
    // Advisory locks are database-wide, so keys carry the schema name.
    const key = `${schema.schemaName}:page`;
    const held = deferred();
    const done = deferred();
    const holder = withKeyedWriteLock(first!, key, async (tx) => {
      if (tx.backend !== 'postgres') throw new Error('expected postgres');
      await tx.client.query('SELECT 1');
      held.resolve();
      await done.promise;
    });
    await held.promise;
    await expect(withKeyedWriteLock(second!, key, () => 1, { timeoutMs: 100 }))
      .rejects.toBeInstanceOf(KeyedWriteLockTimeoutError);
    await expect(withKeyedWriteLock(second!, `${key}:other`, () => 2)).resolves.toBe(2);
    const waiter = withKeyedWriteLock(second!, key, () => 3);
    done.resolve();
    await expect(waiter).resolves.toBe(3);
    await holder;
  }, 10000);

  it('frees the lock after the callback fails', async () => {
    const [first, second] = clients;
    const key = `${schema.schemaName}:failed`;
    await expect(withKeyedWriteLock(first!, key, () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(withKeyedWriteLock(second!, key, () => 'free', { timeoutMs: 1000 })).resolves.toBe('free');
  });
});
