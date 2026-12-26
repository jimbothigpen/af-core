import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hmacSha256 } from '../../src/auth/apiKeys.js';
import {
  authenticateApiKey,
  createDbApiKeyStore,
  hashApiKey,
} from '../../src/auth/index.js';
import {
  apiKeysMigrations,
  coreMigrations,
  createDbClient,
  runAdvisoryMigrations,
  type DbClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

const MIGRATIONS = [...coreMigrations, ...apiKeysMigrations];

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(
    `createDbApiKeyStore (${backend})`,
    () => {
      let client: DbClient;
      let schema: PgTestSchema | undefined;

      beforeEach(async () => {
        if (backend === 'postgres') {
          schema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_api_keys');
          client = await schema.createClient({ env: {} });
        } else {
          client = await createDbClient({ backend, sqlitePath: ':memory:', env: {} });
        }
        await runAdvisoryMigrations(client, { migrations: MIGRATIONS });
      });

      afterEach(async () => {
        if (schema) await schema.drop();
        else await client?.close();
      });

      it('covers the whole life of a key: create, list, findByHash, touchLastUsed, authenticate, and revoke', async () => {
        const store = createDbApiKeyStore(client, { tenantId: 'acme', service: 'svc' });

        expect(await store.list()).toEqual([]);

        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
        const created = await store.create({
          name: 'ci-runner',
          scopes: ['read:jobs', 'write:logs'],
          rateLimitRpm: 120,
          expiresAt,
          createdBy: 'admin-1',
        });

        expect(created.key).toMatch(/^svc_live_/);
        expect(created.record.id).toBeTruthy();
        expect(created.record.name).toBe('ci-runner');
        expect(created.record.keyPrefix).toBe(created.key.slice(0, 16));
        expect(created.record.scopes).toEqual(['read:jobs', 'write:logs']);
        expect(created.record.rateLimitRpm).toBe(120);
        expect(created.record.expiresAt?.getTime()).toBe(expiresAt.getTime());
        expect(created.record.createdBy).toBe('admin-1');
        expect(created.record.hashKind).toBe('sha256');
        expect(created.record.tenantId).toBe('acme');
        expect(created.record.revokedAt).toBeNull();
        expect(created.record.lastUsedAt).toBeNull();
        expect('key' in created.record).toBe(false);
        expect('keyHash' in created.record).toBe(false);

        const listed = await store.list();
        expect(listed).toHaveLength(1);
        expect(listed[0]?.id).toBe(created.record.id);
        expect(listed[0]?.name).toBe('ci-runner');
        expect(listed[0]?.scopes).toEqual(['read:jobs', 'write:logs']);
        expect('key' in (listed[0] as unknown as Record<string, unknown>)).toBe(false);
        expect('keyHash' in (listed[0] as unknown as Record<string, unknown>)).toBe(false);

        const digest = hashApiKey(created.key);
        const found = await store.findByHash(digest);
        expect(found).not.toBeNull();
        expect(found?.id).toBe(created.record.id);
        expect(found?.keyHash).toBe(digest);
        expect(found?.grants).toEqual(['read:jobs', 'write:logs']);
        expect(found?.tenantId).toBe('acme');

        const touchedAt = new Date('2026-01-15T12:00:00.000Z');
        await store.touchLastUsed(created.record.id, touchedAt);
        const afterTouch = await store.list();
        expect(afterTouch[0]?.lastUsedAt?.getTime()).toBe(touchedAt.getTime());

        const authOk = await authenticateApiKey(
          new Request('http://localhost/test', {
            headers: { authorization: `Bearer ${created.key}` },
          }),
          { service: 'svc', store, localKeyPrefixes: ['svc_live_'] },
        );
        expect(authOk.ok).toBe(true);
        if (authOk.ok) {
          expect(authOk.tenantId).toBe('acme');
          expect(authOk.grants).toEqual(['read:jobs', 'write:logs']);
        }

        const revokedAt = new Date('2026-01-15T13:00:00.000Z');
        const revoked = await store.revoke(created.record.id, revokedAt);
        expect(revoked?.id).toBe(created.record.id);
        expect(revoked?.revokedAt?.getTime()).toBe(revokedAt.getTime());

        // Second revoke does not overwrite the original revocation timestamp.
        expect(await store.revoke(created.record.id, new Date('2026-01-15T14:00:00.000Z'))).toBeNull();

        expect(await store.list({ includeRevoked: false })).toEqual([]);
        expect(await store.list()).toHaveLength(1);

        const authRevoked = await authenticateApiKey(
          new Request('http://localhost/test', {
            headers: { authorization: `Bearer ${created.key}` },
          }),
          { service: 'svc', store, localKeyPrefixes: ['svc_live_'] },
        );
        expect(authRevoked.ok).toBe(false);
        if (!authRevoked.ok) {
          expect(authRevoked.status).toBe(401);
        }
      });

      it('does not store the plain key in the database', async () => {
        const store = createDbApiKeyStore(client, { service: 'svc' });
        const created = await store.create({ name: 'secret-check' });

        const rows =
          client.backend === 'postgres'
            ? (await client.pool.query('SELECT * FROM api_keys WHERE id = $1', [created.record.id])).rows
            : (client.sqlite.prepare('SELECT * FROM api_keys WHERE id = ?').all(created.record.id) as Record<
                string,
                unknown
              >[]);

        expect(rows).toHaveLength(1);
        const serializedRow = JSON.stringify(rows[0]);
        expect(serializedRow).not.toContain(created.key);
        expect(rows[0]?.key_hash).toBe(hashApiKey(created.key));
        expect(rows[0]?.key_prefix).toBe(created.key.slice(0, 16));
      });

      it('isolates tenants across create, list, findByHash, touchLastUsed, and revoke', async () => {
        const storeA = createDbApiKeyStore(client, { tenantId: 'tenant-a', service: 'svc' });
        const storeB = createDbApiKeyStore(client, { tenantId: 'tenant-b', service: 'svc' });

        const keyA = await storeA.create({ name: 'alpha-key', scopes: ['a:read'] });
        const keyB = await storeB.create({ name: 'beta-key', scopes: ['b:read'] });

        expect((await storeA.list()).map((r) => r.id)).toEqual([keyA.record.id]);
        expect((await storeB.list()).map((r) => r.id)).toEqual([keyB.record.id]);

        const hashA = hashApiKey(keyA.key);
        expect((await storeA.findByHash(hashA))?.id).toBe(keyA.record.id);
        expect(await storeB.findByHash(hashA)).toBeNull();

        await storeB.touchLastUsed(keyA.record.id, new Date('2026-02-01T00:00:00.000Z'));
        expect((await storeA.list())[0]?.lastUsedAt).toBeNull();

        expect(await storeB.revoke(keyA.record.id)).toBeNull();
        expect((await storeA.list())[0]?.revokedAt).toBeNull();

        const crossAuth = await authenticateApiKey(
          new Request('http://localhost/test', {
            headers: { authorization: `Bearer ${keyA.key}` },
          }),
          { service: 'svc', store: storeB, localKeyPrefixes: ['svc_live_'] },
        );
        expect(crossAuth.ok).toBe(false);
      });

      it('supports custom hashers (e.g. hmacSha256) and rejects expired keys', async () => {
        const hasher = hmacSha256('test-pepper-secret');
        const store = createDbApiKeyStore(client, {
          tenantId: 'default',
          service: 'svc',
          hasher,
          hashKind: 'hmac-sha256',
        });

        const active = await store.create({ name: 'hmac-active', scopes: ['mcp:call'] });
        expect(active.record.hashKind).toBe('hmac-sha256');
        expect(await store.findByHash(hashApiKey(active.key))).toBeNull();
        expect((await store.findByHash(hasher(active.key)))?.id).toBe(active.record.id);

        const authHmac = await authenticateApiKey(
          new Request('http://localhost/test', {
            headers: { authorization: `Bearer ${active.key}` },
          }),
          { service: 'svc', store, localKeyPrefixes: ['svc_live_'], hashers: [hasher] },
        );
        expect(authHmac.ok).toBe(true);

        const expired = await store.create({
          name: 'already-expired',
          expiresAt: new Date(Date.now() - 10_000),
        });
        const authExpired = await authenticateApiKey(
          new Request('http://localhost/test', {
            headers: { authorization: `Bearer ${expired.key}` },
          }),
          { service: 'svc', store, localKeyPrefixes: ['svc_live_'], hashers: [hasher] },
        );
        expect(authExpired.ok).toBe(false);
      });
    },
  );
}
