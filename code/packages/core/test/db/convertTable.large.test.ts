import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  convertTable,
  createDbClient,
  isoTextToTimestamp,
  withTransaction,
  type DbClient,
  type SqliteDbClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) logPgSkip('convertTable.large.test.ts');

const columns = {
  id: 'id',
  actor: 'actor',
  auth_method: 'authMethod',
  action: 'action',
  tenant_id: 'tenantId',
  created_at: (row: Record<string, unknown>) => isoTextToTimestamp(row.createdAt),
  detail_data: 'detail',
};

/*
 * No limit here is a wall-clock time, so that a slow or loaded host does not fail the test.
 * Database work is counted: statements, rows per fetch and query plans. Work in JavaScript
 * has nothing to count, so the CPU time of a batch is compared between two table sizes.
 */
/** Smaller than the default of 500, so that work which grows with the batches done stands out from a batch's own. */
const BATCH_SIZE = 100;
/** No statement outside the batch loops may run more often than this, whatever the table size. */
const FIXED_RUNS = 4;
/** SQLite splits a batch into this many inserts at most, to stay under its parameter limit. */
const INSERTS_PER_BATCH = 4;
/** Ten times the rows may make a batch this much dearer. Linear work keeps the ratio near 1. */
const BATCH_COST_RATIO = 3;

interface Statement {
  sql: string;
  /** Times the statement was prepared. Stays 0 on PostgreSQL. */
  prepares: number;
  runs: number;
  /** The most rows one run returned. */
  maxRows: number;
  /** All rows returned, over all runs. */
  rows: number;
  /** CPU time of the process at the start of each run, in microseconds. */
  cpu: number[];
  plan?: Array<{ detail: string }>;
  params?: unknown[];
}

function statementFor(statements: Map<string, Statement>, sql: string): Statement {
  let statement = statements.get(sql);
  if (!statement) {
    statement = { sql, prepares: 0, runs: 0, maxRows: 0, rows: 0, cpu: [] };
    statements.set(sql, statement);
  }
  return statement;
}

function startRun(statement: Statement): void {
  const { user, system } = process.cpuUsage();
  statement.cpu.push(user + system);
  statement.runs += 1;
}

function countRows(statement: Statement, count: number): void {
  statement.rows += count;
  statement.maxRows = Math.max(statement.maxRows, count);
}

/** Noise only adds time, and growth is in every batch: a low value of the samples shows it best. */
function lowerQuartile(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 4)]!;
}

/**
 * Checks that a conversion ran one check pass and one copy pass in keyed batches, and
 * nothing else that grows with the table. Returns the two batch reads, check pass first.
 */
function expectLinearStatements(statements: Map<string, Statement>, rows: number): Statement[] {
  const batches = Math.ceil(rows / BATCH_SIZE);
  const all = [...statements.values()];
  const reads = all.filter((s) => /^\s*SELECT\b/i.test(s.sql) && s.runs > FIXED_RUNS);
  expect(reads.map((s) => s.sql)).toHaveLength(2);
  for (const read of reads) {
    expect(read.sql).not.toMatch(/\bOFFSET\b/i);
    expect(read.maxRows).toBeLessThanOrEqual(BATCH_SIZE);
  }

  const inserts = all.filter((s) => /^\s*INSERT\s+INTO\s+"?audit_logs"?\s/i.test(s.sql));
  const insertRuns = inserts.reduce((sum, s) => sum + s.runs, 0);
  expect(insertRuns).toBeGreaterThanOrEqual(batches);
  expect(insertRuns).toBeLessThanOrEqual(batches * INSERTS_PER_BATCH);
  expect(inserts.reduce((sum, s) => sum + s.prepares, 0)).toBeLessThanOrEqual(FIXED_RUNS);

  for (const other of all) {
    if (reads.includes(other) || inserts.includes(other)) continue;
    expect(other.runs, other.sql).toBeLessThanOrEqual(FIXED_RUNS);
    expect(other.rows, other.sql).toBeLessThanOrEqual(BATCH_SIZE);
  }
  return reads;
}

/** Compares the CPU time of a late batch of each pass, where growth shows most, at the two sizes. */
function expectFlatBatchCost(small: Statement[], large: Statement[]): string {
  const cost = (read: Statement) => {
    const batches = read.cpu.slice(1).map((at, i) => at - read.cpu[i]!);
    return lowerQuartile(batches.slice(-Math.ceil(batches.length / 4)));
  };
  return ['check', 'copy']
    .map((pass, i) => {
      const [before, after] = [cost(small[i]!), cost(large[i]!)];
      expect(after / before, `${pass} pass: CPU per batch ${before} us, then ${after} us`).toBeLessThan(
        BATCH_COST_RATIO,
      );
      return `${pass} ${(after / before).toFixed(2)}`;
    })
    .join(', ');
}

