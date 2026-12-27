import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CONFIG_INVALIDATE_CHANNEL,
  ConfigConflictError,
  ConfigLockedError,
  ConfigManager,
  REDACTED,
  redactSecrets,
  type ConfigRow,
  type ConfigStore,
} from '../../src/config/manager.js';
import { UnknownSettingError, defineSettings } from '../../src/config/schema.js';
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
    async compareAndSet(row, expectedStoredValue) {
      const current = rows.get(row.key);
      if (expectedStoredValue === null) {
        if (current !== undefined) return false;
        rows.set(row.key, row);
        return true;
      }
      if (!current || current.value !== expectedStoredValue) return false;
      rows.set(row.key, row);
      return true;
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

describe('ConfigManager schema enforcement (unknown key, defaults, env)', () => {
  const schema = defineSettings({
    host: { type: 'string', default: 'localhost', env: 'APP_HOST' },
    port: { type: 'int', default: 3000, env: 'APP_PORT' },
    enabled: { type: 'boolean', default: true },
    apiKey: { type: 'string', secret: true },
    provider: { type: 'document', secretPaths: ['apiKey', 'nested.token'] },
  });

  it('refuses unknown keys on reads, writes, and deletes', async () => {
    const store = memoryStore();
    const manager = new ConfigManager({ store, env, schema });

    expect(() => manager.get('unknown')).toThrow(UnknownSettingError);
    expect(() => manager.getBool('unknown')).toThrow(UnknownSettingError);
    expect(() => manager.getInt('unknown', 0)).toThrow(UnknownSettingError);
    expect(() => manager.getDocument('unknown')).toThrow(UnknownSettingError);
    await expect(manager.getFresh('unknown')).rejects.toBeInstanceOf(UnknownSettingError);
    await expect(manager.set('unknown', 'val')).rejects.toBeInstanceOf(UnknownSettingError);
    await expect(manager.setDocument('unknown', { a: 1 })).rejects.toBeInstanceOf(UnknownSettingError);
    await expect(manager.delete('unknown')).rejects.toBeInstanceOf(UnknownSettingError);
    expect(store.rows.size).toBe(0);
  });

  it('falls back to env and schema defaults when not in store, and encrypts schema secrets automatically', async () => {
    const store = memoryStore();
    const withEnv = { ...env, APP_HOST: 'api.example.com' } as NodeJS.ProcessEnv;
    const manager = new ConfigManager({ store, env: withEnv, schema });

    expect(manager.get('host')).toBe('api.example.com');
    expect(manager.getInt('port', 0)).toBe(3000);
    expect(manager.getBool('enabled')).toBe(true);

    await manager.set('apiKey', 'sk-schema-secret');
    expect(store.rows.get('apiKey')!.isSecret).toBe(true);
    expect(store.rows.get('apiKey')!.value.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(manager.get('apiKey')).toBe('sk-schema-secret');
  });
});

describe('ConfigManager nested documents & per-field secrets', () => {
  it('stores one JSON row per top-level key and encrypts nested secrets one by one', async () => {
    const store = memoryStore();
    const schema = defineSettings({
      llm: { type: 'document', secretPaths: ['apiKey', 'auth.token'] },
    });
    const manager = new ConfigManager({ store, env, schema });

    await manager.setDocument('llm', {
      endpoint: 'https://api.example.test',
      apiKey: 'sk-top-secret',
      auth: { token: 'tok-nested-secret', region: 'us-east-1' },
    });

    const rawRow = store.rows.get('llm')!;
    expect(rawRow).toBeDefined();
    expect(rawRow.isSecret).toBe(false);
    const parsedRaw = JSON.parse(rawRow.value) as {
      endpoint: string;
      apiKey: string;
      auth: { token: string; region: string };
    };
    expect(parsedRaw.endpoint).toBe('https://api.example.test');
    expect(parsedRaw.auth.region).toBe('us-east-1');
    expect(parsedRaw.apiKey.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(parsedRaw.auth.token.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    // Encrypted one by one (distinct ciphertexts/IVs)
    expect(parsedRaw.apiKey).not.toBe(parsedRaw.auth.token);

    // Public snapshots never leak encrypted blobs
    expect(JSON.stringify(manager.toPublicObject())).not.toContain(ENCRYPTED_PREFIX);
    expect(JSON.stringify(manager.toPublicEntries())).not.toContain(ENCRYPTED_PREFIX);

    const reloaded = new ConfigManager({ store, env, schema });
    await reloaded.load();
    expect(reloaded.getDocument('llm')).toEqual({
      endpoint: 'https://api.example.test',
      apiKey: 'sk-top-secret',
      auth: { token: 'tok-nested-secret', region: 'us-east-1' },
    });
  });

  it('leaves the old document value intact when setDocument write fails', async () => {
    const store = memoryStore();
    const manager = new ConfigManager({ store, env });
    await manager.setDocument('profile', { name: 'old', token: 'old-tok' }, { secretPaths: ['token'] });

    store.upsert = async () => {
      throw new Error('disk full');
    };

    await expect(
      manager.setDocument('profile', { name: 'new', token: 'new-tok' }, { secretPaths: ['token'] }),
    ).rejects.toThrow('disk full');
    expect(manager.getDocument('profile')).toEqual({ name: 'old', token: 'old-tok' });
  });
});

describe('ConfigManager read during reload, getFresh, and custom invalidationChannel', () => {
  it('keeps old values readable during reload after invalidation while getFresh awaits the new value', async () => {
    const store = memoryStore([{ key: 'mode', value: 'v1' }]);
    const manager = new ConfigManager({ store, env });
    await manager.load();
    expect(manager.get('mode')).toBe('v1');

    let resolveReload!: (rows: ConfigRow[]) => void;
    store.loadAll = () =>
      new Promise<ConfigRow[]>((resolve) => {
        resolveReload = resolve;
      });

    const invalidationPromise = manager.invalidate();
    // Old value remains readable while reload is in flight
    expect(manager.get('mode')).toBe('v1');

    let freshResolved = false;
    const freshPromise = manager.getFresh('mode').then((val) => {
      freshResolved = true;
      return val;
    });
    await Promise.resolve();
    expect(freshResolved).toBe(false);

    resolveReload([{ key: 'mode', value: 'v2' }]);
    await invalidationPromise;
    await expect(freshPromise).resolves.toBe('v2');
    expect(manager.get('mode')).toBe('v2');
  });

  it('uses a custom invalidationChannel when provided', async () => {
    let handler: ((message: string) => void) | undefined;
    const publish = vi.fn().mockResolvedValue(1);
    const subscribe = vi.fn(async (_channel: string, cb: (message: string) => void) => {
      handler = cb;
    });
    const store = memoryStore([{ key: 'k', value: 'initial' }]);
    const manager = new ConfigManager({
      store,
      redis: { publish, subscribe },
      env,
      invalidationChannel: 'mmry:config:invalidate',
    });
    await manager.load();
    await manager.subscribe();

    expect(subscribe).toHaveBeenCalledWith('mmry:config:invalidate', expect.any(Function));

    await manager.set('k', 'updated');
    expect(publish).toHaveBeenCalledWith('mmry:config:invalidate', expect.any(String));

    store.rows.set('k', { key: 'k', value: 'remote' });
    handler!('{}');
    await vi.waitFor(() => expect(manager.get('k')).toBe('remote'));
  });

  it('enforces INFRA_CONFIG_LOCKED on all write paths (set, setDocument, delete)', async () => {
    const store = memoryStore([{ key: 'existing', value: 'keep' }]);
    const lockedEnv = { ...env, INFRA_CONFIG_LOCKED: 'true' } as NodeJS.ProcessEnv;
    const manager = new ConfigManager({ store, env: lockedEnv });
    await manager.load();

    await expect(manager.set('a', 'b')).rejects.toBeInstanceOf(ConfigLockedError);
    await expect(manager.setDocument('doc', { x: 1 })).rejects.toBeInstanceOf(ConfigLockedError);
    await expect(manager.delete('existing')).rejects.toBeInstanceOf(ConfigLockedError);

    expect(store.rows.size).toBe(1);
    expect(manager.get('existing')).toBe('keep');
  });

  it('preserves redacted secrets inside arrays by id/key/name and errors without writing when missing or unreadable', async () => {
    const store = memoryStore();
    const manager = new ConfigManager({ store, env });

    await manager.setDocument(
      'providers',
      {
        list: [
          { id: 1, apiKey: 'secret-one' },
          { key: 'k2', apiKey: 'secret-two' },
          { name: 'n3', apiKey: 'secret-three' },
        ],
        one: { token: 'top-token' },
      },
      { secretPaths: ['list.apiKey', 'one.token'] },
    );

    // Reordered list with redacted values matched by id/key/name
    await manager.setDocument(
      'providers',
      {
        list: [
          { name: 'n3', apiKey: REDACTED },
          { id: 1, apiKey: REDACTED },
          { key: 'k2', apiKey: 'new-two' },
        ],
        one: { token: REDACTED },
      },
      { secretPaths: ['list.apiKey', 'one.token'] },
    );

    expect(manager.getDocument('providers')).toEqual({
      list: [
        { name: 'n3', apiKey: 'secret-three' },
        { id: 1, apiKey: 'secret-one' },
        { key: 'k2', apiKey: 'new-two' },
      ],
      one: { token: 'top-token' },
    });

    // Unmatched entry with REDACTED throws and writes nothing
    const before = store.rows.get('providers')!.value;
    await expect(
      manager.setDocument(
        'providers',
        { list: [{ id: 999, apiKey: REDACTED }], one: { token: REDACTED } },
        { secretPaths: ['list.apiKey', 'one.token'] },
      ),
    ).rejects.toThrow(/existing value/i);
    expect(store.rows.get('providers')!.value).toBe(before);

    // Unreadable ciphertext (wrong key) throws and writes nothing
    const wrongKeyManager = new ConfigManager({
      store,
      env: { APP_ENCRYPTION_KEY: 'd'.repeat(64) } as NodeJS.ProcessEnv,
    });
    await wrongKeyManager.load();
    await expect(
      wrongKeyManager.setDocument(
        'providers',
        { list: [], one: { token: REDACTED } },
        { secretPaths: ['one.token'] },
      ),
    ).rejects.toThrow();
    expect(store.rows.get('providers')!.value).toBe(before);
  });

  it('redacts schema secret keys and secretPaths in toPublicObject and toPublicEntries even when stored in clear', async () => {
    const schema = defineSettings({
      pw: { type: 'string', secret: true },
      cfg: { type: 'document', secretPaths: ['one.token'] },
    });
    const store = memoryStore([
      { key: 'pw', value: 'PLAIN', isSecret: false },
      { key: 'cfg', value: JSON.stringify({ one: { token: 'PLAIN_TOKEN' }, pub: 'ok' }), isSecret: false },
    ]);
    const manager = new ConfigManager({ store, env, schema });
    await manager.load();

    expect(manager.toPublicObject()).toEqual({
      pw: REDACTED,
      cfg: JSON.stringify({ one: { token: REDACTED }, pub: 'ok' }),
    });
    expect(manager.toPublicEntries()).toEqual([
      { key: 'pw', value: REDACTED, isSecret: true, updatedAt: null },
      {
        key: 'cfg',
        value: JSON.stringify({ one: { token: REDACTED }, pub: 'ok' }),
        isSecret: false,
        updatedAt: null,
      },
    ]);
  });

  it('routes set() on document settings through setDocument() and validates schema types', async () => {
    const schema = defineSettings({
      providers: { type: 'document', secretPaths: ['apiKey'] },
      port: { type: 'int' },
      ratio: { type: 'number' },
      flag: { type: 'boolean' },
      meta: { type: 'json' },
    });
    const store = memoryStore();
    const manager = new ConfigManager({ store, env, schema });

    await manager.set('providers', JSON.stringify({ apiKey: 'secret-via-set', host: 'x' }));
    expect(store.rows.get('providers')!.value).not.toContain('secret-via-set');
    expect(manager.getDocument('providers')).toEqual({ apiKey: 'secret-via-set', host: 'x' });

    await expect(manager.set('providers', 'not-json')).rejects.toThrow(/setDocument/);
    await expect(manager.set('port', 'abc')).rejects.toThrow(/int/);
    await expect(manager.set('ratio', 'nan')).rejects.toThrow(/number/);
    await expect(manager.set('flag', 'maybe')).rejects.toThrow(/boolean/);
    await expect(manager.set('meta', '{bad')).rejects.toThrow(/json/);

    await manager.set('port', '8080');
    await manager.set('ratio', '0.75');
    await manager.set('flag', 'true');
    await manager.set('meta', '{"a":1}');
    expect(manager.getInt('port', 0)).toBe(8080);
  });

  it('preserves row isSecret on setDocument() unless declassify: true is passed', async () => {
    const store = memoryStore();
    const manager = new ConfigManager({ store, env });

    await manager.set('blob', JSON.stringify({ a: 1 }), { secret: true });
    expect(store.rows.get('blob')!.isSecret).toBe(true);

    await manager.setDocument('blob', { a: 2 });
    expect(store.rows.get('blob')!.isSecret).toBe(true);
    expect(store.rows.get('blob')!.value.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(manager.getDocument('blob')).toEqual({ a: 2 });

    await manager.setDocument('blob', { a: 3 }, { secret: false, declassify: true });
    expect(store.rows.get('blob')!.isSecret).toBe(false);
    expect(manager.getDocument('blob')).toEqual({ a: 3 });
  });

  it('does not lose writes or deletes that happen while a reload is in flight', async () => {
    const rows = new Map<string, ConfigRow>([
      ['k', { key: 'k', value: 'old' }],
      ['del', { key: 'del', value: 'present' }],
    ]);
    let releaseFirstLoad!: () => void;
    let loadCount = 0;
    const store: ConfigStore = {
      async loadAll() {
        loadCount += 1;
        if (loadCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstLoad = resolve;
          });
        }
        return [...rows.values()];
      },
      async upsert(row) {
        rows.set(row.key, row);
      },
      async remove(key) {
        rows.delete(key);
      },
    };

    const manager = new ConfigManager({ store, env });
    const loadPromise = manager.load();
    await manager.set('k', 'new');
    await manager.delete('del');
    releaseFirstLoad();
    await loadPromise;

    expect(manager.get('k')).toBe('new');
    expect(manager.get('del')).toBeUndefined();
  });

  it('reads <NAME>_FILE via getEnvOrFile for schema env fallbacks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-cfg-env-'));
    try {
      const secretFile = join(dir, 'secret.txt');
      writeFileSync(secretFile, 'from-swarm-file\n', 'utf8');
      const schema = defineSettings({
        apiToken: { type: 'string', secret: true, env: 'API_TOKEN' },
      });
      const manager = new ConfigManager({
        env: { ...env, API_TOKEN_FILE: secretFile } as NodeJS.ProcessEnv,
        schema,
      });
      expect(manager.get('apiToken')).toBe('from-swarm-file');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shows empty secrets as empty string in public snapshots and preserves or refuses redacted leaves on secret rows', async () => {
    const schema = defineSettings({
      plainSecret: { type: 'string', secret: true },
      docWithEmpty: { type: 'document', secretPaths: ['one.token'] },
    });
    const store = memoryStore();
    const manager = new ConfigManager({ store, env, schema });

    await manager.set('plainSecret', '');
    await manager.setDocument('docWithEmpty', { one: { token: '' }, label: 'ok' });

    expect(manager.toPublicObject()).toEqual({
      plainSecret: '',
      docWithEmpty: JSON.stringify({ one: { token: '' }, label: 'ok' }),
    });

    // Re-saving the empty secret from public snapshot succeeds without error
    await manager.setDocument('docWithEmpty', { one: { token: '' }, label: 'ok2' });
    expect(manager.getDocument('docWithEmpty')).toEqual({ one: { token: '' }, label: 'ok2' });

    // Secret row without secretPaths: preserves old value on REDACTED, errors when missing
    const unschemed = new ConfigManager({ store: memoryStore(), env });
    await unschemed.setDocument('secDoc', { a: 'top-secret', b: 1 }, { secret: true });
    await unschemed.setDocument('secDoc', { a: REDACTED, b: 2 });
    expect(unschemed.getDocument('secDoc')).toEqual({ a: 'top-secret', b: 2 });

    await expect(
      unschemed.setDocument('secDoc', { a: 'ok', missing: REDACTED }),
    ).rejects.toThrow(/existing value/i);
    expect(unschemed.getDocument('secDoc')).toEqual({ a: 'top-secret', b: 2 });
  });

  it('setIfUnchanged updates when expectedBefore matches and throws 409 ConfigConflictError on conflict', async () => {
    const store = memoryStore([{ key: 'search.limit', value: '10' }]);
    const manager = new ConfigManager({ store, env, encryption: { env } });
    await manager.load();

    await manager.setIfUnchanged('search.limit', '10', '25');
    expect(manager.get('search.limit')).toBe('25');

    // Simulate a concurrent write from another replica directly in the store
    store.rows.set('search.limit', { key: 'search.limit', value: '50' });

    await expect(manager.setIfUnchanged('search.limit', '25', '30')).rejects.toMatchObject({
      status: 409,
      code: 'config_conflict',
      key: 'search.limit',
    });
    await expect(manager.setIfUnchanged('search.limit', '25', '30')).rejects.toBeInstanceOf(
      ConfigConflictError,
    );
    expect(store.rows.get('search.limit')?.value).toBe('50');
  });

  it('setIfUnchanged allows creating an unset key when expectedBefore is undefined', async () => {
    const store = memoryStore([]);
    const manager = new ConfigManager({ store, env, encryption: { env } });
    await manager.load();

    await manager.setIfUnchanged('new.key', undefined, 'hello');
    expect(manager.get('new.key')).toBe('hello');

    await expect(manager.setIfUnchanged('new.key', undefined, 'overwrite')).rejects.toBeInstanceOf(
      ConfigConflictError,
    );
  });

  it('refuses setIfUnchanged when store lacks compareAndSet and allows only one concurrent writer', async () => {
    const basicStore: ConfigStore = {
      async loadAll() {
        return [{ key: 'k', value: '1' }];
      },
      async upsert() {},
      async remove() {},
    };
    const basicMgr = new ConfigManager({ store: basicStore, env });
    await basicMgr.load();
    await expect(basicMgr.setIfUnchanged('k', '1', '2')).rejects.toThrow(/compareAndSet/);

    const store = memoryStore([{ key: 'k', value: '1' }]);
    const m1 = new ConfigManager({ store, env });
    const m2 = new ConfigManager({ store, env });
    await Promise.all([m1.load(), m2.load()]);
    const [r1, r2] = await Promise.allSettled([
      m1.setIfUnchanged('k', '1', '2'),
      m2.setIfUnchanged('k', '1', '3'),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConfigConflictError);
  });

  it('validates choice settings in defineSettings and ConfigManager.set()', async () => {
    const schema = defineSettings({
      mode: { type: 'choice', options: ['fast', 'accurate'], default: 'fast' },
    });
    expect(() =>
      defineSettings({ bad: { type: 'choice', options: [] } }),
    ).toThrow(/options/);

    const mgr = new ConfigManager({ store: memoryStore(), env, schema });
    await mgr.set('mode', 'accurate');
    expect(mgr.get('mode')).toBe('accurate');
    await expect(mgr.set('mode', 'invalid')).rejects.toThrow(/choice/);
  });
});

describe('ConfigManager background reload retry and getFresh recovery', () => {
  it('retries failed background reloads with 1, 2, 4 ... up to 60 s backoff until it succeeds', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let handler: ((message: string) => void) | undefined;
      const redis = {
        publish: vi.fn(),
        subscribe: vi.fn(async (_channel: string, cb: (message: string) => void) => {
          handler = cb;
          return () => {};
        }),
      };

      const rows = new Map<string, ConfigRow>([['feature', { key: 'feature', value: 'v1' }]]);
      let loadCalls = 0;
      let failuresRemaining = 0;
      const store: ConfigStore = {
        async loadAll() {
          loadCalls += 1;
          if (failuresRemaining > 0) {
            failuresRemaining -= 1;
            throw new Error('db fault');
          }
          return [...rows.values()];
        },
        async upsert(row) {
          rows.set(row.key, row);
        },
        async remove(key) {
          rows.delete(key);
        },
      };

      const manager = new ConfigManager({ store, redis, env });
      await manager.load();
      await manager.subscribe();
      expect(manager.get('feature')).toBe('v1');
      expect(loadCalls).toBe(1);

      // Update store, but fail twice before succeeding on the third attempt
      rows.set('feature', { key: 'feature', value: 'v2' });
      failuresRemaining = 2;

      handler!('{}');
      await vi.advanceTimersByTimeAsync(0);
      expect(loadCalls).toBe(2);
      expect(manager.get('feature')).toBe('v1');
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // 1 s backoff before 2nd attempt
      await vi.advanceTimersByTimeAsync(999);
      expect(loadCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(loadCalls).toBe(3);
      expect(manager.get('feature')).toBe('v1');
      expect(warnSpy).toHaveBeenCalledTimes(2);

      // 2 s backoff before 3rd attempt (succeeds)
      await vi.advanceTimersByTimeAsync(1999);
      expect(loadCalls).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(loadCalls).toBe(4);
      expect(manager.get('feature')).toBe('v2');

      // No further retries after success
      await vi.advanceTimersByTimeAsync(120_000);
      expect(loadCalls).toBe(4);
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('caps retry backoff at 60 s and unrefs timers so they do not keep the process alive', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      let handler: ((message: string) => void) | undefined;
      const redis = {
        publish: vi.fn(),
        subscribe: vi.fn(async (_channel: string, cb: (message: string) => void) => {
          handler = cb;
          return () => {};
        }),
      };

      let loadCalls = 0;
      let shouldFail = false;
      const store: ConfigStore = {
        async loadAll() {
          loadCalls += 1;
          if (shouldFail) throw new Error('db still down');
          return [{ key: 'k', value: 'ok' }];
        },
        async upsert() {},
        async remove() {},
      };

      const manager = new ConfigManager({ store, redis, env });
      await manager.load();
      await manager.subscribe();

      shouldFail = true;
      handler!('{}');
      await vi.advanceTimersByTimeAsync(0);
      expect(loadCalls).toBe(2);

      const expectedDelays = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000];
      for (const delay of expectedDelays) {
        const prevCalls = loadCalls;
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(loadCalls).toBe(prevCalls);
        await vi.advanceTimersByTimeAsync(1);
        expect(loadCalls).toBe(prevCalls + 1);
      }

      const retryTimerCalls = setTimeoutSpy.mock.calls.filter(
        ([, ms]) => typeof ms === 'number' && expectedDelays.includes(ms),
      );
      expect(retryTimerCalls.length).toBeGreaterThanOrEqual(expectedDelays.length);
      for (const result of setTimeoutSpy.mock.results) {
        if (result.type === 'return' && result.value && typeof result.value === 'object') {
          expect(typeof (result.value as NodeJS.Timeout).unref).toBe('function');
        }
      }

      manager.unsubscribe();
    } finally {
      setTimeoutSpy.mockRestore();
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('getFresh loads from the store at once while a reload is owed', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let handler: ((message: string) => void) | undefined;
      const redis = {
        publish: vi.fn(),
        subscribe: vi.fn(async (_channel: string, cb: (message: string) => void) => {
          handler = cb;
          return () => {};
        }),
      };

      const rows = new Map<string, ConfigRow>([['mode', { key: 'mode', value: 'v1' }]]);
      let loadCalls = 0;
      let failNext = false;
      const store: ConfigStore = {
        async loadAll() {
          loadCalls += 1;
          if (failNext) {
            failNext = false;
            throw new Error('transient fault');
          }
          return [...rows.values()];
        },
        async upsert(row) {
          rows.set(row.key, row);
        },
        async remove(key) {
          rows.delete(key);
        },
      };

      const manager = new ConfigManager({ store, redis, env });
      await manager.load();
      await manager.subscribe();

      rows.set('mode', { key: 'mode', value: 'v2' });
      failNext = true;
      handler!('{}');
      await vi.advanceTimersByTimeAsync(0);
      expect(loadCalls).toBe(2);
      expect(manager.get('mode')).toBe('v1');

      // Store has recovered; getFresh loads at once without waiting for the 1 s retry timer
      await expect(manager.getFresh('mode')).resolves.toBe('v2');
      expect(loadCalls).toBe(3);
      expect(manager.get('mode')).toBe('v2');

      // Pending retry timer was cancelled by the successful reload
      await vi.advanceTimersByTimeAsync(60_000);
      expect(loadCalls).toBe(3);
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('stops retrying after unsubscribe() including when unsubscribed mid-flight', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let handler: ((message: string) => void) | undefined;
      const unsubRedis = vi.fn();
      const redis = {
        publish: vi.fn(),
        subscribe: vi.fn(async (_channel: string, cb: (message: string) => void) => {
          handler = cb;
          return unsubRedis;
        }),
      };

      let loadCalls = 0;
      let shouldFail = false;
      const store: ConfigStore = {
        async loadAll() {
          loadCalls += 1;
          if (shouldFail) throw new Error('db down');
          return [{ key: 'k', value: 'v1' }];
        },
        async upsert() {},
        async remove() {},
      };

      const manager = new ConfigManager({ store, redis, env });
      await manager.load();
      await manager.subscribe();

      shouldFail = true;
      handler!('{}');
      await vi.advanceTimersByTimeAsync(0);
      expect(loadCalls).toBe(2);

      manager.unsubscribe();
      expect(unsubRedis).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(loadCalls).toBe(2);

      // Also verify unsubscribe() while a reload is in-flight prevents scheduling a retry on failure
      let rejectInFlight!: (err: Error) => void;
      store.loadAll = () => {
        loadCalls += 1;
        return new Promise((_resolve, reject) => {
          rejectInFlight = reject;
        });
      };

      await manager.subscribe();
      handler!('{}');
      await vi.advanceTimersByTimeAsync(0);
      expect(loadCalls).toBe(3);

      manager.unsubscribe();
      rejectInFlight(new Error('db failed after unsubscribe'));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(loadCalls).toBe(3);
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
