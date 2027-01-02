import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createActor } from '../../src/auth/index.js';
import * as configExports from '../../src/config/index.js';
import {
  createDbConfigStore,
  createDbInfraStore,
  createInfraSettingsRoutes,
  encryptSecret,
  type DbInfraStoreOptions,
  type InfraConfig,
} from '../../src/config/index.js';
import { coreMigrations, createDbClient, runAdvisoryMigrations, type DbClient } from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

const KEY = 'a1'.repeat(32);
const OTHER_KEY = 'b2'.repeat(32);

const fromEnv = (): InfraConfig => ({
  dbBackend: 'postgres',
  postgres: { url: 'postgres://app:pw-db@db.example.test/app' },
  redis: { backend: 'standalone', url: 'redis://cache.example.test:6379', password: 'pw-redis', db: 0 },
  s3: { enabled: true, endpoint: 'https://s3.example.test', bucket: 'files', accessKey: 'ak-s3', secretKey: 'sk-s3' },
});

const noServerEnv = (): InfraConfig => ({
  ...fromEnv(),
  redis: { ...fromEnv().redis, url: '' },
  s3: { ...fromEnv().s3, endpoint: '' },
});

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(`createDbInfraStore (${backend})`, () => {
    let client: DbClient;
    let schema: PgTestSchema | undefined;
    let dir: string;
    let file: string;

    beforeEach(async () => {
      if (backend === 'postgres') {
        schema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_infra');
        client = await schema.createClient({ env: {} });
      } else {
        client = await createDbClient({ backend, sqlitePath: ':memory:', env: {} });
      }
      await runAdvisoryMigrations(client, { migrations: coreMigrations });
      dir = mkdtempSync(join(tmpdir(), 'af-infra-store-'));
      file = join(dir, 'bootstrap.json');
    });

    afterEach(async () => {
      if (schema) await schema.drop();
      else await client.close();
      schema = undefined;
      rmSync(dir, { recursive: true, force: true });
    });

    const create = (options: Partial<DbInfraStoreOptions> = {}) =>
      createDbInfraStore({
        database: () => client,
        environment: fromEnv,
        env: { APP_ENCRYPTION_KEY: KEY, AF_BOOTSTRAP_PATH: file },
        ...options,
      });
    const rows = () => createDbConfigStore(client).loadAll();

    it('keeps saved sections encrypted in the database, over the environment', async () => {
      await create().save({ redis: { ...fromEnv().redis, db: 3, password: 'new-redis-password' } });
      const stored = await rows();
      expect(stored.map((row) => [row.key, row.isSecret])).toEqual([['infra_settings.redis', true]]);
      expect(JSON.stringify(stored)).not.toMatch(/new-redis-password|cache\.example|pw-redis/);
      expect(stored[0]!.value.startsWith('enc:v1:')).toBe(true);
      // A new instance, as after a restart, with no file anywhere.
      const saved = await create().saved();
      expect(saved.redis).toEqual({ ...fromEnv().redis, db: 3, password: 'new-redis-password' });
      expect(saved.s3).toEqual(fromEnv().s3);
      expect(readdirSync(dir)).toEqual([]);
    });

    it('lets fields that were not changed keep following the environment', async () => {
      await create().save({ s3: { ...fromEnv().s3, bucket: 'other' } });
      const rotated = create({ environment: () => ({ ...fromEnv(), s3: { ...fromEnv().s3, secretKey: 'rotated' } }) });
      expect((await rotated.saved()).s3).toMatchObject({ bucket: 'other', secretKey: 'rotated' });
    });

    it('keeps a saved address together with its secrets', async () => {
      await create().save({ redis: { ...fromEnv().redis, url: 'redis://elsewhere:6379' } });
      const rotated = create({ environment: () => ({ ...fromEnv(), redis: { ...fromEnv().redis, password: 'rotated' } }) });
      expect((await rotated.saved()).redis).toMatchObject({ url: 'redis://elsewhere:6379', password: 'pw-redis' });
    });

    it('never stores database settings', async () => {
      await create().save({ postgres: { url: 'postgres://elsewhere' }, dbBackend: 'sqlite' });
      expect(await rows()).toEqual([]);
    });

    it('refuses to save without APP_ENCRYPTION_KEY and stores nothing', async () => {
      const store = create({ env: { AF_BOOTSTRAP_PATH: file } });
      await expect(store.save({ redis: { ...fromEnv().redis, db: 1 } })).rejects.toThrow('APP_ENCRYPTION_KEY');
      expect(await rows()).toEqual([]);
    });

    it('does not overwrite a saved value that cannot be read', async () => {
      await create().save({ redis: { ...fromEnv().redis, db: 5 } });
      const before = await rows();
      const wrong = create({ env: { APP_ENCRYPTION_KEY: OTHER_KEY, AF_BOOTSTRAP_PATH: file } });
      await expect(wrong.saved()).rejects.toThrow();
      await expect(wrong.save({ redis: { ...fromEnv().redis, db: 9 } })).rejects.toThrow();
      expect(await rows()).toEqual(before);

      const routes = createInfraSettingsRoutes({
        authorize: () => createActor({ subject: 'root', roles: ['admin'] }),
        audit: () => {},
        env: {},
        csrf: false,
        store: wrong,
      });
      const url = 'https://app.test/api/infra-settings';
      expect((await routes(new Request(url))).status).toBe(503);
      const patch = await routes(new Request(url, { method: 'PATCH', body: JSON.stringify({ redis: { db: 9 } }) }));
      expect(patch.status).toBe(503);
      expect(await rows()).toEqual(before);
    });

    it('does not write when the database cannot be read', async () => {
      const store = create({ database: () => Promise.reject(new Error('down')) });
      await expect(store.saved()).rejects.toThrow('down');
      await expect(store.save({ redis: fromEnv().redis! })).rejects.toThrow('down');
      expect(await rows()).toEqual([]);
    });

    it('imports an existing bootstrap.json once and never writes it', async () => {
      const content = JSON.stringify({
        redis: { url: 'redis://from-file:6379', password: encryptSecret('file-password', { env: { APP_ENCRYPTION_KEY: KEY } }), unknown: 'x' },
        s3: { bucket: 'from-file', accessKey: '' },
        postgres: { url: 'postgres://from-file' },
        other: { a: 1 },
      });
      writeFileSync(file, content, { mode: 0o400 });
      const mtime = statSync(file).mtimeMs;

      const saved = await create({ environment: noServerEnv }).saved();
      expect(saved.redis).toEqual({ ...noServerEnv().redis, url: 'redis://from-file:6379', password: 'file-password' });
      expect(saved.s3).toEqual({ ...noServerEnv().s3, bucket: 'from-file' });
      expect(saved.postgres).toEqual(noServerEnv().postgres);
      expect((await rows()).map((row) => row.key).sort()).toEqual(['infra_settings.redis', 'infra_settings.s3']);
      expect(readFileSync(file, 'utf8')).toBe(content);
      expect(statSync(file).mtimeMs).toBe(mtime);
      expect(readdirSync(dir)).toEqual(['bootstrap.json']);

      // The database holds the values now: the file may go.
      rmSync(file, { force: true });
      expect((await create({ environment: noServerEnv }).saved()).redis).toMatchObject({ url: 'redis://from-file:6379' });
    });

    it('leaves a saved value alone when bootstrap.json says otherwise', async () => {
      await create().save({ redis: { ...fromEnv().redis, db: 4 } });
      writeFileSync(file, JSON.stringify({ redis: { db: 8 } }));
      expect((await create().saved()).redis).toMatchObject({ db: 4 });
    });

    it('takes a section from the shape a service gives', async () => {
      writeFileSync(file, JSON.stringify({ storage: { bucket: 'mapped' } }));
      const store = create({
        environment: noServerEnv,
        readBootstrap: (stored) => ({ s3: stored.storage as Record<string, unknown> }),
      });
      expect((await store.saved()).s3).toMatchObject({ bucket: 'mapped' });
    });

    it('reports no health for the memory backend of Redis', async () => {
      const routes = createInfraSettingsRoutes({
        authorize: () => createActor({ subject: 'root', roles: ['admin'] }),
        audit: () => {},
        env: {},
        store: create({ environment: () => ({ redis: { backend: 'memory', url: '' } }) }),
      });
      const response = await routes(new Request('https://app.test/api/infra-settings'));
      expect(await response.json()).toMatchObject({ status: { redis: { message: 'Not configured' } } });
    });

    it('reports an unreadable bootstrap.json, saves nothing and tries again', async () => {
      writeFileSync(file, '{ not json');
      const onImportError = vi.fn();
      const store = create({ environment: noServerEnv, onImportError });
      expect(await store.saved()).toEqual(noServerEnv());
      expect(onImportError).toHaveBeenCalledOnce();
      expect(await rows()).toEqual([]);
      writeFileSync(file, JSON.stringify({ redis: { db: 2 } }));
      expect((await store.saved()).redis).toMatchObject({ db: 2 });
    });

    it('refuses to save when bootstrap.json has bad JSON and logs cause without secrets', async () => {
      const badJson = '{"redis":{"password":"super-secret-value"}';
      writeFileSync(file, badJson);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(create().save({ redis: { ...fromEnv().redis, db: 9 } })).rejects.toThrow(/bootstrap\.json/i);
        expect(warn).toHaveBeenCalledOnce();
        const message = warn.mock.calls[0]!.join(' ');
        expect(message).toMatch(/invalid JSON/i);
        expect(message).not.toContain('super-secret-value');
      } finally {
        warn.mockRestore();
      }
      expect(await rows()).toEqual([]);
      expect(readFileSync(file, 'utf8')).toBe(badJson);

      writeFileSync(file, JSON.stringify({ redis: { db: 2 } }));
      expect((await create({ environment: noServerEnv }).saved()).redis).toMatchObject({ db: 2 });
    });

    it('refuses to save when bootstrap.json cannot be decrypted with the current key', async () => {
      const content = JSON.stringify({
        redis: {
          url: 'redis://from-file:6379',
          password: encryptSecret('file-password', { env: { APP_ENCRYPTION_KEY: OTHER_KEY } }),
        },
      });
      writeFileSync(file, content);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(create().save({ redis: { ...fromEnv().redis, db: 9 } })).rejects.toThrow(/bootstrap\.json/i);
        expect(warn).toHaveBeenCalledOnce();
        expect(warn.mock.calls[0]!.join(' ')).not.toContain('file-password');
      } finally {
        warn.mockRestore();
      }
      expect(await rows()).toEqual([]);
      expect(readFileSync(file, 'utf8')).toBe(content);
    });

    it('refuses to save over an unreadable bootstrap.json while another read runs', async () => {
      writeFileSync(file, '{ not json');
      let calls = 0;
      let release!: () => void;
      let reached!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const started = new Promise<void>((resolve) => (reached = resolve));
      let concurrent: Promise<unknown> | undefined;
      // Call 2 is save() after its own read: start a second read there and hold it inside its import.
      const store: ReturnType<typeof create> = create({
        onImportError: () => {},
        environment: async () => {
          const call = ++calls;
          if (call === 2) {
            concurrent = Promise.resolve(store.saved());
            await started;
          }
          if (call === 3) {
            reached();
            await held;
          }
          return fromEnv();
        },
      });
      try {
        await expect(store.save({ redis: { ...fromEnv().redis, db: 9 } })).rejects.toThrow(/bootstrap\.json/);
        expect(await rows()).toEqual([]);
      } finally {
        release();
        await concurrent;
      }
    });

    const patchRedis = (store: ReturnType<typeof create>) =>
      createInfraSettingsRoutes({
        authorize: () => createActor({ subject: 'root', roles: ['admin'] }),
        audit: () => {},
        env: {},
        csrf: false,
        store,
      })(new Request('https://app.test/api/infra-settings', { method: 'PATCH', body: JSON.stringify({ redis: { db: 9 } }) }));

    it('answers a save over an unreadable bootstrap.json with a 400 that names the cause', async () => {
      writeFileSync(file, '{"redis":{"password":"super-secret-value"}');
      const response = await patchRedis(create({ onImportError: () => {} }));
      expect(response.status).toBe(400);
      const body = await response.text();
      expect(body).toContain('bootstrap.json');
      expect(body).toContain('invalid JSON');
      expect(body).not.toContain('super-secret-value');
      expect(body).not.toContain(dir);
      expect(await rows()).toEqual([]);
    });

    it('answers a save with values to import and no APP_ENCRYPTION_KEY with a 400 that names the key', async () => {
      writeFileSync(file, JSON.stringify({ redis: { password: 'super-secret-value' } }));
      const response = await patchRedis(create({ env: { AF_BOOTSTRAP_PATH: file }, onImportError: () => {} }));
      expect(response.status).toBe(400);
      const body = await response.text();
      expect(body).toContain('APP_ENCRYPTION_KEY');
      expect(body).not.toContain('super-secret-value');
      expect(body).not.toContain(dir);
      expect(await rows()).toEqual([]);
    });

    it('saves normally when bootstrap.json is missing', async () => {
      expect(readdirSync(dir)).toEqual([]);
      await create().save({ redis: { ...fromEnv().redis, db: 3 } });
      expect((await create().saved()).redis).toMatchObject({ db: 3 });
      expect(readdirSync(dir)).toEqual([]);
    });

    it('allows saving a section already in the database even when bootstrap.json is unreadable, while refusing unsaved sections', async () => {
      await create().save({ redis: { ...fromEnv().redis, db: 4 } });
      writeFileSync(file, '{ not json');
      await create().save({ redis: { ...fromEnv().redis, db: 5 } });
      expect((await create().saved()).redis).toMatchObject({ db: 5 });

      await expect(create().save({ s3: { ...fromEnv().s3, bucket: 'new' } })).rejects.toThrow(/bootstrap\.json/i);
      expect((await rows()).map((row) => row.key)).toEqual(['infra_settings.redis']);
      expect(readFileSync(file, 'utf8')).toBe('{ not json');
    });

    it('lets an environment-named Redis win over an imported bootstrap.json when a key is present', async () => {
      writeFileSync(
        file,
        JSON.stringify({ redis: { url: 'redis://from-file:6379', password: 'file-password', db: 4 } }),
      );
      const saved = await create().saved();
      expect(saved.redis).toEqual(fromEnv().redis);
      expect((await rows()).map((row) => row.key)).toEqual(['infra_settings.redis']);
    });

    it('still lets an admin save() win over the environment', async () => {
      writeFileSync(file, JSON.stringify({ redis: { url: 'redis://from-file:6379', db: 4 } }));
      const store = create();
      await store.save({ redis: { ...fromEnv().redis, url: 'redis://admin-saved:6379', db: 7 } });
      expect((await create().saved()).redis).toMatchObject({ url: 'redis://admin-saved:6379', db: 7 });
    });

    it('applies bootstrap.json in memory without writing rows when no key is configured', async () => {
      const content = JSON.stringify({
        redis: { url: 'redis://from-file:6379', password: 'file-password', db: 2 },
        s3: { endpoint: 'https://s3-file.example.test', bucket: 'from-file' },
      });
      writeFileSync(file, content);
      const saved = await create({ environment: noServerEnv, env: { AF_BOOTSTRAP_PATH: file } }).saved();
      expect(saved.redis).toMatchObject({ url: 'redis://from-file:6379', password: 'file-password', db: 2 });
      expect(saved.s3).toMatchObject({ endpoint: 'https://s3-file.example.test', bucket: 'from-file' });
      expect(await rows()).toEqual([]);
      expect(readFileSync(file, 'utf8')).toBe(content);
    });

    it('lets an environment-named server win over bootstrap.json when no key is configured', async () => {
      writeFileSync(
        file,
        JSON.stringify({
          redis: { url: 'redis://from-file:6379', password: 'file-password', db: 2 },
          s3: { endpoint: 'https://s3-file.example.test', bucket: 'from-file' },
        }),
      );
      const saved = await create({ env: { AF_BOOTSTRAP_PATH: file } }).saved();
      expect(saved.redis).toEqual(fromEnv().redis);
      expect(saved.s3).toEqual(fromEnv().s3);
      expect(await rows()).toEqual([]);
    });

    it('keeps letting an unmarked stored row win over the environment', async () => {
      await createDbConfigStore(client).upsert({
        key: 'infra_settings.redis',
        value: encryptSecret(JSON.stringify({ url: 'redis://legacy-imported:6379', db: 6 }), {
          env: { APP_ENCRYPTION_KEY: KEY },
        }),
        isSecret: true,
        updatedAt: new Date(),
      });
      expect((await create().saved()).redis).toMatchObject({ url: 'redis://legacy-imported:6379', db: 6 });
    });
  });
}

describe('bootstrap config', () => {
  it('has no write path', () => {
    expect(configExports).not.toHaveProperty('saveBootstrapConfig');
  });
});
