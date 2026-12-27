import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encryptSecret, isEncryptedSecret } from '../../src/config/crypto.js';
import { createDbClient, withTransaction, type SqliteDbClient } from '../../src/db/index.js';
import {
  LocalSecretStore,
  SecretStoreError,
  SqlSecretStore,
  createSecretStore,
  createSqlSecretStore,
  type LocalSecretBackingStore,
  type SecretStore,
} from '../../src/secrets/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

const HEX_KEY = 'd'.repeat(64);
const TEST_ENV: NodeJS.ProcessEnv = { APP_ENCRYPTION_KEY: HEX_KEY };

interface StoreHarness {
  name: string;
  create: (env?: NodeJS.ProcessEnv) => Promise<{ store: SecretStore; cleanup: () => Promise<void> }>;
}

function runSharedSecretStoreSuite(harness: StoreHarness): void {
  describe(`SecretStore shared contract (${harness.name})`, () => {
    let store: SecretStore;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      const created = await harness.create(TEST_ENV);
      store = created.store;
      cleanup = created.cleanup;
    });

    afterEach(async () => {
      await cleanup();
    });

    it('seeds starting values via init(seed), reads, updates, and deletes', async () => {
      await store.init?.({
        'app/db/host': 'db.example.test',
        'app/db/pass': 's3cr3t',
      });

      expect(await store.get('app/db/host')).toBe('db.example.test');
      expect(await store.get('app/db/pass')).toBe('s3cr3t');
      expect(await store.get('app/missing')).toBeNull();

      await store.set('app/db/pass', 'rotated-s3cr3t');
      expect(await store.get('app/db/pass')).toBe('rotated-s3cr3t');

      await store.delete('app/db/pass');
      expect(await store.get('app/db/pass')).toBeNull();

      // Deleting an already-deleted or missing key is idempotent.
      await expect(store.delete('app/db/pass')).resolves.toBeUndefined();
      await expect(store.delete('never/existed')).resolves.toBeUndefined();

      // Re-setting a deleted key restores it.
      await store.set('app/db/pass', 'restored');
      expect(await store.get('app/db/pass')).toBe('restored');
    });

    it('does not overwrite existing secrets when init(seed) runs again', async () => {
      await store.init?.({ 'app/token': 'initial' });
      await store.set('app/token', 'rotated');
      await store.init?.({ 'app/token': 'initial', 'app/extra': 'added' });

      expect(await store.get('app/token')).toBe('rotated');
      expect(await store.get('app/extra')).toBe('added');
    });

    it('list(prefix) returns full keys, sorted, recursive, including wildcard chars', async () => {
      await store.set('z/last', '1');
      await store.set('app/redis/url', 'redis://localhost');
      await store.set('app/db/pass', 'pw');
      await store.set('app/db/host', 'localhost');
      await store.set('app_other/key', 'v');
      await store.set('pct%key/a', 'v1');
      await store.set('pctXkey/b', 'v2');

      expect(await store.list()).toEqual([
        'app/db/host',
        'app/db/pass',
        'app/redis/url',
        'app_other/key',
        'pct%key/a',
        'pctXkey/b',
        'z/last',
      ]);

      expect(await store.list('app/')).toEqual([
        'app/db/host',
        'app/db/pass',
        'app/redis/url',
      ]);

      expect(await store.list('app/db/')).toEqual([
        'app/db/host',
        'app/db/pass',
      ]);

      expect(await store.list('pct%')).toEqual(['pct%key/a']);
      expect(await store.list('missing/')).toEqual([]);

      await store.delete('app/db/pass');
      expect(await store.list('app/')).toEqual([
        'app/db/host',
        'app/redis/url',
      ]);
    });

    it('supports getJson and resolveRef', async () => {
      await store.set('cfg/db', JSON.stringify({ host: 'pg.example.test', port: 5432 }));
      await store.set('cfg/bad', 'not-json');
      await store.set('cfg/arr', '[1, 2, 3]');

      expect(await store.getJson?.('cfg/db')).toEqual({ host: 'pg.example.test', port: 5432 });
      expect(await store.getJson?.('cfg/missing')).toBeNull();
      await expect(store.getJson?.('cfg/bad')).rejects.toMatchObject({ code: 'request_failed' });
      await expect(store.getJson?.('cfg/arr')).rejects.toMatchObject({ code: 'request_failed' });

      const enc = encryptSecret('cipher-value', { env: TEST_ENV });
      expect(await store.resolveRef(enc)).toBe('cipher-value');
      expect(await store.resolveRef('plain-literal')).toBe('plain-literal');
      await expect(store.resolveRef('bao:secret/app/db#password')).rejects.toMatchObject({
        code: 'invalid_config',
      });
    });

    it('rejects empty keys and bao: refs consistently', async () => {
      await expect(store.get('')).rejects.toMatchObject({ code: 'invalid_ref' });
      await expect(store.set('', 'v')).rejects.toMatchObject({ code: 'invalid_ref' });
      await expect(store.delete('')).rejects.toMatchObject({ code: 'invalid_ref' });

      await expect(store.get('bao:secret/k')).rejects.toMatchObject({ code: 'invalid_config' });
      await expect(store.set('bao:secret/k', 'v')).rejects.toMatchObject({ code: 'invalid_config' });
      await expect(store.delete('bao:secret/k')).rejects.toMatchObject({ code: 'invalid_config' });
    });

    it('reports healthCheck ok when encryption key is configured', async () => {
      const health = await store.healthCheck();
      expect(health.ok).toBe(true);
      expect(['local', 'sql']).toContain(health.backend);
    });

    it('writes nothing when seed validation fails before the first write', async () => {
      await expect(
        store.init?.({
          'valid/first': 'secret-1',
          '': 'invalid-empty',
        }),
      ).rejects.toBeInstanceOf(SecretStoreError);

      expect(await store.get('valid/first')).toBeNull();
      expect(await store.list()).toEqual([]);

      await expect(
        store.init?.({
          'valid/first': 'secret-1',
          'bao:secret/invalid': 'nope',
        }),
      ).rejects.toBeInstanceOf(SecretStoreError);

      expect(await store.get('valid/first')).toBeNull();
      expect(await store.list()).toEqual([]);
    });

    it('writes nothing when seed encryption fails without APP_ENCRYPTION_KEY', async () => {
      const noKey = await harness.create({});
      try {
        await expect(
          noKey.store.init?.({
            'valid/first': encryptSecret('already-encrypted', { env: TEST_ENV }),
            'valid/second': 'needs-encryption-key',
          }),
        ).rejects.toBeInstanceOf(SecretStoreError);

        expect(await noKey.store.list()).toEqual([]);
        const health = await noKey.store.healthCheck();
        expect(health.ok).toBe(false);
      } finally {
        await noKey.cleanup();
      }
    });
  });
}

