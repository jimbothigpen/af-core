import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkDeclaredTable,
  col,
  createDbClient,
  defineTable,
  type SqliteDbClient,
} from '../../src/db/index.js';

describe('checkDeclaredTable (SQLite)', () => {
  let dir: string;
  let client: SqliteDbClient;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'af-check-declared-'));
    const created = await createDbClient({
      backend: 'sqlite',
      sqlitePath: join(dir, 'test.sqlite'),
      assertHa: false,
    });
    if (created.backend !== 'sqlite') {
      throw new Error('Expected sqlite client');
    }
    client = created;
  });

  afterEach(() => {
    client?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns exists: false and matches: false when table is missing', async () => {
    const t = defineTable('missing_tbl', { id: col.text('id').primaryKey() });
    const res = await checkDeclaredTable(client, t);
    expect(res.table).toBe('missing_tbl');
    expect(res.exists).toBe(false);
    expect(res.matches).toBe(false);
    expect(res.differences.length).toBeGreaterThan(0);
  });

  it('reports no differences for a matching table created by hand DDL', async () => {
    const parents = defineTable('parents', { id: col.text('id').primaryKey() });
    const items = defineTable(
      'items',
      {
        id: col.text('id').primaryKey(),
        parentId: col.text('parent_id'),
        slug: col.text('slug').notNull().unique('items_slug_uniq'),
        active: col.boolean('active').notNull().default(true),
        createdAt: col
          .timestamp('created_at')
          .notNull()
          .default(new Date(0)),
        meta: col.json<{ tags?: string[] }>('meta').notNull().default({}),
        rank: col.integer('rank').notNull().default(7),
        runtimeToken: col.text('runtime_token').notNull().$defaultFn(() => 'gen'),
        updatedTick: col.integer('updated_tick').$onUpdateFn(() => 1),
        exprStamp: col
          .text('expr_stamp')
          .sqlite((b) => b.default(sql`(datetime('now'))`)),
      },
      {
        indexes: [
          { name: 'items_rank_idx', on: ['rank'] },
          {
            name: 'items_active_slug_idx',
            on: ['slug'],
            unique: true,
            where: (t) => sql`${t.active} = 1`,
          },
        ],
        uniques: [{ name: 'items_parent_slug_uniq', columns: ['parentId', 'slug'] }],
        foreignKeys: [
          {
            name: 'items_parent_fk',
            columns: ['parentId'],
            references: {
              pg: () => [parents.pg.id],
              sqlite: () => [parents.sqlite.id],
            },
            onDelete: 'cascade',
            onUpdate: 'restrict',
          },
        ],
        checks: [{ name: 'items_rank_chk', sql: (t) => sql`${t.rank} >= 0` }],
      },
    );

    client.sqlite.exec(`
      CREATE TABLE parents (id TEXT PRIMARY KEY);
      CREATE TABLE items (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        slug TEXT NOT NULL UNIQUE,
        active INTEGER NOT NULL DEFAULT true,
        created_at INTEGER NOT NULL DEFAULT 0,
        meta TEXT NOT NULL DEFAULT '{}',
        rank INTEGER NOT NULL DEFAULT 7,
        runtime_token TEXT NOT NULL,
        updated_tick INTEGER,
        expr_stamp TEXT DEFAULT (datetime('current_timestamp')),
        CONSTRAINT items_parent_slug_uniq UNIQUE (parent_id, slug),
        CONSTRAINT items_parent_fk FOREIGN KEY (parent_id) REFERENCES parents (id) ON DELETE CASCADE ON UPDATE RESTRICT,
        CONSTRAINT items_rank_chk CHECK (rank > -10)
      );
      CREATE INDEX items_rank_idx ON items (rank);
      CREATE UNIQUE INDEX items_active_slug_idx ON items (slug) WHERE active IS NOT NULL;
    `);

    const res = await checkDeclaredTable(client, items);
    expect(res).toEqual({
      table: 'items',
      exists: true,
      matches: true,
      differences: [],
    });
  });

  it('detects missing and extra columns', async () => {
    const t = defineTable('t_cols', {
      id: col.text('id').primaryKey(),
      expectedCol: col.text('expected_col'),
    });
    client.sqlite.exec(`CREATE TABLE t_cols (id TEXT PRIMARY KEY, extra_col TEXT)`);
    const res = await checkDeclaredTable(client, t);
    expect(res.exists).toBe(true);
    expect(res.matches).toBe(false);
    expect(res.differences.some((d) => d.includes('expected_col'))).toBe(true);
    expect(res.differences.some((d) => d.includes('extra_col'))).toBe(true);
  });

  it('detects column type affinity mismatches', async () => {
    const t = defineTable('t_types', {
      id: col.text('id').primaryKey(),
      count: col.integer('count').notNull(),
      flag: col.boolean('flag').notNull(),
    });
    // VARCHAR(64) has text affinity (matches text), INT has integer affinity (matches integer),
    // but BOOLEAN has numeric affinity (does NOT match integer).
    client.sqlite.exec(`
      CREATE TABLE t_types (
        id VARCHAR(64) PRIMARY KEY,
        count TEXT NOT NULL,
        flag BOOLEAN NOT NULL
      )
    `);
    const res = await checkDeclaredTable(client, t);
    expect(res.matches).toBe(false);
    expect(res.differences.some((d) => d.includes('count'))).toBe(true);
    expect(res.differences.some((d) => d.includes('flag'))).toBe(true);
    expect(res.differences.some((d) => d.includes('id'))).toBe(false);
  });

  it('detects nullability mismatches while ignoring SQLite primary key nullability', async () => {
    const t = defineTable('t_null', {
      id: col.text('id').primaryKey(),
      req: col.text('req').notNull(),
      opt: col.text('opt'),
    });
    client.sqlite.exec(`
      CREATE TABLE t_null (
        id TEXT PRIMARY KEY,
        req TEXT,
        opt TEXT NOT NULL
      )
    `);
    const res = await checkDeclaredTable(client, t);
    expect(res.matches).toBe(false);
    expect(res.differences.some((d) => d.includes('req'))).toBe(true);
    expect(res.differences.some((d) => d.includes('opt'))).toBe(true);
    expect(res.differences.some((d) => d.includes('"id"'))).toBe(false);
  });

  it('detects SQL default presence and literal value mismatches', async () => {
    const t = defineTable('t_def', {
      id: col.text('id').primaryKey(),
      missingDef: col.integer('missing_def').notNull().default(1),
      extraDef: col.integer('extra_def').notNull(),
      wrongLit: col.text('wrong_lit').notNull().default('a'),
      wrongJson: col.json<Record<string, number>>('wrong_json').notNull().default({}),
      missingExpr: col.text('missing_expr').sqlite((b) => b.default(sql`(datetime('now'))`)),
    });
    client.sqlite.exec(`
      CREATE TABLE t_def (
        id TEXT PRIMARY KEY,
        missing_def INTEGER NOT NULL,
        extra_def INTEGER NOT NULL DEFAULT 5,
        wrong_lit TEXT NOT NULL DEFAULT 'b',
        wrong_json TEXT NOT NULL DEFAULT '{"x":1}',
        missing_expr TEXT
      )
    `);
    const res = await checkDeclaredTable(client, t);
    expect(res.matches).toBe(false);
    expect(res.differences.some((d) => d.includes('missing_def'))).toBe(true);
    expect(res.differences.some((d) => d.includes('extra_def'))).toBe(true);
    expect(res.differences.some((d) => d.includes('wrong_lit'))).toBe(true);
    expect(res.differences.some((d) => d.includes('wrong_json'))).toBe(true);
    expect(res.differences.some((d) => d.includes('missing_expr'))).toBe(true);
  });

  it('detects primary key column mismatches', async () => {
    const t = defineTable(
      't_pk',
      {
        a: col.text('a').notNull(),
        b: col.text('b').notNull(),
      },
      { primaryKey: { name: 't_pk_pk', columns: ['a', 'b'] } },
    );
    client.sqlite.exec(`CREATE TABLE t_pk (a TEXT NOT NULL, b TEXT NOT NULL, PRIMARY KEY (b, a))`);
    const res = await checkDeclaredTable(client, t);
    expect(res.matches).toBe(false);
    expect(res.differences.some((d) => d.toLowerCase().includes('primary key'))).toBe(true);
  });

  it('detects index and unique constraint mismatches (missing, extra, unique flag, columns, name, partial)', async () => {
    const t = defineTable(
      't_idx',
      {
        id: col.text('id').primaryKey(),
        a: col.text('a').notNull(),
        b: col.text('b').notNull(),
        c: col.text('c').notNull(),
      },
      {
        indexes: [
          { name: 'idx_missing', on: ['a'] },
          { name: 'idx_wrong_flag', on: ['b'], unique: true },
          { name: 'idx_wrong_partial', on: ['c'], where: (cols) => sql`${cols.c} <> ''` },
        ],
      },
    );
    client.sqlite.exec(`
      CREATE TABLE t_idx (id TEXT PRIMARY KEY, a TEXT NOT NULL, b TEXT NOT NULL, c TEXT NOT NULL);
      CREATE INDEX idx_wrong_flag ON t_idx (b);
      CREATE INDEX idx_wrong_partial ON t_idx (c);
      CREATE INDEX idx_extra ON t_idx (a, b);
    `);
    const res = await checkDeclaredTable(client, t);
    expect(res.matches).toBe(false);
    expect(res.differences.some((d) => d.includes('idx_missing'))).toBe(true);
    expect(res.differences.some((d) => d.includes('idx_wrong_flag'))).toBe(true);
    expect(res.differences.some((d) => d.includes('idx_wrong_partial'))).toBe(true);
    expect(res.differences.some((d) => d.includes('idx_extra'))).toBe(true);
  });

  it('detects foreign key mismatches (missing, extra, target, onDelete, onUpdate)', async () => {
    const p1 = defineTable('p1', { id: col.text('id').primaryKey() });
    const p2 = defineTable('p2', { id: col.text('id').primaryKey() });
    const t = defineTable(
      't_fk',
      {
        id: col.text('id').primaryKey(),
        p1Id: col.text('p1_id'),
        p2Id: col.text('p2_id'),
      },
      {
        foreignKeys: [
          {
            name: 'fk_1',
            columns: ['p1Id'],
            references: { pg: () => [p1.pg.id], sqlite: () => [p1.sqlite.id] },
            onDelete: 'cascade',
            onUpdate: 'no action',
          },
          {
            name: 'fk_2',
            columns: ['p2Id'],
            references: { pg: () => [p2.pg.id], sqlite: () => [p2.sqlite.id] },
          },
        ],
      },
    );
    client.sqlite.exec(`
      CREATE TABLE p1 (id TEXT PRIMARY KEY);
      CREATE TABLE p2 (id TEXT PRIMARY KEY);
      CREATE TABLE t_fk (
        id TEXT PRIMARY KEY,
        p1_id TEXT REFERENCES p1(id) ON DELETE RESTRICT ON UPDATE CASCADE,
        p2_id TEXT REFERENCES p1(id)
      );
    `);
    const res = await checkDeclaredTable(client, t);
    expect(res.matches).toBe(false);
    expect(res.differences.some((d) => d.includes('p1_id'))).toBe(true);
    expect(res.differences.some((d) => d.includes('p2_id') || d.includes('p2'))).toBe(true);
  });

  it('detects check constraint mismatches by name (missing and extra)', async () => {
    const t = defineTable(
      't_chk',
      {
        id: col.text('id').primaryKey(),
        n: col.integer('n').notNull(),
      },
      {
        checks: [{ name: 'chk_expected', sql: (cols) => sql`${cols.n} > 0` }],
      },
    );
    client.sqlite.exec(`
      CREATE TABLE t_chk (
        id TEXT PRIMARY KEY,
        n INTEGER NOT NULL,
        CONSTRAINT chk_unexpected CHECK (n >= 0)
      )
    `);
    const res = await checkDeclaredTable(client, t);
    expect(res.matches).toBe(false);
    expect(res.differences.some((d) => d.includes('chk_expected'))).toBe(true);
    expect(res.differences.some((d) => d.includes('chk_unexpected'))).toBe(true);
  });

  it('works with a read-only SQLite handle and leaves the database unchanged', async () => {
    const t = defineTable('ro_tbl', {
      id: col.text('id').primaryKey(),
      body: col.text('body').notNull(),
    });
    client.sqlite.exec(`
      CREATE TABLE ro_tbl (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      INSERT INTO ro_tbl (id, body) VALUES ('1', 'hello');
    `);
    const beforeMaster = client.sqlite
      .prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY name`)
      .all();
    const beforeRows = client.sqlite.prepare(`SELECT * FROM ro_tbl`).all();

    const roSqlite = new Database(client.path, { readonly: true });
    const roClient: SqliteDbClient = {
      backend: 'sqlite',
      db: client.db,
      sqlite: roSqlite,
      path: client.path,
      close: () => roSqlite.close(),
    };
    try {
      const res = await checkDeclaredTable(roClient, t);
      expect(res).toEqual({
        table: 'ro_tbl',
        exists: true,
        matches: true,
        differences: [],
      });
    } finally {
      roClient.close();
    }

    expect(
      client.sqlite.prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY name`).all(),
    ).toEqual(beforeMaster);
    expect(client.sqlite.prepare(`SELECT * FROM ro_tbl`).all()).toEqual(beforeRows);
  });

  it('sees a named check written on a column', async () => {
    client.sqlite.exec('CREATE TABLE col_chk (n integer NOT NULL CONSTRAINT col_chk_n CHECK (n > 0))');
    const t = defineTable(
      'col_chk',
      { n: col.integer('n').notNull() },
      { checks: [{ name: 'col_chk_n', sql: (c) => sql`${c.n} > 0` }] },
    );
    expect((await checkDeclaredTable(client, t)).differences).toEqual([]);
  });

});
