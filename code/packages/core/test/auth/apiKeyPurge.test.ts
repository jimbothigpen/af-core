import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  authenticateApiKey,
  createDbApiKeyStore,
  hashApiKey,
  purgeDeadApiKeys,
  writeAuditLog,
  createInMemoryAuditStore,
} from '../../src/auth/index.js';
import {
  apiKeysMigrations,
  auditAppendOnly,
  auditMigrations,
  buildAuditRow,
  coreMigrations,
  createDbClient,
  listAudit,
  runAdvisoryMigrations,
  type DbClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

const MIGRATIONS = [...coreMigrations, ...apiKeysMigrations, ...auditMigrations];
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(`dead API key purge (${backend})`, () => {
    let client: DbClient;
    let schema: PgTestSchema | undefined;

    beforeEach(async () => {
      if (backend === 'postgres') {
        schema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_key_purge');
        client = await schema.createClient({ env: {} });
      } else {
        client = await createDbClient({ backend, sqlitePath: ':memory:', env: {} });
      }
      await runAdvisoryMigrations(client, { migrations: MIGRATIONS });
    });

    afterEach(async () => {
      vi.useRealTimers();
      if (schema) await schema.drop();
      else await client?.close();
    });

    const storeFor = (tenantId = 'default') => createDbApiKeyStore(client, { service: 'svc', tenantId });
    const names = async (tenantId = 'default') => (await storeFor(tenantId).list()).map((k) => k.name).sort();

    async function seed(name: string, state: { expiresAt?: Date; revokedAt?: Date; tenantId?: string } = {}) {
      const store = storeFor(state.tenantId);
      const made = await store.create({ name, createdBy: 'maker-1', expiresAt: state.expiresAt });
      if (state.revokedAt) await store.revoke(made.record.id, state.revokedAt);
      return made;
    }

    const auth = (key: string) =>
      authenticateApiKey(new Request('http://localhost/', { headers: { authorization: `Bearer ${key}` } }), {
        service: 'svc',
        store: storeFor(),
      });

    it('deletes keys revoked or expired more than 7 days ago, in every tenant, and rejects them', async () => {
      const revoked = await seed('revoked-old', { revokedAt: ago(8) });
      const expired = await seed('expired-old', { expiresAt: ago(8) });
      await seed('other-tenant', { revokedAt: ago(30), tenantId: 'acme' });

      expect(await purgeDeadApiKeys(client)).toBe(3);

      expect(await names()).toEqual([]);
      expect(await names('acme')).toEqual([]);
      for (const made of [revoked, expired]) {
        expect(await auth(made.key)).toMatchObject({ ok: false, status: 401, code: 'invalid_token' });
      }
    });

    it('never touches live keys or keys still inside the 7 days', async () => {
      const live = [
        await seed('no-expiry'),
        await seed('future-expiry', { expiresAt: ago(-30) }),
        await seed('revocation-scheduled', { revokedAt: ago(-1) }),
      ];
      await seed('expired-6d', { expiresAt: ago(6) });
      await seed('revoked-6d', { revokedAt: ago(6) });
      const before = await storeFor().list();

      expect(await purgeDeadApiKeys(client)).toBe(0);

      expect(await storeFor().list()).toEqual(before);
      for (const made of live) expect(await auth(made.key)).toMatchObject({ ok: true });
    });

    it('never purges a row with a central-key prefix, so the central key stays blocked', async () => {
      const token = 'af_live_blockedcentralkey';
      const store = createDbApiKeyStore(client, { service: 'svc' });
      const made = await store.create({ name: 'central-block' });
      const values = [hashApiKey(token), token.slice(0, 16), made.record.id];
      if (client.backend === 'postgres') {
        await client.pool.query('UPDATE api_keys SET key_hash = $1, key_prefix = $2 WHERE id = $3', values);
      } else {
        client.sqlite.prepare('UPDATE api_keys SET key_hash = ?, key_prefix = ? WHERE id = ?').run(...values);
      }
      await store.revoke(made.record.id, ago(90));

      expect(await purgeDeadApiKeys(client)).toBe(0);

      const result = await authenticateApiKey(
        new Request('http://localhost/', { headers: { authorization: `Bearer ${token}` } }),
        { service: 'svc', store, resolveAfKey: async () => ({ active: true, subject: 'central', grants: ['x'] }) },
      );
      expect(result).toMatchObject({ ok: false, code: 'revoked' });
    });

    it('records one api_key.purge entry with key id, name and owner, with an append-only audit log', async () => {
      await runAdvisoryMigrations(client, { migrations: [auditAppendOnly] });
      const made = await seed('old-ci', { revokedAt: ago(8), tenantId: 'acme' });

      await purgeDeadApiKeys(client);
      await purgeDeadApiKeys(client);

      const { items } = await listAudit(client, { tenantId: 'acme' });
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ action: 'api_key.purge', resourceType: 'api_key', resourceId: made.record.id });
      expect(JSON.parse(items[0]!.detail!)).toMatchObject({
        keyId: made.record.id,
        name: 'old-ci',
        prefix: made.record.keyPrefix,
        createdBy: 'maker-1',
        userId: null,
      });
    });

    it('keeps the key when the audit entry cannot be written', async () => {
      await seed('kept', { revokedAt: ago(8) });
      const drop = 'DROP TABLE audit_logs';
      if (client.backend === 'postgres') await client.pool.query(drop);
      else client.sqlite.exec(drop);
      const onError = vi.fn();

      expect(await purgeDeadApiKeys(client, { onError })).toBe(0);

      expect(onError).toHaveBeenCalled();
      expect(await names()).toEqual(['kept']);
    });

    it('adds the key name and owner to new audit rows for actions by a key holder', async () => {
      const made = await seed('deploy-bot');
      expect(await auth(made.key)).toMatchObject({ ok: true, keyId: made.record.id });
      const audit = createInMemoryAuditStore();
      const entry = { actor: made.record.id, action: 'thing.create', detail: { thing: 1 }, tenantId: 'default' };
      const expected = { thing: 1, keyHolder: { name: 'deploy-bot', owner: 'maker-1' } };

      const row = await writeAuditLog(entry, { store: audit });
      const built = buildAuditRow(entry);
      const other = await writeAuditLog({ ...entry, actor: 'someone-else' }, { store: audit });

      expect(JSON.parse(row.detail!)).toEqual(expected);
      expect(JSON.parse(built.detail!)).toEqual(expected);
      expect(built.detailData).toEqual(expected);
      expect(JSON.parse(other.detail!)).toEqual({ thing: 1 });
    });

    // SQLite only: timers are faked, which the PostgreSQL driver does not survive.
    if (backend === 'sqlite') it('purges by itself once a key store exists, then every hour', async () => {
      await seed('first', { revokedAt: ago(8) });
      await client.close();
      client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {} });
      await runAdvisoryMigrations(client, { migrations: MIGRATIONS });
      vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'] });

      await seed('dead', { revokedAt: ago(8) });
      await seed('later', { revokedAt: ago(7 - 1 / 48) });
      await seed('live');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await names()).toEqual(['later', 'live']);

      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(await names()).toEqual(['live']);
    });
  });
}
