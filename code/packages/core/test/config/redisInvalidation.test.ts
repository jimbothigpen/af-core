import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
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

it('sees a change made between load and the confirmed subscription', async () => {
  let confirm!: (count: number) => void;
  const listeners = { on: () => undefined, removeListener: () => undefined };
  const sub = { ...listeners, status: 'ready', subscribe: () => new Promise((resolve) => (confirm = resolve)), unsubscribe: async () => 1 };
  const store = memoryStore([{ key: 'theme', value: 'light' }]);
  const manager = new ConfigManager({ store, redis: createConfigInvalidation(null, sub as unknown as Redis) });
  await manager.load();
  await manager.subscribe();
  await store.upsert({ key: 'theme', value: 'dark', isSecret: false, updatedAt: new Date() });
  confirm(1);
  await vi.waitFor(() => expect(manager.get('theme')).toBe('dark'));
  manager.unsubscribe();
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

function hasRedisServer(): boolean {
  try {
    execFileSync('redis-server', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on('error', reject);
  });
}

async function startRedisServer(port: number): Promise<ChildProcess> {
  const proc = spawn(
    'redis-server',
    ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'],
    { stdio: 'ignore' },
  );
  const probe = new Redis({ host: '127.0.0.1', port, lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await vi.waitFor(
      async () => {
        if (probe.status === 'wait') await probe.connect();
        await probe.ping();
      },
      { timeout: 5000, interval: 50 },
    );
  } finally {
    probe.disconnect();
  }
  return proc;
}

async function stopRedisServer(proc: ChildProcess | undefined): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    proc.once('exit', () => resolve());
    proc.kill('SIGTERM');
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }, 2000).unref();
  });
}

describe.skipIf(!hasRedisServer())('ConfigManager Redis reconnect invalidation', () => {
  it('reloads after Redis stops and restarts so changes missed while disconnected are seen', async () => {
    const port = await getFreePort();
    let redisProc: ChildProcess | undefined = await startRedisServer(port);
    let pub: Redis | undefined;
    let sub: Redis | undefined;
    let manager2: ConfigManager | undefined;

    try {
      const store = memoryStore([{ key: 'k', value: '1' }]);
      const channel = `test:config:reconnect:${Date.now()}`;
      pub = new Redis({ host: '127.0.0.1', port, maxRetriesPerRequest: null });
      sub = new Redis({
        host: '127.0.0.1',
        port,
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
        retryStrategy: (times) => Math.min(times * 50, 200),
      });
      await Promise.all([pub.ping(), sub.ping()]);

      const manager1 = new ConfigManager({
        store,
        redis: createConfigInvalidation(pub, null),
        invalidationChannel: channel,
      });
      manager2 = new ConfigManager({
        store,
        redis: createConfigInvalidation(null, sub),
        invalidationChannel: channel,
      });

      await Promise.all([manager1.load(), manager2.load()]);
      await manager2.subscribe();

      await manager1.set('k', '2');
      await vi.waitFor(() => expect(manager2!.get('k')).toBe('2'), { timeout: 5000, interval: 25 });

      await stopRedisServer(redisProc);
      redisProc = undefined;

      // Update store while subscriber is disconnected
      await store.upsert({ key: 'k', value: '3', isSecret: false, updatedAt: new Date() });

      redisProc = await startRedisServer(port);

      await vi.waitFor(() => expect(manager2!.get('k')).toBe('3'), { timeout: 8000, interval: 50 });
    } finally {
      manager2?.unsubscribe();
      pub?.disconnect();
      sub?.disconnect();
      await stopRedisServer(redisProc);
    }
  });
});
