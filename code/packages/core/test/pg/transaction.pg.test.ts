import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg, { type PoolClient } from 'pg';
import { createDbClient, withTransaction, type PgDbClient } from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from './helpers.js';

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) {
  logPgSkip('transaction.pg.test.ts');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!testDbUrl)('withTransaction connection resilience (PostgreSQL)', () => {
  let schema: PgTestSchema;
  let adminPool: pg.Pool;

  beforeAll(async () => {
    schema = await createPgTestSchema(testDbUrl!, 'af_tx_resilience');
    adminPool = new pg.Pool({ connectionString: testDbUrl!, max: 2 });
  });

  beforeEach(async () => {
    await schema.reset();
  });

  afterAll(async () => {
    await adminPool?.end();
    await schema?.drop();
  });

  it('survives pg_terminate_backend while fn runs without uncaught exception, drops dead client once, and recovers', async () => {
    const client = await createDbClient({
      backend: 'postgres',
      databaseUrl: schema.databaseUrl,
      assertHa: false,
    });
    if (client.backend !== 'postgres') throw new Error('Expected postgres client');

    const pgClient: PgDbClient = client;
    let capturedClient: PoolClient | undefined;
    let releaseSpy: ReturnType<typeof vi.spyOn> | undefined;
    const origConnect = pgClient.pool.connect.bind(pgClient.pool);
    vi.spyOn(pgClient.pool, 'connect').mockImplementation(async () => {
      const pc = await origConnect();
      if (!capturedClient) {
        capturedClient = pc;
        releaseSpy = vi.spyOn(pc, 'release');
      }
      return pc;
    });

    try {
      await pgClient.pool.query('CREATE TABLE items (id TEXT PRIMARY KEY)');

      await expect(
        withTransaction(pgClient, async (tx) => {
          const { rows } = await tx.client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
          const pid = rows[0]!.pid;

          expect(tx.client.listenerCount('error')).toBeGreaterThanOrEqual(1);

          await adminPool.query('SELECT pg_terminate_backend($1)', [pid]);
          // Give PG/socket a moment to emit the error event while fn is still running.
          await sleep(100);
        }),
      ).rejects.toThrow();

      expect(releaseSpy).toBeDefined();
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      const releaseArg = releaseSpy!.mock.calls[0]?.[0];
      expect(releaseArg === true || releaseArg instanceof Error).toBe(true);

      // Pool should still be healthy and able to run subsequent transactions.
      const recovered = await withTransaction(pgClient, async (tx) => {
        await tx.client.query('INSERT INTO items (id) VALUES ($1)', ['ok']);
        return 'healthy';
      });
      expect(recovered).toBe('healthy');
    } finally {
      await pgClient.close();
    }
  });

  it('does not leak error listeners over 20 transactions on one connection', async () => {
    const pool = new pg.Pool({ connectionString: schema.databaseUrl, max: 1 });
    const client: PgDbClient = {
      backend: 'postgres',
      db: {} as PgDbClient['db'],
      pool,
      readDb: null,
      readPool: null,
      close: () => pool.end(),
    };

    try {
      let observedClient: PoolClient | undefined;
      let baselineListeners: number | undefined;
      const listenerCountsAfterTx: number[] = [];

      for (let i = 0; i < 20; i++) {
        await withTransaction(client, async (tx) => {
          if (!observedClient) {
            observedClient = tx.client;
            // Inside the transaction, at least one error listener is attached.
            expect(observedClient.listenerCount('error')).toBeGreaterThanOrEqual(1);
            baselineListeners = observedClient.listenerCount('error') - 1;
          } else {
            expect(tx.client).toBe(observedClient);
          }
          await tx.client.query('SELECT 1');
        });
        listenerCountsAfterTx.push(observedClient!.listenerCount('error'));
      }

      expect(baselineListeners).toBeDefined();
      for (const count of listenerCountsAfterTx) {
        expect(count).toBe(baselineListeners);
      }
    } finally {
      await client.close();
    }
  });
});
