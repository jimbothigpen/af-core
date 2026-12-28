import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let bundleDir = '';
let db: typeof import('../../src/db/index.js');
let config: typeof import('../../src/config/index.js');

describe('SQLite write lock across built entry points', () => {
  beforeAll(async () => {
    bundleDir = mkdtempSync(join(fileURLToPath(new URL('../../', import.meta.url)), '.built-lock-'));
    for (const entry of ['db', 'config']) {
      const outfile = join(bundleDir, `${entry}.mjs`);
      buildSync({
        entryPoints: [fileURLToPath(new URL(`../../src/${entry}/index.ts`, import.meta.url))],
        outfile,
        bundle: true,
        splitting: false,
        platform: 'node',
        format: 'esm',
        packages: 'external',
      });
    }
    db = await import(pathToFileURL(join(bundleDir, 'db.mjs')).href);
    config = await import(pathToFileURL(join(bundleDir, 'config.mjs')).href);
  });

  afterAll(() => {
    if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
  });

  it('keeps a config write made while a separate db transaction waits and rolls back', async () => {
    const client = await db.createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', assertHa: false });
    if (client.backend !== 'sqlite') throw new Error('Expected sqlite client');
    client.sqlite.exec(`CREATE TABLE app_config (
      tenant_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT 0,
      is_secret INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      PRIMARY KEY (tenant_id, key)
    )`);
    const store = config.createDbConfigStore(client);
    let started!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const transaction = db.withTransaction(client, async () => {
      started();
      await gate;
      throw new Error('abort');
    });
    const failed = expect(transaction).rejects.toThrow('abort');
    try {
      await ready;
      const write = store.upsert({ key: 'independent', value: 'keep' });
      await new Promise<void>((resolve) => setImmediate(resolve));
      release();
      await failed;
      await write;
      expect(await store.loadAll()).toEqual([
        expect.objectContaining({ key: 'independent', value: 'keep' }),
      ]);
    } finally {
      release();
      await failed;
      client.close();
    }
  });
});
