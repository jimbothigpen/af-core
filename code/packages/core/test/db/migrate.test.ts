import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { createDbClient, type SqliteDbClient } from '../../src/db/client.js';
import { runAdvisoryMigrations, type Migration, type MigrationResult } from '../../src/db/migrate.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const coreRoot = resolve(testDir, '../..');

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitForFileSync(filePath: string, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(filePath)) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${filePath}`);
    }
    sleepSync(10);
  }
}

describe('runAdvisoryMigrations (SQLite concurrency)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles concurrent processes racing on normal and sqliteForeignKeysOff migrations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-core-migrate-race-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'race.sqlite');
    const aLockedPath = join(dir, 'a.locked');
    const bReadyPath = join(dir, 'b.ready');
    const bStartingPath = join(dir, 'b.starting');
    const workerPath = join(dir, 'worker.ts');

    const clientA = (await createDbClient({
      backend: 'sqlite',
      sqlitePath: dbPath,
      assertHa: false,
    })) as SqliteDbClient;

    try {
      const workerScript = `
import { existsSync, writeFileSync } from 'node:fs';
import { createDbClient, type SqliteDbClient } from ${JSON.stringify(resolve(coreRoot, 'src/db/client.js'))};
import { runAdvisoryMigrations, type Migration } from ${JSON.stringify(resolve(coreRoot, 'src/db/migrate.js'))};

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function main() {
  const clientB = (await createDbClient({
    backend: 'sqlite',
    sqlitePath: ${JSON.stringify(dbPath)},
    assertHa: false,
  })) as SqliteDbClient;

  writeFileSync(${JSON.stringify(bReadyPath)}, '1');

  const deadline = Date.now() + 10_000;
  while (!existsSync(${JSON.stringify(aLockedPath)})) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for Process A lock signal');
    }
    sleepSync(10);
  }

  try {
    const migrations: Migration[] = [
      {
        id: '0001_create_t',
        pg: [],
        sqlite: ['CREATE TABLE t (a INTEGER)'],
        run(tx) {
          if (tx.backend !== 'sqlite') throw new Error('Expected sqlite');
          tx.sqlite.prepare('INSERT INTO t (a) VALUES (1)').run();
        },
      },
      {
        id: '0002_fk_off',
        pg: [],
        sqlite: ['CREATE TABLE fk_t (id TEXT PRIMARY KEY)'],
        sqliteForeignKeysOff: true,
        run(tx) {
          if (tx.backend !== 'sqlite') throw new Error('Expected sqlite');
          tx.sqlite.prepare("INSERT INTO fk_t (id) VALUES ('once')").run();
        },
      },
    ];

    writeFileSync(${JSON.stringify(bStartingPath)}, '1');
    const result = await runAdvisoryMigrations(clientB, { migrations });
    const fkAfter = clientB.sqlite.pragma('foreign_keys', { simple: true });
    console.log(JSON.stringify({ result, fkAfter }));
  } finally {
    clientB.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;
      writeFileSync(workerPath, workerScript);
      symlinkSync(resolve(coreRoot, '../../node_modules'), join(dir, 'node_modules'));
      const workerOutPath = join(dir, 'worker.mjs');
      buildSync({
        entryPoints: [workerPath],
        outfile: workerOutPath,
        bundle: true,
        platform: 'node',
        format: 'esm',
        packages: 'external',
      });

      let childExited: { code: number | null; stderr: string } | null = null;
      const getChildExited = (): { code: number | null; stderr: string } | null => childExited;
      const childPromise = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveChild, rejectChild) => {
        const child = spawn(process.execPath, [workerOutPath], {
          cwd: coreRoot,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('error', rejectChild);
        child.on('close', (code) => {
          childExited = { code, stderr };
          resolveChild({ code, stdout, stderr });
        });
      });

      const deadline = Date.now() + 10_000;
      while (!existsSync(bReadyPath)) {
        const exited = getChildExited();
        if (exited) {
          throw new Error(`Child exited early (code=${exited.code}): ${exited.stderr}`);
        }
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for ${bReadyPath}`);
        }
        await new Promise((r) => setTimeout(r, 10));
      }

      const migrationsA: Migration[] = [
        {
          id: '0001_create_t',
          pg: [],
          sqlite: ['CREATE TABLE t (a INTEGER)'],
          run(tx) {
            if (tx.backend !== 'sqlite') throw new Error('Expected sqlite');
            writeFileSync(aLockedPath, '1');
            waitForFileSync(bStartingPath, 10_000);
            // Give Process B time to read ran_migrations before Process A commits,
            // so Process B blocks on applyOne.immediate() with an empty done set.
            sleepSync(150);
            tx.sqlite.prepare('INSERT INTO t (a) VALUES (1)').run();
          },
        },
        {
          id: '0002_fk_off',
          pg: [],
          sqlite: ['CREATE TABLE fk_t (id TEXT PRIMARY KEY)'],
          sqliteForeignKeysOff: true,
          run(tx) {
            if (tx.backend !== 'sqlite') throw new Error('Expected sqlite');
            expect(tx.sqlite.pragma('foreign_keys', { simple: true })).toBe(0);
            tx.sqlite.prepare("INSERT INTO fk_t (id) VALUES ('once')").run();
          },
        },
      ];

      const resultA = await runAdvisoryMigrations(clientA, { migrations: migrationsA });
      const child = await childPromise;

      expect(child.code, `Child process failed: ${child.stderr}`).toBe(0);
      const parsed = JSON.parse(child.stdout.trim()) as { result: MigrationResult; fkAfter: number };

      expect(resultA).toEqual({
        applied: ['0001_create_t', '0002_fk_off'],
        skipped: [],
      });
      expect(parsed.result).toEqual({
        applied: [],
        skipped: ['0001_create_t', '0002_fk_off'],
      });
      expect(parsed.fkAfter).toBe(1);
      expect(clientA.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);

      const tCount = clientA.sqlite.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number };
      const fkCount = clientA.sqlite.prepare('SELECT COUNT(*) AS n FROM fk_t').get() as { n: number };
      const ran = clientA.sqlite
        .prepare<[], { id: string }>('SELECT id FROM ran_migrations ORDER BY id')
        .all()
        .map((r) => r.id);

      expect(tCount.n).toBe(1);
      expect(fkCount.n).toBe(1);
      expect(ran).toEqual(['0001_create_t', '0002_fk_off']);
    } finally {
      clientA.close();
    }
  });
});
