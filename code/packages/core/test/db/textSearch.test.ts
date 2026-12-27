import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDbClient,
  createTextFilter,
  foldCase,
  foldReplacements,
  type DbBackend,
  type DbClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

/** What `lower()` does on a database with ctype 'C': ASCII only. */
const cLower = (text: string) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

describe('foldCase', () => {
  it.each([
    ['ÉDITION', 'édition'],
    ['ΟΔΟΣ', 'οδοσ'],
    ['οδος', 'οδοσ'],
    ['ПОИСК', 'поиск'],
    ['İ', 'i\u0307'],
    ['\u{10400}', '\u{10428}'],
    ['Abc 100%_', 'abc 100%_'],
  ])('folds %s where ctype C does not have to', (text, folded) => {
    expect(foldCase(text)).toBe(folded);
    expect(foldCase(folded)).toBe(folded);
    expect(cLower(foldCase(text))).toBe(folded);
  });

  it('does what ctype C lower() cannot', () => {
    expect(cLower('É')).toBe('É');
    expect(foldCase('É')).toBe('é');
  });
});

describe('foldReplacements', () => {
  it('lists the non-ASCII characters that fold into the text', () => {
    expect(foldReplacements('é')).toEqual([['É', 'é']]);
    expect(foldReplacements('σ')).toEqual([
      ['Σ', 'σ'],
      ['ς', 'σ'],
    ]);
    expect(foldReplacements('k')).toEqual([['\u212A', 'k']]);
    expect(foldReplacements('100%')).toEqual([]);
  });

  it('folds stored text like foldCase, for the characters searched', () => {
    const stored = 'ÉCOLE İzmir ΟΔΟΣ οδος';
    const folded = foldReplacements(foldCase(stored)).reduce(
      (text, [from, to]) => text.replaceAll(from, to),
      cLower(stored),
    );
    expect(folded).toBe(foldCase(stored));
  });
});

describe('createTextFilter unit validation', () => {
  it('returns null for empty or whitespace-only queries', () => {
    for (const backend of ['sqlite', 'postgres'] as const) {
      expect(createTextFilter({ backend, columns: ['name'], query: '' })).toBeNull();
      expect(createTextFilter({ backend, columns: ['name'], query: '   \t\n  ' })).toBeNull();
      expect(createTextFilter({ backend, columns: ['name'], query: '""' })).toBeNull();
      expect(createTextFilter({ backend, columns: ['name'], query: null })).toBeNull();
      expect(createTextFilter({ backend, columns: ['name'], query: undefined })).toBeNull();
    }
  });

  it('validates column names against a plain name pattern', () => {
    expect(() =>
      createTextFilter({ backend: 'sqlite', columns: [], query: 'alice' }),
    ).toThrow(/column/i);
    expect(() =>
      createTextFilter({ backend: 'sqlite', columns: ['name; DROP TABLE users'], query: 'alice' }),
    ).toThrow(/column/i);
    expect(() =>
      createTextFilter({ backend: 'postgres', columns: ['lower(name)'], query: 'alice' }),
    ).toThrow(/column/i);
    expect(() =>
      createTextFilter({ backend: 'postgres', columns: ['1bad'], query: 'alice' }),
    ).toThrow(/column/i);

    const qualified = createTextFilter({
      backend: 'postgres',
      columns: ['u.display_name', 'u.email'],
      query: 'bob',
    });
    expect(qualified).not.toBeNull();
    expect(qualified?.params).toEqual(['bob', 'bob']);
  });

  it('enforces maxChars and maxWords defaults and custom options', () => {
    const longQuery = 'a'.repeat(300);
    expect(() =>
      createTextFilter({ backend: 'sqlite', columns: ['name'], query: longQuery }),
    ).toThrow(/char/i);
    expect(
      createTextFilter({ backend: 'sqlite', columns: ['name'], query: longQuery, maxChars: 300 }),
    ).not.toBeNull();

    const manyWords = Array.from({ length: 25 }, (_, i) => `w${i}`).join(' ');
    expect(() =>
      createTextFilter({ backend: 'postgres', columns: ['name'], query: manyWords }),
    ).toThrow(/word/i);
    expect(
      createTextFilter({ backend: 'postgres', columns: ['name'], query: manyWords, maxWords: 25 }),
    ).not.toBeNull();
  });

  it('supports paramOffset for PostgreSQL when combined with a tenant filter', () => {
    const filter = createTextFilter({
      backend: 'postgres',
      columns: ['name', 'email'],
      query: 'bob',
      paramOffset: 1,
    });
    expect(filter).not.toBeNull();
    expect(filter?.sql).toContain('$2');
    expect(filter?.sql).toContain('$3');
    expect(filter?.sql).not.toContain('$1');
    expect(filter?.params).toEqual(['bob', 'bob']);
  });
});

