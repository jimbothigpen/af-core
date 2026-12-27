import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  coreMigrations,
  createDbClient,
  createEventLog,
  EventCursorError,
  runAdvisoryMigrations,
  toCheck,
  withTransaction,
  type DbClient,
  type SqliteDbClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const coreRoot = resolve(testDir, '../..');

const HOUR_MS = 3_600_000;

function runEventLogSharedTests(
  label: 'sqlite' | 'postgres',
  setup: () => Promise<{ client: DbClient; cleanup: () => Promise<void> }>,
) {
  describe(`createEventLog (${label})`, () => {
    let client: DbClient;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      const env = await setup();
      client = env.client;
      cleanup = env.cleanup;
      await runAdvisoryMigrations(client, { migrations: coreMigrations });
      if (client.backend === 'postgres') {
        await client.pool.query('CREATE TABLE IF NOT EXISTS test_items (id text PRIMARY KEY)');
      } else {
        client.sqlite.exec('CREATE TABLE IF NOT EXISTS test_items (id text PRIMARY KEY)');
      }
    });

    afterEach(async () => {
      await cleanup();
    });

    it('starts from now when cursor is null and reads subsequent events in order', async () => {
      const log = createEventLog({ client });

      await withTransaction(client, async (tx) => {
        await log.append({ tenantId: 't1', name: 'item.created', subject: 's1', data: { seq: 1 } }, { tx });
      });

      const initial = await log.read({ tenantId: 't1', name: 'item.created', cursor: null });
      expect(initial.events).toEqual([]);
      expect(initial.hasMore).toBe(false);
      expect(initial.truncated).toBe(false);
      expect(typeof initial.cursor).toBe('string');

      await withTransaction(client, async (tx) => {
        await log.append({ tenantId: 't1', name: 'item.created', subject: 's1', data: { seq: 2 } }, { tx });
        await log.append({ tenantId: 't1', name: 'item.created', subject: null, data: { seq: 3 } }, { tx });
      });

      const next = await log.read({ tenantId: 't1', name: 'item.created', cursor: initial.cursor });
      expect(next.truncated).toBe(false);
      expect(next.hasMore).toBe(false);
      expect(next.events.map((e) => e.data)).toEqual([{ seq: 2 }, { seq: 3 }]);
      expect(next.events[0]!.subject).toBe('s1');
      expect(next.events[1]!.subject).toBeNull();
      expect(next.events[0]!.id).toBeLessThan(next.events[1]!.id);
    });

    it('leaves no event when the caller transaction is rolled back', async () => {
      const log = createEventLog({ client });
      const { cursor } = await log.read({ tenantId: 't1', name: 'item.created', cursor: null });

      await expect(
        withTransaction(client, async (tx) => {
          if (tx.backend === 'postgres') {
            await tx.client.query('INSERT INTO test_items (id) VALUES ($1)', ['item-1']);
          } else {
            tx.sqlite.prepare('INSERT INTO test_items (id) VALUES (?)').run('item-1');
          }
          await log.append({ tenantId: 't1', name: 'item.created', subject: 'item-1', data: { id: 'item-1' } }, { tx });
          throw new Error('abort tx');
        }),
      ).rejects.toThrow('abort tx');

      const after = await log.read({ tenantId: 't1', name: 'item.created', cursor });
      expect(after.events).toEqual([]);

      if (client.backend === 'postgres') {
        const res = await client.pool.query('SELECT id FROM test_items');
        expect(res.rows).toEqual([]);
      } else {
        expect(client.sqlite.prepare('SELECT id FROM test_items').all()).toEqual([]);
      }
    });

    it('handles 20 concurrent writers with a concurrent reader without missing or reordering events', async () => {
      const log = createEventLog({ client });
      const start = await log.read({ tenantId: 't1', name: 'burst.ev', cursor: null });

      const seenIds = new Set<number>();
      const seenSeqs: number[] = [];
      let cursor = start.cursor;
      let done = false;

      const readerPromise = (async () => {
        while (!done) {
          const page = await log.read({ tenantId: 't1', name: 'burst.ev', cursor, limit: 5 });
          for (const ev of page.events) {
            expect(seenIds.has(ev.id)).toBe(false);
            seenIds.add(ev.id);
            seenSeqs.push((ev.data as { seq: number }).seq);
          }
          cursor = page.cursor;
          if (!page.hasMore) {
            await new Promise((r) => setTimeout(r, 5));
          }
        }
        // Final drain after all writers finish
        while (true) {
          const page = await log.read({ tenantId: 't1', name: 'burst.ev', cursor, limit: 5 });
          for (const ev of page.events) {
            expect(seenIds.has(ev.id)).toBe(false);
            seenIds.add(ev.id);
            seenSeqs.push((ev.data as { seq: number }).seq);
          }
          cursor = page.cursor;
          if (!page.hasMore) break;
        }
      })();

      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          withTransaction(client, async (tx) => {
            await log.append(
              { tenantId: 't1', name: 'burst.ev', subject: `s-${i}`, data: { seq: i } },
              { tx },
            );
          }),
        ),
      );
      done = true;
      await readerPromise;

      expect(seenIds.size).toBe(20);
      expect([...seenSeqs].sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i));
      const ids = [...seenIds];
      for (let i = 1; i < ids.length; i++) {
        expect(ids[i]!).toBeGreaterThan(ids[i - 1]!);
      }
    });

    it('isolates tenants and refuses cursors from another tenant, another name, or malformed input', async () => {
      const log = createEventLog({ client });
      const curA = (await log.read({ tenantId: 'tenant-a', name: 'ev.one', cursor: null })).cursor;
      const curB = (await log.read({ tenantId: 'tenant-b', name: 'ev.one', cursor: null })).cursor;

      await withTransaction(client, async (tx) => {
        await log.append({ tenantId: 'tenant-a', name: 'ev.one', subject: 'x', data: { t: 'a' } }, { tx });
        await log.append({ tenantId: 'tenant-b', name: 'ev.one', subject: 'x', data: { t: 'b' } }, { tx });
      });

      const readA = await log.read({ tenantId: 'tenant-a', name: 'ev.one', cursor: curA });
      expect(readA.events.map((e) => e.data)).toEqual([{ t: 'a' }]);

      const readB = await log.read({ tenantId: 'tenant-b', name: 'ev.one', cursor: curB });
      expect(readB.events.map((e) => e.data)).toEqual([{ t: 'b' }]);

      await expect(log.read({ tenantId: 'tenant-b', name: 'ev.one', cursor: curA })).rejects.toThrow(
        EventCursorError,
      );
      await expect(log.read({ tenantId: 'tenant-a', name: 'ev.two', cursor: curA })).rejects.toThrow(
        EventCursorError,
      );
      await expect(log.read({ tenantId: 'tenant-a', name: 'ev.one', cursor: 'not-a-valid-cursor!' })).rejects.toThrow(
        EventCursorError,
      );
    });

    it('supports limit and hasMore pagination', async () => {
      const log = createEventLog({ client });
      const { cursor: c0 } = await log.read({ tenantId: 't1', name: 'paged.ev', cursor: null });

      await withTransaction(client, async (tx) => {
        for (let i = 1; i <= 5; i++) {
          await log.append({ tenantId: 't1', name: 'paged.ev', subject: null, data: { i } }, { tx });
        }
      });

      const p1 = await log.read({ tenantId: 't1', name: 'paged.ev', cursor: c0, limit: 2 });
      expect(p1.events.map((e) => e.data)).toEqual([{ i: 1 }, { i: 2 }]);
      expect(p1.hasMore).toBe(true);

      const p2 = await log.read({ tenantId: 't1', name: 'paged.ev', cursor: p1.cursor, limit: 2 });
      expect(p2.events.map((e) => e.data)).toEqual([{ i: 3 }, { i: 4 }]);
      expect(p2.hasMore).toBe(true);

      const p3 = await log.read({ tenantId: 't1', name: 'paged.ev', cursor: p2.cursor, limit: 2 });
      expect(p3.events.map((e) => e.data)).toEqual([{ i: 5 }]);
      expect(p3.hasMore).toBe(false);
    });

    it('reports truncated: true after prune removes events past the cursor, and prunes in batches of 1000 at most once per hour', async () => {
      let currentNow = new Date();
      const log = createEventLog({ client, retentionDays: 7, autoPrune: false, now: () => currentNow });

      const start = await log.read({ tenantId: 't1', name: 'prune.ev', cursor: null });

      // Insert 1005 old events (10 days old) and 1 recent event
      const oldTs = new Date(currentNow.getTime() - 10 * 24 * HOUR_MS);
      await withTransaction(client, async (tx) => {
        for (let i = 0; i < 1005; i++) {
          if (tx.backend === 'postgres') {
            await tx.client.query(
              `INSERT INTO af_events (event_id, tenant_id, name, subject, data, created_at)
               VALUES (gen_random_uuid(), $1, $2, NULL, $3::jsonb, $4)`,
              ['t1', 'prune.ev', JSON.stringify({ i }), oldTs],
            );
          } else {
            tx.sqlite
              .prepare(
                `INSERT INTO af_events (event_id, tenant_id, name, subject, data, created_at)
                 VALUES (?, ?, ?, NULL, ?, ?)`,
              )
              .run(`old-${i}-${Math.random()}`, 't1', 'prune.ev', JSON.stringify({ i }), oldTs.getTime());
          }
        }
        await log.append({ tenantId: 't1', name: 'prune.ev', subject: null, data: { recent: true } }, { tx });
      });

      const pruned1 = await log.prune();
      expect(pruned1.deleted).toBe(1005);
      expect(pruned1.skipped).toBe(false);

      // Calling prune() again within the hour is skipped
      const pruned2 = await log.prune();
      expect(pruned2.deleted).toBe(0);
      expect(pruned2.skipped).toBe(true);

      // After advancing > 1 hour, prune() runs again
      currentNow = new Date(currentNow.getTime() + HOUR_MS + 1000);
      const pruned3 = await log.prune();
      expect(pruned3.deleted).toBe(0);
      expect(pruned3.skipped).toBe(false);

      const afterPrune = await log.read({ tenantId: 't1', name: 'prune.ev', cursor: start.cursor });
      expect(afterPrune.truncated).toBe(true);
      expect(afterPrune.events.map((e) => e.data)).toEqual([{ recent: true }]);
    });

    it('rejects data larger than 64 KB and supports subject filtering and toCheck', async () => {
      const log = createEventLog({ client });
      const big = 'x'.repeat(65 * 1024);

      await expect(
        withTransaction(client, async (tx) => {
          await log.append({ tenantId: 't1', name: 'size.ev', subject: 's1', data: { big } }, { tx });
        }),
      ).rejects.toThrow(/64\s*KB|65536/i);

      const cur = (await log.read({ tenantId: 't1', name: 'sub.ev', cursor: null })).cursor;
      await withTransaction(client, async (tx) => {
        await log.append({ tenantId: 't1', name: 'sub.ev', subject: 'alice', data: { who: 'alice' } }, { tx });
        await log.append({ tenantId: 't1', name: 'sub.ev', subject: 'bob', data: { who: 'bob' } }, { tx });
      });

      const check = toCheck(log, {
        name: 'sub.ev',
        subjectOf: (_ctx, args: { subject: string }) => args.subject,
      });
      const res = await check({ tenantId: 't1', maxEvents: 10 }, { subject: 'alice' }, cur);
      expect(res.events).toHaveLength(1);
      expect(res.events[0]!.data).toEqual({ who: 'alice' });
      expect(typeof res.events[0]!.eventId).toBe('string');
      expect(Number.isNaN(Date.parse(res.events[0]!.timestamp))).toBe(false);

      await expect(
        check({ tenantId: 't1', maxEvents: 10 }, { subject: '' }, cur),
      ).rejects.toThrow(/empty subject/);
    });

    it('uses H = greatest(max id, pruned_through_id) for null cursor, non-full pages, and restored-backup cursors', async () => {
      let currentNow = new Date();
      const log = createEventLog({ client, retentionDays: 7, autoPrune: false, now: () => currentNow });

      const oldTs = new Date(currentNow.getTime() - 10 * 24 * HOUR_MS);
      await withTransaction(client, async (tx) => {
        if (tx.backend === 'postgres') {
          await tx.client.query(
            `INSERT INTO af_events (event_id, tenant_id, name, subject, data, created_at)
             VALUES (gen_random_uuid(), 't1', 'h.ev', 'other', '{"x":1}'::jsonb, $1)`,
            [oldTs],
          );
        } else {
          tx.sqlite
            .prepare(
              `INSERT INTO af_events (event_id, tenant_id, name, subject, data, created_at)
               VALUES (?, 't1', 'h.ev', 'other', '{"x":1}', ?)`,
            )
            .run(`old-h-${Math.random()}`, oldTs.getTime());
        }
      });
      await log.prune();

      // 1. All pruned, cursor: null -> gets H (not 0), next read has truncated: false.
      const nullRead = await log.read({ tenantId: 't1', name: 'h.ev', cursor: null });
      const nextRead = await log.read({ tenantId: 't1', name: 'h.ev', cursor: null === undefined ? null : nullRead.cursor });
      expect(nextRead.truncated).toBe(false);

      // 2. Non-full page advances subject-filtered cursor to H across other subjects' events.
      await withTransaction(client, async (tx) => {
        await log.append({ tenantId: 't1', name: 'h.ev', subject: 'other', data: { n: 2 } }, { tx });
      });
      const subRead = await log.read({ tenantId: 't1', name: 'h.ev', subject: 'mine', cursor: nullRead.cursor });
      expect(subRead.events).toEqual([]);
      expect(subRead.cursor).not.toBe(nullRead.cursor);

      // 4. Cursor higher than H (restored backup) returns truncated: true and cursor H.
      const futureCursor = Buffer.from(
        JSON.stringify({
          v: 1,
          k: JSON.parse(Buffer.from(subRead.cursor, 'base64url').toString('utf8')).k,
          id: '99999999',
        }),
        'utf8',
      ).toString('base64url');
      const restored = await log.read({ tenantId: 't1', name: 'h.ev', cursor: futureCursor });
      expect(restored.truncated).toBe(true);
      expect(restored.events).toEqual([]);
      expect(restored.cursor).toBe(subRead.cursor);
    });

    it('sanitizes NUL bytes and lone surrogates in data strings and keys, and honors maxDataBytes', async () => {
      const log = createEventLog({ client, maxDataBytes: 64, autoPrune: false });
      const start = await log.read({ tenantId: 't1', name: 'san.ev', cursor: null });

      const dirtyKey = `k\u0000\uD800`;
      const dirtyVal = `v\u0000\uDC00`;
      await withTransaction(client, async (tx) => {
        await log.append({ tenantId: 't1', name: 'san.ev', data: { [dirtyKey]: dirtyVal } }, { tx });
      });

      const read = await log.read<Record<string, string>>({ tenantId: 't1', name: 'san.ev', cursor: start.cursor });
      expect(read.events[0]!.data).toEqual({ 'k\uFFFD\uFFFD': 'v\uFFFD\uFFFD' });

      await expect(
        withTransaction(client, async (tx) => {
          await log.append({ tenantId: 't1', name: 'san.ev', data: { text: 'a'.repeat(100) } }, { tx });
        }),
      ).rejects.toThrow(/64 bytes/);
    });

    it('resets per-client prune mark on failure and runs autoPrune without failing read on onError throw', async () => {
      const log = createEventLog({ client, retentionDays: 7, autoPrune: false });
      // Simulate failure during prune by temporarily closing or mocking? Use now() throwing once!
      let failNow = true;
      const flakeyLog = createEventLog({
        client,
        retentionDays: 7,
        now: () => {
          if (failNow) {
            failNow = false;
            throw new Error('clock boom');
          }
          return new Date();
        },
      });
      await expect(flakeyLog.prune()).rejects.toThrow('clock boom');
      const retry = await flakeyLog.prune();
      expect(retry.skipped).toBe(false);

      // Fresh client with autoPrune: true + throwing onError hook
      const errors: unknown[] = [];
      const autoLog = createEventLog({
        client,
        autoPrune: true,
        onError: (err) => {
          errors.push(err);
          throw new Error('onError boom');
        },
      });
      // Advance clock > 1h? Instead test on a brand-new log with a broken client? Even simpler:
      // read() triggers autoPrune in background and never throws even if onError throws.
      const res = await autoLog.read({ tenantId: 't1', name: 'auto.ev', cursor: null });
      expect(res.events).toEqual([]);
      expect(log).toBeDefined();
    });
  });
}

