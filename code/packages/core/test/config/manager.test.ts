import { describe, expect, it, vi } from 'vitest';
import {
  CONFIG_INVALIDATE_CHANNEL,
  ConfigLockedError,
  ConfigManager,
  REDACTED,
  redactSecrets,
  type ConfigRow,
  type ConfigStore,
} from '../../src/config/manager.js';
import { ENCRYPTED_PREFIX } from '../../src/config/crypto.js';

const KEY = 'c'.repeat(64);
const env = { APP_ENCRYPTION_KEY: KEY } as NodeJS.ProcessEnv;

function memoryStore(initial: ConfigRow[] = []): ConfigStore & { rows: Map<string, ConfigRow> } {
  const rows = new Map(initial.map((row) => [row.key, row]));
  return {
    rows,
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

describe('ConfigManager hydration & reads', () => {
  it('hydrates from the store and decrypts secrets for server use', async () => {
    const store = memoryStore();
    const manager = new ConfigManager({ store, env, encryption: { env } });
    await manager.set('site', 'https://example.test');
    await manager.set('apiKey', 'sk-live-123', { secret: true });

    const reloaded = new ConfigManager({ store, env, encryption: { env } });
    await reloaded.load();

    expect(reloaded.get('site')).toBe('https://example.test');
    expect(reloaded.get('apiKey')).toBe('sk-live-123');
    expect(reloaded.isSecret('apiKey')).toBe(true);
    expect(reloaded.isSecret('site')).toBe(false);
  });

  it('stores secrets encrypted and plaintext values raw', async () => {
    const store = memoryStore();
    const manager = new ConfigManager({ store, env, encryption: { env } });
    await manager.set('token', 'top-secret', { secret: true });
    await manager.set('theme', 'dark');

    expect(store.rows.get('token')!.value.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(store.rows.get('theme')!.value).toBe('dark');
  });

  it('supports bool and int accessors with fallbacks', async () => {
    const manager = new ConfigManager({ env, encryption: { env } });
    await manager.set('enabled', 'true');
    await manager.set('limit', '25');
    expect(manager.getBool('enabled')).toBe(true);
    expect(manager.getBool('missing', true)).toBe(true);
    expect(manager.getInt('limit', 0)).toBe(25);
    expect(manager.getInt('missing', 7)).toBe(7);
  });

  it('returns undefined for unknown keys', () => {
    expect(new ConfigManager({ env }).get('nope')).toBeUndefined();
  });
});

describe('ConfigManager redaction', () => {
  it('redacts secret values in public snapshots', async () => {
    const manager = new ConfigManager({ env, encryption: { env } });
    await manager.set('publicUrl', 'https://example.test');
    await manager.set('openaiKey', 'sk-abc', { secret: true });

    const publicObject = manager.toPublicObject();
    expect(publicObject.publicUrl).toBe('https://example.test');
    expect(publicObject.openaiKey).toBe(REDACTED);

    const entries = manager.toPublicEntries();
    const secretEntry = entries.find((entry) => entry.key === 'openaiKey')!;
    expect(secretEntry.value).toBe(REDACTED);
    expect(secretEntry.isSecret).toBe(true);
  });

  it('never leaks the encrypted blob through the public snapshot', async () => {
    const manager = new ConfigManager({ env, encryption: { env } });
    await manager.set('dbPassword', 'hunter2', { secret: true });
    expect(JSON.stringify(manager.toPublicEntries())).not.toContain(ENCRYPTED_PREFIX);
  });

  it('redacts a known key list from plain objects', () => {
    const result = redactSecrets({ user: 'alice', password: 'p', token: 't' }, ['password', 'token']);
    expect(result).toEqual({ user: 'alice', password: REDACTED, token: REDACTED });
  });
});

describe('ConfigManager locking', () => {
  it('rejects writes when INFRA_CONFIG_LOCKED is enabled', async () => {
    const store = memoryStore();
    const lockedEnv = { ...env, INFRA_CONFIG_LOCKED: 'true' } as NodeJS.ProcessEnv;
    const manager = new ConfigManager({ store, env: lockedEnv, encryption: { env } });

    expect(manager.isLocked).toBe(true);
    await expect(manager.set('a', 'b')).rejects.toBeInstanceOf(ConfigLockedError);
    await expect(manager.delete('a')).rejects.toBeInstanceOf(ConfigLockedError);
    expect(store.rows.size).toBe(0);
  });

  it('allows writes when the lock is off', async () => {
    const manager = new ConfigManager({ env: { ...env, INFRA_CONFIG_LOCKED: 'false' }, encryption: { env } });
    expect(manager.isLocked).toBe(false);
    await expect(manager.set('a', 'b')).resolves.toBeUndefined();
  });
});

describe('ConfigManager write failures', () => {
  it('leaves the cache untouched when upsert fails', async () => {
    const store = memoryStore([{ key: 'existing', value: 'old' }]);
    const manager = new ConfigManager({ store, env, encryption: { env } });
    await manager.load();
    const listener = vi.fn();
    manager.onChange(listener);
    store.upsert = async () => {
      throw new Error('db unavailable');
    };

    await expect(manager.set('existing', 'new')).rejects.toThrow('db unavailable');
    expect(manager.get('existing')).toBe('old');
    expect(store.rows.get('existing')?.value).toBe('old');
    expect(listener).not.toHaveBeenCalled();
  });

  it('leaves the cache untouched when remove fails', async () => {
    const store = memoryStore([{ key: 'existing', value: 'old' }]);
    const manager = new ConfigManager({ store, env, encryption: { env } });
    await manager.load();
    store.remove = async () => {
      throw new Error('db unavailable');
    };

    await expect(manager.delete('existing')).rejects.toThrow('db unavailable');
    expect(manager.get('existing')).toBe('old');
  });
});

describe('ConfigManager invalidation', () => {
  it('publishes config:invalidate on writes and deletes', async () => {
    const publish = vi.fn().mockResolvedValue(1);
    const redis = { publish, subscribe: vi.fn() };
    const manager = new ConfigManager({ redis, env, encryption: { env } });

    await manager.set('a', 'b');
    await manager.delete('a');

    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledWith(CONFIG_INVALIDATE_CHANNEL, expect.any(String));
  });

  it('subscribes and clears its cache on invalidation messages', async () => {
    let handler: ((message: string) => void) | undefined;
    const redis = {
      publish: vi.fn(),
      subscribe: vi.fn(async (_channel: string, cb: (message: string) => void) => {
        handler = cb;
      }),
    };
    const manager = new ConfigManager({ redis, env, encryption: { env } });
    await manager.set('flag', 'on');
    expect(manager.get('flag')).toBe('on');

    await manager.subscribe();
    expect(redis.subscribe).toHaveBeenCalledWith(CONFIG_INVALIDATE_CHANNEL, expect.any(Function));
    handler!('{}');

    await vi.waitFor(() => expect(manager.get('flag')).toBeUndefined());
  });

  it('notifies local listeners on change', async () => {
    const manager = new ConfigManager({ env, encryption: { env } });
    const listener = vi.fn();
    const unsubscribe = manager.onChange(listener);

    await manager.set('x', '1');
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    await manager.set('x', '2');
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('ConfigManager secret preservation, redaction guard & env propagation', () => {
  it('keeps an existing secret encrypted on a value-only update', async () => {
    const store = memoryStore();
    const manager = new ConfigManager({ store, env, encryption: { env } });
    await manager.set('apiKey', 'sk-first', { secret: true });

    await manager.set('apiKey', 'sk-second');

    expect(manager.isSecret('apiKey')).toBe(true);
    expect(manager.get('apiKey')).toBe('sk-second');
    expect(store.rows.get('apiKey')!.isSecret).toBe(true);
    expect(store.rows.get('apiKey')!.value.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(manager.toPublicObject().apiKey).toBe(REDACTED);
  });

  it('treats REDACTED ("********") as unchanged and never stores it as a value', async () => {
    const store = memoryStore();
    const publish = vi.fn().mockResolvedValue(1);
    const redis = { publish, subscribe: vi.fn() };
    const manager = new ConfigManager({ store, redis, env, encryption: { env } });

    await manager.set('apiKey', 'sk-original', { secret: true });
    const storedBefore = store.rows.get('apiKey')!.value;

    const upsertSpy = vi.spyOn(store, 'upsert');
    const listener = vi.fn();
    manager.onChange(listener);
    publish.mockClear();

    await manager.set('apiKey', REDACTED);
    await manager.set('apiKey', REDACTED, { secret: true });
    await manager.set('newKey', REDACTED);

    expect(manager.get('apiKey')).toBe('sk-original');
    expect(store.rows.get('apiKey')!.value).toBe(storedBefore);
    expect(manager.get('newKey')).toBeUndefined();
    expect(store.rows.has('newKey')).toBe(false);
    expect(upsertSpy).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
  });

  it('requires declassify: true to clear secret on a secret row', async () => {
    const store = memoryStore();
    const manager = new ConfigManager({ store, env, encryption: { env } });
    await manager.set('apiKey', 'sk-secret', { secret: true });

    await expect(manager.set('apiKey', 'plain-value', { secret: false })).rejects.toThrow(/declassify/i);
    expect(manager.isSecret('apiKey')).toBe(true);
    expect(manager.get('apiKey')).toBe('sk-secret');

    await manager.set('apiKey', 'plain-value', { secret: false, declassify: true });
    expect(manager.isSecret('apiKey')).toBe(false);
    expect(manager.get('apiKey')).toBe('plain-value');
    expect(store.rows.get('apiKey')!.value).toBe('plain-value');
    expect(manager.toPublicObject().apiKey).toBe('plain-value');
  });

  it('passes the injected env to encryption helpers unless encryption.env is given', async () => {
    const previousKey = process.env.APP_ENCRYPTION_KEY;
    const previousKeyFile = process.env.APP_ENCRYPTION_KEY_FILE;
    delete process.env.APP_ENCRYPTION_KEY;
    delete process.env.APP_ENCRYPTION_KEY_FILE;

    try {
      const store = memoryStore();
      const manager = new ConfigManager({ store, env });
      await manager.set('token', 'secret-val', { secret: true });

      expect(store.rows.get('token')!.value.startsWith(ENCRYPTED_PREFIX)).toBe(true);
      expect(manager.get('token')).toBe('secret-val');

      const explicitEncEnv = { APP_ENCRYPTION_KEY: 'd'.repeat(64) } as NodeJS.ProcessEnv;
      const overrideStore = memoryStore();
      const overrideManager = new ConfigManager({
        store: overrideStore,
        env,
        encryption: { env: explicitEncEnv },
      });
      await overrideManager.set('token', 'override-val', { secret: true });
      expect(overrideManager.get('token')).toBe('override-val');
      // Cannot decrypt with `env` key because `encryption.env` was used.
      const wrongEnvManager = new ConfigManager({ store: overrideStore, env });
      await wrongEnvManager.load();
      expect(() => wrongEnvManager.get('token')).toThrow();
    } finally {
      if (previousKey !== undefined) process.env.APP_ENCRYPTION_KEY = previousKey;
      if (previousKeyFile !== undefined) process.env.APP_ENCRYPTION_KEY_FILE = previousKeyFile;
    }
  });
});

describe('ConfigManager.set store state synchronization', () => {
  it('(a) preserves secret state and encrypts when set() is called without load()', async () => {
    const store = memoryStore();
    const writer = new ConfigManager({ store, env, encryption: { env } });
    await writer.set('TOKEN', 'one', { secret: true });

    const fresh = new ConfigManager({ store, env, encryption: { env } });
    await fresh.set('TOKEN', 'two');

    expect(store.rows.get('TOKEN')!.isSecret).toBe(true);
    expect(store.rows.get('TOKEN')!.value.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(fresh.isSecret('TOKEN')).toBe(true);
    expect(fresh.get('TOKEN')).toBe('two');
  });

  it('(b) preserves secret state and encrypts after load() and invalidate()', async () => {
    const store = memoryStore();
    const manager = new ConfigManager({ store, env, encryption: { env } });
    await manager.set('TOKEN', 'one', { secret: true });
    await manager.load();
    await manager.invalidate();

    await manager.set('TOKEN', 'three');

    expect(store.rows.get('TOKEN')!.isSecret).toBe(true);
    expect(store.rows.get('TOKEN')!.value.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(manager.isSecret('TOKEN')).toBe(true);
    expect(manager.get('TOKEN')).toBe('three');
  });

  it('(c) respects secret state and declassify check when another process made the key secret after load()', async () => {
    const store = memoryStore([{ key: 'TOKEN', value: 'plain-one', isSecret: false }]);
    const managerA = new ConfigManager({ store, env, encryption: { env } });
    await managerA.load();

    const managerB = new ConfigManager({ store, env, encryption: { env } });
    await managerB.load();
    await managerB.set('TOKEN', 'secret-two', { secret: true });

    await expect(managerA.set('TOKEN', 'plain-again', { secret: false })).rejects.toThrow(/declassify/i);

    await managerA.set('TOKEN', 'secret-three');
    expect(store.rows.get('TOKEN')!.isSecret).toBe(true);
    expect(store.rows.get('TOKEN')!.value.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(managerA.get('TOKEN')).toBe('secret-three');
  });

  it('(d) handles REDACTED ("********") with an empty cache (no-op on value-only update, enforces declassify on secret: false)', async () => {
    const store = memoryStore();
    const writer = new ConfigManager({ store, env, encryption: { env } });
    await writer.set('TOKEN', 'original-secret', { secret: true });
    const storedBefore = store.rows.get('TOKEN')!.value;

    const fresh = new ConfigManager({ store, env, encryption: { env } });
    const upsertSpy = vi.spyOn(store, 'upsert');
    await fresh.set('TOKEN', REDACTED);

    expect(upsertSpy).not.toHaveBeenCalled();
    expect(store.rows.get('TOKEN')!.value).toBe(storedBefore);
    expect(store.rows.get('TOKEN')!.isSecret).toBe(true);

    await expect(fresh.set('TOKEN', REDACTED, { secret: false })).rejects.toThrow(/declassify/i);
    expect(upsertSpy).not.toHaveBeenCalled();
    expect(store.rows.get('TOKEN')!.isSecret).toBe(true);
  });

  it('throws and writes nothing if the store cannot be read', async () => {
    const store = memoryStore([{ key: 'TOKEN', value: 'old', isSecret: false }]);
    const manager = new ConfigManager({ store, env, encryption: { env } });
    await manager.load();
    const upsertSpy = vi.spyOn(store, 'upsert');
    store.loadAll = async () => {
      throw new Error('store read failed');
    };

    await expect(manager.set('TOKEN', 'new')).rejects.toThrow('store read failed');
    expect(upsertSpy).not.toHaveBeenCalled();
    expect(store.rows.get('TOKEN')!.value).toBe('old');
    expect(manager.get('TOKEN')).toBe('old');
  });
});
