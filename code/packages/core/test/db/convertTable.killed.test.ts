import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { convertTable, createDbClient, isoTextToTimestamp, withTransaction } from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) logPgSkip('convertTable.killed.test.ts');

const here = fileURLToPath(new URL('.', import.meta.url));
const dbEntry = fileURLToPath(new URL('../../src/db/index.ts', import.meta.url));
const cacheRoot = fileURLToPath(new URL('../../../node_modules/.cache', import.meta.url));
const sqlitePath = join(cacheRoot, `.af-kill-${process.pid}-${Date.now()}.sqlite`);

const rows = 2000;
const killAt = rows + 250;

const childSource = `
import { createDbClient, convertTable, isoTextToTimestamp, withTransaction } from ${JSON.stringify(dbEntry)};

const dbPath = process.argv[2];
const client = await createDbClient({ backend: 'sqlite', sqlitePath: dbPath, assertHa: false, env: {} });
let calls = 0;
try {
  await withTransaction(client, async (tx) => {
    await convertTable(tx, {
      table: 'audit_logs',
      batchSize: 100,
      columns: {
        id: 'id',
        action: 'what',
        created_at: (row) => {
          calls++;
          if (calls === ${killAt}) process.kill(process.pid, 'SIGKILL');
          return isoTextToTimestamp(row.createdAt);
        },
      },
    });
  });
} finally {
  try { await client.close(); } catch {}
}
`;

describe('convertTable killed mid-copy (sqlite)', () => {
let dir: string;
let bundle: string;

beforeAll(async () => {
mkdirSync(cacheRoot, { recursive: true });
dir = mkdtempSync(join(cacheRoot, 'af-kill-'));
bundle = join(dir, 'child.mjs');
await build({
stdin: { contents: childSource, resolveDir: here, loader: 'js' },
bundle: true,
platform: 'node',
format: 'esm',
packages: 'external',
outfile: bundle,
logLevel: 'silent',
});
});

afterAll(() => {
rmSync(dir, { recursive: true, force: true });
rmSync(sqlitePath, { force: true });
rmSync(`${sqlitePath}-journal`, { force: true });
rmSync(`${sqlitePath}-wal`, { force: true });
rmSync(`${sqlitePath}-shm`, { force: true });
});

it('loses no rows when the process is killed during the copy', async () => {
const setup = await createDbClient({ backend: 'sqlite', sqlitePath, assertHa: false, env: {} });
if (setup.backend !== 'sqlite') throw new Error('Expected sqlite client');
setup.sqlite.exec(`CREATE TABLE audit_logs (id TEXT PRIMARY KEY, what TEXT NOT NULL, "createdAt" TEXT NOT NULL)`);
const insert = setup.sqlite.prepare('INSERT INTO audit_logs VALUES (?, ?, ?)');
setup.sqlite.transaction(() => {
for (let i = 0; i < rows; i++) {
insert.run(`id-${String(i).padStart(6, '0')}`, `n${i}`, '2026-01-01T10:00:00.000Z');
}
})();
await setup.close();

const result = spawnSync(process.execPath, [bundle, sqlitePath], {
env: { PATH: process.env.PATH, HOME: process.env.HOME },
timeout: 30_000,
});
expect(result.error).toBeUndefined();
expect(result.signal).toBe('SIGKILL');

const client = await createDbClient({ backend: 'sqlite', sqlitePath, assertHa: false, env: {} });
if (client.backend !== 'sqlite') throw new Error('Expected sqlite client');
try {
const info = client.sqlite.prepare(`PRAGMA table_info("audit_logs")`).all() as Array<{ name: string }>;
expect(info.map((c) => c.name)).toEqual(['id', 'what', 'createdAt']);
const count = client.sqlite.prepare('SELECT count(*) AS n FROM audit_logs').get() as { n: number };
expect(count.n).toBe(rows);
const backup = client.sqlite
.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'audit_logs_before_core'")
.get();
expect(backup).toBeUndefined();
} finally {
await client.close();
}
});
});

describe.skipIf(!testDbUrl)('convertTable killed mid-copy (postgres)', () => {
let schema: PgTestSchema;

beforeAll(async () => {
schema = await createPgTestSchema(testDbUrl!, 'af_conv_kill');
});

afterAll(async () => {
await schema?.drop();
});

it('loses no rows when the connection is killed during the copy', async () => {
const client = await schema.createClient({ env: {} });
if (client.backend !== 'postgres') throw new Error('Expected postgres client');
try {
const pgRows = 400;
const pgKillAt = pgRows + 100;
await client.pool.query(`CREATE TABLE audit_logs (id text PRIMARY KEY, what text NOT NULL, "createdAt" text NOT NULL)`);
await client.pool.query(
`INSERT INTO audit_logs SELECT 'id-' || lpad(n::text, 6, '0'), 'n' || n, '2026-01-01T10:00:00.000Z' FROM generate_series(1, $1) n`,
[pgRows],
);

let calls = 0;
await expect(
withTransaction(client, async (tx) => {
if (tx.backend !== 'postgres') return;
await convertTable(tx, {
table: 'audit_logs',
batchSize: 50,
columns: {
id: 'id',
action: 'what',
created_at: async (row: Record<string, unknown>) => {
calls++;
if (calls === pgKillAt) {
await tx.client.query('SELECT pg_terminate_backend(pg_backend_pid())');
}
return isoTextToTimestamp(row.createdAt);
},
},
});
}),
).rejects.toThrow();

const { rows: info } = await client.pool.query<{ column_name: string; data_type: string }>(
`SELECT column_name, data_type FROM information_schema.columns
WHERE table_schema = current_schema() AND table_name = 'audit_logs'
ORDER BY ordinal_position`,
);
expect(info).toEqual([
{ column_name: 'id', data_type: 'text' },
{ column_name: 'what', data_type: 'text' },
{ column_name: 'createdAt', data_type: 'text' },
]);
const { rows: count } = await client.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_logs');
expect(count[0]?.n).toBe(pgRows);
const { rows: backup } = await client.pool.query<{ t: string | null }>(
`SELECT to_regclass('audit_logs_before_core')::text AS t`,
);
expect(backup[0]?.t).toBeNull();
} finally {
await client.close();
}
});
});

void pathToFileURL;