runSharedSecretStoreSuite({
  name: 'memory',
  async create(env = {}) {
    const store = createSecretStore({ backend: 'memory', env });
    return {
      store,
      cleanup: async () => {},
    };
  },
});

const sqliteDirs: string[] = [];
afterAll(() => {
  for (const d of sqliteDirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

runSharedSecretStoreSuite({
  name: 'sqlite',
  async create(env = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'af-core-secrets-sql-'));
    sqliteDirs.push(dir);
    const client = await createDbClient({ backend: 'sqlite', dataDir: dir, assertHa: false });
    const store = createSqlSecretStore(client, { env });
    return {
      store,
      cleanup: async () => {
        await client.close();
      },
    };
  },
});

const pgUrl = getTestDatabaseUrl();
if (pgUrl) {
  let schema: PgTestSchema;
  beforeAll(async () => {
    schema = await createPgTestSchema(pgUrl, 'secrets_sql');
  });
  afterAll(async () => {
    await schema?.drop();
  });

  describe('PostgreSQL secret concurrency', () => {
    beforeEach(async () => {
      await schema.reset();
    });

    it('appends all eight parallel same-key writes with sequential versions', async () => {
      const client = await schema.createClient();
      const store = createSqlSecretStore(client, { env: TEST_ENV });
      await store.init();
      await client.pool.query(`CREATE FUNCTION slow_secret_insert() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_sleep(0.05); RETURN NEW; END $$`);
      await client.pool.query('CREATE TRIGGER slow_secret_insert BEFORE INSERT ON app_secrets FOR EACH ROW EXECUTE FUNCTION slow_secret_insert()');
      const values = Array.from({ length: 8 }, (_, i) => `value-${i}`);
      const outcomes = await Promise.allSettled(values.map(value => store.set('shared/key', value)));
      expect(outcomes.map(outcome => outcome.status)).toEqual(values.map(() => 'fulfilled'));
      const { rows } = await client.pool.query<{ version: number; value: string }>(
        'SELECT version, value FROM app_secrets WHERE key = $1 ORDER BY version', ['shared/key'],
      );
      expect(rows.map(row => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(new Set(rows.map(row => row.value)).size).toBe(8);
    });

    it('seeds once when four replicas initialize concurrently', async () => {
      const clients = await Promise.all(Array.from({ length: 4 }, () => schema.createClient()));
      const stores = clients.map(client => createSqlSecretStore(client, { env: TEST_ENV }));
      await stores[0]!.init();
      await clients[0]!.pool.query(`CREATE FUNCTION slow_seed_insert() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_sleep(0.05); RETURN NEW; END $$`);
      await clients[0]!.pool.query('CREATE TRIGGER slow_seed_insert BEFORE INSERT ON app_secrets FOR EACH ROW EXECUTE FUNCTION slow_seed_insert()');
      const outcomes = await Promise.allSettled(stores.map(store => store.init({ 'seed/key': 'initial' })));
      expect(outcomes.map(outcome => outcome.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
      const { rows } = await clients[0]!.pool.query('SELECT version FROM app_secrets WHERE key = $1', ['seed/key']);
      expect(rows).toEqual([{ version: 1 }]);
      expect(await stores[0]!.get('seed/key')).toBe('initial');
    });
  });

  runSharedSecretStoreSuite({
    name: 'postgres',
    async create(env = {}) {
      await schema.reset();
      const client = await schema.createClient();
      const store = createSqlSecretStore(client, { env });
      return {
        store,
        cleanup: async () => {
          // schema.reset() and schema.drop() close all open clients; avoid double-ending pool.
        },
      };
    },
  });

  runSqlVersioningAndDestroySuite({
    name: 'postgres',
    async create(options = {}) {
      await schema.reset();
      const client = await schema.createClient();
      const store = createSqlSecretStore(client, { env: TEST_ENV, ...options });
      return {
        store,
        async getVersions(key, tenantId = 'default') {
          const { rows } = await client.pool.query<{ version: number }>(
            'SELECT version FROM app_secrets WHERE tenant_id = $1 AND key = $2 ORDER BY version',
            [tenantId, key],
          );
          return rows.map((r) => r.version);
        },
        cleanup: async () => {
          // schema.reset() and schema.drop() close all open clients; avoid double-ending pool.
        },
      };
    },
  });
} else {
  logPgSkip('SecretStore shared contract (postgres)');
}

interface SqlRetentionHarness {
  name: 'sqlite' | 'postgres';
  create: (options?: { keepVersions?: number; tenantId?: string }) => Promise<{
    store: SqlSecretStore;
    getVersions: (key: string, tenantId?: string) => Promise<number[]>;
    cleanup: () => Promise<void>;
  }>;
}

function runSqlVersioningAndDestroySuite(harness: SqlRetentionHarness): void {
  describe(`SqlSecretStore keepVersions and destroy (${harness.name})`, () => {
    it('keeps 10 versions by default after 15 writes and returns the newest', async () => {
      const { store, getVersions, cleanup } = await harness.create();
      try {
        for (let i = 1; i <= 15; i += 1) {
          await store.set('rotating/key', `val-${i}`);
        }
        expect(await store.get('rotating/key')).toBe('val-15');
        expect(await getVersions('rotating/key')).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
      } finally {
        await cleanup();
      }
    });

    it('keeps all 15 versions when keepVersions is 0', async () => {
      const { store, getVersions, cleanup } = await harness.create({ keepVersions: 0 });
      try {
        for (let i = 1; i <= 15; i += 1) {
          await store.set('unbounded/key', `val-${i}`);
        }
        expect(await store.get('unbounded/key')).toBe('val-15');
        expect(await getVersions('unbounded/key')).toEqual([
          1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
        ]);
      } finally {
        await cleanup();
      }
    });

    it('destroy(name) removes all versions of a secret without affecting other tenants or keys', async () => {
      const { store, getVersions, cleanup } = await harness.create({ tenantId: 'tenant-a' });
      try {
        await store.set('target', 'v1');
        await store.set('target', 'v2');
        await store.set('other', 'keep-me');
        expect(await getVersions('target', 'tenant-a')).toEqual([1, 2]);

        await (store as SqlSecretStore & { destroy(name: string): Promise<void> }).destroy('target');

        expect(await store.get('target')).toBeNull();
        expect(await getVersions('target', 'tenant-a')).toEqual([]);
        expect(await store.get('other')).toBe('keep-me');
        expect(await getVersions('other', 'tenant-a')).toEqual([1]);
      } finally {
        await cleanup();
      }
    });
  });
}

runSqlVersioningAndDestroySuite({
  name: 'sqlite',
  async create(options = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'af-core-secrets-sql-ret-'));
    sqliteDirs.push(dir);
    const client = (await createDbClient({
      backend: 'sqlite',
      dataDir: dir,
      assertHa: false,
    })) as SqliteDbClient;
    const store = createSqlSecretStore(client, { env: TEST_ENV, ...options });
    return {
      store,
      async getVersions(key, tenantId = 'default') {
        return client.sqlite
          .prepare<[string, string], { version: number }>(
            'SELECT version FROM app_secrets WHERE tenant_id = ? AND key = ? ORDER BY version',
          )
          .all(tenantId, key)
          .map((r) => r.version);
      },
      cleanup: async () => {
        await client.close();
      },
    };
  },
});

describe('SqlSecretStore persistence, versions, soft delete, and async seed atomicity', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'af-core-secrets-sql-spec-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('survives a restart on SQLite and encrypts values at rest', async () => {
    const firstClient = (await createDbClient({
      backend: 'sqlite',
      dataDir: dir,
      assertHa: false,
    })) as SqliteDbClient;

    const firstStore = createSecretStore({
      client: firstClient,
      env: TEST_ENV,
    });
    expect(firstStore).toBeInstanceOf(SqlSecretStore);
    expect(firstStore.backend).toBe('sql');

    await firstStore.init?.({ 'boot/key': 'boot-secret' });
    await firstStore.set('api/token', 'my-plain-token');

    const rawRows = firstClient.sqlite
      .prepare<[], { key: string; version: number; value: string; deleted_at: number | null }>(
        'SELECT key, version, value, deleted_at FROM app_secrets ORDER BY key, version',
      )
      .all();
    expect(rawRows).toHaveLength(2);
    for (const row of rawRows) {
      expect(isEncryptedSecret(row.value)).toBe(true);
      expect(row.value).not.toContain('my-plain-token');
      expect(row.value).not.toContain('boot-secret');
      expect(row.deleted_at).toBeNull();
    }
    firstClient.close();

    // Re-open DB (simulating process restart)
    const secondClient = (await createDbClient({
      backend: 'sqlite',
      dataDir: dir,
      assertHa: false,
    })) as SqliteDbClient;
    try {
      const secondStore = createSqlSecretStore(secondClient, { env: TEST_ENV });
      expect(await secondStore.get('boot/key')).toBe('boot-secret');
      expect(await secondStore.get('api/token')).toBe('my-plain-token');
      expect(await secondStore.list()).toEqual(['api/token', 'boot/key']);
    } finally {
      secondClient.close();
    }
  });

  it('tracks versions and performs soft delete', async () => {
    const client = (await createDbClient({
      backend: 'sqlite',
      dataDir: dir,
      assertHa: false,
    })) as SqliteDbClient;
    try {
      const store = createSqlSecretStore(client, { env: TEST_ENV });
      await store.set('k', 'v1');
      await store.set('k', 'v2');
      await store.set('k', 'v3');

      expect(await store.get('k')).toBe('v3');
      await store.delete('k');
      expect(await store.get('k')).toBeNull();
      expect(await store.list()).toEqual([]);

      const rowsAfterDelete = client.sqlite
        .prepare<[string], { version: number; deleted_at: number | null }>(
          'SELECT version, deleted_at FROM app_secrets WHERE key = ? ORDER BY version',
        )
        .all('k');
      expect(rowsAfterDelete.map((r) => r.version)).toEqual([1, 2, 3]);
      expect(rowsAfterDelete.every((r) => r.deleted_at !== null)).toBe(true);

      await store.set('k', 'v4');
      expect(await store.get('k')).toBe('v4');
      const rowsAfterRestore = client.sqlite
        .prepare<[string], { version: number; deleted_at: number | null }>(
          'SELECT version, deleted_at FROM app_secrets WHERE key = ? ORDER BY version',
        )
        .all('k');
      expect(rowsAfterRestore.map((r) => r.version)).toEqual([1, 2, 3, 4]);
      expect(rowsAfterRestore[3]?.deleted_at).toBeNull();
    } finally {
      client.close();
    }
  });

  it('isolates secrets per tenantId', async () => {
    const client = await createDbClient({
      backend: 'sqlite',
      dataDir: dir,
      assertHa: false,
    });
    try {
      const tenantA = createSqlSecretStore(client, { env: TEST_ENV, tenantId: 'tenant-a' });
      const tenantB = createSqlSecretStore(client, { env: TEST_ENV, tenantId: 'tenant-b' });

      await tenantA.set('shared/key', 'alpha');
      await tenantB.set('shared/key', 'beta');

      expect(await tenantA.get('shared/key')).toBe('alpha');
      expect(await tenantB.get('shared/key')).toBe('beta');

      await tenantA.delete('shared/key');
      expect(await tenantA.get('shared/key')).toBeNull();
      expect(await tenantB.get('shared/key')).toBe('beta');
    } finally {
      await client.close();
    }
  });

  it('rolls back all writes when async seed fails mid-batch (SQLite and async LocalSecretStore)', async () => {
    // 1. Async LocalSecretBackingStore failing on the 2nd write
    const map = new Map<string, string>();
    let setCalls = 0;
    const failingBacking: LocalSecretBackingStore = {
      async get(key) {
        return map.get(key);
      },
      async set(key, value) {
        setCalls += 1;
        if (setCalls === 2) {
          throw new Error('simulated async disk failure');
        }
        map.set(key, value);
      },
      async delete(key) {
        return map.delete(key);
      },
      async keys() {
        return map.keys();
      },
    };

    const localStore = new LocalSecretStore({ env: TEST_ENV, store: failingBacking });
    await expect(localStore.init({ k1: 'v1', k2: 'v2' })).rejects.toThrow('simulated async disk failure');
    expect(map.size).toBe(0);

    // 2. SQL store transaction rollback on failure mid-seed
    const client = (await createDbClient({
      backend: 'sqlite',
      dataDir: dir,
      assertHa: false,
    })) as SqliteDbClient;
    try {
      const store = createSqlSecretStore(client, { env: TEST_ENV });
      await store.init(); // ensure schema exists first

      // Add a trigger that fails on inserting 'fail/key' to simulate mid-transaction DB failure.
      client.sqlite.exec(`
        CREATE TRIGGER fail_on_second_seed
        BEFORE INSERT ON app_secrets
        WHEN NEW.key = 'fail/key'
        BEGIN
          SELECT RAISE(ABORT, 'simulated db constraint failure');
        END;
      `);

      await expect(store.init({ 'ok/first': 'v1', 'fail/key': 'v2' })).rejects.toThrow(
        'simulated db constraint failure',
      );
      expect(await store.list()).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it('keeps a concurrent delete after another request rolls back', async () => {
    const client = (await createDbClient({
      backend: 'sqlite',
      dataDir: dir,
      assertHa: false,
    })) as SqliteDbClient;
    try {
      const store = createSqlSecretStore(client, { env: TEST_ENV });
      await store.set('to-delete', 'secret-val');
      let started!: () => void;
      let release!: () => void;
      const ready = new Promise<void>((resolve) => { started = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const transaction = withTransaction(client, async (tx) => {
        tx.sqlite
          .prepare("INSERT INTO app_secrets (tenant_id, key, version, value, created_at, deleted_at) VALUES ('default', 'rolled-back', 1, 'x', ?, NULL)")
          .run(Date.now());
        started();
        await gate;
        throw new Error('abort');
      });
      const failed = expect(transaction).rejects.toThrow('abort');
      await ready;
      let deleted = false;
      const del = store.delete('to-delete').then(() => {
        deleted = true;
      });
      void del.catch(() => {});
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(deleted).toBe(false);
      } finally {
        release();
        await failed;
      }
      await del;
      expect(await store.get('to-delete')).toBeNull();
    } finally {
      await client.close();
    }
  });
});
