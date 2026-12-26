import { EventEmitter } from 'node:events';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import {
  createDbClient,
  type DbClient,
  type PgDbClient,
  type SqliteDbClient,
  withTransaction,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

describe('withTransaction (sqlite)', () => {
  let client: SqliteDbClient;

  beforeEach(async () => {
    const c = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', assertHa: false });
    if (c.backend !== 'sqlite') throw new Error('Expected sqlite client');
    client = c;
    client.sqlite.exec('CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL)');
  });

  afterEach(() => {
    client.close();
  });

  it('commits changes when fn resolves', async () => {
    const result = await withTransaction(client, async (tx) => {
      tx.sqlite.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('1', 'a');
      return 'ok';
    });

    expect(result).toBe('ok');
    const rows = client.sqlite.prepare('SELECT id, val FROM items ORDER BY id').all();
    expect(rows).toEqual([{ id: '1', val: 'a' }]);
  });

  it('rolls back changes when fn throws', async () => {
    await expect(
      withTransaction(client, async (tx) => {
        tx.sqlite.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('1', 'a');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    const rows = client.sqlite.prepare('SELECT id, val FROM items').all();
    expect(rows).toEqual([]);
  });

  it('rolls back only the nested savepoint when inner tx throws and is caught', async () => {
    await withTransaction(client, async (outerTx) => {
      outerTx.sqlite.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('outer-1', 'keep');

      await expect(
        withTransaction(outerTx, async (innerTx) => {
          innerTx.sqlite.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('inner-1', 'discard');
          throw new Error('inner fail');
        }),
      ).rejects.toThrow('inner fail');

      outerTx.sqlite.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('outer-2', 'keep-2');
    });

    const rows = client.sqlite.prepare('SELECT id, val FROM items ORDER BY id').all();
    expect(rows).toEqual([
      { id: 'outer-1', val: 'keep' },
      { id: 'outer-2', val: 'keep-2' },
    ]);
  });

  it('rolls back nested savepoint even when nested call passes root client', async () => {
    await withTransaction(client, async () => {
      client.sqlite.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('outer-1', 'keep');

      await expect(
        withTransaction(client, async () => {
          client.sqlite.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('inner-1', 'discard');
          throw new Error('inner fail');
        }),
      ).rejects.toThrow('inner fail');
    });

    const rows = client.sqlite.prepare('SELECT id, val FROM items ORDER BY id').all();
    expect(rows).toEqual([{ id: 'outer-1', val: 'keep' }]);
  });

  it('rolls back both outer and inner changes if outer throws after inner commits', async () => {
    await expect(
      withTransaction(client, async (outerTx) => {
        outerTx.sqlite.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('outer-1', 'discard');
        await withTransaction(outerTx, async (innerTx) => {
          innerTx.sqlite.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('inner-1', 'discard-too');
        });
        throw new Error('outer fail');
      }),
    ).rejects.toThrow('outer fail');

    const rows = client.sqlite.prepare('SELECT id, val FROM items').all();
    expect(rows).toEqual([]);
  });

  it('accepts valid isolation option', async () => {
    await withTransaction(
      client,
      async (tx) => {
        tx.sqlite.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('1', 'iso');
      },
      { isolation: 'serializable' },
    );

    const rows = client.sqlite.prepare('SELECT id, val FROM items').all();
    expect(rows).toEqual([{ id: '1', val: 'iso' }]);
  });
});

const pgUrl = getTestDatabaseUrl();

if (!pgUrl) {
  logPgSkip('transaction.test.ts (postgres)');
}

describe.skipIf(!pgUrl)('withTransaction (postgres)', () => {
  let pgSchema: PgTestSchema;
  let client: PgDbClient;

  beforeAll(async () => {
    pgSchema = await createPgTestSchema(pgUrl!, 'core_tx');
  });

  beforeEach(async () => {
    await pgSchema.reset();
    client = await pgSchema.createClient();
    await client.pool.query('CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL)');
  });

  afterAll(async () => {
    await pgSchema.drop();
  });

  it('commits changes when fn resolves', async () => {
    const result = await withTransaction(client as DbClient, async (tx) => {
      if (tx.backend !== 'postgres') throw new Error('Expected postgres');
      await tx.client.query('INSERT INTO items (id, val) VALUES ($1, $2)', ['1', 'a']);
      return 'ok';
    });

    expect(result).toBe('ok');
    const res = await client.pool.query('SELECT id, val FROM items ORDER BY id');
    expect(res.rows).toEqual([{ id: '1', val: 'a' }]);
  });

  it('rolls back changes when fn throws', async () => {
    await expect(
      withTransaction(client, async (tx) => {
        await tx.client.query('INSERT INTO items (id, val) VALUES ($1, $2)', ['1', 'a']);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    const res = await client.pool.query('SELECT id, val FROM items');
    expect(res.rows).toEqual([]);
  });

  it('rolls back only the nested savepoint when inner tx throws and is caught', async () => {
    await withTransaction(client, async (outerTx) => {
      await outerTx.client.query('INSERT INTO items (id, val) VALUES ($1, $2)', ['outer-1', 'keep']);

      await expect(
        withTransaction(outerTx, async (innerTx) => {
          await innerTx.client.query('INSERT INTO items (id, val) VALUES ($1, $2)', ['inner-1', 'discard']);
          throw new Error('inner fail');
        }),
      ).rejects.toThrow('inner fail');

      await outerTx.client.query('INSERT INTO items (id, val) VALUES ($1, $2)', ['outer-2', 'keep-2']);
    });

    const res = await client.pool.query('SELECT id, val FROM items ORDER BY id');
    expect(res.rows).toEqual([
      { id: 'outer-1', val: 'keep' },
      { id: 'outer-2', val: 'keep-2' },
    ]);
  });

  it('supports isolation option', async () => {
    await withTransaction(
      client,
      async (tx) => {
        const res = await tx.client.query('SHOW transaction_isolation');
        expect(res.rows[0].transaction_isolation).toBe('serializable');
        await tx.client.query('INSERT INTO items (id, val) VALUES ($1, $2)', ['1', 'iso']);
      },
      { isolation: 'serializable' },
    );

    const res = await client.pool.query('SELECT id, val FROM items');
    expect(res.rows).toEqual([{ id: '1', val: 'iso' }]);
  });
});

describe('withTransaction (postgres rollback failure)', () => {
  it('releases poolClient with an Error when ROLLBACK rejects', async () => {
    const rollbackErr = new Error('rollback failed');
    const release = vi.fn();
    const query = vi.fn(async (sql: string) => {
      if (sql === 'ROLLBACK') {
        throw rollbackErr;
      }
      return { rows: [] };
    });
    const poolClient = { query, release } as unknown as PoolClient;
    const pool = { connect: vi.fn(async () => poolClient) } as unknown as Pool;
    const client: PgDbClient = {
      backend: 'postgres',
      db: {} as PgDbClient['db'],
      pool,
      readDb: null,
      readPool: null,
      close: async () => {},
    };

    await expect(
      withTransaction(client, async () => {
        throw new Error('tx failed');
      }),
    ).rejects.toThrow('tx failed');

    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(rollbackErr);
    expect(release.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });

  it('attaches an error listener with on (not once), survives multiple error events, and cleans up on release', async () => {
    const emitter = new EventEmitter();
    const release = vi.fn();
    const query = vi.fn(async () => ({ rows: [] }));
    const poolClient = Object.assign(emitter, { query, release }) as unknown as PoolClient;
    const pool = { connect: vi.fn(async () => poolClient) } as unknown as Pool;
    const client: PgDbClient = {
      backend: 'postgres',
      db: {} as PgDbClient['db'],
      pool,
      readDb: null,
      readPool: null,
      close: async () => {},
    };

    const connErr1 = new Error('connection terminated 1');
    const connErr2 = new Error('connection terminated 2');

    await withTransaction(client, async () => {
      expect(emitter.listenerCount('error')).toBe(1);
      emitter.emit('error', connErr1);
      emitter.emit('error', connErr2);
    });

    expect(emitter.listenerCount('error')).toBe(0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(connErr2);
  });
});
