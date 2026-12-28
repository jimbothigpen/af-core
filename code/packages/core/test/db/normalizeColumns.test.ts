import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDbClient,
  normalizeColumns,
  runAdvisoryMigrations,
  withTransaction,
  type DbClient,
  type Migration,
  type SqliteDbClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

const goodDates = [
  '2026-03-04',
  '2024-02-29',
  '2026-03-04T12:34Z',
  '2026-03-04 12:34:56.123',
  '2026-03-04T12:34:56.123+02:30',
  '2026-03-04 12:34:56.123456+00',
  '2026-03-04 12:34-05',
  '2026-03-04T12:34:56+0230',
];
const badDates = [
  'tomorrow', '03/04/2026', '2026-02-31', '2025-02-29', '', '   ',
  '2026-13-01', '2026-04-31', '2026-01-00', '2026-03-04T24:00Z',
  '2026-03-04T12:60Z', '2026-03-04T12:34:60Z',
];

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(`strict dates (${backend})`, () => {
    let client: DbClient;
    let schema: PgTestSchema | undefined;
    const query = async (sql: string, params: string[] = []) => {
      if (client.backend === 'postgres') return (await client.pool.query(sql, params)).rows;
      const statement = client.sqlite.prepare(sql.replace(/\$\d+/g, '?'));
      if (statement.reader) return statement.all(...params);
      statement.run(...params);
      return [];
    };
    beforeEach(async () => {
      if (backend === 'postgres') {
        schema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_strict_dates');
        client = await schema.createClient();
      } else {
        client = await createDbClient({ backend, sqlitePath: ':memory:', assertHa: false });
      }
      await query('CREATE TABLE dates (at text)');
    });
    afterEach(async () => {
      if (schema) await schema.drop();
      else await client.close();
    });
    it.each(goodDates)('accepts ISO date %s', async (value) => {
      await query('INSERT INTO dates VALUES ($1), (NULL)', [value]);
      await withTransaction(client, (tx) => normalizeColumns(tx, {
        table: 'dates', columns: { at: { to: 'timestamptz' } },
      }));
      const rows = await query('SELECT at FROM dates');
      const normalized = (value.length === 10 ? `${value}T00:00:00Z` : value).replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00').replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
      const expected = Date.parse(normalized.length === 10 ? `${normalized}T00:00Z` : /(?:Z|[+-]\d{2}:\d{2})$/.test(normalized) ? normalized : `${normalized}Z`);
      expect(rows[0].at instanceof Date ? rows[0].at.getTime() : rows[0].at).toBe(expected);
      expect(rows[1].at).toBeNull();
    });
    it.each(badDates)('refuses ambiguous or invalid date %s without changing table', async (value) => {
      await query('INSERT INTO dates VALUES ($1), ($2), ($3)', [value, value, '2026-01-01']);
      const before = await query('SELECT * FROM dates');
      await expect(withTransaction(client, (tx) => normalizeColumns(tx, {
        table: 'dates', columns: { at: { to: 'timestamptz', rename: 'converted' } },
      }))).rejects.toThrow('Cannot normalize column "dates"."at" to timestamptz: 2 value(s) do not fit');
      expect(await query('SELECT * FROM dates')).toEqual(before);
    });
  });
}

