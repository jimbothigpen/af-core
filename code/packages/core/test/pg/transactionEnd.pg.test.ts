import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  withTransaction,
  type PgDbClient,
  type TransactionClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from './helpers.js';

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) {
  logPgSkip('transactionEnd.pg.test.ts');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!testDbUrl)('withTransaction after transaction end (PostgreSQL)', () => {
  let schema: PgTestSchema;
  let pool: pg.Pool;
  let client: PgDbClient;

  beforeAll(async () => {
    schema = await createPgTestSchema(testDbUrl!, 'af_tx_end');
  });

  beforeEach(async () => {
    await schema.reset();
    pool = new pg.Pool({ connectionString: schema.databaseUrl, max: 1 });
    client = {
      backend: 'postgres',
      db: {} as PgDbClient['db'],
      pool,
      readDb: null,
      readPool: null,
      close: () => pool.end(),
    };
    await pool.query('CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL)');
  });

  afterEach(async () => {
    await pool?.end();
  });

  afterAll(async () => {
    await schema?.drop();
  });

  it('runs a write started 60 ms later without await in its own transaction after another transaction rolls back', async () => {
    let lateWrite!: Promise<void>;

    await withTransaction(client, async () => {
      lateWrite = new Promise<void>((resolve, reject) => {
        setTimeout(() => {
          withTransaction(client, async (tx) => {
            await tx.client.query('INSERT INTO items (id, val) VALUES ($1, $2)', ['late', 'keep']);
          }).then(resolve, reject);
        }, 60);
      });
    });

    await expect(
      withTransaction(client, async (tx) => {
        await tx.client.query('INSERT INTO items (id, val) VALUES ($1, $2)', ['rolled-back', 'discard']);
        await sleep(120);
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');

    await lateWrite;

    const res = await pool.query('SELECT id, val FROM items ORDER BY id');
    expect(res.rows).toEqual([{ id: 'late', val: 'keep' }]);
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

  it('keeps nested transactions working as before', async () => {
    await withTransaction(client, async (outerTx) => {
      await outerTx.client.query('INSERT INTO items (id, val) VALUES ($1, $2)', ['outer', 'keep']);

      await expect(
        withTransaction(outerTx, async (innerTx) => {
          await innerTx.client.query('INSERT INTO items (id, val) VALUES ($1, $2)', ['inner', 'discard']);
          throw new Error('inner fail');
        }),
      ).rejects.toThrow('inner fail');

      await withTransaction(client, async (sameChainTx) => {
        await sameChainTx.client.query('INSERT INTO items (id, val) VALUES ($1, $2)', ['nested-root', 'keep']);
      });
    });

    const res = await pool.query('SELECT id, val FROM items ORDER BY id');
    expect(res.rows).toEqual([
      { id: 'nested-root', val: 'keep' },
      { id: 'outer', val: 'keep' },
    ]);
  });
});