interface PersonRow {
  id: string;
  tenant_id: string;
  display_name: string;
  email: string;
  notes: string;
}

const SEED_ROWS: PersonRow[] = [
  {
    id: '1',
    tenant_id: 't1',
    display_name: 'Alice Müller',
    email: 'alice@alpha.example.test',
    notes: 'Works on foo bar baz',
  },
  {
    id: '2',
    tenant_id: 't1',
    display_name: 'Bob Schmidt',
    email: 'bob@beta.example.test',
    notes: 'bar then foo separately',
  },
  {
    id: '3',
    tenant_id: 't1',
    display_name: 'ΟΔΟΣ ΑΘΗΝΑΣ',
    email: 'athens@greek.example.test',
    notes: 'οδος 100% organic',
  },
  {
    id: '4',
    tenant_id: 't1',
    display_name: 'İzmir Şehir Çarşı ĞÜÇÖ',
    email: 'izmir@turkish.example.test',
    notes: 'a_b_c and path\\to\\file',
  },
  {
    id: '5',
    tenant_id: 't1',
    display_name: "O'Brien",
    email: 'obrien@quotes.example.test',
    notes: 'He said "hello" and SELECT * FROM users',
  },
  {
    id: '6',
    tenant_id: 't1',
    display_name: 'Injection Row',
    email: 'sql@safe.example.test',
    notes: "literal ' OR 1=1 --",
  },
  {
    id: '7',
    tenant_id: 't2',
    display_name: 'Alice OtherTenant',
    email: 'alice@other.example.test',
    notes: 'foo bar',
  },
];