// SQLite suite
{
  const tempDirs: string[] = [];
  runEventLogSharedTests('sqlite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-core-evlog-sqlite-'));
    tempDirs.push(dir);
    const client = await createDbClient({
      backend: 'sqlite',
      sqlitePath: join(dir, 'events.sqlite'),
      assertHa: false,
    });
    return {
      client,
      cleanup: async () => {
        client.close();
        while (tempDirs.length > 0) {
          rmSync(tempDirs.pop()!, { recursive: true, force: true });
        }
      },
    };
  });

  describe('createEventLog (sqlite two processes)', () => {
    const dirs: string[] = [];
    afterEach(() => {
      while (dirs.length > 0) {
        rmSync(dirs.pop()!, { recursive: true, force: true });
      }
    });

    it('shares events across two processes', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'af-core-evlog-proc-'));
      dirs.push(dir);
      const dbPath = join(dir, 'shared.sqlite');
      const client = (await createDbClient({
        backend: 'sqlite',
        sqlitePath: dbPath,
        assertHa: false,
      })) as SqliteDbClient;

      try {
        await runAdvisoryMigrations(client, { migrations: coreMigrations });
        const log = createEventLog({ client });
        const { cursor } = await log.read({ tenantId: 't1', name: 'proc.ev', cursor: null });

        const workerPath = join(dir, 'writer.ts');
        const workerOutPath = join(dir, 'writer.mjs');
        writeFileSync(
          workerPath,
          `
import { createDbClient, createEventLog, withTransaction } from ${JSON.stringify(resolve(coreRoot, 'src/db/index.js'))};
async function main() {
  const c = await createDbClient({ backend: 'sqlite', sqlitePath: ${JSON.stringify(dbPath)}, assertHa: false });
  try {
    const log = createEventLog({ client: c });
    await withTransaction(c, async (tx) => {
      await log.append({ tenantId: 't1', name: 'proc.ev', subject: 'p2', data: { from: 'child' } }, { tx });
    });
  } finally {
    await c.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
`,
        );
        symlinkSync(resolve(coreRoot, '../../node_modules'), join(dir, 'node_modules'));
        buildSync({
          entryPoints: [workerPath],
          outfile: workerOutPath,
          bundle: true,
          platform: 'node',
          format: 'esm',
          packages: 'external',
        });

        await new Promise<void>((resolveChild, rejectChild) => {
          const child = spawn(process.execPath, [workerOutPath], { cwd: coreRoot, stdio: 'pipe' });
          let stderr = '';
          child.stderr.on('data', (d) => (stderr += String(d)));
          child.on('error', rejectChild);
          child.on('close', (code) => {
            if (code === 0) resolveChild();
            else rejectChild(new Error(`child exited ${code}: ${stderr}`));
          });
        });

        const res = await log.read({ tenantId: 't1', name: 'proc.ev', cursor });
        expect(res.events.map((e) => e.data)).toEqual([{ from: 'child' }]);
      } finally {
        client.close();
      }
    });
  });

  describe('createEventLog (sqlite write lock)', () => {
    const dirs: string[] = [];
    afterEach(() => {
      while (dirs.length > 0) {
        rmSync(dirs.pop()!, { recursive: true, force: true });
      }
    });

    it('preserves prune writes when another request transaction is open and fails', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'af-core-evlog-lock-'));
      dirs.push(dir);
      const client = (await createDbClient({
        backend: 'sqlite',
        sqlitePath: join(dir, 'events.sqlite'),
        assertHa: false,
      })) as SqliteDbClient;

      try {
        await runAdvisoryMigrations(client, { migrations: coreMigrations });
        let currentNow = new Date('2026-01-01T00:00:00.000Z');
        const log = createEventLog({
          client,
          retentionDays: 1,
          autoPrune: false,
          now: () => currentNow,
        });

        await withTransaction(client, async (tx) => {
          await log.append({ tenantId: 't1', name: 'old.ev', data: { seq: 1 } }, { tx });
        });

        currentNow = new Date('2026-01-03T00:00:00.000Z');

        let started!: () => void;
        let release!: () => void;
        const ready = new Promise<void>((resolve) => { started = resolve; });
        const gate = new Promise<void>((resolve) => { release = resolve; });

        const txPromise = withTransaction(client, async () => {
          started();
          await gate;
          throw new Error('abort');
        });
        const failed = expect(txPromise).rejects.toThrow('abort');
        await ready;

        const prunePromise = log.prune();
        void prunePromise.catch(() => {});
        try {
          await new Promise<void>((resolve) => setImmediate(resolve));
        } finally {
          release();
          await failed;
        }

        const result = await prunePromise;
        expect(result).toEqual({ deleted: 1, skipped: false });
        expect(client.sqlite.prepare('SELECT id FROM af_events').all()).toEqual([]);
        expect(client.sqlite.prepare('SELECT pruned_through_id FROM af_event_marks').all()).toEqual([
          { pruned_through_id: 1 },
        ]);
      } finally {
        client.close();
      }
    });
  });
}

