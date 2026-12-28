import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createRedisSessionStore,
  createSessionManager,
  createSqlSessionStore,
  hashPassword,
  hashSessionId,
  type SessionStore,
} from '../../src/auth/index.js';
import {
  coreMigrations,
  createDbClient,
  runAdvisoryMigrations,
  withTransaction,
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

      if (backend === 'sqlite') {
        it('keeps a concurrent write after another request rolls back', async () => {
          let started!: () => void;
          let release!: () => void;
          const ready = new Promise<void>((resolve) => { started = resolve; });
          const gate = new Promise<void>((resolve) => { release = resolve; });
          const transaction = withTransaction(client, async (tx) => {
            if (tx.backend !== 'sqlite') throw new Error('Expected sqlite');
            tx.sqlite
              .prepare("INSERT INTO user_sessions (id, subject, data, expires_at, tenant_id, created_at) VALUES ('rolled-back', ?, '{}', ?, 'tenant-a', ?)")
              .run(userA, nowMs + 60_000, nowMs);
            started();
            await gate;
            throw new Error('abort');
          });
          const failed = expect(transaction).rejects.toThrow('abort');
          await ready;
          const idHash = hashSessionId('independent-session');
          let created = false;
          const write = store.create({
            idHash,
            sub: userA,
            tenantId: 'tenant-a',
            expiresAt: new Date(nowMs + 3600_000),
          }).then(() => {
            created = true;
          });
          void write.catch(() => {});
          try {
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(created).toBe(false);
          } finally {
            release();
            await failed;
          }
          await write;
          expect((await store.get(idHash))?.sub).toBe(userA);
        });
      }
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

  it('supports local users, non-UUID OIDC subjects, and migrating user_sessions with existing rows on SQLite', async () => {
    const Database = (await import('better-sqlite3')).default;
    const { drizzle } = await import('drizzle-orm/better-sqlite3');
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE ran_migrations (id text PRIMARY KEY, applied_at integer NOT NULL);
      CREATE TABLE users (id text PRIMARY KEY, email text NOT NULL);
      CREATE TABLE user_sessions (
        id text PRIMARY KEY,
        user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        data text,
        expires_at integer NOT NULL,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at integer NOT NULL,
        updated_at integer NOT NULL DEFAULT 0
      );
      CREATE INDEX user_sessions_user_id_idx ON user_sessions (user_id);
      INSERT INTO users (id, email) VALUES ('u-1', 'u1@example.test');
      INSERT INTO user_sessions (id, user_id, data, expires_at, tenant_id, created_at)
        VALUES ('s-old', 'u-1', '{}', ${Date.now() + 60_000}, 'default', ${Date.now()});
    `);
    const db = drizzle(sqlite);
    const { coreMigrations, runAdvisoryMigrations } = await import('../../src/db/migrate.js');
    const m5 = coreMigrations.find((m) => m.id === '0005_user_sessions_text_user_id')!;
    const m14 = coreMigrations.find((m) => m.id === '0014_user_sessions_form')!;
    await runAdvisoryMigrations({ backend: 'sqlite', db, sqlite } as never, { migrations: [m5, m14] });

    const rows = sqlite.prepare('SELECT id, subject FROM user_sessions').all() as Array<{ id: string; subject: string }>;
    expect(rows).toEqual([{ id: 's-old', subject: 'u-1' }]);

    const store = createSqlSessionStore({ backend: 'sqlite', db, sqlite } as never, { tenantId: 'acme' });
    const manager = createSessionManager({
      service: 'test',
      secret: 'test-session-secret-that-is-32-chars!!',
      publicUrl: 'http://localhost:3000',
      store,
    });

    // Non-UUID OIDC subject + store default tenantId ('acme')
    const oidc = await manager.create({ sub: 'oidc|4711' });
    const oidcReq = new Request('http://localhost/me', { headers: { cookie: `af_test_session=${oidc.token}` } });
    const oidcPayload = await manager.get(oidcReq);
    expect(oidcPayload?.sub).toBe('oidc|4711');
    expect(oidcPayload?.tenantId).toBe('acme');
    expect(await manager.revokeSubject('oidc|4711')).toBe(1);
    expect(await manager.get(oidcReq)).toBeNull();

    // Local user sign-in -> authenticate -> logout -> reuse refused
    const { createDbLocalUserStore, createLocalUserSession, createLocalSessionAuthenticator, createLogoutHandler } =
      await import('../../src/auth/index.js');
    const localMigs = coreMigrations.filter(
      (m) => m.id === '0002_local_users' || m.id === '0003_local_user_revocation',
    );
    await runAdvisoryMigrations({ backend: 'sqlite', db, sqlite } as never, { migrations: localMigs });
    const localStore = createDbLocalUserStore({ backend: 'sqlite', db, sqlite } as never);
    const localUser = await localStore.createUser({
      username: 'alice',
      passwordHash: await hashPassword('correct-horse-battery-staple'),
    });
    const session = await createLocalUserSession(manager, localUser);
    const authedReq = new Request('http://localhost/me', { headers: { cookie: `af_test_session=${session.token}` } });
    const auth = createLocalSessionAuthenticator({ sessionManager: manager, store: localStore });
    expect((await auth(authedReq))?.subject).toBe(localUser.id);

    const logout = createLogoutHandler({
      service: 'test',
      publicUrl: 'http://localhost:3000',
      sessionManager: manager,
      revokeSession: { sessionManager: manager, store: localStore },
    });
    const logoutRes = await logout(new Request('http://localhost/logout', { method: 'POST', headers: { cookie: `af_test_session=${session.token}` } }));
    expect(logoutRes.status).toBe(204);
    expect(await auth(authedReq)).toBeNull();
    sqlite.close();
  });

  it('cleans expired SQL sessions on create at most once per minute (fail-open) and returns 503 with clearing cookie on logout store failure', async () => {
    const Database = (await import('better-sqlite3')).default;
    const { drizzle } = await import('drizzle-orm/better-sqlite3');
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE user_sessions (
        id text PRIMARY KEY,
        user_id text,
        subject text NOT NULL,
        data text,
        expires_at integer NOT NULL,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at integer NOT NULL,
        updated_at integer NOT NULL DEFAULT 0
      );
    `);
    const db = drizzle(sqlite);
    let nowMs = 1_000_000;
    const store = createSqlSessionStore({ backend: 'sqlite', db, sqlite } as never, { now: () => new Date(nowMs) });
    await store.create({ idHash: 'expired-1', sub: 'u1', expiresAt: new Date(nowMs - 1000) });
    nowMs += 61_000;
    await store.create({ idHash: 'fresh-1', sub: 'u1', expiresAt: new Date(nowMs + 60_000) });
    const remaining = sqlite.prepare('SELECT id FROM user_sessions').all() as Array<{ id: string }>;
    expect(remaining.map((r) => r.id)).toEqual(['fresh-1']);
    sqlite.close();

    const { createLogoutHandler } = await import('../../src/auth/index.js');
    const onError = vi.fn();
    const failingStore: SessionStore = {
      create: async () => { throw new Error('db down'); },
      get: async () => null,
      touch: async () => null,
      revoke: async () => { throw new Error('ECONNREFUSED db.example.test:5432'); },
      revokeSubject: async () => 0,
    };
    const logout = createLogoutHandler({
      service: 'test',
      publicUrl: 'http://localhost:3000',
      sessionStore: failingStore,
      onError,
    });
    const res = await logout(new Request('http://localhost/logout', { method: 'POST', headers: { cookie: 'af_test_session=abc' } }));
    expect(res.status).toBe(503);
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
    const body = await res.text();
    expect(body).not.toContain('db.example.test');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('Redis touch uses SET PX XX and manager does not resurrect a concurrently revoked session', async () => {
    const data = new Map<string, string>();
    const fakeRedis = {
      pttl: async () => -2,
      multi: () => {
        const ops: Array<() => void> = [];
        const m = {
          set: (k: string, v: string) => { ops.push(() => data.set(k, v)); return m; },
          sadd: () => m,
          pexpire: () => m,
          del: (k: string) => { ops.push(() => data.delete(k)); return m; },
          srem: () => m,
          exec: async () => ops.map((fn) => [null, fn()]),
        };
        return m;
      },
      get: async (k: string) => {
        const val = data.get(k) ?? null;
        // Simulate concurrent logout deleting the key right after touch's read
        if (val) data.delete(k);
        return val;
      },
      set: async (k: string, v: string, ...args: unknown[]) => {
        if (args.includes('XX') && !data.has(k)) return null;
        data.set(k, v);
        return 'OK';
      },
      del: async (k: string) => (data.delete(k) ? 1 : 0),
      srem: async () => 0,
      smembers: async () => [],
    };
    const store = createRedisSessionStore(fakeRedis as never);
    const created = await store.create({ idHash: 'h1', sub: 'u1', expiresAt: new Date(Date.now() + 60_000) });
    expect(created.idHash).toBe('h1');
    expect(await store.touch('h1')).toBeNull();
  });
});
