import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertProductionDatabase, createDbClient, HaTopologyError } from '../../src/db/index.js';
import { createInfraSettingsRoutes } from '../../src/config/index.js';
import { createActor } from '../../src/auth/index.js';
import { createBlobStorage } from '../../src/storage/index.js';

let dir: string;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'af-local-state-'));
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('af-core.localState')];
});
afterEach(() => {
  warn.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const production = (extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
  ({ NODE_ENV: 'production', DATA_DIR: dir, ...extra });
const warnings = () => warn.mock.calls.flat().join('\n');

const infraWarnings = async (env: NodeJS.ProcessEnv): Promise<unknown> => {
  const routes = createInfraSettingsRoutes({
    authorize: () => createActor({ subject: 'root', roles: ['admin'] }),
    audit: () => undefined,
    env,
    getConfig: () => ({}),
    saveConfig: () => undefined,
    healthCheck: () => ({ database: { ok: true }, redis: { ok: true }, storage: { ok: true } }),
    testTarget: () => ({ ok: true }),
  });
  const body = await (await routes(new Request('https://app.test/api/infra-settings'))).json() as { warnings?: unknown };
  return body.warnings;
};

describe('SQLite in production', () => {
  it.each<Record<string, string>>([{}, { DB_BACKEND: 'sqlite' }])('is used, with one warning that names the volume (%o)', async (extra) => {
    assertProductionDatabase(production(extra));
    const client = await createDbClient({ env: production(extra) });
    expect(client.backend).toBe('sqlite');
    await client.close();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warnings()).toMatch(/SQLite on local disk.*volume.*DATABASE_URL/);
  });

  it('is shown by the infrastructure settings', async () => {
    (await createDbClient({ env: production() })).close();
    expect(await infraWarnings(production())).toEqual([expect.stringContaining('SQLite')]);
  });

  it('does not warn with PostgreSQL or outside production', async () => {
    assertProductionDatabase(production({ DATABASE_URL: 'postgres://u@localhost/d' }));
    (await createDbClient({ env: { NODE_ENV: 'development', DATA_DIR: dir } })).close();
    expect(warn).not.toHaveBeenCalled();
    expect(await infraWarnings(production())).toEqual([]);
  });
});

describe('local blobs in production', () => {
  it('are stored, with a warning that the infrastructure settings show', async () => {
    const storage = createBlobStorage({ env: production() });
    await storage.putObject('a', Buffer.from('x'));
    expect(String(await storage.getObject('a'))).toBe('x');
    expect((await storage.healthCheck()).ok).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warnings()).toMatch(/local disk.*volume.*S3_ENABLED/);
    expect(await infraWarnings(production())).toEqual([expect.stringContaining('S3_ENABLED')]);
  });

  it.each<Record<string, string>>([{ HA_MODE: 'true' }, { REPLICAS: '2' }])('are refused with %o', async (ha) => {
    await expect(createBlobStorage({ env: production(ha) }).putObject('a', Buffer.from('x'))).rejects.toThrow(HaTopologyError);
  });
});

describe('HA needs PostgreSQL and Redis', () => {
  const pg = { DATABASE_URL: 'postgres://u@localhost/d' };
  const redis = { REDIS_URL: 'redis://localhost:6379' };

  it.each<Record<string, string>>([{ HA_MODE: 'true' }, { REPLICAS: '2' }])('%o', async (ha) => {
    for (const settings of [{}, redis, pg]) {
      await expect(createDbClient({ env: production({ ...ha, ...settings }) })).rejects.toThrow(HaTopologyError);
      expect(() => assertProductionDatabase(production({ ...ha, ...settings }))).toThrow(HaTopologyError);
    }
    (await createDbClient({ env: production({ ...ha, ...pg, ...redis }) })).close();
    assertProductionDatabase(production({ ...ha, ...pg, ...redis }));
  });
});
