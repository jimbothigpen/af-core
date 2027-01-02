import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDbClient,
  FullTextError,
  fullTextMigrations,
  MigrationError,
  runAdvisoryMigrations,
  searchFullText,
  type PgDbClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from './helpers.js';

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) {
  logPgSkip('fullTextReplaces.pg.test.ts');
}

async function getPgTrgmSchema(baseUrl: string): Promise<string | null> {
  const pool = new pg.Pool({ connectionString: baseUrl, max: 1 });
  try {
    await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm').catch(() => {});
    const res = await pool.query<{ nspname: string }>(
      `SELECT n.nspname
       FROM pg_extension e
       JOIN pg_namespace n ON n.oid = e.extnamespace
       WHERE e.extname = 'pg_trgm'`,
    );
    return res.rows[0]?.nspname ?? null;
  } finally {
    await pool.end();
  }
}

function withSearchPath(databaseUrl: string, schemas: string[]): string {
  const url = new URL(databaseUrl);
  url.searchParams.set('options', `-csearch_path=${schemas.join(',')}`);
  return url.toString();
}

async function listTableColumns(
  client: PgDbClient,
  schemaName: string,
  table: string,
): Promise<Array<{ column_name: string; data_type: string; is_generated: string }>> {
  const res = await client.pool.query<{
    column_name: string;
    data_type: string;
    is_generated: string;
  }>(
    `SELECT column_name, data_type, is_generated
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2
     ORDER BY ordinal_position`,
    [schemaName, table],
  );
  return res.rows;
}

async function listTableIndexes(
  client: PgDbClient,
  schemaName: string,
  table: string,
): Promise<Array<{ indexname: string; indexdef: string }>> {
  const res = await client.pool.query<{ indexname: string; indexdef: string }>(
    `SELECT indexname, indexdef
     FROM pg_indexes
     WHERE schemaname = $1 AND tablename = $2
     ORDER BY indexname`,
    [schemaName, table],
  );
  return res.rows;
}

