import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertCoreEnv, localStateWarning, warnLocalStateInProduction } from '../../src/config/index.js';
import { resetLocalStateWarnings } from '../../src/config/localState.js';
import { assertProductionDatabase, createDbClient, resolveBackend } from '../../src/db/index.js';
import { createReadyHandler } from '../../src/ops/index.js';
import { createBlobStorage, LocalStorageProvider } from '../../src/storage/index.js';
import { Readable } from 'node:stream';

const FLAG = 'AF_TEST_ALLOW_LOCAL_STATE';
let dir: string;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'af-local-state-'));
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  resetLocalStateWarnings();
});
afterEach(() => {
  warn.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const production = (extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
  ({ NODE_ENV: 'production', DATA_DIR: dir, ...extra });

const warnings = (): string => warn.mock.calls.flat().join(' ');

describe('SQLite in production', () => {
  it.each<Record<string, string>>([{}, { DB_BACKEND: 'sqlite' }])('is allowed and warns about the container (%o)', async (extra) => {
    const client = await createDbClient({ env: production(extra) });
    expect(client.backend).toBe('sqlite');
    await client.close();
    expect(warnings()).toMatch(/SQLite/);
    expect(warnings()).toMatch(/volume/);
  });

  it('is not refused by the deprecated start check, which only warns', () => {
    expect(() => assertProductionDatabase(production())).not.toThrow();
    expect(warnings()).toMatch(/SQLite/);
  });

  it('is allowed in memory and when chosen in code', async () => {
    const client = await createDbClient({ env: production(), backend: 'sqlite', sqlitePath: ':memory:' });
    expect(client.backend).toBe('sqlite');
    await client.close();
  });

  it('warns once per process, not once per client', async () => {
    for (let i = 0; i < 3; i += 1) (await createDbClient({ env: production() })).close();
    expect(warn.mock.calls.filter((call: unknown[]) => String(call[0]).includes('SQLite'))).toHaveLength(1);
  });

  it('does not warn with PostgreSQL', async () => {
    expect(resolveBackend(production({ DATABASE_URL: 'postgres://localhost/d' }))).toBe('postgres');
    const client = await createDbClient({ env: production({ DATABASE_URL: 'postgres://localhost/d' }) });
    await client.close();
    expect(warnings()).toBe('');
  });

  it('does not warn in development and tests', () => {
    for (const NODE_ENV of ['development', 'test']) {
      expect(localStateWarning({ NODE_ENV, DATA_DIR: dir }, { state: 'SQLite', instead: 'x' })).toBeUndefined();
      warnLocalStateInProduction({ NODE_ENV, DATA_DIR: dir }, { state: 'SQLite', instead: 'x' });
    }
    expect(warnings()).toBe('');
  });

  it('names the data directory to mount', () => {
    const warning = localStateWarning(production(), { state: 'SQLite', instead: 'set DATABASE_URL to a PostgreSQL database' });
    expect(warning).toContain('SQLite');
    expect(warning).toContain('DATABASE_URL');
    expect(warning).toContain(join(dir, 'data'));
  });

  it('the old test switch changes nothing', async () => {
    (await createDbClient({ env: production({ [FLAG]: 'true' }) })).close();
    (await createDbClient({ env: production() })).close();
    expect(warnings()).toMatch(/SQLite/);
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

  it('works and warns at first use naming the S3 settings', async () => {
    const storage = createBlobStorage({ env: production() });
    for (const use of uses(storage)) await use();
    const health = await storage.healthCheck();
    expect(health).toMatchObject({ backend: 'local', ok: true });
    expect(warnings()).toMatch(/S3_ENABLED/);
    expect(warnings()).toMatch(/volume/);
  });

  it('names the missing setting of an incomplete S3 configuration', async () => {
    const storage = createBlobStorage({ env: production({ S3_ENABLED: 'true', S3_ENDPOINT: 'http://s3.invalid' }), onIncompleteS3: 'local' });
    await storage.putObject('a', Buffer.from('x'));
    expect(warnings()).toContain('S3_BUCKET');
  });

  it('works with a provider built directly', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      const provider = new LocalStorageProvider(dir, { env: production() });
      await provider.putObject('a', Buffer.from('x'));
      expect(String(await provider.getObject('a'))).toBe('x');
      expect(warnings()).toMatch(/S3_ENABLED/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('works in development without a warning', async () => {
    const storage = createBlobStorage({ env: { NODE_ENV: 'development', DATA_DIR: dir } });
    await storage.putObject('a', Buffer.from('x'));
    expect(String(await storage.getObject('a'))).toBe('x');
    expect(warnings()).toBe('');
  });
});

describe('the settings page sees the warning', () => {
  it('is returned for SQLite in production only', () => {
    const instead = 'set DATABASE_URL to a PostgreSQL database';
    expect(localStateWarning(production(), { state: 'SQLite', instead })).toContain('SQLite');
    expect(localStateWarning({ NODE_ENV: 'development', DATA_DIR: dir }, { state: 'SQLite', instead })).toBeUndefined();
  });
});

describe('/api/ready', () => {
  const ready = async (env: NodeJS.ProcessEnv) =>
    (await createReadyHandler({ service: 's', checks: [], env })()).json() as Promise<Record<string, unknown>>;

  it('reports no test switch', async () => {
    for (const env of [production({ [FLAG]: 'true' }), production(), production({ [FLAG]: 'false' })]) {
      expect(await ready(env)).not.toHaveProperty('testLocalStateAllowed');
    }
  });

  it('still validates the ignored switch', () => {
    assertCoreEnv(production({ [FLAG]: '1' }));
    expect(() => assertCoreEnv(production({ [FLAG]: 'maybe' }))).toThrow(new RegExp(FLAG));
    expect(warnings()).toBe('');
  });
});