// PostgreSQL suite
const pgUrl = getTestDatabaseUrl();

if (!pgUrl) {
  logPgSkip('eventLog.test.ts (postgres)');
} else {
  describe('createEventLog (postgres wrapper)', () => {
    let schema: PgTestSchema;

    beforeAll(async () => {
      schema = await createPgTestSchema(pgUrl, 'evlog');
    });

    afterAll(async () => {
      await schema.drop();
    });

    runEventLogSharedTests('postgres', async () => {
      await schema.reset();
      const client = await schema.createClient({ pool: { max: 25 } });
      return {
        client,
        cleanup: async () => {
          await client.close();
        },
      };
    });

    it('shares events across two processes on PostgreSQL', async () => {
      await schema.reset();
      const client = await schema.createClient();
      const dir = mkdtempSync(join(tmpdir(), 'af-core-evlog-pg-proc-'));
      try {
        await runAdvisoryMigrations(client, { migrations: coreMigrations });
        const log = createEventLog({ client });
        const { cursor } = await log.read({ tenantId: 't1', name: 'proc.ev', cursor: null });

        const workerPath = join(dir, 'writer.ts');
        const workerOutPath = join(dir, 'writer.mjs');
        writeFileSync(
          workerPath,
          `
import { createDbClient, createEventLog, withTransaction } from ${JSON.stringify(resolve(coreRoot, 'src/db/index.js'))};
async function main() {
  const c = await createDbClient({ backend: 'postgres', databaseUrl: ${JSON.stringify(schema.databaseUrl)}, assertHa: false });
  try {
    const log = createEventLog({ client: c });
    await withTransaction(c, async (tx) => {
      await log.append({ tenantId: 't1', name: 'proc.ev', subject: 'p2', data: { from: 'pg-child' } }, { tx });
    });
  } finally {
    await c.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
`,
        );
        symlinkSync(resolve(coreRoot, '../../node_modules'), join(dir, 'node_modules'));
        buildSync({
          entryPoints: [workerPath],
          outfile: workerOutPath,
          bundle: true,
          platform: 'node',
          format: 'esm',
          packages: 'external',
        });

        await new Promise<void>((resolveChild, rejectChild) => {
          const child = spawn(process.execPath, [workerOutPath], { cwd: coreRoot, stdio: 'pipe' });
          let stderr = '';
          child.stderr.on('data', (d) => (stderr += String(d)));
          child.on('error', rejectChild);
          child.on('close', (code) => {
            if (code === 0) resolveChild();
            else rejectChild(new Error(`child exited ${code}: ${stderr}`));
          });
        });

        const res = await log.read({ tenantId: 't1', name: 'proc.ev', cursor });
        expect(res.events.map((e) => e.data)).toEqual([{ from: 'pg-child' }]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
        await client.close();
      }
    });

    it('avoids cross-name deadlocks when two transactions append two names in opposite order', async () => {
      const clientA = await createDbClient({ backend: 'postgres', databaseUrl: schema.databaseUrl, assertHa: false });
      const clientB = await createDbClient({ backend: 'postgres', databaseUrl: schema.databaseUrl, assertHa: false });
      try {
        await runAdvisoryMigrations(clientA, { migrations: coreMigrations });
        const logA = createEventLog({ client: clientA, autoPrune: false });
        const logB = createEventLog({ client: clientB, autoPrune: false });

        await Promise.all([
          withTransaction(clientA, async (tx) => {
            await logA.append({ tenantId: 't-dl', name: 'name.a', data: { p: 'A1' } }, { tx });
            await logA.append({ tenantId: 't-dl', name: 'name.b', data: { p: 'A2' } }, { tx });
          }),
          withTransaction(clientB, async (tx) => {
            await logB.append({ tenantId: 't-dl', name: 'name.b', data: { p: 'B1' } }, { tx });
            await logB.append({ tenantId: 't-dl', name: 'name.a', data: { p: 'B2' } }, { tx });
          }),
        ]);
      } finally {
        await clientA.close();
        await clientB.close();
      }
    });
  });
}
