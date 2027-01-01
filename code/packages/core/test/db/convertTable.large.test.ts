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

interface SqlitePlanEntry {
  sql: string;
  plan: Array<{ detail: string }> | undefined;
  calls: number;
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

describe('convertTable large table (sqlite)', () => {
  it(
    'converts 300000 rows in linear time',
    async () => {
      const rows = 300_000;
      const startInsert = performance.now();
      const client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', assertHa: false, env: {} });
      if (client.backend !== 'sqlite') throw new Error('Expected sqlite client');
      const sqlite = (client as SqliteDbClient).sqlite;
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

      const selectPlans: SqlitePlanEntry[] = [];
      let insertPrepareCount = 0;
      const origPrepare = sqlite.prepare.bind(sqlite);
      (sqlite as unknown as { prepare: typeof sqlite.prepare }).prepare = ((sql: string) => {
        const stmt = origPrepare(sql);
        if (
          /^\s*SELECT\b/i.test(sql) &&
          /\bFROM\s+"?audit_logs(?:_before_core)?"?\b/i.test(sql) &&
          !/COUNT\(\*\)/i.test(sql)
        ) {
          const entry: SqlitePlanEntry = { sql, plan: undefined, calls: 0 };
          selectPlans.push(entry);
          const origAll = stmt.all.bind(stmt);
          stmt.all = ((...args: unknown[]) => {
            if (!entry.plan) {
              entry.plan = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>;
            }
            entry.calls += 1;
            return origAll(...args);
          }) as typeof stmt.all;
        } else if (/^\s*INSERT\s+INTO\s+"?audit_logs"?\b/i.test(sql)) {
          insertPrepareCount += 1;
        }
        return stmt;
      }) as typeof sqlite.prepare;

      const started = performance.now();
      try {
        try {
          await withTransaction(client, async (tx) => {
            await convertTable(tx, { table: 'audit_logs', columns });
          });
        } finally {
          (sqlite as unknown as { prepare: typeof sqlite.prepare }).prepare = origPrepare;
        }
        const elapsed = performance.now() - started;
        const copied = sqlite.prepare('SELECT count(*) AS n FROM audit_logs').get() as { n: number };
        const backup = sqlite.prepare('SELECT count(*) AS n FROM audit_logs_before_core').get() as { n: number };
        expect(copied.n).toBe(rows);
        expect(backup.n).toBe(rows);

        const repeatedSelects = selectPlans.filter((entry) => entry.calls > 1);
        expect(repeatedSelects.length).toBeGreaterThanOrEqual(2);
        for (const entry of repeatedSelects) {
          expect(entry.sql).not.toMatch(/\bOFFSET\b/i);
          const details = (entry.plan ?? []).map((p) => p.detail).join(' | ');
          expect(details).toMatch(/SEARCH\s+.*USING\s+INTEGER PRIMARY KEY\s+\(rowid>\?\)/i);
        }
        expect(insertPrepareCount).toBeLessThanOrEqual(4);

        console.info(
          `[convertTable.large] sqlite ${rows} rows: ${elapsed.toFixed(0)} ms (fixture ${(started - startInsert).toFixed(0)} ms, inserts prepared=${insertPrepareCount})`,
        );
      } finally {
        await client.close();
      }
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

  it(
    'converts 100000 rows in linear time',
    async () => {
      const rows = 100_000;
      await withPgClient(async (client) => {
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

        const paginatedSelects = new Map<string, { sql: string; params: unknown[]; count: number }>();
        const origConnect = client.pool.connect.bind(client.pool);
        (client.pool as unknown as { connect: typeof client.pool.connect }).connect = (async () => {
          const poolClient = await origConnect();
          const origQuery = poolClient.query.bind(poolClient);
          poolClient.query = ((...args: unknown[]) => {
            const first = args[0];
            const sql = typeof first === 'string' ? first : (first as { text?: string } | undefined)?.text;
            const params = Array.isArray(args[1]) ? (args[1] as unknown[]) : [];
            if (
              typeof sql === 'string' &&
              /^\s*SELECT\b/i.test(sql) &&
              /\bFROM\s+"?audit_logs(?:_before_core)?"?\b/i.test(sql) &&
              /\bLIMIT\b/i.test(sql)
            ) {
              const existing = paginatedSelects.get(sql);
              if (existing) {
                existing.count += 1;
              } else {
                paginatedSelects.set(sql, { sql, params, count: 1 });
              }
            }
            return (origQuery as (...a: unknown[]) => unknown)(...args);
          }) as typeof poolClient.query;
          return poolClient;
        }) as typeof client.pool.connect;

        const started = performance.now();
        try {
          await withTransaction(client, async (tx) => {
            await convertTable(tx, { table: 'audit_logs', columns });
          });
        } finally {
          (client.pool as unknown as { connect: typeof client.pool.connect }).connect = origConnect;
        }
        const elapsed = performance.now() - started;
        const { rows: copied } = await client.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_logs');
        const { rows: backup } = await client.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_logs_before_core');
        expect(copied[0]?.n).toBe(rows);
        expect(backup[0]?.n).toBe(rows);

        expect(paginatedSelects.size).toBeGreaterThanOrEqual(2);
        for (const entry of paginatedSelects.values()) {
          expect(entry.count).toBeGreaterThan(1);
          expect(entry.sql).not.toMatch(/\bOFFSET\b/i);
          const explainSql = entry.sql.replace(/"audit_logs"/g, '"audit_logs_before_core"');
          const { rows: explainRows } = await client.pool.query<{ 'QUERY PLAN': Array<{ Plan: PgPlanNode }> }>(
            `EXPLAIN (FORMAT JSON) ${explainSql}`,
            entry.params,
          );
          const planRoot = explainRows[0]!['QUERY PLAN'][0]!.Plan;
          const nodeTypes = collectPgNodeTypes(planRoot);
          expect(nodeTypes).toContain('Tid Range Scan');
          expect(nodeTypes).not.toContain('Sort');
          expect(nodeTypes).not.toContain('Seq Scan');
        }

        console.info(`[convertTable.large] postgres ${rows} rows: ${elapsed.toFixed(0)} ms`);
      });
    },
    120_000,
  );
});