describe.skipIf(!testDbUrl)('fullTextMigrations replaces (PostgreSQL)', () => {
  let schema: PgTestSchema;
  let pgTrgmSchema: string | null = null;
  let client: PgDbClient;

  async function openClient(): Promise<PgDbClient> {
    const schemas = pgTrgmSchema ? [schema.schemaName, pgTrgmSchema] : [schema.schemaName];
    const c = await createDbClient({
      assertHa: false,
      backend: 'postgres',
      databaseUrl: withSearchPath(schema.databaseUrl, schemas),
    });
    if (c.backend !== 'postgres') throw new Error('expected postgres client');
    return c;
  }

  beforeAll(async () => {
    pgTrgmSchema = await getPgTrgmSchema(testDbUrl!);
    schema = await createPgTestSchema(testDbUrl!, 'af_ft_replaces');
    client = await openClient();
  });

  beforeEach(async () => {
    await client.close().catch(() => {});
    await schema.reset();
    client = await openClient();
  });

  afterAll(async () => {
    await client?.close().catch(() => {});
    await schema?.drop();
  });

  it('renames existing generated tsvector column and matching GIN index without duplicating', async () => {
    await client.pool.query(`
      CREATE TABLE upload_chunks (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', coalesce(content, ''))) STORED
      );
      CREATE INDEX idx_upload_chunks_tsv ON upload_chunks USING GIN (tsv);
      INSERT INTO upload_chunks (id, content) VALUES ('c1', 'PostgreSQL generated tsvector migration');
    `);

    const beforeCols = await client.pool.query<{ attnum: number }>(
      `SELECT attnum FROM pg_attribute
       WHERE attrelid = to_regclass('upload_chunks') AND attname = 'tsv'`,
    );
    const originalAttnum = beforeCols.rows[0]?.attnum;
    expect(originalAttnum).toBeGreaterThan(0);

    const migrations = fullTextMigrations({
      table: 'upload_chunks',
      idColumn: 'id',
      columns: ['content'],
      replaces: {
        column: 'tsv',
        indexes: ['idx_upload_chunks_tsv'],
      },
    });

    await runAdvisoryMigrations(client, { migrations });

    const cols = await listTableColumns(client, schema.schemaName, 'upload_chunks');
    expect(cols.map((c) => c.column_name)).toEqual(['id', 'content', 'search_tsv']);

    // Renamed in place (same attnum, no table rewrite / second column)
    const afterCols = await client.pool.query<{ attnum: number }>(
      `SELECT attnum FROM pg_attribute
       WHERE attrelid = to_regclass('upload_chunks') AND attname = 'search_tsv'`,
    );
    expect(afterCols.rows[0]?.attnum).toBe(originalAttnum);

    const indexes = await listTableIndexes(client, schema.schemaName, 'upload_chunks');
    const indexNames = indexes.map((i) => i.indexname);
    expect(indexNames).not.toContain('idx_upload_chunks_tsv');
    expect(indexNames).toContain('upload_chunks_search_tsv_idx');
    expect(indexNames.filter((n) => n === 'upload_chunks_search_tsv_idx')).toHaveLength(1);
    if (pgTrgmSchema) {
      expect(indexNames).toContain('upload_chunks_search_trgm_idx');
      expect(indexNames.filter((n) => n === 'upload_chunks_search_trgm_idx')).toHaveLength(1);
    }

    const hits = await searchFullText(client, {
      table: 'upload_chunks',
      query: 'tsvector',
      limit: 10,
    });
    expect(hits.map((h) => h.id)).toEqual(['c1']);
  });

  it('drops mismatched trgm index and creates core indexes once', async () => {
    if (!pgTrgmSchema) {
      return;
    }

    await client.pool.query(`
      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL
      );
      CREATE INDEX idx_notes_trgm ON notes USING GIN (content gin_trgm_ops);
      INSERT INTO notes (id, content) VALUES ('n1', 'Trigram similarity search index');
    `);

    const migrations = fullTextMigrations({
      table: 'notes',
      idColumn: 'id',
      columns: ['content'],
      replaces: {
        indexes: ['idx_notes_trgm'],
      },
    });

    await runAdvisoryMigrations(client, { migrations });

    const indexes = await listTableIndexes(client, schema.schemaName, 'notes');
    const indexNames = indexes.map((i) => i.indexname);
    expect(indexNames).not.toContain('idx_notes_trgm');
    expect(indexNames).toContain('notes_search_tsv_idx');
    expect(indexNames).toContain('notes_search_trgm_idx');
    expect(indexNames.filter((n) => n === 'notes_search_trgm_idx')).toHaveLength(1);

    const hits = await searchFullText(client, {
      table: 'notes',
      query: 'simlarity',
      limit: 10,
    });
    expect(hits.map((h) => h.id)).toEqual(['n1']);
  });

  it('produces the same schema on a fresh install as without replaces', async () => {
    await client.pool.query(`
      CREATE TABLE fresh_with (id TEXT PRIMARY KEY, content TEXT NOT NULL);
      CREATE TABLE fresh_without (id TEXT PRIMARY KEY, content TEXT NOT NULL);
    `);

    await runAdvisoryMigrations(client, {
      migrations: fullTextMigrations({
        table: 'fresh_with',
        idColumn: 'id',
        columns: ['content'],
        replaces: { column: 'tsv', indexes: ['idx_fresh_tsv', 'idx_fresh_trgm'] },
      }),
    });
    await runAdvisoryMigrations(client, {
      migrations: fullTextMigrations({
        table: 'fresh_without',
        idColumn: 'id',
        columns: ['content'],
      }),
    });

    const colsWith = await listTableColumns(client, schema.schemaName, 'fresh_with');
    const colsWithout = await listTableColumns(client, schema.schemaName, 'fresh_without');
    expect(colsWith).toEqual(colsWithout);

    const idxWith = (await listTableIndexes(client, schema.schemaName, 'fresh_with')).map((i) =>
      i.indexname.replace(/^fresh_with_/, ''),
    );
    const idxWithout = (await listTableIndexes(client, schema.schemaName, 'fresh_without')).map((i) =>
      i.indexname.replace(/^fresh_without_/, ''),
    );
    expect(idxWith).toEqual(idxWithout);
  });

  it('is idempotent when run twice', async () => {
    await client.pool.query(`
      CREATE TABLE docs (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', coalesce(content, ''))) STORED
      );
      CREATE INDEX idx_docs_tsv ON docs USING GIN (tsv);
    `);

    const migrations = fullTextMigrations({
      table: 'docs',
      idColumn: 'id',
      columns: ['content'],
      replaces: { column: 'tsv', indexes: ['idx_docs_tsv'] },
    });

    const first = await runAdvisoryMigrations(client, { migrations });
    expect(first.applied.length).toBeGreaterThan(0);

    const second = await runAdvisoryMigrations(client, { migrations });
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(migrations.map((m) => m.id));
  });

  it('works for a table already migrated by fullTextMigrations', async () => {
    await client.pool.query(`
      CREATE TABLE legacy_docs (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL
      );
    `);

    await runAdvisoryMigrations(client, {
      migrations: fullTextMigrations({
        table: 'legacy_docs',
        idColumn: 'id',
        columns: ['content'],
      }),
    });

    await client.pool.query(`CREATE INDEX idx_legacy_docs_tsv ON legacy_docs USING GIN (search_tsv)`);

    const secondRun = await runAdvisoryMigrations(client, {
      migrations: fullTextMigrations({
        table: 'legacy_docs',
        idColumn: 'id',
        columns: ['content'],
        replaces: { indexes: ['idx_legacy_docs_tsv'] },
      }),
    });

    expect(secondRun.applied.length).toBeGreaterThan(0);
    const indexNames = (await listTableIndexes(client, schema.schemaName, 'legacy_docs')).map(
      (i) => i.indexname,
    );
    expect(indexNames).not.toContain('idx_legacy_docs_tsv');
    expect(indexNames).toContain('legacy_docs_search_tsv_idx');
  });

  it('errors and changes nothing when replaces.column is not a generated tsvector column', async () => {
    await client.pool.query(`
      CREATE TABLE bad_col_text (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL
      );
      CREATE TABLE bad_col_nongen (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        tsv TSVECTOR
      );
    `);

    await expect(
      runAdvisoryMigrations(client, {
        migrations: fullTextMigrations({
          table: 'bad_col_text',
          idColumn: 'id',
          columns: ['content'],
          replaces: { column: 'content' },
        }),
      }),
    ).rejects.toThrow();

    const textCols = await listTableColumns(client, schema.schemaName, 'bad_col_text');
    expect(textCols.map((c) => c.column_name)).toEqual(['id', 'content']);

    await expect(
      runAdvisoryMigrations(client, {
        migrations: fullTextMigrations({
          table: 'bad_col_nongen',
          idColumn: 'id',
          columns: ['content'],
          replaces: { column: 'tsv' },
        }),
      }),
    ).rejects.toThrow();

    const nongenCols = await listTableColumns(client, schema.schemaName, 'bad_col_nongen');
    expect(nongenCols.map((c) => c.column_name)).toEqual(['id', 'content', 'tsv']);
  });

  it('never touches an index belonging to another table', async () => {
    await client.pool.query(`
      CREATE TABLE target_tbl (id TEXT PRIMARY KEY, content TEXT NOT NULL);
      CREATE TABLE other_tbl (id TEXT PRIMARY KEY, content TEXT NOT NULL);
      CREATE INDEX idx_other_tbl_content ON other_tbl USING GIN (to_tsvector('english', content));
    `);

    await runAdvisoryMigrations(client, {
      migrations: fullTextMigrations({
        table: 'target_tbl',
        idColumn: 'id',
        columns: ['content'],
        replaces: { indexes: ['idx_other_tbl_content'] },
      }),
    });

    const otherIndexes = await listTableIndexes(client, schema.schemaName, 'other_tbl');
    expect(otherIndexes.map((i) => i.indexname)).toContain('idx_other_tbl_content');
  });

  it('refuses replaces.column when generation expression does not match options and leaves table and indexes unchanged', async () => {
    await client.pool.query(`
      CREATE TABLE articles (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        fts TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', title)) STORED
      );
      CREATE INDEX idx_articles_fts ON articles USING GIN (fts);
    `);

    let caught: unknown;
    try {
      await runAdvisoryMigrations(client, {
        migrations: fullTextMigrations({
          table: 'articles',
          idColumn: 'id',
          columns: ['title', 'body'],
          language: 'english',
          replaces: { column: 'fts', indexes: ['idx_articles_fts'] },
        }),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(MigrationError);
    const cause = (caught as MigrationError).cause;
    expect(cause).toBeInstanceOf(FullTextError);
    const msg = (cause as FullTextError).message;
    expect(msg).toContain('articles');
    expect(msg).toContain('fts');
    expect(msg).toContain("'simple'");
    expect(msg).toContain("'english'");

    const cols = await listTableColumns(client, schema.schemaName, 'articles');
    expect(cols.map((c) => c.column_name)).toEqual(['id', 'title', 'body', 'fts']);
    const indexes = await listTableIndexes(client, schema.schemaName, 'articles');
    expect(indexes.map((i) => i.indexname)).toContain('idx_articles_fts');
    expect(indexes.map((i) => i.indexname)).not.toContain('articles_search_tsv_idx');
  });

  it('refuses search_tsv when its generation expression does not match options and adopts when it matches', async () => {
    await client.pool.query(`
      CREATE TABLE mismatch_tsv (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        search_tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', title)) STORED
      );
      CREATE TABLE match_tsv (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        search_tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', coalesce(title, '') || ' ' || coalesce(body, ''))) STORED
      );
      INSERT INTO match_tsv (id, title, body) VALUES ('m1', 'Hello', 'World');
    `);

    let caught: unknown;
    try {
      await runAdvisoryMigrations(client, {
        migrations: fullTextMigrations({
          table: 'mismatch_tsv',
          idColumn: 'id',
          columns: ['title', 'body'],
          language: 'english',
          replaces: { column: 'search_tsv' },
        }),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(MigrationError);
    const cause = (caught as MigrationError).cause;
    expect(cause).toBeInstanceOf(FullTextError);
    const msg = (cause as FullTextError).message;
    expect(msg).toContain('mismatch_tsv');
    expect(msg).toContain('search_tsv');
    expect(msg).toContain("'simple'");
    expect(msg).toContain("'english'");

    await runAdvisoryMigrations(client, {
      migrations: fullTextMigrations({
        table: 'match_tsv',
        idColumn: 'id',
        columns: ['title', 'body'],
        language: 'english',
        replaces: { column: 'search_tsv' },
      }),
    });

    const hits = await searchFullText(client, {
      table: 'match_tsv',
      query: 'world',
      limit: 10,
    });
    expect(hits.map((h) => h.id)).toEqual(['m1']);
  });

  it('refuses replaces.indexes for unique, primary, or constraint-backing indexes before anything is changed', async () => {
    await client.pool.query(`
      CREATE TABLE guarded_items (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        code TEXT NOT NULL,
        content TEXT NOT NULL,
        tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', coalesce(content, ''))) STORED,
        CONSTRAINT uq_guarded_items_code UNIQUE (code)
      );
      CREATE UNIQUE INDEX idx_guarded_items_slug_uniq ON guarded_items (slug);
      CREATE INDEX idx_guarded_items_tsv ON guarded_items USING GIN (tsv);
    `);

    for (const badIdx of ['idx_guarded_items_slug_uniq', 'guarded_items_pkey', 'uq_guarded_items_code']) {
      let caught: unknown;
      try {
        await runAdvisoryMigrations(client, {
          migrations: fullTextMigrations({
            table: 'guarded_items',
            idColumn: 'id',
            columns: ['content'],
            replaces: {
              column: 'tsv',
              indexes: ['idx_guarded_items_tsv', badIdx],
            },
          }),
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(MigrationError);
      expect((caught as MigrationError).cause).toBeInstanceOf(FullTextError);

      const cols = await listTableColumns(client, schema.schemaName, 'guarded_items');
      expect(cols.map((c) => c.column_name)).toEqual(['id', 'slug', 'code', 'content', 'tsv']);
      const indexes = await listTableIndexes(client, schema.schemaName, 'guarded_items');
      const indexNames = indexes.map((i) => i.indexname);
      expect(indexNames).toContain('idx_guarded_items_tsv');
      expect(indexNames).toContain(badIdx);
      expect(indexNames).not.toContain('guarded_items_search_tsv_idx');
    }
  });
});
