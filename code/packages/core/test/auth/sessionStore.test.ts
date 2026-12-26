import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createRedisSessionStore,
  createSqlSessionStore,
  hashSessionId,
  type SessionStore,
} from '../../src/auth/index.js';
import {
  coreMigrations,
  createDbClient,
  runAdvisoryMigrations,
  type DbClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

function getTestRedisUrl(): string | undefined {
  const raw = process.env.TEST_REDIS_URL?.trim();
  return raw ? raw : undefined;
}

async function seedUser(client: DbClient, userId: string, email: string, tenantId = 'default'): Promise<void> {
  if (client.backend === 'postgres') {
    await client.pool.query(
      `INSERT INTO users (id, email, tenant_id) VALUES ($1, $2, $3)`,
      [userId, email, tenantId],
    );
  } else {
    const now = Date.now();
    client.sqlite
      .prepare(`INSERT INTO users (id, email, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run(userId, email, tenantId, now, now);
  }
}

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(
    `createSqlSessionStore (${backend})`,
    () => {
      let client: DbClient;
      let schema: PgTestSchema | undefined;
      let nowMs: number;
      let store: SessionStore;
      const userA = randomUUID();
      const userB = randomUUID();

      beforeEach(async () => {
        nowMs = new Date('2026-01-02T03:04:05.000Z').getTime();
        if (backend === 'postgres') {
          schema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_sess_store');
          client = await schema.createClient({ env: {} });
        } else {
          client = await createDbClient({ backend, sqlitePath: ':memory:', env: {} });
        }
        await runAdvisoryMigrations(client, { migrations: coreMigrations });
        await seedUser(client, userA, 'alice@example.test', 'tenant-a');
        await seedUser(client, userB, 'bob@example.test', 'tenant-b');
        store = createSqlSessionStore(client, { now: () => new Date(nowMs) });
      });

      afterEach(async () => {
        if (schema) await schema.drop();
        else await client?.close();
      });

      it('creates, gets, touches, and revokes a session by idHash', async () => {
        const rawId = 'random-opaque-session-id-1';
        const idHash = hashSessionId(rawId);
        expect(idHash).not.toBe(rawId);

        const expiresAt = new Date(nowMs + 3600_000);
        const created = await store.create({
          idHash,
          sub: userA,
          tenantId: 'tenant-a',
          data: { authMethod: 'oidc', roles: ['admin'] },
          expiresAt,
        });

        expect(created.idHash).toBe(idHash);
        expect(created.sub).toBe(userA);
        expect(created.tenantId).toBe('tenant-a');
        expect(created.data).toEqual({ authMethod: 'oidc', roles: ['admin'] });
        expect(created.lastAccessedAt.getTime()).toBe(nowMs);

        const fetched = await store.get(idHash);
        expect(fetched?.sub).toBe(userA);
        expect(fetched?.tenantId).toBe('tenant-a');
        expect(fetched?.data).toEqual({ authMethod: 'oidc', roles: ['admin'] });

        // Tenant separation when tenantId is explicitly passed
        expect(await store.get(idHash, 'tenant-b')).toBeNull();
        expect(await store.get(idHash, 'tenant-a')).not.toBeNull();

        // Touch updates lastAccessedAt
        nowMs += 60_000;
        const touched = await store.touch(idHash, new Date(nowMs));
        expect(touched?.lastAccessedAt.getTime()).toBe(nowMs);
        expect((await store.get(idHash))?.lastAccessedAt.getTime()).toBe(nowMs);

        // Revoke deletes the session so get returns null
        expect(await store.revoke(idHash)).toBe(true);
        expect(await store.revoke(idHash)).toBe(false);
        expect(await store.get(idHash)).toBeNull();
      });

      it('returns null and cleans up expired sessions', async () => {
        const idHash = hashSessionId('expiring-session');
        await store.create({
          idHash,
          sub: userA,
          tenantId: 'tenant-a',
          expiresAt: new Date(nowMs + 10_000),
        });

        nowMs += 10_000;
        expect(await store.get(idHash)).toBeNull();
      });

      it('revokeSubject revokes all sessions for a subject within the tenant only', async () => {
        const hash1 = hashSessionId('s1');
        const hash2 = hashSessionId('s2');
        const hashOther = hashSessionId('s3');
        const expiresAt = new Date(nowMs + 3600_000);

        await store.create({ idHash: hash1, sub: userA, tenantId: 'tenant-a', expiresAt });
        await store.create({ idHash: hash2, sub: userA, tenantId: 'tenant-a', expiresAt });
        await store.create({ idHash: hashOther, sub: userB, tenantId: 'tenant-b', expiresAt });

        // Wrong tenant revokes nothing
        expect(await store.revokeSubject(userA, 'tenant-b')).toBe(0);
        expect(await store.get(hash1)).not.toBeNull();

        // Correct tenant revokes all sessions for userA
        expect(await store.revokeSubject(userA, 'tenant-a')).toBe(2);
        expect(await store.get(hash1)).toBeNull();
        expect(await store.get(hash2)).toBeNull();
        expect(await store.get(hashOther)).not.toBeNull();
      });
    },
  );
}

describe.skipIf(!getTestRedisUrl())('createRedisSessionStore (Redis)', () => {
  let redis: Redis;
  let nowMs: number;
  let store: SessionStore;
  const prefix = `af:test:sess:${randomUUID()}`;

  beforeEach(async () => {
    nowMs = new Date('2026-01-02T03:04:05.000Z').getTime();
    redis = new Redis(getTestRedisUrl()!);
    store = createRedisSessionStore(redis, { prefix, now: () => new Date(nowMs) });
  });

  afterEach(async () => {
    const keys = await redis.keys(`${prefix}:*`);
    if (keys.length > 0) await redis.del(...keys);
    await redis.quit();
  });

  it('creates, gets, touches, revokes, and revokeSubject in Redis', async () => {
    const hash1 = hashSessionId('r-s1');
    const hash2 = hashSessionId('r-s2');
    const hashOther = hashSessionId('r-other');
    const expiresAt = new Date(nowMs + 3600_000);

    await store.create({
      idHash: hash1,
      sub: 'oidc-user-1',
      tenantId: 'tenant-a',
      data: { authMethod: 'oidc' },
      expiresAt,
    });
    await store.create({
      idHash: hash2,
      sub: 'oidc-user-1',
      tenantId: 'tenant-a',
      expiresAt,
    });
    await store.create({
      idHash: hashOther,
      sub: 'oidc-user-1',
      tenantId: 'tenant-b',
      expiresAt,
    });

    const fetched = await store.get(hash1);
    expect(fetched?.sub).toBe('oidc-user-1');
    expect(fetched?.data).toEqual({ authMethod: 'oidc' });
    expect(await store.get(hash1, 'tenant-b')).toBeNull();

    nowMs += 30_000;
    const touched = await store.touch(hash1, new Date(nowMs));
    expect(touched?.lastAccessedAt.getTime()).toBe(nowMs);

    expect(await store.revoke(hash2)).toBe(true);
    expect(await store.get(hash2)).toBeNull();

    // revokeSubject only revokes tenant-a sessions
    expect(await store.revokeSubject('oidc-user-1', 'tenant-a')).toBe(1);
    expect(await store.get(hash1)).toBeNull();
    expect(await store.get(hashOther)).not.toBeNull();
  });
});
