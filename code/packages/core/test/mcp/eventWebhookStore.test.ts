import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WebhookSubscriptionRecord } from '@modelcontextprotocol/server/ext/events';
import { buildSync } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  coreMigrations,
  createDbClient,
  runAdvisoryMigrations,
  withTransaction,
  type DbClient,
} from '../../src/db/index.js';
import {
  createSqlWebhookSubscriptionStore,
  type SqlWebhookSubscriptionRecord,
} from '../../src/mcp/index.js';
import { createSecretStore, createSqlSecretStore } from '../../src/secrets/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const coreRoot = resolve(testDir, '../..');

function makeRecord(overrides: Partial<SqlWebhookSubscriptionRecord> = {}): SqlWebhookSubscriptionRecord {
  const id = overrides.id ?? `sub-${randomBytes(4).toString('hex')}`;
  const createdAt = overrides.createdAt ?? 1_700_000_000_000;
  return {
    id,
    principal: JSON.stringify(['tenant-a', 'alice']),
    tenantId: 'tenant-a',
    subject: 'alice',
    keyId: 'key-1',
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
      record: SqlWebhookSubscriptionRecord;
    }) => Promise<void>;
    cleanup: () => Promise<void>;
  }>,
) {
  describe(`createSqlWebhookSubscriptionStore (${label})`, () => {
    let client: DbClient;
    let encryptionKey: string;
    let createSecondClient: () => Promise<DbClient>;
    let spawnProcessWrite: (opts: {
      record: SqlWebhookSubscriptionRecord;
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

    it.skipIf(label !== 'sqlite')('keeps concurrent writes after another request rolls back', async () => {
  const secrets = createSecretStore({ backend: 'memory', env: { APP_ENCRYPTION_KEY: encryptionKey } });
  const store = createSqlWebhookSubscriptionStore({ client, secrets });
  const removed = makeRecord({ id: 'removed' });
  const expired = makeRecord({ id: 'expired', expiresAt: 1 });
  const kept = makeRecord({ id: 'kept' });
  await store.put(removed);
  await store.put(expired);
  let started!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const transaction = withTransaction(client, async () => {
    started();
    await gate;
    throw new Error('abort');
  });
  const failed = expect(transaction).rejects.toThrow('abort');
  await ready;
  let written = false;
  const write = Promise.all([store.put(kept), store.delete(removed.id), store.pruneExpired(2)])
    .then((result) => { written = true; return result; });
  void write.catch(() => {});
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(written).toBe(false);
  } finally {
    release();
    await failed;
  }
  expect(await write).toEqual([undefined, true, 1]);
  expect(await store.get(kept.id)).toEqual(kept);
  expect(await store.get(removed.id)).toBeUndefined();
  expect(await store.get(expired.id)).toBeUndefined();
});

it('saves, reads, and lists subscriptions with tenant, subject, and key id', async () => {
      const secrets = createSqlSecretStore(client, { key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({
        client,
        secrets,
      });

      const rec1 = makeRecord({ id: 'sub-1', name: 'order.created' });
      const rec2 = makeRecord({
        id: 'sub-2',
        name: 'order.created',
        principal: JSON.stringify(['tenant-a', 'bob']),
        subject: 'bob',
        keyId: 'key-2',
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
      const secrets = createSqlSecretStore(client, { key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({
        client,
        secrets,
      });

      const initial = makeRecord({ id: 'sub-update' });
      await store.put(initial);

      const updated: SqlWebhookSubscriptionRecord = {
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
      const secrets = createSqlSecretStore(client, { key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({
        client,
        secrets,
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
      const secrets = createSqlSecretStore(client, { key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({
        client,
        secrets,
      });

      const rec = makeRecord({ id: 'sub-del' });
      await store.put(rec);
      expect(await secrets.list('mcp/event-webhooks/')).toHaveLength(1);

      expect(await store.delete('sub-del')).toBe(true);
      expect(await store.delete('sub-del')).toBe(false);
      expect(await store.get('sub-del')).toBeUndefined();
      expect(await secrets.list('mcp/event-webhooks/')).toHaveLength(0);
    });

    it('leaves no row in app_secrets when a subscription is deleted or pruned', async () => {
      let nowMs = 1_700_000_000_000;
      const secrets = createSqlSecretStore(client, { key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({
        client,
        secrets,
        now: () => nowMs,
      });

      const subDeleted = makeRecord({ id: 'sub-destroy-del', expiresAt: nowMs + 10_000, createdAt: nowMs });
      const subPruned = makeRecord({ id: 'sub-destroy-prune', expiresAt: nowMs + 1_000, createdAt: nowMs });
      await store.put(subDeleted);
      await store.put({ ...subDeleted, secret: 'whsec_rotated_del' });
      await store.put(subPruned);
      await store.put({ ...subPruned, secret: 'whsec_rotated_prune' });

      expect(await store.delete(subDeleted.id)).toBe(true);
      nowMs += 2_000;
      expect(await store.pruneExpired()).toBe(1);

      const remainingRows =
        client.backend === 'postgres'
          ? (await client.pool.query<{ key: string }>('SELECT key FROM app_secrets')).rows
          : client.sqlite.prepare<[], { key: string }>('SELECT key FROM app_secrets').all();
      expect(remainingRows).toEqual([]);
    });

    it('falls back to secrets.delete when secret store has no destroy method', async () => {
      let nowMs = 1_700_000_000_000;
      const memSecrets = createSecretStore({
        backend: 'memory',
        env: { APP_ENCRYPTION_KEY: encryptionKey },
      });
      const deleteSpy = vi.spyOn(memSecrets, 'delete');
      const store = createSqlWebhookSubscriptionStore({
        client,
        secrets: memSecrets,
        now: () => nowMs,
      });

      const subDel = makeRecord({ id: 'sub-fallback-del', expiresAt: nowMs + 10_000, createdAt: nowMs });
      const subPrune = makeRecord({ id: 'sub-fallback-prune', expiresAt: nowMs + 1_000, createdAt: nowMs });
      await store.put(subDel);
      await store.put(subPrune);

      expect(await store.delete(subDel.id)).toBe(true);
      nowMs += 2_000;
      expect(await store.pruneExpired()).toBe(1);
      expect(deleteSpy).toHaveBeenCalledTimes(2);
    });

    it('serves two tenants through one store with each subscription owner', async () => {
      const secrets = createSqlSecretStore(client, { key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({ client, secrets });
      const recA = makeRecord({ id: 'tenant-a-sub', tenantId: undefined, subject: undefined });
      const recB = makeRecord({
        id: 'tenant-b-sub',
        principal: JSON.stringify(['tenant-b', 'bob']),
        tenantId: undefined,
        subject: undefined,
        secret: 'whsec_secret_b',
      });
      await store.put(recA);
      await store.put(recB);

      const expectedA = { ...recA, tenantId: 'tenant-a', subject: 'alice' };
      const expectedB = { ...recB, tenantId: 'tenant-b', subject: 'bob' };
      expect(await store.get(recA.id)).toEqual(expectedA);
      expect(await store.get(recB.id)).toEqual(expectedB);
      const listed: WebhookSubscriptionRecord[] = [];
      for await (const item of store.listByName('order.created')) {
        listed.push(item);
      }
      expect(listed).toEqual([expectedA, expectedB]);
    });

    it('keeps keyId when a previously read subscription is changed', async () => {
      const secrets = createSqlSecretStore(client, { key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({ client, secrets });
      const initial = { ...makeRecord({ id: 'sub-key-id' }), keyId: 'key-original' };
      await store.put(initial);
      const loaded = await store.get(initial.id);
      expect(loaded).toMatchObject({ keyId: 'key-original' });

      const updated = { ...loaded!, url: 'https://hooks.example.com/changed' };
      await store.put(updated);
      expect(await store.get(initial.id)).toEqual(updated);
      expect(await store.get(initial.id)).toMatchObject({ keyId: 'key-original' });
    });

    it('skips and logs an unreadable secret while listing other subscriptions', async () => {
      const secrets = createSqlSecretStore(client, { key: encryptionKey });
      const logger = { error: vi.fn() };
      const store = createSqlWebhookSubscriptionStore({ client, secrets, logger });
      const records = ['sub-1-good', 'sub-2-unreadable', 'sub-3-good'].map((id) =>
        makeRecord({ id }),
      );
      for (const record of records) await store.put(record);
      const getSecret = secrets.get.bind(secrets);
      let reads = 0;
      vi.spyOn(secrets, 'get').mockImplementation(async (key) => {
        if (++reads === 2) throw new Error('Cannot decrypt webhook secret');
        return getSecret(key);
      });

      const listed: WebhookSubscriptionRecord[] = [];
      for await (const item of store.listByName('order.created')) {
        listed.push(item);
      }
      expect(listed.map((record) => record.id)).toEqual(['sub-1-good', 'sub-3-good']);
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(
        'MCP webhook subscription skipped: its secret cannot be read',
        expect.objectContaining({ subscriptionId: 'sub-2-unreadable' }),
      );
    });

    it('does not store plaintext secrets in af_event_webhooks or app_secrets', async () => {
      const secrets = createSqlSecretStore(client, { key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({
        client,
        secrets,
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

        const secretRows = await client.pool.query<{ value: string }>('SELECT encrypted_value AS value FROM app_secrets');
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
          .prepare<[], { value: string }>('SELECT encrypted_value AS value FROM app_secrets')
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
      await spawnProcessWrite({ record: rec });

      const secondClient = await createSecondClient();
      try {
        const secrets = createSqlSecretStore(secondClient, { key: encryptionKey });
        const store = createSqlWebhookSubscriptionStore({
          client: secondClient,
          secrets,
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

    it('20 claims of the same event at once: exactly one claimed', async () => {
      const secrets = createSqlSecretStore(client, { key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({ client, secrets });
      const rec = makeRecord({ id: 'sub-race' });
      await store.put(rec);

      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          store.claimDelivery(rec.id, 'evt-1', 'cur-1', `owner-${i}`, 60_000),
        ),
      );
      expect(results.filter((r) => r === 'claimed')).toHaveLength(1);
      expect(results.filter((r) => r === 'busy')).toHaveLength(19);

      await store.completeDelivery(rec.id, 'evt-1');
      expect(await store.claimDelivery(rec.id, 'evt-1', 'cur-1', 'owner-after', 60_000)).toBe(
        'delivered',
      );
    });

    it('allows an outdated claim to be taken over and respects releaseDelivery owner', async () => {
      let nowMs = 1_700_000_000_000;
      const secrets = createSqlSecretStore(client, { key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({
        client,
        secrets,
        now: () => nowMs,
      });
      const rec = makeRecord({ id: 'sub-ttl', createdAt: nowMs });
      await store.put(rec);

      expect(await store.claimDelivery(rec.id, 'evt-1', 'cur-1', 'owner-a', 1_000)).toBe('claimed');
      nowMs += 500;
      expect(await store.claimDelivery(rec.id, 'evt-1', 'cur-1', 'owner-b', 1_000)).toBe('busy');

      nowMs += 500; // nowMs === claimed_until
      expect(await store.claimDelivery(rec.id, 'evt-1', 'cur-1', 'owner-b', 1_000)).toBe('claimed');

      // Wrong owner cannot release
      await store.releaseDelivery(rec.id, 'evt-1', 'owner-a');
      expect(await store.claimDelivery(rec.id, 'evt-1', 'cur-1', 'owner-c', 1_000)).toBe('busy');

      // Correct owner releases immediately
      await store.releaseDelivery(rec.id, 'evt-1', 'owner-b');
      expect(await store.claimDelivery(rec.id, 'evt-1', 'cur-1', 'owner-c', 1_000)).toBe('claimed');
    });

    it('computes restartCursor from delivered events before oldest undelivered or falls back to start_cursor', async () => {
      let nowMs = 1_700_000_000_000;
      const secrets = createSqlSecretStore(client, { key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({
        client,
        secrets,
        now: () => nowMs,
      });
      const rec = makeRecord({ id: 'sub-cursor', createdAt: nowMs });
      await store.put(rec);

      expect(await store.restartCursor(rec.id)).toBeNull();

      await store.setStartCursor(rec.id, 'start-0');
      await store.setStartCursor(rec.id, 'should-not-overwrite');
      expect(await store.restartCursor(rec.id)).toBe('start-0');

      // Event 1: claimed at t=100, delivered
      nowMs += 100;
      expect(await store.claimDelivery(rec.id, 'evt-1', 'cur-1', 'owner-a', 5_000)).toBe('claimed');
      await store.completeDelivery(rec.id, 'evt-1');

      // Event 2: claimed at t=200, NOT delivered
      nowMs += 100;
      expect(await store.claimDelivery(rec.id, 'evt-2', 'cur-2', 'owner-a', 5_000)).toBe('claimed');

      // Event 3: claimed at t=300, delivered
      nowMs += 100;
      expect(await store.claimDelivery(rec.id, 'evt-3', 'cur-3', 'owner-a', 5_000)).toBe('claimed');
      await store.completeDelivery(rec.id, 'evt-3');

      expect(await store.restartCursor(rec.id)).toBe('cur-1');

      // Once Event 2 is delivered, all are delivered -> newest delivered is cur-3
      await store.completeDelivery(rec.id, 'evt-2');
      expect(await store.restartCursor(rec.id)).toBe('cur-3');
    });

    it('removes delivery rows on delete and prunes old delivered rows while keeping newest', async () => {
      let nowMs = 1_700_000_000_000;
      const secrets = createSqlSecretStore(client, { key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({
        client,
        secrets,
        now: () => nowMs,
      });

      const subActive = makeRecord({ id: 'sub-active-del', createdAt: nowMs, expiresAt: nowMs + 200_000_000 });
      const subExpired = makeRecord({ id: 'sub-expired-del', createdAt: nowMs, expiresAt: nowMs + 1_000 });
      const subToDelete = makeRecord({ id: 'sub-to-delete', createdAt: nowMs, expiresAt: nowMs + 200_000_000 });
      await store.put(subActive);
      await store.put(subExpired);
      await store.put(subToDelete);

      nowMs += 10;
      await store.claimDelivery(subActive.id, 'a-1', 'ca-1', 'w1', 5_000);
      await store.completeDelivery(subActive.id, 'a-1');
      nowMs += 10;
      await store.claimDelivery(subActive.id, 'a-2', 'ca-2', 'w1', 5_000);
      await store.completeDelivery(subActive.id, 'a-2');

      await store.claimDelivery(subExpired.id, 'e-1', 'ce-1', 'w1', 5_000);
      await store.completeDelivery(subExpired.id, 'e-1');

      await store.claimDelivery(subToDelete.id, 'd-1', 'cd-1', 'w1', 5_000);
      await store.completeDelivery(subToDelete.id, 'd-1');

      expect(await store.delete(subToDelete.id)).toBe(true);

      // Advance > 24 hours so subActive's delivered rows are older than 24h and subExpired is expired
      nowMs += 24 * 60 * 60 * 1000 + 1_000;
      const pruned = await store.pruneExpired();
      expect(pruned).toBe(1);

      const remainingIds =
        client.backend === 'postgres'
          ? (
              await client.pool.query<{ subscription_id: string; event_id: string }>(
                'SELECT subscription_id, event_id FROM af_event_webhook_deliveries ORDER BY subscription_id, event_id',
              )
            ).rows
          : client.sqlite
              .prepare<[], { subscription_id: string; event_id: string }>(
                'SELECT subscription_id, event_id FROM af_event_webhook_deliveries ORDER BY subscription_id, event_id',
              )
              .all();

      expect(remainingIds).toEqual([{ subscription_id: subActive.id, event_id: 'a-2' }]);
    });

    it('keeps the restart point of a waiting event and gives up undelivered events after a day', async () => {
      const hour = 60 * 60 * 1000;
      let nowMs = 1_800_000_000_000;
      const secrets = createSqlSecretStore(client, { key: encryptionKey });
      const store = createSqlWebhookSubscriptionStore({ client, secrets, now: () => nowMs });
      const id = 'sub-restart-point';
      const claim = async (event: string, done: boolean) => {
        await store.claimDelivery(id, event, `c-${event}`, 'w', 1_000);
        if (done) await store.completeDelivery(id, event);
      };
      await claim('1', true);
      nowMs += hour;
      await claim('2', true);
      nowMs += 20 * hour;
      await claim('3', false);
      nowMs += hour;
      await claim('4', true);
      nowMs += 10 * hour;
      await store.pruneExpired();
      expect(await store.restartCursor(id)).toBe('c-2');
      nowMs += 15 * hour;
      await store.pruneExpired();
      expect(await store.restartCursor(id)).toBe('c-4');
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
    spawnProcessWrite: async ({ record }) => {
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
    const secrets = createSqlSecretStore(c, { key: ${JSON.stringify(encryptionKey)} });
    const store = createSqlWebhookSubscriptionStore({ client: c, secrets });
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
      spawnProcessWrite: async ({ record }) => {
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
    const secrets = createSqlSecretStore(c, { key: ${JSON.stringify(encryptionKey)} });
    const store = createSqlWebhookSubscriptionStore({ client: c, secrets });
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