interface PgPlanNode {
  'Node Type': string;
  Plans?: PgPlanNode[];
}

function collectPgNodeTypes(node: PgPlanNode, out: string[] = []): string[] {
  out.push(node['Node Type']);
  for (const child of node.Plans ?? []) {
    collectPgNodeTypes(child, out);
  }
  return out;
}

/**
 * Converts a new SQLite table of `rows` rows and records every statement `convertTable` runs.
 */
async function convertSqlite(rows: number): Promise<Statement[]> {
  const client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', assertHa: false, env: {} });
  if (client.backend !== 'sqlite') throw new Error('Expected sqlite client');
  const sqlite = (client as SqliteDbClient).sqlite;
  try {
    sqlite.exec(`
      CREATE TABLE audit_logs (
        id TEXT PRIMARY KEY,
        actor TEXT,
        authMethod TEXT,
        action TEXT NOT NULL,
        tenantId TEXT,
        createdAt TEXT NOT NULL,
        detail TEXT
      )`);
    const insert = sqlite.prepare('INSERT INTO audit_logs VALUES (?, ?, ?, ?, ?, ?, ?)');
    sqlite.transaction(() => {
      for (let i = 0; i < rows; i++) {
        insert.run(
          `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          'actor',
          'oidc',
          'thing.update',
          'default',
          '2026-01-01T00:00:00.000Z',
          '{"a":1}',
        );
      }
    })();

    const statements = new Map<string, Statement>();
    const origPrepare = sqlite.prepare.bind(sqlite);
    (sqlite as unknown as { prepare: typeof sqlite.prepare }).prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      statementFor(statements, sql).prepares += 1;
      const target = stmt as unknown as Record<'all' | 'get' | 'run' | 'iterate', (...args: unknown[]) => unknown>;
      for (const method of ['all', 'get', 'run', 'iterate'] as const) {
        const orig = target[method].bind(stmt);
        target[method] = (...args: unknown[]) => {
          const statement = statementFor(statements, sql);
          if (!statement.plan && /^\s*SELECT\b/i.test(sql)) {
            statement.plan = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>;
          }
          startRun(statement);
          const result = orig(...args);
          if (method === 'all') countRows(statement, (result as unknown[]).length);
          if (method === 'get' && result !== undefined) countRows(statement, 1);
          if (method !== 'iterate') return result;
          return (function* () {
            let count = 0;
            for (const row of result as Iterable<unknown>) {
              statement.rows += 1;
              statement.maxRows = Math.max(statement.maxRows, ++count);
              yield row;
            }
          })();
        };
      }
      return stmt;
    }) as typeof sqlite.prepare;

    try {
      await withTransaction(client, async (tx) => {
        await convertTable(tx, { table: 'audit_logs', columns, batchSize: BATCH_SIZE });
      });
    } finally {
      (sqlite as unknown as { prepare: typeof sqlite.prepare }).prepare = origPrepare;
    }

    const copied = sqlite.prepare('SELECT count(*) AS n FROM audit_logs').get() as { n: number };
    const backup = sqlite.prepare('SELECT count(*) AS n FROM audit_logs_before_core').get() as { n: number };
    expect(copied.n).toBe(rows);
    expect(backup.n).toBe(rows);

    const reads = expectLinearStatements(statements, rows);
    // The first batch of each pass walks the key and stops at its limit: it sorts nothing.
    const firstReads = [...statements.values()].filter((s) => /\bORDER BY rowid LIMIT \?/i.test(s.sql) && !reads.includes(s));
    expect(firstReads).toHaveLength(2);
    for (const read of firstReads) {
      expect(read.runs).toBe(1);
      expect((read.plan ?? []).map((p) => p.detail).join(' | ')).not.toMatch(/TEMP B-TREE/i);
    }
    for (const read of reads) {
      // One run for each batch after the first, and one that finds the end.
      expect(read.runs).toBe(Math.ceil(rows / BATCH_SIZE));
      expect(read.rows).toBe(rows - BATCH_SIZE);
      const details = (read.plan ?? []).map((p) => p.detail).join(' | ');
      expect(details).toMatch(/^SEARCH\s+\S+\s+USING\s+INTEGER PRIMARY KEY\s+\(rowid>\?\)$/i);
    }
    return reads;
  } finally {
    await client.close();
  }
}

describe('convertTable large table (sqlite)', () => {
  it(
    'converts 300000 rows in linear time',
    async () => {
      // The first run warms the compiler, which would otherwise make the small size look dear.
      await convertSqlite(30_000);
      const small = await convertSqlite(30_000);
      const large = await convertSqlite(300_000);
      console.info(`[convertTable.large] sqlite CPU per batch, large/small: ${expectFlatBatchCost(small, large)}`);
    },
    120_000,
  );
});

describe.skipIf(!testDbUrl)('convertTable large table (postgres)', () => {
  let schema: PgTestSchema;

  beforeAll(async () => {
    schema = await createPgTestSchema(testDbUrl!, 'af_conv_large');
  });

  afterAll(async () => {
    await schema?.drop();
  });

  async function withPgClient<T>(fn: (client: DbClient) => Promise<T>): Promise<T> {
    const client = await schema.createClient({ env: {} });
    try {
      return await fn(client);
    } finally {
      await client.close();
    }
  }

  /**
   * Converts a new table of `rows` rows and records every query `convertTable` runs.
   */
  async function convertPg(rows: number): Promise<Statement[]> {
    await schema.reset();
    return withPgClient(async (client) => {
      if (client.backend !== 'postgres') throw new Error('Expected postgres client');
      await client.pool.query(`
        CREATE TABLE audit_logs (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          actor text,
          "authMethod" text,
          action text NOT NULL,
          "tenantId" text,
          "createdAt" text NOT NULL,
          detail text
        )`);
      await client.pool.query(
        `INSERT INTO audit_logs (actor, "authMethod", action, "tenantId", "createdAt", detail)
         SELECT 'actor', 'oidc', 'thing.update', 'default', '2026-01-01T00:00:00.000Z', '{"a":1}'
         FROM generate_series(1, $1)`,
        [rows],
      );

      const statements = new Map<string, Statement>();
      const origConnect = client.pool.connect.bind(client.pool);
      (client.pool as unknown as { connect: typeof client.pool.connect }).connect = (async () => {
        const poolClient = await origConnect();
        const origQuery = poolClient.query.bind(poolClient) as (...a: unknown[]) => Promise<{ rows?: unknown[] }>;
        poolClient.query = ((...args: unknown[]) => {
          // `pool.query` passes a callback. It is the test's own, and the client stays wrapped.
          if (typeof args[args.length - 1] === 'function') return origQuery(...args);
          const first = args[0];
          const sql = typeof first === 'string' ? first : (first as { text: string }).text;
          const statement = statementFor(statements, sql);
          statement.params ??= Array.isArray(args[1]) ? (args[1] as unknown[]) : [];
          startRun(statement);
          return origQuery(...args).then((result) => {
            countRows(statement, result.rows?.length ?? 0);
            return result;
          });
        }) as typeof poolClient.query;
        return poolClient;
      }) as typeof client.pool.connect;

      try {
        await withTransaction(client, async (tx) => {
          await convertTable(tx, { table: 'audit_logs', columns, batchSize: BATCH_SIZE });
        });
      } finally {
        (client.pool as unknown as { connect: typeof client.pool.connect }).connect = origConnect;
      }

      const { rows: copied } = await client.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_logs');
      const { rows: backup } = await client.pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM audit_logs_before_core',
      );
      expect(copied[0]?.n).toBe(rows);
      expect(backup[0]?.n).toBe(rows);

      const reads = expectLinearStatements(statements, rows);
      for (const read of reads) {
        // One run for each batch, and one that finds the end.
        expect(read.runs).toBe(Math.ceil(rows / BATCH_SIZE) + 1);
        expect(read.rows).toBe(rows);
        const explainSql = read.sql.replace(/"audit_logs"/g, '"audit_logs_before_core"');
        const { rows: explainRows } = await client.pool.query<{ 'QUERY PLAN': Array<{ Plan: PgPlanNode }> }>(
          `EXPLAIN (FORMAT JSON) ${explainSql}`,
          read.params,
        );
        const nodeTypes = collectPgNodeTypes(explainRows[0]!['QUERY PLAN'][0]!.Plan);
        expect(nodeTypes).toContain('Tid Range Scan');
        expect(nodeTypes).not.toContain('Sort');
        expect(nodeTypes).not.toContain('Seq Scan');
      }
      return reads;
    });
  }

  it(
    'converts 100000 rows in linear time',
    async () => {
      // The first run warms the compiler, which would otherwise make the small size look dear.
      await convertPg(10_000);
      const small = await convertPg(10_000);
      const large = await convertPg(100_000);
      console.info(`[convertTable.large] postgres CPU per batch, large/small: ${expectFlatBatchCost(small, large)}`);
    },
    120_000,
  );
});
