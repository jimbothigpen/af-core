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

const started = performance.now();
try {
await withTransaction(client, async (tx) => {
await convertTable(tx, { table: 'audit_logs', columns });
});
const elapsed = performance.now() - started;
const copied = sqlite.prepare('SELECT count(*) AS n FROM audit_logs').get() as { n: number };
const backup = sqlite.prepare('SELECT count(*) AS n FROM audit_logs_before_core').get() as { n: number };
expect(copied.n).toBe(rows);
expect(backup.n).toBe(rows);
expect(elapsed).toBeLessThan(2200);
console.info(
`[convertTable.large] sqlite ${rows} rows: ${elapsed.toFixed(0)} ms (fixture ${(started - startInsert).toFixed(0)} ms)`,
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

const started = performance.now();
await withTransaction(client, async (tx) => {
await convertTable(tx, { table: 'audit_logs', columns });
});
const elapsed = performance.now() - started;
const { rows: copied } = await client.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_logs');
const { rows: backup } = await client.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_logs_before_core');
expect(copied[0]?.n).toBe(rows);
expect(backup[0]?.n).toBe(rows);
expect(elapsed).toBeLessThan(4000);
console.info(`[convertTable.large] postgres ${rows} rows: ${elapsed.toFixed(0)} ms`);
});
},
120_000,
);
});
