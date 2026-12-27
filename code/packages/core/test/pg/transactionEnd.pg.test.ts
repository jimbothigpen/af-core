import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  runAdvisoryMigrations,
  withTransaction,
  withWriteLock,
  writeAudit,
  writeMutationAudit,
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

  it('rejects withWriteLock and audit writes on an ended tx 60 ms later while working inside the transaction', async () => {
    const pgClient = await schema.createClient({ pool: { max: 1 } });
    await runAdvisoryMigrations(pgClient);
    let endedTx!: TransactionClient;
    let lateWork!: Promise<void>;
    let markEnded!: () => void;
    const ended = new Promise<void>((r) => {
      markEnded = r;
    });

    await withTransaction(pgClient, async (tx) => {
      endedTx = tx;
      const inside = await writeAudit(tx, {
        actor: 'alice',
        action: 'item.create',
        resourceType: 'item',
        resourceId: '1',
      });
      expect(inside).not.toBeNull();

      lateWork = new Promise<void>((resolve, reject) => {
        ended
          .then(() => sleep(60))
          .then(async () => {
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
          })
          .then(resolve, reject);
      });
      void lateWork.catch(() => {});
    });
    markEnded();

    await expect(
      withTransaction(pgClient, async (tx) => {
        await tx.client.query('INSERT INTO items (id, val) VALUES ($1, $2)', ['rolled-back', 'discard']);
        await sleep(120);
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');

    await lateWork;

    const res = await pgClient.pool.query('SELECT action FROM audit_logs ORDER BY id');
    expect(res.rows).toEqual([{ action: 'item.create' }]);
  });
});
