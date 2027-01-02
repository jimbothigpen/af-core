import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDbClient,
  fullTextMigrations,
  runAdvisoryMigrations,
  searchFullText,
  type DbBackend,
  type DbClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

const pgUrl = getTestDatabaseUrl();
if (!pgUrl) {
  logPgSkip('fullText PostgreSQL tests');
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

describe('fullTextMigrations & searchFullText validation', () => {
  it('rejects invalid SQL identifiers', () => {
    expect(() =>
      fullTextMigrations({
        table: 'articles; DROP TABLE users',
        idColumn: 'id',
        columns: ['title'],
      }),
    ).toThrow(/table/i);

    expect(() =>
      fullTextMigrations({
        table: 'articles',
        idColumn: '1bad',
        columns: ['title'],
      }),
    ).toThrow(/idColumn/i);

    expect(() =>
      fullTextMigrations({
        table: 'articles',
        idColumn: 'id',
        columns: [],
      }),
    ).toThrow(/columns/i);

    expect(() =>
      fullTextMigrations({
        table: 'articles',
        idColumn: 'id',
        columns: ['title', 'bad col'],
      }),
    ).toThrow(/column/i);

    expect(() =>
      fullTextMigrations({
        table: 'articles',
        idColumn: 'id',
        columns: ['title'],
        language: 'english; DROP TABLE users',
      }),
    ).toThrow(/language/i);

    expect(() =>
      fullTextMigrations({
        table: 'articles',
        idColumn: 'id',
        columns: ['title'],
        replaces: { column: 'bad col' },
      }),
    ).toThrow(/column/i);

    expect(() =>
      fullTextMigrations({
        table: 'articles',
        idColumn: 'id',
        columns: ['title'],
        replaces: { indexes: ['idx; DROP TABLE users'] },
      }),
    ).toThrow(/index/i);
  });

  it('rejects non-positive or non-integer limits and returns [] for empty queries', async () => {
    const client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' });
    try {
      await expect(
        searchFullText(client, { table: 'articles', query: 'hello', limit: 0 }),
      ).rejects.toThrow(/limit/i);
      await expect(
        searchFullText(client, { table: 'articles', query: 'hello', limit: -1 }),
      ).rejects.toThrow(/limit/i);
      await expect(
        searchFullText(client, { table: 'articles', query: 'hello', limit: 1.5 }),
      ).rejects.toThrow(/limit/i);

      expect(await searchFullText(client, { table: 'articles', query: '', limit: 10 })).toEqual([]);
      expect(await searchFullText(client, { table: 'articles', query: '   \t\n ', limit: 10 })).toEqual([]);
      expect(await searchFullText(client, { table: 'articles', query: null, limit: 10 })).toEqual([]);
      expect(await searchFullText(client, { table: 'articles', query: undefined, limit: 10 })).toEqual([]);
    } finally {
      await client.close();
    }
  });
});

async function execSql(client: DbClient, sql: string, params: unknown[] = []): Promise<void> {
  if (client.backend === 'sqlite') {
    client.sqlite.prepare(sql).run(...params);
  } else {
    await client.pool.query(sql, params);
  }
}

describe.each<{ backend: DbBackend; skip?: boolean }>([
  { backend: 'sqlite' },
  { backend: 'postgres', skip: !pgUrl },
])('fullText ($backend)', ({ backend, skip }) => {
  let client: DbClient;
  let pgSchema: PgTestSchema | undefined;
  let pgTrgmSchema: string | null = null;

  const migrations = fullTextMigrations({
    table: 'docs',
    idColumn: 'id',
    columns: ['title', 'body'],
    language: 'english',
  });

  async function openPgClient(): Promise<DbClient> {
    if (!pgSchema) throw new Error('expected pgSchema');
    const schemas = pgTrgmSchema ? [pgSchema.schemaName, pgTrgmSchema] : [pgSchema.schemaName];
    return createDbClient({
      assertHa: false,
      backend: 'postgres',
      databaseUrl: withSearchPath(pgSchema.databaseUrl, schemas),
    });
  }

  beforeAll(async () => {
    if (skip) return;
    if (backend === 'sqlite') {
      client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' });
    } else {
      pgTrgmSchema = await getPgTrgmSchema(pgUrl!);
      pgSchema = await createPgTestSchema(pgUrl!, 'fulltext');
      client = await openPgClient();
    }
  });

  beforeEach(async () => {
    if (skip) return;
    if (backend === 'sqlite') {
      if (client.backend !== 'sqlite') throw new Error('expected sqlite');
      client.sqlite.exec(`
        DROP TRIGGER IF EXISTS docs_fts_ai;
        DROP TRIGGER IF EXISTS docs_fts_ad;
        DROP TRIGGER IF EXISTS docs_fts_au;
        DROP TABLE IF EXISTS docs_fts;
        DROP TABLE IF EXISTS docs;
        DROP TABLE IF EXISTS ran_migrations;
        DROP TABLE IF EXISTS _af_fulltext_meta;
        CREATE TABLE docs (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL
        );
      `);
    } else {
      if (!pgSchema) throw new Error('expected pgSchema');
      await Promise.resolve(client.close()).catch(() => {});
      await pgSchema.reset();
      client = await openPgClient();
      await execSql(
        client,
        `CREATE TABLE docs (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL
        )`,
      );
    }
  });

  afterAll(async () => {
    if (skip) return;
    if (client) await client.close();
    if (pgSchema) await pgSchema.drop();
  });

  it.skipIf(Boolean(skip))('indexes a table that already has rows before migration', async () => {
    const insertSql =
      backend === 'sqlite'
        ? 'INSERT INTO docs (id, tenant_id, title, body) VALUES (?, ?, ?, ?)'
        : 'INSERT INTO docs (id, tenant_id, title, body) VALUES ($1, $2, $3, $4)';
    await execSql(client, insertSql, [
      'pre-1',
      't1',
      'Preexisting Architecture Note',
      'Details about distributed consensus and Raft.',
    ]);

    const res = await runAdvisoryMigrations(client, { migrations });
    expect(res.applied).toHaveLength(migrations.length);

    const hits = await searchFullText(client, {
      table: 'docs',
      query: 'consensus',
      limit: 10,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.id).toBe('pre-1');
    expect(hits[0]?.rank).toBeGreaterThan(0);
    expect(hits[0]?.excerpt.toLowerCase()).toContain('consensus');
  });

  it.skipIf(Boolean(skip))('tracks insert, update, and delete via index triggers or generated column', async () => {
    await runAdvisoryMigrations(client, { migrations });

    const insertSql =
      backend === 'sqlite'
        ? 'INSERT INTO docs (id, tenant_id, title, body) VALUES (?, ?, ?, ?)'
        : 'INSERT INTO docs (id, tenant_id, title, body) VALUES ($1, $2, $3, $4)';
    await execSql(client, insertSql, [
      'doc-1',
      't1',
      'Alpha Guide',
      'This guide covers phoenix deployment at alpha.example.test.',
    ]);

    let hits = await searchFullText(client, { table: 'docs', query: 'phoenix', limit: 10 });
    expect(hits.map((h) => h.id)).toEqual(['doc-1']);

    const updateSql =
      backend === 'sqlite'
        ? 'UPDATE docs SET body = ? WHERE id = ?'
        : 'UPDATE docs SET body = $1 WHERE id = $2';
    await execSql(client, updateSql, [
      'This guide now covers falcon deployment at beta.example.test.',
      'doc-1',
    ]);

    hits = await searchFullText(client, { table: 'docs', query: 'phoenix', limit: 10 });
    expect(hits).toEqual([]);

    hits = await searchFullText(client, { table: 'docs', query: 'falcon', limit: 10 });
    expect(hits.map((h) => h.id)).toEqual(['doc-1']);

    const deleteSql =
      backend === 'sqlite' ? 'DELETE FROM docs WHERE id = ?' : 'DELETE FROM docs WHERE id = $1';
    await execSql(client, deleteSql, ['doc-1']);

    hits = await searchFullText(client, { table: 'docs', query: 'falcon', limit: 10 });
    expect(hits).toEqual([]);
  });

  it.skipIf(Boolean(skip))('orders results by rank descending and returns excerpts', async () => {
    await runAdvisoryMigrations(client, { migrations });

    const insertSql =
      backend === 'sqlite'
        ? 'INSERT INTO docs (id, tenant_id, title, body) VALUES (?, ?, ?, ?)'
        : 'INSERT INTO docs (id, tenant_id, title, body) VALUES ($1, $2, $3, $4)';

    await execSql(client, insertSql, [
      'weak',
      't1',
      'General Notes',
      'This long document mentions many unrelated topics like gardening, cooking, and weather before briefly mentioning telemetry once at the end.',
    ]);
    await execSql(client, insertSql, [
      'strong',
      't1',
      'Telemetry Telemetry Overview',
      'Telemetry pipelines collect telemetry metrics and telemetry traces for observability.',
    ]);

    const hits = await searchFullText(client, { table: 'docs', query: 'telemetry', limit: 10 });
    expect(hits).toHaveLength(2);
    expect(hits[0]?.id).toBe('strong');
    expect(hits[1]?.id).toBe('weak');
    expect(hits[0]!.rank).toBeGreaterThanOrEqual(hits[1]!.rank);
    expect(hits[0]?.excerpt.toLowerCase()).toContain('telemetry');
    expect(hits[1]?.excerpt.toLowerCase()).toContain('telemetry');
  });

  it.skipIf(Boolean(skip))('respects where filter and limit', async () => {
    await runAdvisoryMigrations(client, { migrations });

    const insertSql =
      backend === 'sqlite'
        ? 'INSERT INTO docs (id, tenant_id, title, body) VALUES (?, ?, ?, ?)'
        : 'INSERT INTO docs (id, tenant_id, title, body) VALUES ($1, $2, $3, $4)';

    await execSql(client, insertSql, ['a1', 't1', 'Storage Engine', 'RocksDB storage details']);
    await execSql(client, insertSql, ['a2', 't1', 'Storage Backup', 'Incremental storage snapshots']);
    await execSql(client, insertSql, ['b1', 't2', 'Storage Other', 'Tenant two storage doc']);

    const whereClause =
      backend === 'sqlite'
        ? { sql: 'tenant_id = ?', params: ['t1'] }
        : { sql: 'tenant_id = $1', params: ['t1'] };

    const allT1 = await searchFullText(client, {
      table: 'docs',
      query: 'storage',
      where: whereClause,
      limit: 10,
    });
    expect(allT1.map((h) => h.id).sort()).toEqual(['a1', 'a2']);

    const limited = await searchFullText(client, {
      table: 'docs',
      query: 'storage',
      where: whereClause,
      limit: 1,
    });
    expect(limited).toHaveLength(1);
  });

  it.skipIf(Boolean(skip))('handles odd input without syntax errors', async () => {
    await runAdvisoryMigrations(client, { migrations });

    const insertSql =
      backend === 'sqlite'
        ? 'INSERT INTO docs (id, tenant_id, title, body) VALUES (?, ?, ?, ?)'
        : 'INSERT INTO docs (id, tenant_id, title, body) VALUES ($1, $2, $3, $4)';
    await execSql(client, insertSql, [
      'odd-1',
      't1',
      'Edge Case Syntax',
      'Contains brackets [test] and quotes "hello" and operators AND OR *',
    ]);

    const oddQueries = [
      '"',
      '""',
      '"""',
      '"unclosed quote',
      '(unclosed',
      ')',
      '[brackets]',
      '()',
      'AND',
      'OR',
      'NOT',
      'AND OR NOT',
      '*',
      '***',
      'foo*',
      '*bar',
      'foo:bar',
      '^start',
      "' OR 1=1 --",
      'a"b(c)[d]*AND',
    ];

    for (const q of oddQueries) {
      await expect(
        searchFullText(client, { table: 'docs', query: q, limit: 10 }),
      ).resolves.toBeInstanceOf(Array);
    }
  });

  it.skipIf(Boolean(skip))('returns plain-text excerpt and parts without HTML injection', async () => {
    await runAdvisoryMigrations(client, { migrations });

    const insertSql =
      backend === 'sqlite'
        ? 'INSERT INTO docs (id, tenant_id, title, body) VALUES (?, ?, ?, ?)'
        : 'INSERT INTO docs (id, tenant_id, title, body) VALUES ($1, $2, $3, $4)';
    await execSql(client, insertSql, [
      'xss-1',
      't1',
      'Security Note',
      'Review the invoice <img onerror=alert(1)> carefully before approval.',
    ]);

    const hits = await searchFullText(client, { table: 'docs', query: 'invoice', limit: 10 });
    expect(hits).toHaveLength(1);
    const hit = hits[0]!;
    expect(hit.excerpt).not.toContain('<b>');
    expect(hit.excerpt).not.toContain('</b>');
    expect(hit.excerpt).not.toContain('\u0002');
    expect(hit.excerpt).not.toContain('\u0003');
    expect(hit.excerpt).toContain('<img onerror=alert(1)>');

    expect(hit.parts).toBeInstanceOf(Array);
    expect(hit.parts.length).toBeGreaterThan(0);
    expect(hit.parts.map((p) => p.text).join('')).toBe(hit.excerpt);
    expect(hit.parts.some((p) => p.match && p.text.toLowerCase() === 'invoice')).toBe(true);
    expect(hit.parts.some((p) => !p.match && p.text.includes('<img onerror=alert(1)>'))).toBe(true);
  });
});

async function insertDoc(client: DbClient, id: string, body: string): Promise<void> {
  const values = client.backend === 'sqlite' ? '?, ?, ?, ?' : '$1, $2, $3, $4';
  await execSql(client, `INSERT INTO docs (id, tenant_id, title, body) VALUES (${values})`, [
    id,
    't1',
    'note',
    body,
  ]);
}

async function searchIds(
  client: DbClient,
  query: string,
  matchMode?: 'any' | 'all',
): Promise<string[]> {
  const hits = await searchFullText(client, {
    table: 'docs',
    query,
    limit: 10,
    ...(matchMode ? { matchMode } : {}),
  });
  return hits.map((hit) => String(hit.id)).sort();
}

const docsIndex = (tokenizer?: string) =>
  fullTextMigrations({
    table: 'docs',
    idColumn: 'id',
    columns: ['title', 'body'],
    ...(tokenizer === undefined ? {} : { tokenizer }),
  });

const DOCS_DDL = `CREATE TABLE docs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL
)`;

describe('fullText tokenizer option (sqlite)', () => {
  let client: DbClient;

  beforeEach(async () => {
    client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' });
    await execSql(client, DOCS_DDL);
    await insertDoc(client, 'runner', 'The worker runs nightly.');
  });

  afterEach(async () => {
    await client.close();
  });

  const migrate = (tokenizer?: string) =>
    runAdvisoryMigrations(client, { migrations: docsIndex(tokenizer) });

  it('stems words with porter unicode61', async () => {
    await migrate('porter unicode61');
    expect(await searchIds(client, 'running')).toEqual(['runner']);
  });

  it('does not stem by default', async () => {
    await migrate();
    expect(await searchIds(client, 'running')).toEqual([]);
    expect(await searchIds(client, 'runs')).toEqual(['runner']);
  });

  it('rebuilds an existing index and its triggers when the tokenizer changes', async () => {
    await migrate();
    expect(await searchIds(client, 'running')).toEqual([]);

    await migrate('porter unicode61');
    expect(await searchIds(client, 'running')).toEqual(['runner']);
    await insertDoc(client, 'later', 'It was running late.');
    expect(await searchIds(client, 'runs')).toEqual(['later', 'runner']);
    expect((await migrate('porter unicode61')).applied).toEqual([]);

    await migrate('unicode61');
    expect(await searchIds(client, 'running')).toEqual(['later']);

    await migrate('porter unicode61');
    expect(await searchIds(client, 'running')).toEqual(['later', 'runner']);
  });

  it('keeps the existing tokenizer when the option is omitted', async () => {
    await migrate('porter unicode61');
    await migrate();
    expect(await searchIds(client, 'running')).toEqual(['runner']);
  });

  it('rejects a tokenizer that could break out of the SQL string', () => {
    for (const tokenizer of ["porter'); DROP TABLE docs; --", '', 'porter"', 'porter;']) {
      expect(() => docsIndex(tokenizer)).toThrow(/tokenizer/i);
    }
  });

  it('ignores replaces on SQLite', async () => {
    await insertDoc(client, 'r1', 'SQLite ignores PostgreSQL replaces option');
    await runAdvisoryMigrations(client, {
      migrations: fullTextMigrations({
        table: 'docs',
        idColumn: 'id',
        columns: ['title', 'body'],
        replaces: { column: 'body', indexes: ['idx_missing'] },
      }),
    });
    expect(await searchIds(client, 'replaces')).toEqual(['r1']);
  });
});

describe.each<{ backend: DbBackend; skip?: boolean }>([
  { backend: 'sqlite' },
  { backend: 'postgres', skip: !pgUrl },
])('fullText matchMode ($backend)', ({ backend, skip }) => {
  let client: DbClient;
  let pgSchema: PgTestSchema | undefined;

  beforeAll(async () => {
    if (skip) return;
    if (backend === 'sqlite') {
      client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' });
    } else {
      const trgmSchema = await getPgTrgmSchema(pgUrl!);
      pgSchema = await createPgTestSchema(pgUrl!, 'fulltext_mode');
      client = await createDbClient({
        assertHa: false,
        backend: 'postgres',
        databaseUrl: withSearchPath(
          pgSchema.databaseUrl,
          trgmSchema ? [pgSchema.schemaName, trgmSchema] : [pgSchema.schemaName],
        ),
      });
    }
    await execSql(client, DOCS_DDL);
    await insertDoc(client, 'fox', 'A quick fox.');
    await insertDoc(client, 'zebra', 'One zebra at the crossing.');
    await insertDoc(client, 'both', 'The quick zebra.');
    await runAdvisoryMigrations(client, { migrations: docsIndex() });
  });

  afterAll(async () => {
    if (skip) return;
    if (client) await client.close();
    if (pgSchema) await pgSchema.drop();
  });

  it.skipIf(Boolean(skip))("requires every term by default and with 'all'", async () => {
    expect(await searchIds(client, 'quick zebra')).toEqual(['both']);
    expect(await searchIds(client, 'quick zebra', 'all')).toEqual(['both']);
  });

  it.skipIf(Boolean(skip))("matches any term with 'any'", async () => {
    expect(await searchIds(client, 'quick zebra', 'any')).toEqual(['both', 'fox', 'zebra']);
    expect(await searchIds(client, 'quick giraffe', 'any')).toEqual(['both', 'fox']);
  });

  it.skipIf(Boolean(skip))("accepts odd input with 'any'", async () => {
    for (const query of ['"', 'fox OR', '( fox & | ! :*', '***', 'the']) {
      await expect(searchIds(client, query, 'any')).resolves.toBeInstanceOf(Array);
    }
  });

  it.skipIf(Boolean(skip))('rejects an unknown matchMode', async () => {
    await expect(searchIds(client, 'fox', 'some' as 'any')).rejects.toThrow(/matchMode/);
  });
});

describe.skipIf(!pgUrl)('fullText (postgres-only)', () => {
  let client: DbClient;
  let pgSchema: PgTestSchema | undefined;
  let pgTrgmSchema: string | null = null;

  const migrations = fullTextMigrations({
    table: 'docs',
    idColumn: 'id',
    columns: ['title', 'body'],
    language: 'english',
  });

  beforeAll(async () => {
    pgTrgmSchema = await getPgTrgmSchema(pgUrl!);
    pgSchema = await createPgTestSchema(pgUrl!, 'fulltext_pg');
    const schemas = pgTrgmSchema ? [pgSchema.schemaName, pgTrgmSchema] : [pgSchema.schemaName];
    client = await createDbClient({
      assertHa: false,
      backend: 'postgres',
      databaseUrl: withSearchPath(pgSchema.databaseUrl, schemas),
    });
  });

  beforeEach(async () => {
    await execSql(client, 'DROP TABLE IF EXISTS "docs"');
    await execSql(client, 'DROP TABLE IF EXISTS "ran_migrations"');
    await execSql(
      client,
      `CREATE TABLE "docs" (
        "id" TEXT PRIMARY KEY,
        "tenant_id" TEXT NOT NULL,
        "title" TEXT NOT NULL,
        "body" TEXT NOT NULL
      )`,
    );
  });

  afterAll(async () => {
    if (client) await client.close();
    if (pgSchema) await pgSchema.drop();
  });

  it('strips U+0002 and U+0003 from stored text before cutting parts', async () => {
    await runAdvisoryMigrations(client, { migrations });

    await execSql(
      client,
      'INSERT INTO docs (id, tenant_id, title, body) VALUES ($1, $2, $3, $4)',
      [
        'ctrl-1',
        't1',
        'Control Chars',
        'Prefix \u0002fake\u0003 around invoice \u0002end\u0003 suffix.',
      ],
    );

    const hits = await searchFullText(client, { table: 'docs', query: 'invoice', limit: 10 });
    expect(hits).toHaveLength(1);
    const hit = hits[0]!;
    expect(hit.parts).toBeInstanceOf(Array);
    expect(hit.parts.map((p) => p.text).join('')).toBe(hit.excerpt);
    expect(hit.excerpt).not.toContain('\u0002');
    expect(hit.excerpt).not.toContain('\u0003');
    expect(hit.parts.filter((p) => p.match).map((p) => p.text.toLowerCase())).toEqual(['invoice']);
  });

  it('finds a misspelt word in a long text when pg_trgm is installed', async (ctx) => {
    if (!pgTrgmSchema) {
      ctx.skip();
      return;
    }
    await runAdvisoryMigrations(client, { migrations });

    const filler = Array.from({ length: 40 }, (_, i) => `section-${i} architecture distributed consensus`).join(' ');
    await execSql(
      client,
      'INSERT INTO docs (id, tenant_id, title, body) VALUES ($1, $2, $3, $4)',
      ['typo-1', 't1', 'Quarterly Report', `${filler} quarterly invoice overview ${filler}`],
    );

    const hits = await searchFullText(client, { table: 'docs', query: 'invoise', limit: 10 });
    expect(hits.map((h) => h.id)).toContain('typo-1');
  });

  it('uses indexes (no Seq Scan in EXPLAIN) on thousands of rows when pg_trgm is installed', async (ctx) => {
    if (!pgTrgmSchema) {
      ctx.skip();
      return;
    }
    if (client.backend !== 'postgres') throw new Error('expected postgres');
    await runAdvisoryMigrations(client, { migrations });

    await execSql(
      client,
      `INSERT INTO docs (id, tenant_id, title, body)
       SELECT 'bulk-' || i,
              't1',
              'Document ' || i,
              md5(i::text) || ' ' || md5((i + 100000)::text) || ' ' || md5((i + 200000)::text) || ' ' || md5((i + 300000)::text) || ' ' || md5((i + 400000)::text) || ' ' || md5((i + 500000)::text)
       FROM generate_series(1, 30000) AS i`,
    );
    await execSql(
      client,
      'INSERT INTO docs (id, tenant_id, title, body) VALUES ($1, $2, $3, $4)',
      ['target-1', 't1', 'Q4 Report', 'This document covers the quarterly invoice overview for Q4.'],
    );
    await execSql(client, 'ANALYZE docs');

    let capturedSql = '';
    let capturedParams: unknown[] = [];
    const originalQuery = client.pool.query.bind(client.pool);
    const spyPoolQuery = (async (sql: unknown, params?: unknown[]) => {
      if (typeof sql === 'string' && sql.includes('FROM "docs"') && sql.includes('ORDER BY rank DESC')) {
        capturedSql = sql;
        capturedParams = Array.isArray(params) ? params : [];
      }
      return originalQuery(sql as string, params);
    }) as typeof client.pool.query;
    client.pool.query = spyPoolQuery;

    try {
      const hits = await searchFullText(client, { table: 'docs', query: 'invoise', limit: 10 });
      expect(hits.map((h) => h.id)).toContain('target-1');
    } finally {
      client.pool.query = originalQuery;
    }

    expect(capturedSql).toContain('FROM "docs"');
    const explainRes = await client.pool.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN ${capturedSql}`,
      capturedParams,
    );
    const planText = explainRes.rows.map((r) => r['QUERY PLAN']).join('\n');
    expect(planText).not.toContain('Seq Scan');
    expect(planText).toMatch(/Bitmap Index Scan|Index Scan/);
  }, 180_000); // indexes 30,000 rows: past 60s on a loaded host
});
