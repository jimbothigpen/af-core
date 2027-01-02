import { sql } from 'drizzle-orm';
import { customType, serial, text as pgText } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  checkDeclaredTable,
  col,
  defineTable,
  type PgDbClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from './helpers.js';

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) {
  logPgSkip('checkDeclaredTable.pg.test.ts');
}

const tsvector = customType<{ data: string }>({
  dataType: () => 'tsvector',
});

describe.skipIf(!testDbUrl)('checkDeclaredTable (PostgreSQL)', () => {
  let schema: PgTestSchema;
  let client: PgDbClient;

  beforeAll(async () => {
    schema = await createPgTestSchema(testDbUrl!, 'af_check_declared');
  });

  beforeEach(async () => {
    await schema.reset();
    client = await schema.createClient();
  });

  afterAll(async () => {
    await schema?.drop();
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
          .pg((b) => b.defaultNow()),
        meta: col.json<{ tags?: string[] }>('meta').notNull().default({}),
        tags: col.per({
          pg: () => pgText('tags').array(),
          sqlite: () => col.text('tags').buildSqlite(),
        }),
        searchVec: col.per({
          pg: () => tsvector('search_vec'),
          sqlite: () => col.text('search_vec').buildSqlite(),
        }),
        rank: col.integer('rank').notNull().default(7),
        runtimeToken: col.text('runtime_token').notNull().$defaultFn(() => 'gen'),
        updatedTick: col.integer('updated_tick').$onUpdateFn(() => 1),
      },
      {
        indexes: [
          { name: 'items_rank_idx', on: ['rank'] },
          {
            name: 'items_active_slug_idx',
            on: ['slug'],
            unique: true,
            where: (t) => sql`${t.active} = true`,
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

    await client.pool.query(`
      CREATE TABLE parents (id text PRIMARY KEY);
      CREATE TABLE items (
        id text PRIMARY KEY,
        parent_id text,
        slug text NOT NULL CONSTRAINT items_slug_uniq UNIQUE,
        active boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
        meta jsonb NOT NULL DEFAULT '{}'::jsonb,
        tags text[],
        search_vec tsvector,
        rank integer NOT NULL DEFAULT 7,
        runtime_token text NOT NULL,
        updated_tick integer,
        CONSTRAINT items_parent_slug_uniq UNIQUE (parent_id, slug),
        CONSTRAINT items_parent_fk FOREIGN KEY (parent_id) REFERENCES parents (id) ON DELETE CASCADE ON UPDATE RESTRICT,
        CONSTRAINT items_rank_chk CHECK (rank > -10)
      );
      CREATE INDEX items_rank_idx ON items (rank);
      CREATE UNIQUE INDEX items_active_slug_idx ON items (slug) WHERE active IS TRUE;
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
    await client.pool.query(`CREATE TABLE t_cols (id text PRIMARY KEY, extra_col text)`);
    const res = await checkDeclaredTable(client, t);
    expect(res.matches).toBe(false);
    expect(res.differences.some((d) => d.includes('expected_col'))).toBe(true);
    expect(res.differences.some((d) => d.includes('extra_col'))).toBe(true);
  });

  it('detects column type mismatches including arrays and custom types', async () => {
    const t = defineTable('t_types', {
      id: col.text('id').primaryKey(),
      arr: col.per({
        pg: () => pgText('arr').array(),
        sqlite: () => col.text('arr').buildSqlite(),
      }),
      vec: col.per({
        pg: () => tsvector('vec'),
        sqlite: () => col.text('vec').buildSqlite(),
      }),
    });
    await client.pool.query(`
      CREATE TABLE t_types (
        id text PRIMARY KEY,
        arr integer[],
        vec text
      )
    `);
    const res = await checkDeclaredTable(client, t);
    expect(res.matches).toBe(false);
    expect(res.differences.some((d) => d.includes('arr'))).toBe(true);
    expect(res.differences.some((d) => d.includes('vec'))).toBe(true);
  });

  it('detects nullability mismatches', async () => {
    const t = defineTable('t_null', {
      id: col.text('id').primaryKey(),
      req: col.text('req').notNull(),
      opt: col.text('opt'),
    });
    await client.pool.query(`
      CREATE TABLE t_null (
        id text PRIMARY KEY,
        req text,
        opt text NOT NULL
      )
    `);
    const res = await checkDeclaredTable(client, t);
    expect(res.matches).toBe(false);
    expect(res.differences.some((d) => d.includes('req'))).toBe(true);
    expect(res.differences.some((d) => d.includes('opt'))).toBe(true);
  });

  it('detects SQL default presence and literal value mismatches', async () => {
    const t = defineTable('t_def', {
      id: col.text('id').primaryKey(),
      missingDef: col.integer('missing_def').notNull().default(1),
      extraDef: col.integer('extra_def').notNull(),
      wrongLit: col.text('wrong_lit').notNull().default('a'),
      wrongJson: col.json<Record<string, number>>('wrong_json').notNull().default({}),
      missingExpr: col.timestamp('missing_expr').pg((b) => b.defaultNow()),
    });
    await client.pool.query(`
      CREATE TABLE t_def (
        id text PRIMARY KEY,
        missing_def integer NOT NULL,
        extra_def integer NOT NULL DEFAULT 5,
        wrong_lit text NOT NULL DEFAULT 'b',
        wrong_json jsonb NOT NULL DEFAULT '{"x":1}'::jsonb,
        missing_expr timestamptz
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
    await client.pool.query(`CREATE TABLE t_pk (a text NOT NULL, b text NOT NULL, PRIMARY KEY (b, a))`);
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
    await client.pool.query(`
      CREATE TABLE t_idx (id text PRIMARY KEY, a text NOT NULL, b text NOT NULL, c text NOT NULL);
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
    await client.pool.query(`
      CREATE TABLE p1 (id text PRIMARY KEY);
      CREATE TABLE p2 (id text PRIMARY KEY);
      CREATE TABLE t_fk (
        id text PRIMARY KEY,
        p1_id text REFERENCES p1(id) ON DELETE RESTRICT ON UPDATE CASCADE,
        p2_id text REFERENCES p1(id)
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
    await client.pool.query(`
      CREATE TABLE t_chk (
        id text PRIMARY KEY,
        n integer NOT NULL,
        CONSTRAINT chk_unexpected CHECK (n >= 0)
      )
    `);
    const res = await checkDeclaredTable(client, t);
    expect(res.matches).toBe(false);
    expect(res.differences.some((d) => d.includes('chk_expected'))).toBe(true);
    expect(res.differences.some((d) => d.includes('chk_unexpected'))).toBe(true);
  });

  it('succeeds in a read-only PostgreSQL transaction and leaves the database unchanged', async () => {
    const t = defineTable('ro_tbl', {
      id: col.text('id').primaryKey(),
      body: col.text('body').notNull(),
    });
    await client.pool.query(`
      CREATE TABLE ro_tbl (id text PRIMARY KEY, body text NOT NULL);
      INSERT INTO ro_tbl (id, body) VALUES ('1', 'hello');
    `);

    const conn = await client.pool.connect();
    try {
      await conn.query('BEGIN READ ONLY');
      const roClient: PgDbClient = {
        ...client,
        pool: {
          query: (text: string, values?: unknown[]) => conn.query(text, values),
        } as PgDbClient['pool'],
      };
      const res = await checkDeclaredTable(roClient, t);
      expect(res).toEqual({
        table: 'ro_tbl',
        exists: true,
        matches: true,
        differences: [],
      });
      await conn.query('ROLLBACK');
    } finally {
      conn.release();
    }

    const rows = await client.pool.query(`SELECT id, body FROM ro_tbl`);
    expect(rows.rows).toEqual([{ id: '1', body: 'hello' }]);
  });

  it('accepts the sequence default of a serial column', async () => {
    await client.pool.query('CREATE TABLE seqs (id serial PRIMARY KEY)');
    const t = defineTable('seqs', {
      id: col.per({
        pg: () => serial('id'),
        sqlite: () => col.integer('id').buildSqlite(),
      }).primaryKey(),
    });
    expect((await checkDeclaredTable(client, t)).differences).toEqual([]);
  });


  it('accepts an empty-array default and reports a filled one', async () => {
    await client.pool.query(`CREATE TABLE arr (a text[] NOT NULL DEFAULT '{}', b text[] NOT NULL DEFAULT '{x}')`);
    const list = (name: string) =>
      col.per({
        pg: () => pgText(name).array(),
        sqlite: () => col.json<string[]>(name).buildSqlite(),
      }).notNull().default([]);
    const t = defineTable('arr', { a: list('a'), b: list('b') });
    const { differences } = await checkDeclaredTable(client, t);
    expect(differences).toHaveLength(1);
    expect(differences[0]).toContain('column "b"');
  });

});
