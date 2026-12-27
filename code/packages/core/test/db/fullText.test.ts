import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

  const migrations = fullTextMigrations({
    table: 'docs',
    idColumn: 'id',
    columns: ['title', 'body'],
    language: 'english',
  });

  beforeAll(async () => {
    if (skip) return;
    if (backend === 'sqlite') {
      client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' });
    } else {
      pgSchema = await createPgTestSchema(pgUrl!, 'fulltext');
      client = await pgSchema.createClient();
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
      await pgSchema.reset();
      client = await pgSchema.createClient();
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
});
