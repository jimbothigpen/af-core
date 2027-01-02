import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRedisClient, createLock, createRateLimiter, resolveRedisConfig } from '../../src/cache/index.js';
import {
  apiKeysMigrations,
  assertHaTopology,
  coreMigrations,
  createDbClient,
  HaTopologyError,
  mcpServersMigrations,
  runAdvisoryMigrations,
} from '../../src/db/index.js';

const made: string[] = [];
afterEach(() => made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** No database, Redis or replica setting. */
function alone(): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), 'af-core-alone-'));
  made.push(dir);
  return { NODE_ENV: 'development', DATA_DIR: dir };
}

describe('a single replica with no PostgreSQL and no Redis', () => {
  it('runs the core migrations on SQLite', async () => {
    const client = await createDbClient({ env: alone() });
    try {
      expect(client.backend).toBe('sqlite');
      await runAdvisoryMigrations(client, {
        lockKey: 'af-core:alone',
        migrations: [...coreMigrations, ...apiKeysMigrations, ...mcpServersMigrations],
      });
    } finally {
      await client.close();
    }
  });

  it('counts rate limits and locks in memory', async () => {
    const redis = resolveRedisConfig(alone());
    expect(redis.backend).toBe('memory');
    expect(createRedisClient(redis)).toBeNull();
    const limiter = createRateLimiter();
    expect((await limiter.check('a', { limit: 1, windowMs: 60_000 })).allowed).toBe(true);
    expect((await limiter.check('a', { limit: 1, windowMs: 60_000 })).allowed).toBe(false);
    const lock = createLock();
    const held = await lock.acquire('job', 60_000);
    expect(held).not.toBeNull();
    expect(await lock.acquire('job', 60_000)).toBeNull();
    await held?.release();
  });

  it('opens PostgreSQL alone, without Redis', async () => {
    const client = await createDbClient({ env: { ...alone(), DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db' } });
    try {
      expect(client.backend).toBe('postgres');
    } finally {
      await client.close();
    }
  });

  it('opens PostgreSQL with one replica and no Redis', async () => {
    const client = await createDbClient({
      env: { ...alone(), DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db', REPLICAS: '1' },
    });
    try {
      expect(client.backend).toBe('postgres');
    } finally {
      await client.close();
    }
  });

  it('refuses PostgreSQL at boot in HA, where Redis is required too', async () => {
    for (const env of [{ HA_MODE: 'true' }, { REPLICAS: '2' }]) {
      await expect(
        createDbClient({ env: { ...alone(), DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db', ...env } }),
      ).rejects.toThrow(/in-memory|Redis/i);
    }
  });

  it('passes the topology check, which HA does not', () => {
    expect(assertHaTopology({ backend: 'sqlite', cache: 'memory', env: {} }).required).toBe(false);
    for (const env of [{ HA_MODE: 'true' }, { REPLICAS: '2' }]) {
      expect(() => assertHaTopology({ backend: 'sqlite', cache: 'redis', env })).toThrow(HaTopologyError);
      expect(() => assertHaTopology({ backend: 'postgres', cache: 'memory', env })).toThrow(HaTopologyError);
      expect(assertHaTopology({ backend: 'postgres', cache: 'redis', env }).required).toBe(true);
    }
  });
});
