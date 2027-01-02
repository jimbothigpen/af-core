import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createRedisClient, createLock, createRateLimiter, resolveRedisConfig } from '../../src/cache/index.js';
import { createSqlSessionStore } from '../../src/auth/sessionStore.js';
import { createSqlIdempotencyStore } from '../../src/ops/idempotency.js';
import { coreMigrations, mcpServersMigrations, runAdvisoryMigrations, assertHaTopology, HaTopologyError, createDbClient } from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl } from '../pg/helpers.js';

const databaseUrl = getTestDatabaseUrl();
const redisUrl = process.env.TEST_REDIS_URL?.trim();

function withoutTlsParams(raw: string): URL {
  const url = new URL(raw);
  for (const key of ['sslmode', 'ssl', 'sslrootcert', 'sslcert', 'sslkey']) url.searchParams.delete(key);
  return url;
}

describe('production HA boundaries', () => {
  it.each([{ NODE_ENV: 'production', HA_MODE: 'true' }, { NODE_ENV: 'production', REPLICAS: '2' }])('keeps shared-store requirements for %j', async (env) => {
    await expect(createDbClient({ env, sqlitePath: ':memory:' })).rejects.toThrow(HaTopologyError);
    expect(() => assertHaTopology({ backend: 'postgres', cache: 'memory', env })).toThrow(HaTopologyError);
    for (const cache of ['standalone', 'sentinel'] as const) {
      expect(assertHaTopology({ backend: 'postgres', cache, env }).required).toBe(true);
    }
  });
});

describe.skipIf(!databaseUrl)('production single-replica PostgreSQL without TLS', () => {
  it.each(['environment', 'url', 'pool'] as const)('supports explicit TLS disable via %s without Redis or a read replica', async (source) => {
    const url = withoutTlsParams(databaseUrl!);
    if (source === 'url') url.searchParams.set('sslmode', 'disable');
    const schema = await createPgTestSchema(url.toString(), 'standalone');
    try {
      const env = { NODE_ENV: 'production', REPLICAS: '1', ...(source === 'environment' ? { DB_SSL: 'disable' } : {}) };
      const client = await schema.createClient({
        env,
        assertHa: true,
        ...(source === 'pool' ? { pool: { ssl: false } } : {}),
      });
      expect(client.backend).toBe('postgres');
      expect(client.readPool).toBeNull();
      expect(client.readDb).toBeNull();
      expect(assertHaTopology({ backend: client.backend, cache: resolveRedisConfig(env).backend, env }).required).toBe(false);
      const connection = await client.pool.connect();
      try {
        expect(connection.ssl).toBe(false);
        expect((await connection.query('SELECT 1 AS value')).rows[0].value).toBe(1);
      } finally {
        connection.release();
      }
      const migrations = { lockKey: `standalone:${schema.schemaName}`, migrations: [...coreMigrations, ...mcpServersMigrations], env };
      expect((await runAdvisoryMigrations(client, migrations)).applied.length).toBeGreaterThan(0);
      expect((await runAdvisoryMigrations(client, migrations)).applied).toEqual([]);
      const sessions = createSqlSessionStore(client);
      const idHash = 'a'.repeat(64);
      await sessions.create({ idHash, sub: 'standalone-user', expiresAt: new Date(Date.now() + 60_000) });
      expect((await sessions.get(idHash))?.sub).toBe('standalone-user');
      expect(await sessions.revoke(idHash)).toBe(true);
      const store = createSqlIdempotencyStore(client);
      const record = { token: randomUUID(), fingerprint: 'standalone' };
      expect(await store.claim('request', record, 60)).toEqual(record);
      expect(await store.complete('request', record.token, 'saved', 60)).toBe(true);
      expect((await store.claim('request', { ...record, token: randomUUID() }, 60)).reply).toBe('saved');
      const first = createLock({ pg: client, onStoreError: 'closed' });
      const second = createLock({ pg: client, onStoreError: 'closed' });
      const key = randomUUID();
      const held = await first.acquire(key, 60_000);
      expect(held).not.toBeNull();
      try {
        expect(await second.acquire(key, 60_000)).toBeNull();
      } finally {
        await held?.release();
      }
    } finally {
      await schema.drop();
    }
  }, 30_000);
});

describe.skipIf(!redisUrl)('production single-server Redis', () => {
  it('shares rate limits and locks across independent clients without Sentinel', async () => {
    const env = { NODE_ENV: 'production', REPLICAS: '1', REDIS_BACKEND: 'standalone', REDIS_URL: redisUrl };
    const config = resolveRedisConfig(env);
    expect(config.backend).toBe('standalone');
    expect(config.sentinelHosts).toBeUndefined();
    const first = createRedisClient(config)!;
    const second = createRedisClient(config)!;
    const prefix = `standalone:${randomUUID()}:`;
    try {
      expect(await first.ping()).toBe('PONG');
      expect(await second.ping()).toBe('PONG');
      const a = createRateLimiter({ client: first, keyPrefix: prefix, onStoreError: 'closed' });
      const b = createRateLimiter({ client: second, keyPrefix: prefix, onStoreError: 'closed' });
      expect((await a.check('rate', { limit: 1, windowMs: 60_000 })).allowed).toBe(true);
      expect((await b.check('rate', { limit: 1, windowMs: 60_000 })).allowed).toBe(false);
      const lockA = createLock({ client: first, keyPrefix: prefix, onStoreError: 'closed' });
      const lockB = createLock({ client: second, keyPrefix: prefix, onStoreError: 'closed' });
      const held = await lockA.acquire('job', 60_000);
      expect(held).not.toBeNull();
      try {
        expect(await lockB.acquire('job', 60_000)).toBeNull();
      } finally {
        await held?.release();
      }
      const next = await lockB.acquire('job', 60_000);
      expect(next).not.toBeNull();
      await next?.release();
    } finally {
      const keys = await first.keys(`${prefix}*`);
      if (keys.length) await first.del(...keys);
      first.disconnect();
      second.disconnect();
    }
  });
});
