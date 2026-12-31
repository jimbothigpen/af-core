import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertCoreEnv } from '../../src/config/index.js';
import { assertProductionDatabase, createDbClient } from '../../src/db/index.js';
import { createReadyHandler } from '../../src/ops/index.js';
import { createBlobStorage, LocalStorageProvider } from '../../src/storage/index.js';
import { Readable } from 'node:stream';

const FLAG = 'AF_TEST_ALLOW_LOCAL_STATE';
let dir: string;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'af-local-state-'));
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const production = (extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
  ({ NODE_ENV: 'production', DATA_DIR: dir, ...extra });

describe('SQLite in production', () => {
  it.each<Record<string, string>>([{}, { DB_BACKEND: 'sqlite' }])('is refused and names DATABASE_URL (%o)', async (extra) => {
    await expect(createDbClient({ env: production(extra) })).rejects.toThrow(/DATABASE_URL/);
    expect(() => assertProductionDatabase(production(extra))).toThrow(/DATABASE_URL/);
  });

  it('is refused in memory and when chosen in code', async () => {
    await expect(createDbClient({ env: production(), backend: 'sqlite', sqlitePath: ':memory:' })).rejects.toThrow(/DATABASE_URL/);
  });

  it('passes the start check with PostgreSQL', () => {
    expect(() => assertProductionDatabase(production({ DATABASE_URL: 'postgres://u@localhost/d' }))).not.toThrow();
  });

  it('stays for development and tests', async () => {
    for (const NODE_ENV of ['development', 'test']) {
      const env = { NODE_ENV, DATA_DIR: dir } as NodeJS.ProcessEnv;
      expect(() => assertProductionDatabase(env)).not.toThrow();
      (await createDbClient({ env })).close();
    }
  });

  it('is allowed by the test switch, with a warning', async () => {
    const client = await createDbClient({ env: production({ [FLAG]: 'true' }) });
    expect(client.backend).toBe('sqlite');
    await client.close();
    expect(warn.mock.calls.flat().join(' ')).toContain(FLAG);
  });
});

describe('local blobs in production', () => {
  const uses = (storage: LocalStorageProvider | ReturnType<typeof createBlobStorage>) => [
    () => storage.putObject('a', Buffer.from('x')),
    () => storage.getObject('a'),
    () => storage.deleteObject('a'),
    () => storage.putObjectStream!('a', Readable.from(['x'])),
    () => storage.getObjectStream!('a'),
  ];

  it('starts, and fails at first use naming the S3 settings', async () => {
    const storage = createBlobStorage({ env: production() });
    for (const use of uses(storage)) await expect(use()).rejects.toThrow(/S3_ENABLED/);
    const health = await storage.healthCheck();
    expect(health.ok).toBe(false);
    expect(health.error).toMatch(/S3_ENABLED/);
  });

  it('names the missing setting of an incomplete S3 configuration', async () => {
    const storage = createBlobStorage({ env: production({ S3_ENABLED: 'true', S3_ENDPOINT: 'http://s3.invalid' }), onIncompleteS3: 'local' });
    await expect(storage.putObject('a', Buffer.from('x'))).rejects.toThrow(/S3_BUCKET/);
  });

  it('refuses a provider built directly', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      await expect(new LocalStorageProvider(dir).putObject('a', Buffer.from('x'))).rejects.toThrow(/S3_ENABLED/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each<[string, Record<string, string>]>([['development', { NODE_ENV: 'development' }], ['the test switch', { [FLAG]: 'true' }]])(
    'works with %s', async (_, extra) => {
      const storage = createBlobStorage({ env: production(extra) });
      await storage.putObject('a', Buffer.from('x'));
      expect(String(await storage.getObject('a'))).toBe('x');
    });
});

describe('the test switch is visible', () => {
  const ready = async (env: NodeJS.ProcessEnv) =>
    (await createReadyHandler({ service: 's', checks: [], env })()).json() as Promise<Record<string, unknown>>;

  it('is reported by /api/ready only while set', async () => {
    expect(await ready(production({ [FLAG]: 'true' }))).toMatchObject({ status: 'ready', testLocalStateAllowed: true });
    expect(await ready(production())).not.toHaveProperty('testLocalStateAllowed');
    expect(await ready(production({ [FLAG]: 'false' }))).not.toHaveProperty('testLocalStateAllowed');
  });

  it('is warned about at start, and a wrong value is named', () => {
    assertCoreEnv(production({ [FLAG]: '1' }));
    expect(() => assertCoreEnv(production({ [FLAG]: 'maybe' }))).toThrow(new RegExp(FLAG));
  });
});
