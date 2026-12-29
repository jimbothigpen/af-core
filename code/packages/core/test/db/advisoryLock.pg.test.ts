import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDbClient, type PgDbClient } from '../../src/db/client.js';
import { runAdvisoryMigrations, withMigrationLock } from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

const databaseUrl = getTestDatabaseUrl();
if (!databaseUrl) logPgSkip('withMigrationLock');

it('serializes SQLite callers and permits migrations inside the callback', async () => {
  const client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', assertHa: false });
  const events: string[] = [];
  try {
    await Promise.all([1, 2].map((id) => withMigrationLock(client, 'upgrade', async () => {
      events.push(`start${id}`);
      await Promise.resolve();
      await runAdvisoryMigrations(client, { lockKey: 'upgrade', migrations: [] });
      events.push(`end${id}`);
      return id;
    })));
    expect(events).toEqual(['start1', 'end1', 'start2', 'end2']);
  } finally {
    await client.close();
  }
});

it('reuses the PostgreSQL connection and releases the lock after callback failure', async () => {
  const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [] }));
  const release = vi.fn();
  const connection = { query, release, on: vi.fn(), removeListener: vi.fn() };
  const connect = vi.fn(async () => connection);
  const client = { backend: 'postgres', pool: { connect } } as unknown as PgDbClient;
  const failure = new Error('upgrade failed');
  await expect(withMigrationLock(client, 'upgrade', async (tx) => {
    expect(tx.backend).toBe('postgres');
    if (tx.backend === 'postgres') expect(tx.client).toBe(connection);
    await runAdvisoryMigrations(client, { lockKey: 'upgrade', migrations: [] });
    await withMigrationLock(client, 'upgrade', () => 42);
    expect(query.mock.calls.filter(([sql]) => sql.includes('pg_advisory_unlock'))).toHaveLength(0);
    throw failure;
  })).rejects.toBe(failure);
  expect(connect).toHaveBeenCalledTimes(1);
  expect(query.mock.calls.filter(([sql]) => sql.includes('SELECT pg_advisory_lock('))).toHaveLength(1);
  expect(query.mock.calls.filter(([sql]) => sql.includes('pg_advisory_unlock'))).toHaveLength(1);
  expect(release).toHaveBeenCalledTimes(1);
});

describe.skipIf(!databaseUrl)('withMigrationLock (PostgreSQL)', () => {
  let schema: PgTestSchema;
  beforeAll(async () => { schema = await createPgTestSchema(databaseUrl!, 'advisory_lock'); });
  afterAll(async () => { await schema?.drop(); });

  it('serializes two starts across steps before and after migrations without deadlock', async () => {
    const clients = await Promise.all([schema.createClient({ pool: { max: 1 } }), schema.createClient({ pool: { max: 1 } })]);
    const events: string[] = [];
    try {
      await Promise.all(clients.map((client, id) => withMigrationLock(client, schema.schemaName, async (tx) => {
        events.push(`start${id}`);
        if (tx.backend !== 'postgres') throw new Error('expected postgres');
        await tx.client.query('SELECT pg_sleep(0.05)');
        await runAdvisoryMigrations(client, {
          lockKey: schema.schemaName,
          migrations: [{ id: 'one', pg: ['CREATE TABLE upgrade_step (id integer)'], sqlite: [] }],
        });
        await tx.client.query('INSERT INTO upgrade_step VALUES ($1)', [id]);
        await tx.client.query('SELECT pg_sleep(0.05)');
        events.push(`end${id}`);
      })));
      expect(events).toEqual(events[0] === 'start0'
        ? ['start0', 'end0', 'start1', 'end1']
        : ['start1', 'end1', 'start0', 'end0']);
      const client = clients[0]!;
      if (client.backend !== 'postgres') throw new Error('expected postgres');
      expect((await client.pool.query('SELECT * FROM upgrade_step')).rows).toHaveLength(2);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  }, 10000);
});
