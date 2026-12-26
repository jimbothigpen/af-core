import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WebhookSubscriptionRecord } from '@modelcontextprotocol/server/ext/events';
import { buildSync } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  coreMigrations,
  createDbClient,
  runAdvisoryMigrations,
  type DbClient,
} from '../../src/db/index.js';
import { createSqlWebhookSubscriptionStore } from '../../src/mcp/index.js';
import { createSqlSecretStore } from '../../src/secrets/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const coreRoot = resolve(testDir, '../..');

function makeRecord(overrides: Partial<WebhookSubscriptionRecord> = {}): WebhookSubscriptionRecord {
  const id = overrides.id ?? `sub-${randomBytes(4).toString('hex')}`;
  const createdAt = overrides.createdAt ?? 1_700_000_000_000;
  return {
    id,
    principal: JSON.stringify(['tenant-a', 'alice', 'key-1']),
    name: 'order.created',
    arguments: { region: 'us-east', minAmount: 10 },
    url: 'https://hooks.example.com/mcp',
    secret: 'whsec_super_secret_value_123',
    expiresAt: createdAt + 3_600_000,
    createdAt,
    ...overrides,
  };
}

function runChildScript(dir: string, source: string): Promise<void> {
  const entry = join(dir, 'worker.ts');
  const outfile = join(dir, 'worker.mjs');
  writeFileSync(entry, source);
  symlinkSync(resolve(coreRoot, '../../node_modules'), join(dir, 'node_modules'));
  buildSync({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
  });
  return new Promise<void>((resolveChild, rejectChild) => {
    const child = spawn(process.execPath, [outfile], { cwd: coreRoot, stdio: 'pipe' });
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', rejectChild);
    child.on('close', (code) => {
      if (code === 0) resolveChild();
      else rejectChild(new Error(`child exited ${code}: ${stderr}`));
    });
  });
}

