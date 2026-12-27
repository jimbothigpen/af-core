import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { coreMigrations, createDbClient, runAdvisoryMigrations } from '../../src/db/index.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const coreRoot = resolve(testDir, '../..');

interface WorkerResult {
  owner: string;
  deliveryCalls: number;
  idempotencyCalls: number;
  claimedDeliveries: string[];
  claimedKeys: string[];
  busyErrors: string[];
  otherErrors: string[];
}

function runWorker(outfile: string, dbPath: string, owner: string, durationMs: number): Promise<WorkerResult> {
  return new Promise((resolveChild, rejectChild) => {
    const child = spawn(process.execPath, [outfile, dbPath, owner, String(durationMs)], {
      cwd: coreRoot,
      stdio: 'pipe',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', rejectChild);
    child.on('close', (code) => {
      if (code !== 0) {
        rejectChild(new Error(`worker ${owner} exited ${code}: ${stderr}`));
        return;
      }
      try {
        resolveChild(JSON.parse(stdout.trim()) as WorkerResult);
      } catch (err) {
        rejectChild(new Error(`worker ${owner} invalid JSON stdout (${String(err)}): ${stdout}`));
      }
    });
  });
}

describe('SQLite multi-process claims', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('claims deliveries and idempotency keys across two processes for 2 s without SQLITE_BUSY or double claims', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-core-sqlite-claims-'));
    dirs.push(dir);
    const dbPath = join(dir, 'claims.sqlite');

    const initClient = await createDbClient({
      backend: 'sqlite',
      sqlitePath: dbPath,
      assertHa: false,
    });
    try {
      await runAdvisoryMigrations(initClient, { migrations: coreMigrations });
    } finally {
      await initClient.close();
    }

    const workerEntry = join(dir, 'worker.ts');
    const workerOut = join(dir, 'worker.mjs');
    writeFileSync(
      workerEntry,
      `
import { createDbClient } from ${JSON.stringify(resolve(coreRoot, 'src/db/index.js'))};
import { createSqlWebhookSubscriptionStore } from ${JSON.stringify(resolve(coreRoot, 'src/mcp/index.js'))};
import { createSqlIdempotencyStore } from ${JSON.stringify(resolve(coreRoot, 'src/ops/index.js'))};

async function main() {
  const [dbPath, owner, durationStr] = process.argv.slice(2);
  const durationMs = Number(durationStr);
  const client = await createDbClient({ backend: 'sqlite', sqlitePath: dbPath, assertHa: false });

  const noopSecrets = {
    async get() { return null; },
    async set() {},
    async delete() { return false; },
  };
  const webhooks = createSqlWebhookSubscriptionStore({ client, secrets: noopSecrets });
  const idempotency = createSqlIdempotencyStore(client);

  const claimedDeliveries: string[] = [];
  const claimedKeys: string[] = [];
  const busyErrors: string[] = [];
  const otherErrors: string[] = [];
  let deliveryCalls = 0;
  let idempotencyCalls = 0;

  const deadline = Date.now() + durationMs;
  let seq = 0;
  try {
    while (Date.now() < deadline) {
      const eventId = \`ev-\${seq}\`;
      const idempKey = \`key-\${seq}\`;
      const token = \`\${owner}-\${seq}\`;
      seq += 1;

      deliveryCalls += 1;
      try {
        const status = await webhooks.claimDelivery('sub-shared', eventId, null, owner, 60_000);
        if (status === 'claimed') {
          claimedDeliveries.push(eventId);
        }
      } catch (err: unknown) {
        const code = typeof (err as { code?: unknown })?.code === 'string'
          ? (err as { code: string }).code
          : '';
        if (code.startsWith('SQLITE_BUSY')) {
          busyErrors.push(\`delivery:\${code}\`);
        } else {
          otherErrors.push(\`delivery:\${String(err)}\`);
        }
      }

      idempotencyCalls += 1;
      try {
        const rec = await idempotency.claim(idempKey, { token, fingerprint: 'fp-1' }, 60);
        if (rec.token === token) {
          claimedKeys.push(idempKey);
        }
      } catch (err: unknown) {
        const code = typeof (err as { code?: unknown })?.code === 'string'
          ? (err as { code: string }).code
          : '';
        if (code.startsWith('SQLITE_BUSY')) {
          busyErrors.push(\`idempotency:\${code}\`);
        } else {
          otherErrors.push(\`idempotency:\${String(err)}\`);
        }
      }
    }
  } finally {
    await client.close();
  }

  process.stdout.write(JSON.stringify({
    owner,
    deliveryCalls,
    idempotencyCalls,
    claimedDeliveries,
    claimedKeys,
    busyErrors,
    otherErrors,
  }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
`,
    );

    symlinkSync(resolve(coreRoot, '../../node_modules'), join(dir, 'node_modules'));
    buildSync({
      entryPoints: [workerEntry],
      outfile: workerOut,
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
    });

    const [a, b] = await Promise.all([
      runWorker(workerOut, dbPath, 'worker-a', 2000),
      runWorker(workerOut, dbPath, 'worker-b', 2000),
    ]);

    expect(a.deliveryCalls).toBeGreaterThan(0);
    expect(b.deliveryCalls).toBeGreaterThan(0);
    expect(a.idempotencyCalls).toBeGreaterThan(0);
    expect(b.idempotencyCalls).toBeGreaterThan(0);

    expect(a.busyErrors).toEqual([]);
    expect(b.busyErrors).toEqual([]);
    expect(a.otherErrors).toEqual([]);
    expect(b.otherErrors).toEqual([]);

    const deliveriesA = new Set(a.claimedDeliveries);
    const doubleDeliveries = b.claimedDeliveries.filter((id) => deliveriesA.has(id));
    expect(doubleDeliveries).toEqual([]);

    const keysA = new Set(a.claimedKeys);
    const doubleKeys = b.claimedKeys.filter((k) => keysA.has(k));
    expect(doubleKeys).toEqual([]);
  }, 30_000);
});