async function runSearch(
  client: DbClient,
  tenantId: string,
  query: string | null | undefined,
): Promise<string[]> {
  const columns = ['display_name', 'email', 'notes'];
  if (client.backend === 'sqlite') {
    const filter = createTextFilter({ backend: 'sqlite', columns, query });
    const where = ['tenant_id = ?'];
    const params: unknown[] = [tenantId];
    if (filter) {
      where.push(filter.sql);
      params.push(...filter.params);
    }
    const rows = client.sqlite
      .prepare(`SELECT id FROM people_search_test WHERE ${where.join(' AND ')} ORDER BY id`)
      .all(...params) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  const filter = createTextFilter({
    backend: 'postgres',
    columns,
    query,
    paramOffset: 1,
  });
  const where = ['tenant_id = $1'];
  const params: unknown[] = [tenantId];
  if (filter) {
    where.push(filter.sql);
    params.push(...filter.params);
  }
  const res = await client.pool.query<{ id: string }>(
    `SELECT id FROM people_search_test WHERE ${where.join(' AND ')} ORDER BY id`,
    params,
  );
  return res.rows.map((r) => r.id);
}

const pgUrl = getTestDatabaseUrl();
if (!pgUrl) {
  logPgSkip('textSearch PostgreSQL tests');
}

describe.each<{ backend: DbBackend; skip?: boolean }>([
  { backend: 'sqlite' },
  { backend: 'postgres', skip: !pgUrl },
])('createTextFilter ($backend)', ({ backend, skip }) => {
  let client: DbClient;
  let pgSchema: PgTestSchema | undefined;

  beforeAll(async () => {
    if (skip) return;
    if (backend === 'sqlite') {
      client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' });
      if (client.backend !== 'sqlite') throw new Error('expected sqlite client');
      client.sqlite.exec(`
        CREATE TABLE people_search_test (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          display_name TEXT NOT NULL,
          email TEXT NOT NULL,
          notes TEXT NOT NULL
        );
      `);
      const insert = client.sqlite.prepare(
        'INSERT INTO people_search_test (id, tenant_id, display_name, email, notes) VALUES (?, ?, ?, ?, ?)',
      );
      for (const row of SEED_ROWS) {
        insert.run(row.id, row.tenant_id, row.display_name, row.email, row.notes);
      }
    } else {
      pgSchema = await createPgTestSchema(pgUrl!, 'text_search');
      client = await pgSchema.createClient();
      if (client.backend !== 'postgres') throw new Error('expected postgres client');
      await client.pool.query(`
        CREATE TABLE people_search_test (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          display_name TEXT NOT NULL,
          email TEXT NOT NULL,
          notes TEXT NOT NULL
        );
      `);
      for (const row of SEED_ROWS) {
        await client.pool.query(
          'INSERT INTO people_search_test (id, tenant_id, display_name, email, notes) VALUES ($1, $2, $3, $4, $5)',
          [row.id, row.tenant_id, row.display_name, row.email, row.notes],
        );
      }
    }
  });

  afterAll(async () => {
    if (skip) return;
    if (client) await client.close();
    if (pgSchema) await pgSchema.drop();
  });

  it.skipIf(Boolean(skip))('matches two words across two columns and respects tenant filter', async () => {
    expect(await runSearch(client, 't1', 'alice alpha')).toEqual(['1']);
    expect(await runSearch(client, 't1', 'alice beta')).toEqual([]);
    expect(await runSearch(client, 't2', 'alice')).toEqual(['7']);
  });

  it.skipIf(Boolean(skip))('treats double-quoted text as a single phrase', async () => {
    expect(await runSearch(client, 't1', '"foo bar"')).toEqual(['1']);
    expect(await runSearch(client, 't1', 'foo bar')).toEqual(['1', '2']);
  });

  it.skipIf(Boolean(skip))('matches umlauts, Greek, and Turkish letters case-insensitively', async () => {
    expect(await runSearch(client, 't1', 'MÜLLER')).toEqual(['1']);
    expect(await runSearch(client, 't1', 'müller')).toEqual(['1']);
    expect(await runSearch(client, 't1', 'οδος αθηνας')).toEqual(['3']);
    expect(await runSearch(client, 't1', 'ΟΔΟΣ')).toEqual(['3']);
    expect(await runSearch(client, 't1', 'İzMiR şehir çarşı ğüçö')).toEqual(['4']);
    expect(await runSearch(client, 't1', 'ŞeHiR ğüçö')).toEqual(['4']);
  });

  it.skipIf(Boolean(skip))('treats %, _, and \\ as plain characters', async () => {
    expect(await runSearch(client, 't1', '100%')).toEqual(['3']);
    expect(await runSearch(client, 't1', '_')).toEqual(['4']);
    expect(await runSearch(client, 't1', '\\')).toEqual(['4']);
  });

  it.skipIf(Boolean(skip))('handles quote signs and SQL text safely as parameters', async () => {
    expect(await runSearch(client, 't1', "O'Brien")).toEqual(['5']);
    expect(await runSearch(client, 't1', '"')).toEqual(['5']);
    expect(await runSearch(client, 't1', '"SELECT * FROM users"')).toEqual(['5']);
    expect(await runSearch(client, 't1', "' OR 1=1 --")).toEqual(['6']);
  });

  it.skipIf(Boolean(skip))('returns all tenant rows when query is empty', async () => {
    expect(await runSearch(client, 't1', '')).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(await runSearch(client, 't1', '   ')).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(await runSearch(client, 't1', null)).toEqual(['1', '2', '3', '4', '5', '6']);
  });
});
