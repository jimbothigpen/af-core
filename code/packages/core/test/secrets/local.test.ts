import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { encryptSecret, isEncryptedSecret } from '../../src/config/crypto.js';
import {
  LocalSecretStore,
  SecretStoreError,
  createSecretStore,
} from '../../src/secrets/index.js';

const HEX_KEY = 'c'.repeat(64);
const dir = mkdtempSync(join(tmpdir(), 'af-core-secrets-local-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('LocalSecretStore', () => {
  it('resolves secrets from env and *_FILE with file precedence', async () => {
    const filePath = join(dir, 'api-token.txt');
    writeFileSync(filePath, 'from-secret-file\n', 'utf8');

    const store = new LocalSecretStore({
      env: {
        APP_ENCRYPTION_KEY: HEX_KEY,
        INLINE_KEY: 'inline-value\n',
        FILE_KEY: 'ignored-inline',
        FILE_KEY_FILE: filePath,
      },
    });

    expect(store.backend).toBe('local');
    expect(await store.get('INLINE_KEY')).toBe('inline-value');
    expect(await store.get('FILE_KEY')).toBe('from-secret-file');
    expect(await store.get('MISSING_KEY')).toBeNull();
  });

  it('encrypts values at rest in backing store and decrypts on get and resolveRef', async () => {
    const backing = new Map<string, string>();
    const env: NodeJS.ProcessEnv = { APP_ENCRYPTION_KEY: HEX_KEY };
    const encryptedInitial = encryptSecret('initial-secret', { env });

    const store = new LocalSecretStore({
      env,
      store: backing,
      initial: {
        BOOT_KEY: encryptedInitial,
        PLAIN_BOOT: 'boot-plain',
      },
    });

    await store.set('RUNTIME_SECRET', 'runtime-value-123');
    const rawStored = backing.get('RUNTIME_SECRET');
    expect(isEncryptedSecret(rawStored)).toBe(true);
    expect(rawStored).not.toContain('runtime-value-123');

    expect(await store.get('BOOT_KEY')).toBe('initial-secret');
    expect(await store.get('PLAIN_BOOT')).toBe('boot-plain');
    expect(await store.get('RUNTIME_SECRET')).toBe('runtime-value-123');

    expect(await store.resolveRef(encryptedInitial)).toBe('initial-secret');
    expect(await store.resolveRef('literal-value')).toBe('literal-value');

    expect(await store.list()).toEqual(['BOOT_KEY', 'PLAIN_BOOT', 'RUNTIME_SECRET']);
    expect(await store.list('BOOT_')).toEqual(['BOOT_KEY']);

    await store.delete('RUNTIME_SECRET');
    expect(await store.get('RUNTIME_SECRET')).toBeNull();
    expect(await store.list()).toEqual(['BOOT_KEY', 'PLAIN_BOOT']);
  });

  it('reads encrypted values from env / *_FILE and parses getJson', async () => {
    const env: NodeJS.ProcessEnv = { APP_ENCRYPTION_KEY: HEX_KEY };
    const encryptedJson = encryptSecret(JSON.stringify({ host: 'db.example.test', port: 5432 }), {
      env,
    });
    const filePath = join(dir, 'db-json.enc');
    writeFileSync(filePath, `${encryptedJson}\n`, 'utf8');

    const store = new LocalSecretStore({
      env: {
        ...env,
        DB_CONFIG_FILE: filePath,
      },
    });

    expect(await store.getJson('DB_CONFIG')).toEqual({
      host: 'db.example.test',
      port: 5432,
    });
    expect(await store.getJson('MISSING')).toBeNull();
  });

  it('fails closed on bao: refs and reports health status', async () => {
    const store = new LocalSecretStore({ env: {} });
    await expect(store.resolveRef('bao:secret/app/db#password')).rejects.toMatchObject({
      name: 'SecretStoreError',
      code: 'invalid_config',
    });
    await expect(store.get('bao:secret/app/db')).rejects.toMatchObject({
      code: 'invalid_config',
    });
    await expect(store.set('bao:secret/app/db', 'x')).rejects.toMatchObject({
      code: 'invalid_config',
    });
    await expect(store.delete('bao:secret/app/db')).rejects.toMatchObject({
      code: 'invalid_config',
    });

    const health = await store.healthCheck();
    expect(health.ok).toBe(false);
    expect(health.backend).toBe('local');
    await expect(store.set('KEY', 'value')).rejects.toBeInstanceOf(SecretStoreError);

    const optInStore = new LocalSecretStore({ env: {}, allowInsecureDevKey: true });
    const optInHealth = await optInStore.healthCheck();
    expect(optInHealth.ok).toBe(true);
    expect(optInHealth.backend).toBe('local');
    await expect(optInStore.set('KEY', 'value')).resolves.toBeUndefined();
  });

  it('fails closed in production when APP_ENCRYPTION_KEY is missing (CORE-009 / P9)', async () => {
    const backing = new Map<string, string>();
    const prodStore = createSecretStore({
      env: { NODE_ENV: 'production' },
      local: { store: backing },
    });
    await expect(prodStore.set('k', 'v')).rejects.toBeInstanceOf(SecretStoreError);
    expect(backing.size).toBe(0);

    // allowInsecureDevKey must not bypass production fail-closed behavior.
    const prodWithDevFlag = new LocalSecretStore({
      env: { NODE_ENV: 'production' },
      store: backing,
      allowInsecureDevKey: true,
    });
    await expect(prodWithDevFlag.set('k', 'v')).rejects.toBeInstanceOf(SecretStoreError);
    expect(backing.size).toBe(0);
  });

  it('requires memory backend to be requested by name when OpenBao and SQL are not configured', async () => {
    expect(() => createSecretStore({ env: { LOCAL_ONLY: 'ok' } })).toThrow(SecretStoreError);

    const store = createSecretStore({ backend: 'memory', env: { LOCAL_ONLY: 'ok' } });
    expect(store.backend).toBe('local');
    expect(await store.get('LOCAL_ONLY')).toBe('ok');

    const viaEnv = createSecretStore({ env: { SECRETS_BACKEND: 'memory', LOCAL_ONLY: 'ok' } });
    expect(viaEnv.backend).toBe('local');
    expect(await viaEnv.get('LOCAL_ONLY')).toBe('ok');
  });
});
