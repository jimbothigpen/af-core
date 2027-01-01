import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createRedisSessionStore } from '../../src/auth/index.js';
import {
  createCache,
  createConfigInvalidation,
  createGuardedCache,
  createLock,
  createRateLimiter,
  createRedisClients,
  resolveRedisConfig,
} from '../../src/cache/index.js';
import { createDbClient } from '../../src/db/index.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;

const withParam = (url: string, name: string, value: string) => {
  const result = new URL(url);
  result.searchParams.set(name, value);
  return result.toString();
};

describe.skipIf(!databaseUrl)('a single PostgreSQL server without TLS', () => {
  it.each<[string, () => NodeJS.ProcessEnv]>([
    ['DB_SSL=disable', () => ({ DATABASE_URL: databaseUrl, DB_SSL: 'disable' })],
    ['sslmode=disable', () => ({ DATABASE_URL: withParam(databaseUrl!, 'sslmode', 'disable') })],
  ])('is used with %s', async (_, env) => {
    const client = await createDbClient({ env: { NODE_ENV: 'production', ...env() } });
    try {
      if (client.backend !== 'postgres') throw new Error('Expected PostgreSQL');
      const { rows } = await client.pool.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
      expect(rows).toEqual([{ ssl: false }]);
    } finally {
      await client.close();
    }
  });
});

describe.skipIf(!redisUrl)('a single Redis server', () => {
  it('serves every Redis part of core', async () => {
    const config = resolveRedisConfig({ REDIS_URL: redisUrl });
    expect(config.backend).toBe('standalone');
    const { publisher, subscriber } = createRedisClients(config)!;
    const prefix = `af:alone:${randomUUID()}:`;
    try {
      const limiter = createRateLimiter({ client: publisher, keyPrefix: prefix, onStoreError: 'closed' });
      expect((await limiter.check('a', { limit: 1, windowMs: 60_000 })).allowed).toBe(true);
      expect((await limiter.check('a', { limit: 1, windowMs: 60_000 })).allowed).toBe(false);

      const lock = createLock({ client: publisher, keyPrefix: prefix });
      const held = await lock.acquire('job', 60_000);
      expect(held).not.toBeNull();
      expect(await lock.acquire('job', 60_000)).toBeNull();
      await held?.release();

      const cache = createCache({ client: publisher, keyPrefix: prefix });
      await cache.set('k', { v: 1 }, 60);
      expect(await cache.get('k')).toEqual({ v: 1 });
      await cache.del('k');

      const guarded = createGuardedCache<string>({ keyPrefix: `${prefix}g:`, redisConfig: config });
      const events: string[] = [];
      const unsubscribe = await guarded.subscribe((event) => void events.push(event));
      await guarded.set('k', 'v');
      expect(await guarded.get('k')).toBe('v');
      expect((await guarded.countInWindow('n', 60_000))?.count).toBe(1);
      await guarded.invalidate('changed');
      await expect.poll(() => events).toContain('changed');
      await unsubscribe();
      await guarded.close();

      const invalidation = createConfigInvalidation(publisher, subscriber);
      const messages: string[] = [];
      const stop = (await invalidation.subscribe(`${prefix}config`, (message) => void messages.push(message))) as () => void;
      await expect.poll(async () => {
        await invalidation.publish(`${prefix}config`, 'reload');
        return messages;
      }).toContain('reload');
      stop();

      const sessions = createRedisSessionStore(publisher, { prefix: `${prefix}sess` });
      await sessions.create({ idHash: 'h', sub: 'u', expiresAt: new Date(Date.now() + 60_000) });
      expect(await sessions.get('h')).toMatchObject({ sub: 'u' });
      await sessions.revoke('h');
      expect(await sessions.get('h')).toBeNull();
    } finally {
      publisher.disconnect();
      subscriber.disconnect();
    }
  });
});