function runSharedWebhookStoreTests(
  label: 'sqlite' | 'postgres',
  setup: () => Promise<{
    client: DbClient;
    encryptionKey: string;
    createSecondClient: () => Promise<DbClient>;
    spawnProcessWrite: (opts: {
      tenantId: string;
      record: WebhookSubscriptionRecord;
    }) => Promise<void>;
    cleanup: () => Promise<void>;
  }>,
) {
  describe(`createSqlWebhookSubscriptionStore (${label})`, () => {
    let client: DbClient;
    let encryptionKey: string;
    let createSecondClient: () => Promise<DbClient>;
    let spawnProcessWrite: (opts: {
      tenantId: string;
      record: WebhookSubscriptionRecord;
    }) => Promise<void>;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      const env = await setup();
      client = env.client;
      encryptionKey = env.encryptionKey;
      createSecondClient = env.createSecondClient;
      spawnProcessWrite = env.spawnProcessWrite;
      cleanup = env.cleanup;
      await runAdvisoryMigrations(client, { migrations: coreMigrations });
    });

    afterEach(async () => {
      await cleanup();
    });

    it('saves, reads, and lists subscriptions with tenant, subject, and key id', async () => {
      const secrets = createSqlSecretStore(client, { tenantId: 'tenant-a', key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({
        client,
        secrets,
        tenantId: 'tenant-a',
      });

      const rec1 = makeRecord({ id: 'sub-1', name: 'order.created' });
      const rec2 = makeRecord({
        id: 'sub-2',
        name: 'order.created',
        principal: JSON.stringify(['tenant-a', 'bob', 'key-2']),
        secret: 'whsec_second_secret',
      });
      const recOtherName = makeRecord({ id: 'sub-3', name: 'invoice.paid' });

      await store.put(rec1);
      await store.put(rec2);
      await store.put(recOtherName);

      expect(await store.get('sub-1')).toEqual(rec1);
      expect(await store.get('missing')).toBeUndefined();

      const byName: WebhookSubscriptionRecord[] = [];
      for await (const item of store.listByName('order.created')) {
        byName.push(item);
      }
      expect(byName).toHaveLength(2);
      expect(byName.map((r) => r.id).sort()).toEqual(['sub-1', 'sub-2']);
      expect(byName.find((r) => r.id === 'sub-2')).toEqual(rec2);

      // Verify tenant_id, subject, and key_id are persisted in af_event_webhooks
      if (client.backend === 'postgres') {
        const { rows } = await client.pool.query<{
          tenant_id: string;
          subject: string | null;
          key_id: string | null;
        }>('SELECT tenant_id, subject, key_id FROM af_event_webhooks WHERE id = $1', ['sub-1']);
        expect(rows).toEqual([{ tenant_id: 'tenant-a', subject: 'alice', key_id: 'key-1' }]);
      } else {
        const row = client.sqlite
          .prepare<[string], { tenant_id: string; subject: string | null; key_id: string | null }>(
            'SELECT tenant_id, subject, key_id FROM af_event_webhooks WHERE id = ?',
          )
          .get('sub-1');
        expect(row).toEqual({ tenant_id: 'tenant-a', subject: 'alice', key_id: 'key-1' });
      }
    });

    it('updates an existing subscription including rotated secret and previousSecret', async () => {
      const secrets = createSqlSecretStore(client, { tenantId: 'tenant-a', key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({
        client,
        secrets,
        tenantId: 'tenant-a',
      });

      const initial = makeRecord({ id: 'sub-update' });
      await store.put(initial);

      const updated: WebhookSubscriptionRecord = {
        ...initial,
        url: 'https://hooks.example.com/v2',
        secret: 'whsec_rotated_new_secret',
        previousSecret: {
          secret: initial.secret,
          expiresAt: initial.createdAt + 60_000,
        },
        expiresAt: initial.expiresAt + 1_800_000,
      };
      await store.put(updated);

      const loaded = await store.get('sub-update');
      expect(loaded).toEqual(updated);
    });

    it('expires subscriptions via pruneExpired and cleans up their secrets', async () => {
      let nowMs = 1_700_000_000_000;
      const secrets = createSqlSecretStore(client, { tenantId: 'tenant-a', key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({
        client,
        secrets,
        tenantId: 'tenant-a',
        now: () => nowMs,
      });

      const expired = makeRecord({ id: 'sub-expired', expiresAt: nowMs + 1_000, createdAt: nowMs });
      const active = makeRecord({ id: 'sub-active', expiresAt: nowMs + 10_000, createdAt: nowMs });
      await store.put(expired);
      await store.put(active);

      nowMs += 2_000;
      const pruned = await store.pruneExpired();
      expect(pruned).toBe(1);

      expect(await store.get('sub-expired')).toBeUndefined();
      expect(await store.get('sub-active')).toEqual(active);
      expect(await secrets.list('mcp/event-webhooks/')).toHaveLength(1);
    });

    it('deletes subscriptions and their secrets', async () => {
      const secrets = createSqlSecretStore(client, { tenantId: 'tenant-a', key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({
        client,
        secrets,
        tenantId: 'tenant-a',
      });

      const rec = makeRecord({ id: 'sub-del' });
      await store.put(rec);
      expect(await secrets.list('mcp/event-webhooks/')).toHaveLength(1);

      expect(await store.delete('sub-del')).toBe(true);
      expect(await store.delete('sub-del')).toBe(false);
      expect(await store.get('sub-del')).toBeUndefined();
      expect(await secrets.list('mcp/event-webhooks/')).toHaveLength(0);
    });

    it('isolates tenants so another tenant sees nothing and cannot overwrite', async () => {
      const secretsA = createSqlSecretStore(client, { tenantId: 'tenant-a', key: encryptionKey });
      const secretsB = createSqlSecretStore(client, { tenantId: 'tenant-b', key: encryptionKey });
      const storeA = createSqlWebhookSubscriptionStore({
        client,
        secrets: secretsA,
        tenantId: 'tenant-a',
      });
      const storeB = createSqlWebhookSubscriptionStore({
        client,
        secrets: secretsB,
        tenantId: 'tenant-b',
      });

      const recA = makeRecord({ id: 'shared-id', name: 'order.created', secret: 'whsec_secret_a' });
      await storeA.put(recA);

      expect(await storeB.get('shared-id')).toBeUndefined();
      expect(await storeB.delete('shared-id')).toBe(false);

      const listB: WebhookSubscriptionRecord[] = [];
      for await (const item of storeB.listByName('order.created')) {
        listB.push(item);
      }
      expect(listB).toEqual([]);

      // Tenant B saving with the same id does not affect Tenant A
      const recB = makeRecord({
        id: 'shared-id',
        principal: JSON.stringify(['tenant-b', 'bob', 'key-b']),
        name: 'order.created',
        secret: 'whsec_secret_b',
      });
      await storeB.put(recB);

      expect(await storeA.get('shared-id')).toEqual(recA);
      expect(await storeB.get('shared-id')).toEqual(recB);
    });

    it('does not store plaintext secrets in af_event_webhooks or app_secrets', async () => {
      const secrets = createSqlSecretStore(client, { tenantId: 'tenant-a', key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({
        client,
        secrets,
        tenantId: 'tenant-a',
      });

      const secretVal = 'whsec_plaintext_must_never_appear_in_db';
      const prevSecretVal = 'whsec_previous_must_never_appear_in_db';
      const rec = makeRecord({
        id: 'sub-enc',
        secret: secretVal,
        previousSecret: { secret: prevSecretVal, expiresAt: 1_700_000_060_000 },
      });
      await store.put(rec);

      if (client.backend === 'postgres') {
        const webhookRows = await client.pool.query('SELECT * FROM af_event_webhooks');
        const webhookDump = JSON.stringify(webhookRows.rows);
        expect(webhookDump).not.toContain(secretVal);
        expect(webhookDump).not.toContain(prevSecretVal);

        const secretRows = await client.pool.query<{ value: string }>('SELECT value FROM app_secrets');
        expect(secretRows.rows.length).toBeGreaterThan(0);
        for (const row of secretRows.rows) {
          expect(row.value).toMatch(/^enc:v[12]:/);
          expect(row.value).not.toContain(secretVal);
          expect(row.value).not.toContain(prevSecretVal);
        }
      } else {
        const webhookRows = client.sqlite.prepare('SELECT * FROM af_event_webhooks').all();
        const webhookDump = JSON.stringify(webhookRows);
        expect(webhookDump).not.toContain(secretVal);
        expect(webhookDump).not.toContain(prevSecretVal);

        const secretRows = client.sqlite
          .prepare<[], { value: string }>('SELECT value FROM app_secrets')
          .all();
        expect(secretRows.length).toBeGreaterThan(0);
        for (const row of secretRows) {
          expect(row.value).toMatch(/^enc:v[12]:/);
          expect(row.value).not.toContain(secretVal);
          expect(row.value).not.toContain(prevSecretVal);
        }
      }
    });

    it('shares subscriptions across two separate processes', async () => {
      const rec = makeRecord({
        id: 'sub-cross-proc',
        name: 'deploy.finished',
        secret: 'whsec_cross_process_secret',
      });
      await spawnProcessWrite({ tenantId: 'tenant-a', record: rec });

      const secondClient = await createSecondClient();
      try {
        const secrets = createSqlSecretStore(secondClient, { tenantId: 'tenant-a', key: encryptionKey });
        const store = createSqlWebhookSubscriptionStore({
          client: secondClient,
          secrets,
          tenantId: 'tenant-a',
        });

        expect(await store.get('sub-cross-proc')).toEqual(rec);
        const items: WebhookSubscriptionRecord[] = [];
        for await (const item of store.listByName('deploy.finished')) {
          items.push(item);
        }
        expect(items).toEqual([rec]);
      } finally {
        await secondClient.close();
      }
    });
  });
}

runSharedWebhookStoreTests('sqlite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-core-wh-sqlite-'));
  const sqlitePath = join(dir, 'webhooks.db');
  const encryptionKey = randomBytes(32).toString('base64');
  const client = await createDbClient({ backend: 'sqlite', sqlitePath });
  return {
    client,
    encryptionKey,
    createSecondClient: () => createDbClient({ backend: 'sqlite', sqlitePath }),
    spawnProcessWrite: async ({ tenantId, record }) => {
      const procDir = mkdtempSync(join(tmpdir(), 'af-core-wh-sqlite-proc-'));
      try {
        await runChildScript(
          procDir,
          `
import { createDbClient } from ${JSON.stringify(resolve(coreRoot, 'src/db/index.js'))};
import { createSqlWebhookSubscriptionStore } from ${JSON.stringify(resolve(coreRoot, 'src/mcp/index.js'))};
import { createSqlSecretStore } from ${JSON.stringify(resolve(coreRoot, 'src/secrets/index.js'))};
async function main() {
  const c = await createDbClient({ backend: 'sqlite', sqlitePath: ${JSON.stringify(sqlitePath)} });
  try {
    const secrets = createSqlSecretStore(c, { tenantId: ${JSON.stringify(tenantId)}, key: ${JSON.stringify(encryptionKey)} });
    const store = createSqlWebhookSubscriptionStore({ client: c, secrets, tenantId: ${JSON.stringify(tenantId)} });
    await store.put(${JSON.stringify(record)});
  } finally {
    await c.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
`,
        );
      } finally {
        rmSync(procDir, { recursive: true, force: true });
      }
    },
    cleanup: async () => {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
});

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) {
  logPgSkip('eventWebhookStore.test.ts');
}

describe.skipIf(!testDbUrl)('eventWebhookStore (PostgreSQL)', () => {
  let schema: PgTestSchema;

  beforeAll(async () => {
    schema = await createPgTestSchema(testDbUrl!, 'af_wh_store');
  });

  afterAll(async () => {
    await schema?.drop();
  });

  runSharedWebhookStoreTests('postgres', async () => {
    await schema.reset();
    const encryptionKey = randomBytes(32).toString('base64');
    const client = await schema.createClient();
    return {
      client,
      encryptionKey,
      createSecondClient: () =>
        createDbClient({ backend: 'postgres', databaseUrl: schema.databaseUrl, assertHa: false }),
      spawnProcessWrite: async ({ tenantId, record }) => {
        const procDir = mkdtempSync(join(tmpdir(), 'af-core-wh-pg-proc-'));
        try {
          await runChildScript(
            procDir,
            `
import { createDbClient } from ${JSON.stringify(resolve(coreRoot, 'src/db/index.js'))};
import { createSqlWebhookSubscriptionStore } from ${JSON.stringify(resolve(coreRoot, 'src/mcp/index.js'))};
import { createSqlSecretStore } from ${JSON.stringify(resolve(coreRoot, 'src/secrets/index.js'))};
async function main() {
  const c = await createDbClient({ backend: 'postgres', databaseUrl: ${JSON.stringify(schema.databaseUrl)}, assertHa: false });
  try {
    const secrets = createSqlSecretStore(c, { tenantId: ${JSON.stringify(tenantId)}, key: ${JSON.stringify(encryptionKey)} });
    const store = createSqlWebhookSubscriptionStore({ client: c, secrets, tenantId: ${JSON.stringify(tenantId)} });
    await store.put(${JSON.stringify(record)});
  } finally {
    await c.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
`,
          );
        } finally {
          rmSync(procDir, { recursive: true, force: true });
        }
      },
      cleanup: async () => {
        await client.close();
      },
    };
  });
});
