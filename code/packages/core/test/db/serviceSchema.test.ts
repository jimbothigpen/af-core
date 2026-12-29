import { EventEmitter } from 'node:events';
import { pgTable, text as pgText } from 'drizzle-orm/pg-core';
import { sqliteTable, text as sqliteText } from 'drizzle-orm/sqlite-core';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createDbClient, type DbClient } from '../../src/db/client.js';
import { withTransaction } from '../../src/db/transaction.js';

const pgWidgets = pgTable('svc_widgets', { id: pgText('id').primaryKey() });
const sqliteWidgets = sqliteTable('svc_widgets', { id: sqliteText('id').primaryKey() });
const pgService = { widgets: pgWidgets };
const sqliteService = { widgets: sqliteWidgets };
type Rows = { id: string }[];

const PRIMARY = 'postgres://u:p@localhost:5432/primary';
const READ = 'postgres://u:p@localhost:5432/replica';

let close: (() => void | Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  vi.restoreAllMocks();
});

function fakePoolClient() {
  return Object.assign(new EventEmitter(), { query: vi.fn(async () => ({ rows: [] })), release: vi.fn() });
}

describe('createDbClient service schemas', () => {
  it('merges the sqlite schema on the primary and transaction paths', async () => {
    const client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {}, sqliteSchema: sqliteService });
    if (client.backend !== 'sqlite') throw new Error('expected sqlite');
    close = () => client.close();
    client.sqlite.exec("CREATE TABLE svc_widgets (id text primary key); INSERT INTO svc_widgets VALUES ('a')");

    const rows = await client.db.query.widgets.findMany();
    expectTypeOf(rows).toEqualTypeOf<Rows>();
    expect(rows).toEqual([{ id: 'a' }]);
    expect(client.db.query.usersExtended).toBeDefined();

    await withTransaction(client, async (tx) => {
      const inTx = await tx.db.query.widgets.findMany();
      expectTypeOf(inTx).toEqualTypeOf<Rows>();
      expect(inTx).toEqual([{ id: 'a' }]);
      expect(tx.db.query.usersExtended).toBeDefined();
      await withTransaction(tx, (nested) => {
        expectTypeOf(nested.db.query.widgets.findMany).returns.not.toBeAny();
        expect(nested.db.query.widgets).toBeDefined();
      });
    });
  });

  it('merges the pg schema on the primary, read-replica and transaction paths', async () => {
    const client = await createDbClient({ databaseUrl: PRIMARY, readUrl: READ, env: {}, pgSchema: pgService });
    if (client.backend !== 'postgres') throw new Error('expected postgres');
    close = () => client.close();

    for (const db of [client.db, client.readDb!]) {
      expectTypeOf<Awaited<ReturnType<typeof db.query.widgets.findMany>>>().toEqualTypeOf<Rows>();
      expect(db.query.widgets).toBeDefined();
      expect(db.query.usersExtended).toBeDefined();
    }

    vi.spyOn(client.pool, 'connect').mockImplementation(async () => fakePoolClient() as never);
    await withTransaction(client, (tx) => {
      expectTypeOf<Awaited<ReturnType<typeof tx.db.query.widgets.findMany>>>().toEqualTypeOf<Rows>();
      expect(tx.db.query.widgets).toBeDefined();
      expect(tx.db.query.usersExtended).toBeDefined();
    });
  });

  it('stays usable where a plain DbClient is expected', async () => {
    const client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {}, sqliteSchema: sqliteService });
    const plain: DbClient = client;
    close = () => {
      if (plain.backend === 'sqlite') plain.close();
    };
    await withTransaction(plain, (tx) => {
      expect(tx.backend).toBe('sqlite');
    });
  });

  it('leaves callers without schema options on the core schema', async () => {
    const client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {} });
    if (client.backend !== 'sqlite') throw new Error('expected sqlite');
    close = () => client.close();
    expectTypeOf(client.db.query).not.toHaveProperty('widgets');
    expect(client.db.query.usersExtended).toBeDefined();
    expect('widgets' in client.db.query).toBe(false);
  });

  it('refuses a service export that would replace a core table', async () => {
    await expect(
      createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {}, sqliteSchema: { usersExtended: sqliteWidgets } }),
    ).rejects.toThrow(/usersExtended/);
    await expect(
      createDbClient({ databaseUrl: PRIMARY, env: {}, pgSchema: { usersExtended: pgWidgets } }),
    ).rejects.toThrow(/usersExtended/);
  });
});
