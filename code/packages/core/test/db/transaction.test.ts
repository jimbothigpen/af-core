import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { buildSync } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import {
  createDbClient,
  runAdvisoryMigrations,
  type DbClient,
  type PgDbClient,
  type SqliteDbClient,
  withTransaction,
  withWriteLock,
  writeAudit,
  writeMutationAudit,
  type TransactionClient,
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

  it('keeps a concurrent locked write after another request rolls back', async () => {
    let started!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const transaction = withTransaction(client, async (tx) => {
      tx.sqlite.prepare('INSERT INTO items VALUES (?, ?)').run('rolled-back', 'discard');
      started();
      await gate;
      throw new Error('abort');
    });
    const failed = expect(transaction).rejects.toThrow('abort');
    await ready;
    let written = false;
    const write = Promise.resolve().then(() => withWriteLock(client, () => {
      written = true;
      return client.sqlite.prepare('INSERT INTO items VALUES (?, ?)').run('independent', 'keep').changes;
    }));
    void write.catch(() => {});
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(written).toBe(false);
    } finally {
      release();
      await failed;
    }
    expect(await write).toBe(1);
    expect(client.sqlite.prepare('SELECT * FROM items').all()).toEqual([
      { id: 'independent', val: 'keep' },
    ]);
  });

  it('runs locked writes inside the same transaction with root and transaction clients', async () => {
    await expect(withTransaction(client, async (tx) => {
      expect(await withWriteLock(client, () => 'root')).toBe('root');
      return withWriteLock(tx, () => {
        tx.sqlite.prepare('INSERT INTO items VALUES (?, ?)').run('nested', 'value');
        return 'tx';
      });
    })).resolves.toBe('tx');
    expect(client.sqlite.prepare('SELECT * FROM items').all()).toEqual([
      { id: 'nested', val: 'value' },
    ]);
  });

  it('releases the write lock after a callback fails', async () => {
    await expect(withWriteLock(client, () => { throw new Error('write failed'); })).rejects.toThrow('write failed');
    await expect(withWriteLock(client, async () => 'next')).resolves.toBe('next');
    await expect(withTransaction(client, () => 'transaction')).resolves.toBe('transaction');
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

  it('runs a write started 60 ms later without await in its own transaction after another transaction rolls back', async () => {
    let lateTx!: Promise<void>;
    let lateLock!: Promise<void>;

    await withTransaction(client, async () => {
      lateTx = new Promise<void>((resolve, reject) => {
        setTimeout(() => {
          withTransaction(client, async (tx) => {
            tx.sqlite.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('late-tx', 'keep');
          }).then(resolve, reject);
        }, 60);
      });
      lateLock = new Promise<void>((resolve, reject) => {
        setTimeout(() => {
          withWriteLock(client, () => {
            client.sqlite.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('late-lock', 'keep');
          }).then(resolve, reject);
        }, 60);
      });
    });

    await expect(
      withTransaction(client, async (tx) => {
        tx.sqlite.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('rolled-back', 'discard');
        await new Promise((resolve) => setTimeout(resolve, 120));
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');

    await Promise.all([lateTx, lateLock]);

    const rows = client.sqlite.prepare('SELECT id, val FROM items ORDER BY id').all();
    expect(rows).toEqual([
      { id: 'late-lock', val: 'keep' },
      { id: 'late-tx', val: 'keep' },
    ]);
  });

  it('throws when given a tx handle whose transaction has already ended', async () => {
    let endedTx!: TransactionClient;
    await withTransaction(client, async (tx) => {
      endedTx = tx;
    });

    await expect(withTransaction(endedTx, async () => {})).rejects.toThrow(
      'The transaction has already ended',
    );

    await withTransaction(client, async () => {
      await expect(withTransaction(endedTx, async () => {})).rejects.toThrow(
        'The transaction has already ended',
      );
    });
  });

  it('rejects withWriteLock and audit writes on an ended tx 60 ms later while working inside the transaction', async () => {
    await runAdvisoryMigrations(client);
    let endedTx!: TransactionClient;
    let lateWork!: Promise<void>;

    await withTransaction(client, async (tx) => {
      endedTx = tx;
      const inside = await writeAudit(tx, {
        actor: 'alice',
        action: 'item.create',
        resourceType: 'item',
        resourceId: '1',
      });
      expect(inside).not.toBeNull();

      lateWork = new Promise<void>((resolve, reject) => {
        setTimeout(() => {
          (async () => {
            await expect(withWriteLock(endedTx, async () => 'nope')).rejects.toThrow(
              'The transaction has already ended',
            );
            await expect(
              writeMutationAudit(endedTx, {
                actor: 'alice',
                action: 'item.late',
                resourceType: 'item',
                resourceId: '2',
              }),
            ).rejects.toThrow('The transaction has already ended');

            const errors: unknown[] = [];
            const late = await writeAudit(
              endedTx,
              {
                actor: 'alice',
                action: 'item.late',
                resourceType: 'item',
                resourceId: '3',
              },
              { onAuditError: (err) => { errors.push(err); } },
            );
            expect(late).toBeNull();
            expect(errors).toHaveLength(1);
            expect((errors[0] as Error).message).toBe('The transaction has already ended');
          })().then(resolve, reject);
        }, 60);
      });
      void lateWork.catch(() => {});
    });

    await expect(
      withTransaction(client, async (tx) => {
        tx.sqlite.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run('rolled-back', 'discard');
        await new Promise((resolve) => setTimeout(resolve, 120));
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');

    await lateWork;

    const rows = client.sqlite.prepare('SELECT action FROM audit_logs ORDER BY id').all();
    expect(rows).toEqual([{ action: 'item.create' }]);
  });
});

describe('withTransaction (sqlite file contention)', () => {
  it('lets two clients read then write without a stale snapshot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'core-tx-'));
    const path = join(dir, 'shared.sqlite');
    const setup = await createDbClient({ backend: 'sqlite', sqlitePath: path, assertHa: false });
    if (setup.backend !== 'sqlite') throw new Error('Expected sqlite');
    setup.sqlite.exec('CREATE TABLE items (id TEXT PRIMARY KEY)');
    const bundled = buildSync({
      entryPoints: [new URL('../../src/db/transaction.ts', import.meta.url).pathname],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      write: false,
    }).outputFiles[0]!.text;
    const workers: Worker[] = [];
    const run = (id: string, hold: boolean) => {
      const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        const Database = require(workerData.sqliteModule);
        const transaction = { exports: {} };
        new Function('require', 'module', 'exports', workerData.bundled)(require, transaction, transaction.exports);
        const sqlite = new Database(workerData.path);
        sqlite.pragma('busy_timeout = 5000');
        const client = { backend: 'sqlite', sqlite, path: workerData.path, db: {} };
        parentPort.postMessage('starting');
        transaction.exports.withTransaction(client, async () => {
          sqlite.prepare('SELECT * FROM items').all();
          if (workerData.hold) {
            const gate = new Promise(resolve => parentPort.once('message', resolve));
            parentPort.postMessage('read');
            await gate;
          }
          sqlite.prepare('INSERT INTO items VALUES (?)').run(workerData.id);
        }).then(() => parentPort.postMessage('done'), error => { throw error; })
          .finally(() => sqlite.close());
      `, { eval: true, workerData: {
        path, id, hold, bundled,
        sqliteModule: new URL('../../../../node_modules/better-sqlite3/lib/index.js', import.meta.url).pathname,
      } });
      workers.push(worker);
      return worker;
    };
    const message = (worker: Worker, expected: string) => new Promise<void>((resolve, reject) => {
      worker.on('message', (value) => { if (value === expected) resolve(); });
      worker.on('error', reject);
    });
    try {
      const first = run('first', true);
      const firstDone = message(first, 'done');
      await message(first, 'read');
      const second = run('second', false);
      const secondDone = message(second, 'done');
      await message(second, 'starting');
      await new Promise((resolve) => setTimeout(resolve, 100));
      first.postMessage('release');
      await Promise.all([firstDone, secondDone]);
      expect(setup.sqlite.prepare('SELECT id FROM items ORDER BY id').all()).toEqual([
        { id: 'first' }, { id: 'second' },
      ]);
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()));
      setup.close();
      rmSync(dir, { recursive: true, force: true });
    }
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

  it('runs write callbacks immediately without acquiring a pool client', async () => {
    const connect = vi.spyOn(client.pool, 'connect');
    let called = false;
    const result = withWriteLock(client, () => {
      called = true;
      return 'value';
    });
    expect(called).toBe(true);
    await expect(result).resolves.toBe('value');
    expect(connect).not.toHaveBeenCalled();
    connect.mockRestore();
    await expect(withWriteLock(client, () => { throw new Error('callback failed'); })).rejects.toThrow('callback failed');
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

  it('nested locks and a transaction inside a lock do not wait for themselves; others still wait', async () => {
    const client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' });
    try {
      if (client.backend !== 'sqlite') throw new Error('sqlite expected');
      const { sqlite } = client;
      sqlite.exec('CREATE TABLE lock_rows (name text)');
      const add = (name: string) => void sqlite.prepare('INSERT INTO lock_rows VALUES (?)').run(name);
      const order: string[] = [];
      let later: Promise<void> | undefined;
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      const first = withWriteLock(client, async () => {
        await withWriteLock(client, () => add('nested'));
        await withTransaction(client, () => withWriteLock(client, () => add('in transaction')));
        // Work left running after the release must queue again.
        later = gate.then(() => withWriteLock(client, () => void order.push('later')));
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push('first');
      });
      const second = withWriteLock(client, () => void order.push('second'));
      await Promise.all([first, second]);
      const holder = withTransaction(client, async () => {
        open();
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push('holder');
      });
      await Promise.all([holder, later]);
      expect(order).toEqual(['first', 'second', 'holder', 'later']);
      expect(sqlite.prepare('SELECT count(*) AS n FROM lock_rows').get()).toEqual({ n: 2 });
    } finally {
      await client.close();
    }
  }, 5000);
});