describe('normalizeColumns (sqlite)', () => {
  let client: SqliteDbClient;

  beforeEach(async () => {
    const c = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', assertHa: false });
    if (c.backend !== 'sqlite') throw new Error('Expected sqlite client');
    client = c;
  });

  afterEach(() => {
    client.close();
  });

  it('converts text dates to integer milliseconds (UTC when no zone) and renames other columns', async () => {
    client.sqlite.exec(`
      CREATE TABLE widgets (
        id TEXT PRIMARY KEY NOT NULL,
        ownerId TEXT NOT NULL,
        meta_json TEXT NOT NULL DEFAULT '{}',
        isActive TEXT NOT NULL DEFAULT 'true',
        createdAt TEXT NOT NULL,
        updatedAt TEXT
      );
      CREATE INDEX widgets_owner_idx ON widgets (ownerId);
      CREATE INDEX widgets_created_idx ON widgets (createdAt);
    `);

    const id1 = '550e8400-e29b-41d4-a716-446655440001';
    const owner1 = '550e8400-e29b-41d4-a716-446655440002';
    client.sqlite
      .prepare(
        `INSERT INTO widgets (id, ownerId, meta_json, isActive, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id1, owner1, '{"k":1}', 'true', '2026-03-15 10:20:30', '2026-03-15T12:00:00+02:00');

    const result = await withTransaction(client, (tx) =>
      normalizeColumns(tx, {
        table: 'widgets',
        columns: {
          id: { to: 'uuid' },
          ownerId: { to: 'uuid', rename: 'owner_id' },
          meta_json: { to: 'jsonb', rename: 'meta' },
          isActive: { to: 'boolean', rename: 'is_active' },
          createdAt: { to: 'timestamptz', rename: 'created_at' },
          updatedAt: { to: 'timestamptz', rename: 'updated_at' },
        },
      }),
    );

    expect(result.table).toBe('widgets');
    expect(result.rows).toBe(1);
    expect(result.columns).toEqual(
      expect.arrayContaining(['owner_id', 'meta', 'is_active', 'created_at', 'updated_at']),
    );

    const cols = client.sqlite
      .prepare<[], { name: string; type: string }>(`PRAGMA table_info("widgets")`)
      .all();
    const colTypes = Object.fromEntries(cols.map((c) => [c.name, c.type.toUpperCase()]));
    expect(colTypes.created_at).toBe('INTEGER');
    expect(colTypes.updated_at).toBe('INTEGER');
    expect(colTypes.owner_id).toBe('TEXT');
    expect(colTypes.meta).toBe('TEXT');
    expect(colTypes.is_active).toBe('TEXT');

    const row = client.sqlite
      .prepare<[], Record<string, unknown>>(`SELECT * FROM widgets`)
      .get()!;
    expect(row.id).toBe(id1);
    expect(row.owner_id).toBe(owner1);
    expect(row.meta).toBe('{"k":1}');
    expect(row.is_active).toBe('true');
    expect(row.created_at).toBe(Date.UTC(2026, 2, 15, 10, 20, 30));
    expect(row.updated_at).toBe(Date.UTC(2026, 2, 15, 10, 0, 0));

    // Indexes stay
    const indexes = client.sqlite
      .prepare<[], { name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'widgets'`)
      .all()
      .map((r) => r.name);
    expect(indexes).toContain('widgets_owner_idx');
    expect(indexes).toContain('widgets_created_idx');
  });

  it('rejects an invalid date value on sqlite and leaves table unchanged', async () => {
    client.sqlite.exec(`
      CREATE TABLE events_old (
        id TEXT PRIMARY KEY NOT NULL,
        createdAt TEXT NOT NULL
      );
      INSERT INTO events_old (id, createdAt) VALUES ('1', 'not-a-date');
    `);

    await expect(
      withTransaction(client, (tx) =>
        normalizeColumns(tx, {
          table: 'events_old',
          columns: {
            createdAt: { to: 'timestamptz', rename: 'created_at' },
          },
        }),
      ),
    ).rejects.toThrow(/events_old.*createdAt/i);

    const cols = client.sqlite
      .prepare<[], { name: string }>(`PRAGMA table_info("events_old")`)
      .all()
      .map((c) => c.name);
    expect(cols).toEqual(['id', 'createdAt']);
  });

  it('supports the inverse call on sqlite and works inside runAdvisoryMigrations', async () => {
    client.sqlite.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY NOT NULL,
        createdAt TEXT NOT NULL,
        meta_json TEXT NOT NULL
      );
      INSERT INTO tasks (id, createdAt, meta_json) VALUES ('id-1', '2026-01-02T03:04:05.000Z', '{"a":1}');
    `);

    const forward: Migration[] = [
      {
        id: '0001_normalize_tasks',
        pg: [],
        sqlite: [],
        run: (tx) =>
          normalizeColumns(tx, {
            table: 'tasks',
            columns: {
              createdAt: { to: 'timestamptz', rename: 'created_at' },
              meta_json: { to: 'jsonb', rename: 'meta' },
            },
          }),
      },
    ];
    await runAdvisoryMigrations(client, { migrations: forward });

    const afterForward = client.sqlite
      .prepare<[], Record<string, unknown>>(`SELECT * FROM tasks`)
      .get()!;
    expect(afterForward.created_at).toBe(Date.UTC(2026, 0, 2, 3, 4, 5));
    expect(afterForward.meta).toBe('{"a":1}');

    await withTransaction(client, (tx) =>
      normalizeColumns(tx, {
        table: 'tasks',
        columns: {
          created_at: { to: 'text', rename: 'createdAt' },
          meta: { to: 'text', rename: 'meta_json' },
        },
      }),
    );

    const afterRevert = client.sqlite
      .prepare<[], Record<string, unknown>>(`SELECT * FROM tasks`)
      .get()!;
    expect(afterRevert.id).toBe('id-1');
    expect(afterRevert.createdAt).toBe('2026-01-02T03:04:05.000Z');
    expect(afterRevert.meta_json).toBe('{"a":1}');
  });
});

describe('normalizeColumns (sqlite) rebuild safety', () => {
  let client: SqliteDbClient;

  beforeEach(async () => {
    const c = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', assertHa: false });
    if (c.backend !== 'sqlite') throw new Error('Expected sqlite client');
    client = c;
  });

  afterEach(() => {
    client.close();
  });

  const day = (n: number) => `2026-01-0${n}`;
  const ms = (n: number) => Date.UTC(2026, 0, n);
  const all = (sql: string) => client.sqlite.prepare<[], Record<string, unknown>>(sql).all();
  const tableSql = () => all(`SELECT name, sql FROM sqlite_master ORDER BY name`);
  const toMs = () =>
    withTransaction(client, (tx) =>
      normalizeColumns(tx, { table: 't', columns: { at: { to: 'timestamptz' } } }),
    );
  const toText = () =>
    withTransaction(client, (tx) =>
      normalizeColumns(tx, { table: 't', columns: { at: { to: 'text' } } }),
    );

  const createParentAndChild = () => {
    client.sqlite.exec(`
      CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, at TEXT);
      CREATE TABLE child (id TEXT PRIMARY KEY, t_id TEXT REFERENCES T(id) ON DELETE CASCADE);
      INSERT INTO t VALUES ('r1', '${day(1)}');
      INSERT INTO child VALUES ('c1', 'r1');
    `);
  };

  it('gives every row its own date when rowids have gaps', async () => {
    client.sqlite.exec(`CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, at TEXT)`);
    for (let n = 1; n <= 5; n++) {
      client.sqlite.prepare(`INSERT INTO t VALUES (?, ?)`).run(`r${n}`, day(n));
    }
    client.sqlite.exec(`DELETE FROM t WHERE id = 'r2'`);

    const result = await toMs();

    expect(result.rows).toBe(4);
    expect(all(`SELECT id, at FROM t ORDER BY id`)).toEqual(
      [1, 3, 4, 5].map((n) => ({ id: `r${n}`, at: ms(n) })),
    );
  });

  it('stops when another table references this one and foreign_keys is ON', async () => {
    client.sqlite.pragma('foreign_keys = ON');
    createParentAndChild();
    const before = tableSql();

    await expect(toMs()).rejects.toThrow(
      'Cannot convert table "t" while SQLite PRAGMA foreign_keys is ON; set sqliteForeignKeysOff: true on the Migration',
    );

    expect(tableSql()).toEqual(before);
    expect(all(`SELECT * FROM child`)).toHaveLength(1);
    expect(all(`SELECT at FROM t`)).toEqual([{ at: day(1) }]);
  });

  it('converts a referenced table in a migration with sqliteForeignKeysOff', async () => {
    client.sqlite.pragma('foreign_keys = ON');
    createParentAndChild();

    await runAdvisoryMigrations(client, {
      migrations: [
        {
          id: 'normalize-t',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: (tx) =>
            normalizeColumns(tx, { table: 't', columns: { at: { to: 'timestamptz' } } }),
        },
      ],
    });

    expect(all(`SELECT at FROM t`)).toEqual([{ at: ms(1) }]);
    expect(all(`SELECT * FROM child`)).toHaveLength(1);
    expect(all(`PRAGMA foreign_key_list(child)`)[0]!.table).toBe('T');
    expect(client.sqlite.pragma('legacy_alter_table', { simple: true })).toBe(0);
  });

  it('converts a WITHOUT ROWID table both ways', async () => {
    client.sqlite.exec(`
      CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, at TEXT) WITHOUT ROWID;
      CREATE INDEX t_at_idx ON t (at);
      INSERT INTO t VALUES ('a', '${day(1)}'), ('b', NULL), ('c', '${day(3)}');
    `);

    expect((await toMs()).rows).toBe(2);
    expect(all(`SELECT id, at FROM t ORDER BY id`)).toEqual([
      { id: 'a', at: ms(1) },
      { id: 'b', at: null },
      { id: 'c', at: ms(3) },
    ]);
    expect(all(`SELECT name FROM sqlite_master WHERE name = 't_at_idx'`)).toHaveLength(1);

    await toText();
    expect(all(`SELECT at FROM t WHERE id = 'c'`)).toEqual([{ at: '2026-01-03T00:00:00.000Z' }]);
  });

  it('converts a WITHOUT ROWID table whose column is already INTEGER', async () => {
    client.sqlite.exec(`
      CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, at INTEGER) WITHOUT ROWID;
      INSERT INTO t VALUES ('a', '${day(1)}'), ('b', NULL);
    `);

    expect((await toMs()).rows).toBe(1);
    expect(all(`SELECT at FROM t ORDER BY id`)).toEqual([{ at: ms(1) }, { at: null }]);
  });

  it('stops on a RESTRICT self reference when foreign_keys is ON', async () => {
    client.sqlite.pragma('foreign_keys = ON');
    client.sqlite.exec(`
      CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, parent TEXT REFERENCES t(id) ON DELETE RESTRICT, at TEXT);
      INSERT INTO t VALUES ('a', NULL, '${day(1)}'), ('b', 'a', '${day(2)}');
    `);
    const before = tableSql();

    await expect(toMs()).rejects.toThrow('set sqliteForeignKeysOff: true on the Migration');

    expect(tableSql()).toEqual(before);
    expect(all(`SELECT at FROM t ORDER BY id`)).toEqual([{ at: day(1) }, { at: day(2) }]);
  });

  for (const fk of ['ON', 'OFF']) {
    for (const action of ['CASCADE', 'SET NULL', 'NO ACTION', 'RESTRICT']) {
      if (fk === 'ON' && action === 'RESTRICT') continue;
      it(`keeps a self reference (ON DELETE ${action}, foreign_keys ${fk})`, async () => {
        client.sqlite.pragma(`foreign_keys = ${fk}`);
        client.sqlite.exec(`
          CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, parent TEXT REFERENCES t(id) ON DELETE ${action}, at TEXT);
          INSERT INTO t VALUES ('a', NULL, '${day(1)}'), ('b', 'a', '${day(2)}'), ('c', 'b', '${day(3)}');
        `);

        await toMs();

        expect(all(`SELECT id, parent, at FROM t ORDER BY id`)).toEqual([
          { id: 'a', parent: null, at: ms(1) },
          { id: 'b', parent: 'a', at: ms(2) },
          { id: 'c', parent: 'b', at: ms(3) },
        ]);
        expect(all(`PRAGMA foreign_key_list(t)`)[0]!.table).toBe('t');
      });
    }
  }

  it('stops when the copy has fewer rows than the original', async () => {
    client.sqlite.exec(`
      CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, at TEXT UNIQUE ON CONFLICT REPLACE);
      INSERT INTO t VALUES ('a', '2026-01-01'), ('b', '2026-01-01T00:00:00Z');
    `);

    await expect(toMs()).rejects.toThrow('row count changed from 2 to 1');

    expect(all(`SELECT id FROM t`)).toHaveLength(2);
  });

  it('stops when foreign_key_check finds a violation', async () => {
    client.sqlite.pragma('foreign_keys = OFF');
    createParentAndChild();
    client.sqlite.exec(`INSERT INTO child VALUES ('orphan', 'missing')`);

    await expect(toMs()).rejects.toThrow('PRAGMA foreign_key_check');

    expect(all(`SELECT at FROM t`)).toEqual([{ at: day(1) }]);
  });
});

describe.skipIf(!getTestDatabaseUrl())('normalizeColumns (postgres)', () => {
  let schema: PgTestSchema;
  let client: DbClient;

  beforeEach(async () => {
    schema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_norm_cols');
    client = await schema.createClient();
  });

  afterEach(async () => {
    await schema.drop();
  });

  it('converts timestamptz, uuid, jsonb, boolean, renames columns, keeps indexes, and supports inverse call', async () => {
    if (client.backend !== 'postgres') throw new Error('Expected postgres');

    await client.pool.query(`
      CREATE TABLE items (
        id text PRIMARY KEY,
        created_at_txt text NOT NULL,
        updated_at_txt text,
        meta_json text NOT NULL,
        is_enabled_txt text NOT NULL
      );
      CREATE INDEX items_created_idx ON items (created_at_txt);
      CREATE UNIQUE INDEX items_meta_key ON items ((meta_json));
    `);

    const itemId = '550e8400-e29b-41d4-a716-446655440010';
    await client.pool.query(
      `INSERT INTO items (id, created_at_txt, updated_at_txt, meta_json, is_enabled_txt)
       VALUES ($1, $2, $3, $4, $5)`,
      [itemId, '2026-05-01 08:30:00', '2026-05-01T10:30:00+02:00', '{"tags":["a"]}', 'true'],
    );

    const res = await withTransaction(client, (tx) =>
      normalizeColumns(tx, {
        table: 'items',
        columns: {
          id: { to: 'uuid' },
          created_at_txt: { to: 'timestamptz', rename: 'created_at' },
          updated_at_txt: { to: 'timestamptz', rename: 'updated_at' },
          meta_json: { to: 'jsonb', rename: 'meta' },
          is_enabled_txt: { to: 'boolean', rename: 'is_enabled' },
        },
      }),
    );

    expect(res.table).toBe('items');
    expect(res.rows).toBe(1);
    expect(res.columns).toEqual(
      expect.arrayContaining(['id', 'created_at', 'updated_at', 'meta', 'is_enabled']),
    );

    const { rows: colRows } = await client.pool.query<{ column_name: string; data_type: string; udt_name: string }>(
      `SELECT column_name, data_type, udt_name
       FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'items'
       ORDER BY ordinal_position`,
    );
    const types = Object.fromEntries(colRows.map((r) => [r.column_name, r.udt_name]));
    expect(types.id).toBe('uuid');
    expect(types.created_at).toBe('timestamptz');
    expect(types.updated_at).toBe('timestamptz');
    expect(types.meta).toBe('jsonb');
    expect(types.is_enabled).toBe('bool');

    const { rows: dataRows } = await client.pool.query<Record<string, unknown>>(`SELECT * FROM items`);
    expect(dataRows[0]!.id).toBe(itemId);
    expect((dataRows[0]!.created_at as Date).toISOString()).toBe('2026-05-01T08:30:00.000Z');
    expect((dataRows[0]!.updated_at as Date).toISOString()).toBe('2026-05-01T08:30:00.000Z');
    expect(dataRows[0]!.meta).toEqual({ tags: ['a'] });
    expect(dataRows[0]!.is_enabled).toBe(true);

    // Indexes stay
    const { rows: idxRows } = await client.pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'items'`,
    );
    const idxNames = idxRows.map((r) => r.indexname);
    expect(idxNames).toContain('items_created_idx');
    expect(idxNames).toContain('items_meta_key');

    // Inverse call
    await withTransaction(client, (tx) =>
      normalizeColumns(tx, {
        table: 'items',
        columns: {
          id: { to: 'text' },
          created_at: { to: 'text', rename: 'created_at_txt' },
          updated_at: { to: 'text', rename: 'updated_at_txt' },
          meta: { to: 'text', rename: 'meta_json' },
          is_enabled: { to: 'text', rename: 'is_enabled_txt' },
        },
      }),
    );

    const { rows: reverted } = await client.pool.query<Record<string, unknown>>(`SELECT * FROM items`);
    expect(reverted[0]!.id).toBe(itemId);
    expect(reverted[0]!.created_at_txt).toBe('2026-05-01T08:30:00.000Z');
  });

  it('stops when a value does not fit and leaves the table untouched', async () => {
    if (client.backend !== 'postgres') throw new Error('Expected postgres');

    await client.pool.query(`
      CREATE TABLE bad_rows (
        id text PRIMARY KEY,
        created_at text NOT NULL,
        meta_json text NOT NULL,
        is_ok text NOT NULL
      );
      INSERT INTO bad_rows VALUES ('not-a-uuid', '2026-01-01T00:00:00Z', '{}', 'true');
    `);

    await expect(
      withTransaction(client, (tx) =>
        normalizeColumns(tx, {
          table: 'bad_rows',
          columns: {
            id: { to: 'uuid' },
            created_at: { to: 'timestamptz' },
          },
        }),
      ),
    ).rejects.toThrow(/bad_rows.*id/i);

    const { rows } = await client.pool.query<{ data_type: string }>(
      `SELECT data_type FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'bad_rows' AND column_name = 'id'`,
    );
    expect(rows[0]!.data_type).toBe('text');
  });

  it.each([
    '550e8400e29b41d4a716446655440010',
    '550E8400-E29B-41D4-A716-446655440010',
    '{550e8400-e29b-41d4-a716-446655440010}',
    ' 550e8400-e29b-41d4-a716-446655440010 ',
  ])('refuses noncanonical uuid %s without exposing it', async (value) => {
    if (client.backend !== 'postgres') throw new Error('Expected postgres');
    await client.pool.query('CREATE TABLE ids (id text)');
    await client.pool.query('INSERT INTO ids VALUES ($1)', [value]);
    await expect(withTransaction(client, (tx) => normalizeColumns(tx, {
      table: 'ids', columns: { id: { to: 'uuid' } },
    }))).rejects.toThrow('Cannot normalize column "ids"."id" to uuid: 1 value(s) do not fit');
    expect((await client.pool.query('SELECT id FROM ids')).rows).toEqual([{ id: value }]);
  });

  it('stops on an unrecognized default and reports column and expression', async () => {
    if (client.backend !== 'postgres') throw new Error('Expected postgres');
    await client.pool.query(`CREATE TABLE defaults (at text DEFAULT md5(random()::text))`);
    const before = (await client.pool.query(`SELECT column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'defaults'`)).rows;
    await expect(withTransaction(client, (tx) => normalizeColumns(tx, {
      table: 'defaults', columns: { at: { to: 'timestamptz' } },
    }))).rejects.toThrow(/defaults.*at.*md5\(\(random\(\)\)::text\)/);
    expect((await client.pool.query(`SELECT column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'defaults'`)).rows).toEqual(before);
  });

  it('uses an explicit replacement default for an unrecognized expression', async () => {
    if (client.backend !== 'postgres') throw new Error('Expected postgres');
    await client.pool.query(`CREATE TABLE defaults (at text DEFAULT md5(random()::text))`);
    await withTransaction(client, (tx) => normalizeColumns(tx, {
      table: 'defaults', columns: { at: { to: 'timestamptz', default: "'2026-01-01'::timestamptz" } },
    }));
    await client.pool.query('INSERT INTO defaults DEFAULT VALUES');
    expect((await client.pool.query('SELECT at FROM defaults')).rows[0].at.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it.each(['now()', 'CURRENT_TIMESTAMP', 'clock_timestamp()', "to_char(clock_timestamp(), 'YYYY-MM-DD')", '(CURRENT_TIMESTAMP)::text', "to_char(now(), 'YYYY-MM-DD')"])(
    'restores wrapped date default %s as now()', async (expr) => {
      if (client.backend !== 'postgres') throw new Error('Expected postgres');
      await client.pool.query(`CREATE TABLE defaults (at text DEFAULT (${expr})::text)`);
      await withTransaction(client, (tx) => normalizeColumns(tx, {
        table: 'defaults', columns: { at: { to: 'timestamptz' } },
      }));
      const { rows } = await client.pool.query(`SELECT column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'defaults'`);
      expect(rows[0].column_default).toBe('now()');
    },
  );

  it('moves referencing foreign keys in the same call', async () => {
    if (client.backend !== 'postgres') throw new Error('Expected postgres');

    await client.pool.query(`
      CREATE TABLE parents (
        id text PRIMARY KEY,
        name text NOT NULL
      );
      CREATE TABLE children (
        id text PRIMARY KEY,
        parent_id text NOT NULL REFERENCES parents(id) ON DELETE CASCADE
      );
    `);

    const pId = '550e8400-e29b-41d4-a716-446655440020';
    const cId = '550e8400-e29b-41d4-a716-446655440021';
    await client.pool.query(`INSERT INTO parents (id, name) VALUES ($1, 'p1')`, [pId]);
    await client.pool.query(`INSERT INTO children (id, parent_id) VALUES ($1, $2)`, [cId, pId]);

    const res = await withTransaction(client, (tx) =>
      normalizeColumns(tx, {
        table: 'parents',
        columns: {
          id: { to: 'uuid' },
        },
      }),
    );

    expect(res.rewiredForeignKeys).toHaveLength(1);
    expect(res.rewiredForeignKeys[0]!.table).toBe('children');

    const { rows: childCol } = await client.pool.query<{ udt_name: string }>(
      `SELECT udt_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'children' AND column_name = 'parent_id'`,
    );
    expect(childCol[0]!.udt_name).toBe('uuid');

    // FK is still enforced
    await expect(
      client.pool.query(`INSERT INTO children (id, parent_id) VALUES ('c2', gen_random_uuid())`),
    ).rejects.toThrow();
  });

  it('normalizes 200,000 rows in under a minute on PostgreSQL', { timeout: 60_000 }, async () => {
    if (client.backend !== 'postgres') throw new Error('Expected postgres');

    await client.pool.query(`
      CREATE TABLE bulk_items (
        id text PRIMARY KEY,
        "createdAt" text NOT NULL,
        meta_json text NOT NULL,
        is_active text NOT NULL
      );
      INSERT INTO bulk_items (id, "createdAt", meta_json, is_active)
      SELECT gen_random_uuid()::text, '2026-06-01 12:00:00', '{"n":1}', 'true'
      FROM generate_series(1, 200000);
    `);

    const start = Date.now();
    const res = await withTransaction(client, (tx) =>
      normalizeColumns(tx, {
        table: 'bulk_items',
        columns: {
          id: { to: 'uuid' },
          createdAt: { to: 'timestamptz', rename: 'created_at' },
          meta_json: { to: 'jsonb', rename: 'meta' },
          is_active: { to: 'boolean' },
        },
      }),
    );
    const elapsedMs = Date.now() - start;

    expect(res.rows).toBe(200_000);
    expect(elapsedMs).toBeLessThan(60_000);
  });
});
