import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { createDbClient, type DbClient, type SqliteDbClient } from '../../src/db/client.js';
import {
  convertTable,
  isoTextToTimestamp,
  toBoolean,
  toJsonText,
  uuidToText,
} from '../../src/db/convertTable.js';
import {
  auditMigrations,
  agentDecisionsMigrations,
  coreMigrations,
  eventMigrations,
  eventWebhookMigrations,
  idempotencyMigrations,
  runAdvisoryMigrations,
  sessionMigrations,
  settingsMigrations,
  usersMigrations,
  withMigrationLock,
  type Migration,
  type MigrationResult,
} from '../../src/db/index.js';
import { core044 } from './normalizeFixture.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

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

// PostgreSQL advisory locks cover the whole database, so with the default key the migrations of
// every test file queue behind each other. Each test schema takes its own key instead.
// SQLite callers pass no schema and ignore the key.
function migrateTestSchema(
  client: DbClient,
  schema: PgTestSchema | undefined,
  migrations: Migration[],
): Promise<MigrationResult> {
  return runAdvisoryMigrations(client, { migrations, lockKey: schema?.schemaName });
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

  it('preserves custom indexes and triggers on users during usersMigrations on SQLite', async () => {
    const client = (await createDbClient({
      backend: 'sqlite',
      sqlitePath: ':memory:',
      assertHa: false,
    })) as SqliteDbClient;

    try {
      await runAdvisoryMigrations(client, { migrations: coreMigrations });

      client.sqlite.exec(`
        CREATE INDEX idx_users_custom_role ON users (role, is_active);
        CREATE TABLE users_audit_hook (user_id TEXT NOT NULL);
        CREATE TRIGGER trg_users_custom_insert AFTER INSERT ON users
        BEGIN
          INSERT INTO users_audit_hook (user_id) VALUES (NEW.id);
        END;
      `);

      await runAdvisoryMigrations(client, { migrations: usersMigrations });

      const customIdx = client.sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users' AND name = 'idx_users_custom_role'`)
        .get();
      expect(customIdx).toEqual({ name: 'idx_users_custom_role' });

      const customTrg = client.sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'users' AND name = 'trg_users_custom_insert'`)
        .get();
      expect(customTrg).toEqual({ name: 'trg_users_custom_insert' });

      client.sqlite
        .prepare(`INSERT INTO users (id, email, created_at, updated_at) VALUES ('u1', 'u1@example.com', 1, 1)`)
        .run();
      const hookRows = client.sqlite.prepare(`SELECT user_id FROM users_audit_hook`).all();
      expect(hookRows).toEqual([{ user_id: 'u1' }]);
    } finally {
      client.close();
    }
  });

  it('keeps views and cross-table triggers working across usersMigrations on SQLite and resets legacy_alter_table on error', async () => {
    const client = (await createDbClient({
      backend: 'sqlite',
      sqlitePath: ':memory:',
      assertHa: false,
    })) as SqliteDbClient;

    try {
      await runAdvisoryMigrations(client, { migrations: coreMigrations });

      client.sqlite.exec(`
        INSERT INTO users (id, email, created_at, updated_at) VALUES ('u1', 'u1@example.com', 1, 1);
        CREATE VIEW v_active_users AS SELECT id, email FROM users WHERE is_active = 1;
        CREATE TABLE user_activity (id TEXT PRIMARY KEY, user_id TEXT NOT NULL);
        CREATE TABLE user_activity_log (user_id TEXT NOT NULL);
        CREATE TRIGGER trg_user_activity_check AFTER INSERT ON user_activity
        BEGIN
          INSERT INTO user_activity_log (user_id)
          SELECT id FROM users WHERE id = NEW.user_id;
        END;
      `);

      await runAdvisoryMigrations(client, { migrations: usersMigrations });

      expect(client.sqlite.pragma('legacy_alter_table', { simple: true })).toBe(0);
      expect(client.sqlite.prepare(`SELECT id, email FROM v_active_users`).all()).toEqual([
        { id: 'u1', email: 'u1@example.com' },
      ]);

      client.sqlite.prepare(`INSERT INTO user_activity (id, user_id) VALUES ('a1', 'u1')`).run();
      expect(client.sqlite.prepare(`SELECT user_id FROM user_activity_log`).all()).toEqual([
        { user_id: 'u1' },
      ]);
    } finally {
      client.close();
    }

    const errClient = (await createDbClient({
      backend: 'sqlite',
      sqlitePath: ':memory:',
      assertHa: false,
    })) as SqliteDbClient;

    try {
      await runAdvisoryMigrations(errClient, { migrations: core044.filter((m) => m.id !== '0004_users_shared_columns') });
      // Force an error mid-rebuild while legacy_alter_table is ON.
      errClient.sqlite.exec(`CREATE TABLE users_new (id TEXT PRIMARY KEY);`);

      await expect(
        runAdvisoryMigrations(errClient, { migrations: usersMigrations }),
      ).rejects.toThrow(/users_new/);

      expect(errClient.sqlite.pragma('legacy_alter_table', { simple: true })).toBe(0);
    } finally {
      errClient.close();
    }
  });

  it('keeps views and cross-table triggers working across 0004_tenant_app_config and preserves custom indexes and triggers on SQLite', async () => {
    const client = (await createDbClient({
      backend: 'sqlite',
      sqlitePath: ':memory:',
      assertHa: false,
    })) as SqliteDbClient;

    try {
      await runAdvisoryMigrations(client, { migrations: coreMigrations.slice(0, 3) });

      client.sqlite.exec(`
        INSERT INTO app_config (key, value, is_secret, tenant_id, updated_at)
        VALUES ('site_name', '"af"', 0, 'default', 1);
        CREATE INDEX idx_app_config_updated_at ON app_config (updated_at);
        CREATE TABLE app_config_audit (cfg_key TEXT NOT NULL);
        CREATE TRIGGER trg_app_config_custom_insert AFTER INSERT ON app_config
        BEGIN
          INSERT INTO app_config_audit (cfg_key) VALUES (NEW.key);
        END;
        CREATE VIEW v_app_config_keys AS SELECT tenant_id, key, value FROM app_config;
        CREATE TABLE config_touch (id TEXT PRIMARY KEY, cfg_key TEXT NOT NULL);
        CREATE TABLE config_touch_log (cfg_key TEXT NOT NULL);
        CREATE TRIGGER trg_config_touch_ref AFTER INSERT ON config_touch
        BEGIN
          INSERT INTO config_touch_log (cfg_key)
          SELECT key FROM app_config WHERE key = NEW.cfg_key;
        END;
      `);

      await runAdvisoryMigrations(client, { migrations: coreMigrations });

      expect(client.sqlite.pragma('legacy_alter_table', { simple: true })).toBe(0);

      const customIdx = client.sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'app_config' AND name = 'idx_app_config_updated_at'`)
        .get();
      expect(customIdx).toEqual({ name: 'idx_app_config_updated_at' });

      const customTrg = client.sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'app_config' AND name = 'trg_app_config_custom_insert'`)
        .get();
      expect(customTrg).toEqual({ name: 'trg_app_config_custom_insert' });

      expect(client.sqlite.prepare(`SELECT tenant_id, key, value FROM v_app_config_keys`).all()).toEqual([
        { tenant_id: 'default', key: 'site_name', value: '"af"' },
      ]);

      client.sqlite
        .prepare(`INSERT INTO app_config (key, value, is_secret, tenant_id, updated_at) VALUES ('theme', '"dark"', 0, 't2', 2)`)
        .run();
      expect(client.sqlite.prepare(`SELECT cfg_key FROM app_config_audit`).all()).toEqual([
        { cfg_key: 'theme' },
      ]);

      client.sqlite.prepare(`INSERT INTO config_touch (id, cfg_key) VALUES ('c1', 'site_name')`).run();
      expect(client.sqlite.prepare(`SELECT cfg_key FROM config_touch_log`).all()).toEqual([
        { cfg_key: 'site_name' },
      ]);
    } finally {
      client.close();
    }
  });
});

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(
    `Migration.run returning convertTable (${backend})`,
    () => {
      let client: DbClient | undefined;
      let schema: PgTestSchema | undefined;

      afterEach(async () => {
        await client?.close();
        client = undefined;
        await schema?.drop();
        schema = undefined;
      });

      it('compiles when run returns convertTable and finishes before the next migration starts', async () => {
        if (backend === 'postgres') {
          schema = await createPgTestSchema(getTestDatabaseUrl()!, 'migrate_return_conv');
          client = await schema.createClient({ env: {} });
          await client.pool.query(`
            CREATE TABLE users (
              id uuid PRIMARY KEY,
              email text NOT NULL,
              username text,
              display_name text,
              password_hash text,
              role text NOT NULL DEFAULT 'user',
              is_active boolean NOT NULL DEFAULT true,
              groups text[] NOT NULL DEFAULT '{}',
              created_at timestamptz NOT NULL DEFAULT now(),
              updated_at timestamptz NOT NULL DEFAULT now()
            );
            INSERT INTO users (id, email, groups, created_at, updated_at)
            VALUES ('550e8400-e29b-41d4-a716-446655440000', 'ada@example.com', ARRAY['admins'], '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
          `);
        } else {
          client = await createDbClient({
            backend: 'sqlite',
            sqlitePath: ':memory:',
            assertHa: false,
          });
          if (client.backend !== 'sqlite') throw new Error('Expected sqlite');
          client.sqlite.exec(`
            CREATE TABLE users (
              id TEXT PRIMARY KEY,
              email TEXT NOT NULL,
              username TEXT,
              display_name TEXT,
              password_hash TEXT,
              role TEXT NOT NULL DEFAULT 'user',
              is_active INTEGER NOT NULL DEFAULT 1,
              groups TEXT NOT NULL DEFAULT '[]',
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            INSERT INTO users (id, email, groups, created_at, updated_at)
            VALUES ('550e8400-e29b-41d4-a716-446655440000', 'ada@example.com', '["admins"]', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
          `);
        }

        let observedRowsInNextMigration: unknown[] = [];

        const migrations: Migration[] = [
          {
            id: '0100_convert_legacy_users',
            pg: [],
            sqlite: [],
            sqliteForeignKeysOff: true,
            run: (tx) =>
              convertTable(tx, {
                table: 'users',
                extended: true,
                backupName: 'users_before_core',
                batchSize: 500,
                rewireForeignKeys: false,
                columns: {
                  id: (row) => uuidToText(row.id),
                  email: 'email',
                  username: 'username',
                  display_name: 'display_name',
                  password_hash: 'password_hash',
                  role: 'role',
                  is_active: (row) => toBoolean(row.is_active),
                  groups: (row) => toJsonText(row.groups ?? []),
                  tenant_id: (row) => (typeof row.tenant_id === 'string' ? row.tenant_id : 'default'),
                  created_at: (row) => isoTextToTimestamp(row.created_at),
                  updated_at: (row) => isoTextToTimestamp(row.updated_at),
                },
              }),
          },
          {
            id: '0101_verify_after_convert',
            pg: [],
            sqlite: [],
            run: (tx) => {
              if (tx.backend === 'postgres') {
                return tx.client
                  .query('SELECT id, email, groups, tenant_id FROM users ORDER BY email')
                  .then((res) => {
                    observedRowsInNextMigration = res.rows;
                  });
              }
              observedRowsInNextMigration = tx.sqlite
                .prepare('SELECT id, email, groups, tenant_id FROM users ORDER BY email')
                .all();
            },
          },
        ];

        const result = await migrateTestSchema(client, schema, migrations);
        expect(result.applied).toEqual(['0100_convert_legacy_users', '0101_verify_after_convert']);
        expect(observedRowsInNextMigration).toEqual([
          {
            id: '550e8400-e29b-41d4-a716-446655440000',
            email: 'ada@example.com',
            groups: backend === 'postgres' ? ['admins'] : '["admins"]',
            tenant_id: 'default',
          },
        ]);
      });
    },
  );

  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(
    `part migration lists (${backend})`,
    () => {
      let client: DbClient | undefined;
      let schema: PgTestSchema | undefined;
      let extraClient: DbClient | undefined;
      let extraSchema: PgTestSchema | undefined;

      afterEach(async () => {
        await client?.close();
        client = undefined;
        await schema?.drop();
        schema = undefined;
        await extraClient?.close();
        extraClient = undefined;
        await extraSchema?.drop();
        extraSchema = undefined;
      });

      async function listTableNames(db: DbClient): Promise<string[]> {
        if (db.backend === 'postgres') {
          const res = await db.pool.query<{ tablename: string }>(
            `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename <> 'ran_migrations' ORDER BY tablename`,
          );
          return res.rows.map((r) => r.tablename);
        }
        const rows = db.sqlite
          .prepare<[], { name: string }>(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'ran_migrations' ORDER BY name`,
          )
          .all();
        return rows.map((r) => r.name);
      }

      it('runs all five part lists without error when service has its own multi-tenant users table', async () => {
        if (backend === 'postgres') {
          schema = await createPgTestSchema(getTestDatabaseUrl()!, 'part_lists_users');
          client = await schema.createClient({ env: {} });
          await client.pool.query(`
            CREATE TABLE users (
              id text PRIMARY KEY,
              tenant_id text NOT NULL,
              email text NOT NULL
            );
            CREATE UNIQUE INDEX users_tenant_email_idx ON users (tenant_id, email);
            INSERT INTO users (id, tenant_id, email) VALUES
              ('u1', 'tenant-a', 'shared@example.com'),
              ('u2', 'tenant-b', 'shared@example.com');
          `);
        } else {
          client = await createDbClient({
            backend: 'sqlite',
            sqlitePath: ':memory:',
            assertHa: false,
          });
          if (client.backend !== 'sqlite') throw new Error('Expected sqlite');
          client.sqlite.exec(`
            CREATE TABLE users (
              id text PRIMARY KEY,
              tenant_id text NOT NULL,
              email text NOT NULL
            );
            CREATE UNIQUE INDEX users_tenant_email_idx ON users (tenant_id, email);
            INSERT INTO users (id, tenant_id, email) VALUES
              ('u1', 'tenant-a', 'shared@example.com'),
              ('u2', 'tenant-b', 'shared@example.com');
          `);
        }

        const partLists = [
          settingsMigrations,
          sessionMigrations,
          idempotencyMigrations,
          eventMigrations,
          eventWebhookMigrations,
          agentDecisionsMigrations,
        ];
        for (const list of partLists) {
          expect(Array.isArray(list)).toBe(true);
        }
        for (const migrations of partLists) {
          await migrateTestSchema(client, schema, migrations);
        }

        if (client.backend === 'postgres') {
          const usersRows = await client.pool.query(
            'SELECT id, tenant_id, email FROM users ORDER BY id',
          );
          expect(usersRows.rows).toEqual([
            { id: 'u1', tenant_id: 'tenant-a', email: 'shared@example.com' },
            { id: 'u2', tenant_id: 'tenant-b', email: 'shared@example.com' },
          ]);
          const cols = await client.pool.query<{ column_name: string }>(
            `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'users' ORDER BY ordinal_position`,
          );
          expect(cols.rows.map((r) => r.column_name)).toEqual(['id', 'tenant_id', 'email']);
        } else {
          const usersRows = client.sqlite
            .prepare('SELECT id, tenant_id, email FROM users ORDER BY id')
            .all();
          expect(usersRows).toEqual([
            { id: 'u1', tenant_id: 'tenant-a', email: 'shared@example.com' },
            { id: 'u2', tenant_id: 'tenant-b', email: 'shared@example.com' },
          ]);
          const cols = client.sqlite
            .prepare<[], { name: string }>(`PRAGMA table_info("users")`)
            .all();
          expect(cols.map((c) => c.name)).toEqual(['id', 'tenant_id', 'email']);
        }

        const tables = await listTableNames(client);
        expect(tables).toEqual([
          'af_agent_decisions',
          'af_event_cursors',
          'af_event_marks',
          'af_event_webhook_deliveries',
          'af_event_webhooks',
          'af_events',
          'af_idempotency',
          'app_config',
          'user_sessions',
          'users',
        ]);
      });

      it('produces the same tables whether coreMigrations runs before or after part lists', async () => {
        if (backend === 'postgres') {
          schema = await createPgTestSchema(getTestDatabaseUrl()!, 'core_then_parts');
          client = await schema.createClient({ env: {} });
          extraSchema = await createPgTestSchema(getTestDatabaseUrl()!, 'parts_then_core');
          extraClient = await extraSchema.createClient({ env: {} });
        } else {
          client = await createDbClient({
            backend: 'sqlite',
            sqlitePath: ':memory:',
            assertHa: false,
          });
          extraClient = await createDbClient({
            backend: 'sqlite',
            sqlitePath: ':memory:',
            assertHa: false,
          });
        }

        const partLists = [
          settingsMigrations,
          sessionMigrations,
          idempotencyMigrations,
          eventMigrations,
          eventWebhookMigrations,
          agentDecisionsMigrations,
        ];
        for (const list of partLists) {
          expect(Array.isArray(list)).toBe(true);
        }

        // Database A: coreMigrations then part lists
        await migrateTestSchema(client, schema, coreMigrations);
        for (const migrations of partLists) {
          await migrateTestSchema(client, schema, migrations);
        }

        // Database B: part lists then coreMigrations
        for (const migrations of partLists) {
          await migrateTestSchema(extraClient, extraSchema, migrations);
        }
        await migrateTestSchema(extraClient, extraSchema, coreMigrations);

        const tablesA = await listTableNames(client);
        const tablesB = await listTableNames(extraClient);
        expect(tablesA).toEqual(tablesB);
        expect(tablesA).toEqual([
          'af_agent_decisions',
          'af_event_cursors',
          'af_event_marks',
          'af_event_webhook_deliveries',
          'af_event_webhooks',
          'af_events',
          'af_idempotency',
          'api_keys',
          'app_config',
          'audit_logs',
          'local_users',
          'user_sessions',
          'users',
        ]);
      });

      it('includes 0010_event_webhook_deliveries in coreMigrations and eventWebhookMigrations', async () => {
        expect(coreMigrations.map((m) => m.id)).toContain('0010_event_webhook_deliveries');
        expect(eventWebhookMigrations.map((m) => m.id)).toEqual([
          '0008_event_webhooks',
          '0010_event_webhook_deliveries',
          '0021_event_webhooks_form',
          '0022_event_webhook_deliveries_form',
        ]);

        if (backend === 'postgres') {
          schema = await createPgTestSchema(getTestDatabaseUrl()!, 'webhook_deliveries_0010');
          client = await schema.createClient({ env: {} });
        } else {
          client = await createDbClient({
            backend: 'sqlite',
            sqlitePath: ':memory:',
            assertHa: false,
          });
        }

        await migrateTestSchema(client, schema, eventWebhookMigrations);

        if (client.backend === 'postgres') {
          const webhookCols = await client.pool.query<{ column_name: string }>(
            `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'af_event_webhooks' ORDER BY ordinal_position`,
          );
          expect(webhookCols.rows.map((r) => r.column_name)).toContain('start_cursor');

          const deliveryCols = await client.pool.query<{ column_name: string }>(
            `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'af_event_webhook_deliveries' ORDER BY ordinal_position`,
          );
          expect(deliveryCols.rows.map((r) => r.column_name)).toEqual([
            'subscription_id',
            'event_id',
            'cursor',
            'claimed_by',
            'claimed_until_at',
            'delivered_at',
            'created_at',
            'tenant_id',
            'updated_at',
          ]);
        } else {
          const webhookCols = client.sqlite
            .prepare<[], { name: string }>(`PRAGMA table_info("af_event_webhooks")`)
            .all();
          expect(webhookCols.map((c) => c.name)).toContain('start_cursor');

          const deliveryCols = client.sqlite
            .prepare<[], { name: string }>(`PRAGMA table_info("af_event_webhook_deliveries")`)
            .all();
          expect(deliveryCols.map((c) => c.name)).toEqual([
            'subscription_id',
            'event_id',
            'cursor',
            'claimed_by',
            'claimed_until_at',
            'delivered_at',
            'created_at',
            'tenant_id',
            'updated_at',
          ]);
        }
      });
    },
  );
}

describe.skipIf(!getTestDatabaseUrl())('migrations in a test schema (PostgreSQL)', () => {
  let schema: PgTestSchema | undefined;

  afterEach(async () => {
    await schema?.drop();
    schema = undefined;
  });

  it('do not wait for another test file that holds the default migration lock', async () => {
    schema = await createPgTestSchema(getTestDatabaseUrl()!, 'migrate_own_lock');
    const otherFile = await schema.createClient({ env: {} });
    const client = await schema.createClient({ env: {} });
    let run: Promise<MigrationResult> | undefined;

    const outcome = await withMigrationLock(otherFile, 'af_core_migrations', async () => {
      run = migrateTestSchema(client, schema, settingsMigrations);
      let timer: NodeJS.Timeout | undefined;
      const blocked = new Promise<'blocked'>((resolve) => {
        timer = setTimeout(() => resolve('blocked'), 20_000);
      });
      try {
        return await Promise.race([run.then(() => 'applied' as const), blocked]);
      } finally {
        clearTimeout(timer);
      }
    });
    await run;

    expect(outcome).toBe('applied');
  });
});

describe.skipIf(!getTestDatabaseUrl())(
  'runAdvisoryMigrations (PostgreSQL statement_timeout)',
  () => {
    let schema: PgTestSchema | undefined;

    afterEach(async () => {
      await schema?.drop();
      schema = undefined;
    });

    it('waits for the advisory lock beyond statement_timeout and resets statement_timeout on the pool connection', async () => {
      schema = await createPgTestSchema(getTestDatabaseUrl()!, 'migrate_stmt_timeout');
      const client1 = await schema.createClient({ env: {} });
      const client2 = await schema.createClient({
        env: {
          DB_STATEMENT_TIMEOUT_MS: '200',
          DB_POOL_MAX: '1',
        },
      });

      const initialShow = await client2.pool.query<{ statement_timeout: string }>('SHOW statement_timeout');
      expect(initialShow.rows[0]?.statement_timeout).toBe('200ms');

      let signalLockAcquired!: () => void;
      const lockAcquired = new Promise<void>((resolve) => {
        signalLockAcquired = resolve;
      });

      const migrations: Migration[] = [
        {
          id: '0001_slow_migration',
          pg: [],
          sqlite: [],
          async run() {
            signalLockAcquired();
            await new Promise((r) => setTimeout(r, 1000));
          },
        },
      ];

      const runner1 = runAdvisoryMigrations(client1, {
        lockKey: 'af_core_stmt_timeout_test',
        migrations,
      });

      await lockAcquired;

      const runner2 = runAdvisoryMigrations(client2, {
        lockKey: 'af_core_stmt_timeout_test',
        migrations,
      });

      const [res1, res2] = await Promise.all([runner1, runner2]);

      expect(res1).toEqual({
        applied: ['0001_slow_migration'],
        skipped: [],
      });
      expect(res2).toEqual({
        applied: [],
        skipped: ['0001_slow_migration'],
      });

      const afterShow = await client2.pool.query<{ statement_timeout: string }>('SHOW statement_timeout');
      expect(afterShow.rows[0]?.statement_timeout).toBe('200ms');
    });
  },
);

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(
    `auditMigrations index on audit_logs (${backend})`,
    () => {
      let client: DbClient | undefined;
      let schema: PgTestSchema | undefined;

      afterEach(async () => {
        await client?.close();
        client = undefined;
        await schema?.drop();
        schema = undefined;
      });

      async function getAuditLogIndexes(db: DbClient): Promise<Array<{ name: string; columns: string[] }>> {
        if (db.backend === 'postgres') {
          const res = await db.pool.query<{ index_name: string; columns: string[] }>(`
            SELECT i.relname AS index_name,
                   array_agg(a.attname::text ORDER BY k.ord) AS columns
            FROM pg_class t
            JOIN pg_namespace n ON n.oid = t.relnamespace
            JOIN pg_index ix ON ix.indrelid = t.oid
            JOIN pg_class i ON i.oid = ix.indexrelid
            JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
            JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
            WHERE n.nspname = current_schema()
              AND t.relname = 'audit_logs'
            GROUP BY i.relname
            ORDER BY i.relname
          `);
          return res.rows.map((r) => ({ name: r.index_name, columns: r.columns }));
        }
        const indexes = db.sqlite
          .prepare<[], { name: string }>(`PRAGMA index_list("audit_logs")`)
          .all();
        return indexes
          .map((idx) => {
            const cols = db.sqlite
              .prepare<[], { seqno: number; name: string }>(`PRAGMA index_info("${idx.name}")`)
              .all()
              .sort((a, b) => a.seqno - b.seqno)
              .map((c) => c.name);
            return { name: idx.name, columns: cols };
          })
          .sort((a, b) => a.name.localeCompare(b.name));
      }

      it('creates the (tenant_id, created_at, id) index and is idempotent when run twice', async () => {
        if (backend === 'postgres') {
          schema = await createPgTestSchema(getTestDatabaseUrl()!, 'audit_logs_idx');
          client = await schema.createClient({ env: {} });
        } else {
          client = await createDbClient({
            backend: 'sqlite',
            sqlitePath: ':memory:',
            assertHa: false,
          });
        }

        const migrations = [...coreMigrations, ...auditMigrations];
        const first = await migrateTestSchema(client, schema, migrations);
        expect(first.applied).toEqual([...new Set(migrations.map((m) => m.id))]);

        const indexesAfterFirst = await getAuditLogIndexes(client);
        const tenantIdx = indexesAfterFirst.find(
          (idx) =>
            idx.columns.length === 3 &&
            idx.columns[0] === 'tenant_id' &&
            idx.columns[1] === 'created_at' &&
            idx.columns[2] === 'id',
        );
        expect(tenantIdx).toBeDefined();

        const second = await migrateTestSchema(client, schema, migrations);
        expect(second.applied).toEqual([]);
        expect(second.skipped).toEqual(migrations.map((m) => m.id));

        const indexesAfterSecond = await getAuditLogIndexes(client);
        expect(indexesAfterSecond).toEqual(indexesAfterFirst);
      });
    },
  );
}
