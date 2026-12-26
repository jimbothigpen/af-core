import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createConfigInvalidation } from '../../src/cache/index.js';
import { ConfigManager, type ConfigRow, type ConfigStore } from '../../src/config/index.js';

const testRedisUrl = process.env.TEST_REDIS_URL?.trim() || undefined;

if (!testRedisUrl) {
  console.info('[redis] Skipping Redis config invalidation tests: TEST_REDIS_URL is not set.');
}

function memoryStore(initial: ConfigRow[] = []): ConfigStore {
  const rows = new Map<string, ConfigRow>(initial.map((r) => [r.key, r]));
  return {
    async loadAll() {
      return [...rows.values()];
    },
    async upsert(row) {
      rows.set(row.key, row);
    },
    async remove(key) {
      rows.delete(key);
    },
  };
}

describe('createConfigInvalidation (unit)', () => {
  it('no-ops cleanly when clients are null', async () => {
    const hook = createConfigInvalidation(null, null);
    await expect(hook.publish('config:invalidate', '{}')).resolves.toBe(false);
    const unsub = await hook.subscribe('config:invalidate', () => undefined);
    expect(typeof unsub).toBe('function');
    if (typeof unsub === 'function') {
      unsub();
    }
  });
});

describe.skipIf(!testRedisUrl)('ConfigManager Redis invalidation (integration)', () => {
  let pub1: Redis;
  let sub1: Redis;
  let pub2: Redis;
  let sub2: Redis;

  beforeAll(async () => {
    pub1 = new Redis(testRedisUrl!);
    sub1 = new Redis(testRedisUrl!, { maxRetriesPerRequest: null, enableReadyCheck: false });
    pub2 = new Redis(testRedisUrl!);
    sub2 = new Redis(testRedisUrl!, { maxRetriesPerRequest: null, enableReadyCheck: false });
    await Promise.all([pub1.ping(), sub1.ping(), pub2.ping(), sub2.ping()]);
  });

  afterAll(async () => {
    await Promise.allSettled([pub1.quit(), sub1.quit(), pub2.quit(), sub2.quit()]);
  });

  it('propagates a change from one ConfigManager replica to another via real ioredis', async () => {
    const channel = `test:config:invalidate:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const store = memoryStore([{ key: 'theme', value: 'light' }]);

    const manager1 = new ConfigManager({
      store,
      redis: createConfigInvalidation(pub1, sub1),
      invalidationChannel: channel,
    });
    const manager2 = new ConfigManager({
      store,
      redis: createConfigInvalidation(pub2, sub2),
      invalidationChannel: channel,
    });

    await Promise.all([manager1.load(), manager2.load()]);
    expect(manager1.get('theme')).toBe('light');
    expect(manager2.get('theme')).toBe('light');

    await manager2.subscribe();
    try {
      await manager1.set('theme', 'dark');

      await vi.waitFor(
        () => {
          expect(manager2.get('theme')).toBe('dark');
        },
        { timeout: 5000, interval: 25 },
      );
      await expect(manager2.getFresh('theme')).resolves.toBe('dark');

      await manager1.delete('theme');

      await vi.waitFor(
        () => {
          expect(manager2.get('theme')).toBeUndefined();
        },
        { timeout: 5000, interval: 25 },
      );
    } finally {
      manager2.unsubscribe();
    }
  });
});
