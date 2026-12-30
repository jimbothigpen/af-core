import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import BetterSqlite from 'better-sqlite3';
import { buildSync } from 'esbuild';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDbClient, resolveBackend, resolveSqlitePath, type SqliteDbClient } from '../../src/db/client.js';
import { corePgTables, coreSqliteTables, createDbSingleton, pendingMigrations } from '../../src/db/index.js';
import {
  apiKeysMigrations,
  auditMigrations,
  coreMigrations,
  runAdvisoryMigrations,
  usersMigrations,
  type Migration,
} from '../../src/db/migrate.js';
import type { DbClient } from '../../src/db/client.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

let dir: string;
let client: SqliteDbClient | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'af-core-db-'));
});

afterEach(() => {
  client?.close();
  client = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function sqliteEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { DATA_DIR: dir, ...extra };
}

describe('resolveBackend', () => {
  it('selects postgres whenever DATABASE_URL is set', () => {
    expect(resolveBackend({ DATABASE_URL: 'postgres://u:p@localhost:5432/db' })).toBe('postgres');
  });

  it('honours DATABASE_URL_FILE', () => {
    const path = join(dir, 'url');
    writeFileSync(path, 'postgres://u:p@localhost:5432/db\n');
    expect(resolveBackend({ DATABASE_URL_FILE: path })).toBe('postgres');
  });

  it('selects postgres when DB_BACKEND=postgres, pg, or postgresql', () => {
    expect(resolveBackend({ DB_BACKEND: 'postgres' })).toBe('postgres');
    expect(resolveBackend({ DB_BACKEND: 'pg' })).toBe('postgres');
    expect(resolveBackend({ DB_BACKEND: 'postgresql' })).toBe('postgres');
    expect(resolveBackend({ DB_BACKEND: 'PostgreSQL' })).toBe('postgres');
  });

  it('honours DB_BACKEND_FILE', () => {
    const path = join(dir, 'backend');
    writeFileSync(path, 'postgresql\n');
    expect(resolveBackend({ DB_BACKEND_FILE: path })).toBe('postgres');
  });

  it('accepts pg and postgresql in options.backend', () => {
    expect(resolveBackend({}, { backend: 'pg' })).toBe('postgres');
    expect(resolveBackend({}, { backend: 'postgresql' })).toBe('postgres');
  });

  it('selects postgres when connection parts are set and rejects sqlite with parts', () => {
    expect(resolveBackend({ DB_HOST: 'localhost', DB_NAME: 'app' })).toBe('postgres');
    expect(resolveBackend({}, { host: 'localhost', database: 'app' })).toBe('postgres');
    expect(() => resolveBackend({ DB_HOST: 'localhost', DB_BACKEND: 'sqlite' })).toThrow(/sqlite/i);
  });

  it('falls back to sqlite by default', () => {
    expect(resolveBackend({})).toBe('sqlite');
    expect(resolveBackend({ DB_BACKEND: 'sqlite' })).toBe('sqlite');
  });

  it('throws when DATABASE_URL is set together with DB_BACKEND=sqlite', () => {
    expect(() =>
      resolveBackend({ DATABASE_URL: 'postgres://u:p@localhost:5432/db', DB_BACKEND: 'sqlite' }),
    ).toThrow(/DATABASE_URL.*sqlite|sqlite.*DATABASE_URL/i);

    const path = join(dir, 'url');
    writeFileSync(path, 'postgres://u:p@localhost:5432/db\n');
    expect(() => resolveBackend({ DATABASE_URL_FILE: path, DB_BACKEND: 'sqlite' })).toThrow(
      /DATABASE_URL.*sqlite|sqlite.*DATABASE_URL/i,
    );
  });

  it('throws on an unknown backend', () => {
    expect(() => resolveBackend({ DB_BACKEND: 'mysql' })).toThrow(/mysql|unknown/i);
  });

  it('lets options.backend win over the environment', () => {
    expect(resolveBackend({ DATABASE_URL: 'postgres://u:p@localhost:5432/db' }, { backend: 'sqlite' })).toBe('sqlite');
    expect(resolveBackend({ DB_BACKEND: 'postgres' }, { backend: 'sqlite' })).toBe('sqlite');
    expect(
      resolveBackend(
        { DATABASE_URL: 'postgres://u:p@localhost:5432/db', DB_BACKEND: 'sqlite' },
        { backend: 'postgres' },
      ),
    ).toBe('postgres');
  });
});

describe('resolveSqlitePath', () => {
  it('places the database under DATA_DIR/data/db.sqlite', () => {
    expect(resolveSqlitePath({ DATA_DIR: '/var/lib/app' })).toBe('/var/lib/app/data/db.sqlite');
  });

  it('accepts an explicit override', () => {
    expect(resolveSqlitePath({}, { sqlitePath: join(dir, 'custom.sqlite') })).toBe(join(dir, 'custom.sqlite'));
  });

  it('keeps :memory: in memory without resolving to a filesystem path', () => {
    expect(resolveSqlitePath({}, { sqlitePath: ':memory:' })).toBe(':memory:');
  });
});

describe('createDbClient (sqlite)', () => {
  it('creates a WAL database with foreign keys and busy timeout enabled', async () => {
    client = (await createDbClient({ env: sqliteEnv() })) as SqliteDbClient;

    expect(client.backend).toBe('sqlite');
    expect(client.path).toBe(join(dir, 'data', 'db.sqlite'));
    expect(existsSync(client.path)).toBe(true);
    expect(client.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(client.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(client.sqlite.pragma('busy_timeout', { simple: true })).toBe(5000);
  });

  it('closes the SQLite handle and rethrows when pragma setup fails', async () => {
    const error = new Error('pragma setup failed');
    const close = vi.spyOn(BetterSqlite.prototype, 'close');
    const pragma = vi.spyOn(BetterSqlite.prototype, 'pragma').mockImplementationOnce(() => {
      throw error;
    });

    try {
      await expect(createDbClient({ env: sqliteEnv() })).rejects.toBe(error);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      pragma.mockRestore();
      close.mockRestore();
    }
  });

  it('never touches SQLite when DB_BACKEND=postgres', async () => {
    const env = sqliteEnv({ DB_BACKEND: 'postgres' });
    await expect(createDbClient({ env })).rejects.toThrow(/DATABASE_URL/);
    expect(existsSync(join(dir, 'data', 'db.sqlite'))).toBe(false);
  });

  it('never touches SQLite when DATABASE_URL is set', async () => {
    // Point at an unreachable port: constructing the PG client (lazy pool) must
    // still not create the SQLite file.
    const env = sqliteEnv({ DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db' });
    const pg = await createDbClient({ env, poolMax: 1 });
    expect(pg.backend).toBe('postgres');
    if (pg.backend === 'postgres') await pg.close();
    expect(existsSync(join(dir, 'data', 'db.sqlite'))).toBe(false);
  });

  it('opens :memory: in memory without creating a file on disk', async () => {
    client = (await createDbClient({ env: {}, sqlitePath: ':memory:' })) as SqliteDbClient;
    expect(client.backend).toBe('sqlite');
    expect(client.path).toBe(':memory:');
    expect(client.sqlite.name).toBe(':memory:');
  });

  it('uses options.backend over environment DATABASE_URL', async () => {
    client = (await createDbClient({
      env: sqliteEnv({ DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db' }),
      backend: 'sqlite',
      sqlitePath: ':memory:',
    })) as SqliteDbClient;
    expect(client.backend).toBe('sqlite');
    expect(client.path).toBe(':memory:');
  });

  it('requires assertHa: false to bypass HA check, even for :memory:', async () => {
    await expect(
      createDbClient({ env: sqliteEnv({ REPLICAS: '2' }), sqlitePath: ':memory:' }),
    ).rejects.toThrow(/sqlite/i);

    client = (await createDbClient({
      env: sqliteEnv({ HA_MODE: 'true', REPLICAS: '2' }),
      sqlitePath: ':memory:',
      assertHa: false,
    })) as SqliteDbClient;
    expect(client.backend).toBe('sqlite');
  });

  it('opens the same new SQLite file from 8 concurrent processes across 5 rounds without SQLITE_BUSY', async () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const coreRoot = resolve(testDir, '../..');
    const workerEntry = join(dir, 'concurrent-open.ts');
    const workerOut = join(dir, 'concurrent-open.mjs');

    writeFileSync(
      workerEntry,
      `
import { createDbClient, type SqliteDbClient } from ${JSON.stringify(resolve(coreRoot, 'src/db/client.js'))};

async function main() {
  const [sqlitePath] = process.argv.slice(2);
  await new Promise<void>((resolveGo) => {
    process.once('message', () => resolveGo());
    process.send?.('ready');
  });
  const client = (await createDbClient({
    backend: 'sqlite',
    sqlitePath,
    assertHa: false,
  })) as SqliteDbClient;
  try {
    const journalMode = client.sqlite.pragma('journal_mode', { simple: true });
    const busyTimeout = client.sqlite.pragma('busy_timeout', { simple: true });
    if (journalMode !== 'wal' || busyTimeout !== 5000) {
      throw new Error(\`unexpected pragmas: journal_mode=\${String(journalMode)} busy_timeout=\${String(busyTimeout)}\`);
    }
  } finally {
    client.close();
  }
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

    const runRound = async (dbPath: string): Promise<void> => {
      const children: ReturnType<typeof spawn>[] = [];
      const readyPromises: Promise<void>[] = [];
      const donePromises: Promise<void>[] = [];

      for (let i = 0; i < 8; i += 1) {
        const child = spawn(process.execPath, [workerOut, dbPath], {
          cwd: coreRoot,
          stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        });
        children.push(child);
        let stderr = '';
        child.stderr?.on('data', (d) => {
          stderr += String(d);
        });
        readyPromises.push(
          new Promise<void>((resolveReady, rejectReady) => {
            child.once('message', (msg) => {
              if (msg === 'ready') resolveReady();
            });
            child.once('error', rejectReady);
            child.once('close', (code) => {
              rejectReady(new Error(`child exited before ready (${code}): ${stderr}`));
            });
          }),
        );
        donePromises.push(
          new Promise<void>((resolveDone, rejectDone) => {
            child.once('error', rejectDone);
            child.once('close', (code) => {
              if (code === 0) {
                resolveDone();
              } else {
                rejectDone(new Error(`child exited ${code}: ${stderr}`));
              }
            });
          }),
        );
      }

      await Promise.all(readyPromises);
      for (const child of children) {
        child.send('go');
      }
      await Promise.all(donePromises);
    };

    for (let round = 0; round < 5; round += 1) {
      const dbPath = join(dir, `concurrent-${round}.sqlite`);
      await runRound(dbPath);
    }
  }, 30_000);

  it('sets busy_timeout before journal_mode and skips journal_mode = WAL when already in WAL mode', async () => {
    const calls: string[] = [];
    const origPragma = BetterSqlite.prototype.pragma;
    const pragma = vi.spyOn(BetterSqlite.prototype, 'pragma').mockImplementation(function (
      this: BetterSqlite.Database,
      sql: string,
      options?: BetterSqlite.PragmaOptions,
    ) {
      calls.push(sql);
      if (sql === 'journal_mode') {
        return 'wal';
      }
      return origPragma.call(this, sql, options);
    });

    try {
      client = (await createDbClient({ env: sqliteEnv() })) as SqliteDbClient;
      expect(calls.indexOf('busy_timeout = 5000')).toBeGreaterThanOrEqual(0);
      expect(calls.indexOf('journal_mode')).toBeGreaterThan(calls.indexOf('busy_timeout = 5000'));
      expect(calls).not.toContain('journal_mode = WAL');
    } finally {
      pragma.mockRestore();
    }
  });

  it('retries journal_mode = WAL on SQLITE_BUSY and succeeds when the lock clears', async () => {
    const origPragma = BetterSqlite.prototype.pragma;
    let walAttempts = 0;
    const pragma = vi.spyOn(BetterSqlite.prototype, 'pragma').mockImplementation(function (
      this: BetterSqlite.Database,
      sql: string,
      options?: BetterSqlite.PragmaOptions,
    ) {
      if (sql === 'journal_mode = WAL') {
        walAttempts += 1;
        if (walAttempts < 3) {
          const err = new Error('database is locked') as Error & { code?: string };
          err.code = 'SQLITE_BUSY';
          throw err;
        }
      }
      return origPragma.call(this, sql, options);
    });

    try {
      client = (await createDbClient({ env: sqliteEnv() })) as SqliteDbClient;
      expect(walAttempts).toBe(3);
      expect(client.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    } finally {
      pragma.mockRestore();
    }
  });

  it('closes the SQLite handle and throws after 5 s of SQLITE_BUSY on journal_mode = WAL', async () => {
    vi.useFakeTimers();
    const origPragma = BetterSqlite.prototype.pragma;
    const busyError = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    const close = vi.spyOn(BetterSqlite.prototype, 'close');
    const pragma = vi.spyOn(BetterSqlite.prototype, 'pragma').mockImplementation(function (
      this: BetterSqlite.Database,
      sql: string,
      options?: BetterSqlite.PragmaOptions,
    ) {
      if (sql === 'journal_mode = WAL') {
        throw busyError;
      }
      return origPragma.call(this, sql, options);
    });

    try {
      const promise = createDbClient({ env: sqliteEnv() });
      const assertion = expect(promise).rejects.toBe(busyError);
      await vi.advanceTimersByTimeAsync(5100);
      await assertion;
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      pragma.mockRestore();
      close.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('runAdvisoryMigrations (sqlite)', () => {
  it('applies all core migrations and creates the shared tables', async () => {
    client = (await createDbClient({ env: sqliteEnv() })) as SqliteDbClient;
    const result = await runAdvisoryMigrations(client);

    expect(result.applied).toEqual(coreMigrations.map((m) => m.id));
    expect(result.skipped).toEqual([]);

    const tables = client.sqlite
      .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name);
    for (const table of ['app_config', 'users', 'local_users', 'user_sessions', 'api_keys', 'audit_logs', 'ran_migrations']) {
      expect(tables).toContain(table);
    }
    expect(corePgTables.localUsers).toBeDefined();
    expect(coreSqliteTables.localUsers).toBeDefined();
  });

  it('enforces (tenant_id, username) uniqueness on local_users across tenants', async () => {
    client = (await createDbClient({ env: sqliteEnv() })) as SqliteDbClient;
    await runAdvisoryMigrations(client);

    const insert = client.sqlite.prepare(
      'INSERT INTO local_users (id, tenant_id, username, password_hash, role, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const now = Date.now();
    insert.run('u1', 'tenant-a', 'alice', 'hash-a', 'user', 1, now, now);
    insert.run('u2', 'tenant-b', 'alice', 'hash-b', 'admin', 1, now, now);

    expect(() => insert.run('u3', 'tenant-a', 'alice', 'hash-c', 'user', 1, now, now)).toThrow(/UNIQUE/);
  });

  it('is idempotent across repeated boots', async () => {
    client = (await createDbClient({ env: sqliteEnv() })) as SqliteDbClient;

    const first = await runAdvisoryMigrations(client);
    const second = await runAdvisoryMigrations(client);

    expect(first.applied).toHaveLength(coreMigrations.length);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(coreMigrations.map((m) => m.id));

    const rows = client.sqlite.prepare('SELECT COUNT(*) AS n FROM ran_migrations').get() as { n: number };
    expect(rows.n).toBe(coreMigrations.length);
  });

  it('is idempotent across separate connections to the same file', async () => {
    client = (await createDbClient({ env: sqliteEnv() })) as SqliteDbClient;
    await runAdvisoryMigrations(client);
    client.close();

    const reopened = (await createDbClient({ env: sqliteEnv() })) as SqliteDbClient;
    try {
      const result = await runAdvisoryMigrations(reopened);
      expect(result.applied).toEqual([]);
      expect(result.skipped).toHaveLength(coreMigrations.length);
    } finally {
      reopened.close();
    }
    client = undefined;
  });

  it('enforces foreign keys on the migrated schema', async () => {
    client = (await createDbClient({ env: sqliteEnv() })) as SqliteDbClient;
    await runAdvisoryMigrations(client);

    expect(() =>
      client!.sqlite
        .prepare(
          'INSERT INTO api_keys (id, user_id, name, key_prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run('k1', 'missing-user', 'n', 'af_', 'h', Date.now()),
    ).toThrow(/FOREIGN KEY/);
  });

  it('records a custom migration set in order', async () => {
    client = (await createDbClient({ env: sqliteEnv() })) as SqliteDbClient;
    const migrations = [
      { id: '0001_custom', pg: [], sqlite: ['CREATE TABLE custom_one (id text PRIMARY KEY)'] },
      { id: '0002_custom', pg: [], sqlite: ['CREATE TABLE custom_two (id text PRIMARY KEY)'] },
    ];

    const result = await runAdvisoryMigrations(client, { migrations });
    expect(result.applied).toEqual(['0001_custom', '0002_custom']);

    const order = client.sqlite
      .prepare<[], { id: string }>('SELECT id FROM ran_migrations ORDER BY applied_at, rowid')
      .all()
      .map((row) => row.id);
    expect(order).toEqual(['0001_custom', '0002_custom']);
  });

  it('upgrades from 0001_core_tables to latest (0002 + 0003) and is idempotent on rerun', async () => {
    client = (await createDbClient({ env: sqliteEnv() })) as SqliteDbClient;
    const only0001 = coreMigrations.filter((m) => m.id === '0001_core_tables');
    const first = await runAdvisoryMigrations(client, { migrations: only0001 });
    expect(first.applied).toEqual(['0001_core_tables']);

    const upgrade = await runAdvisoryMigrations(client);
    expect(upgrade.applied).toEqual(coreMigrations.map((m) => m.id).filter((id) => id !== '0001_core_tables'));
    expect(upgrade.skipped).toEqual(['0001_core_tables']);

    const again = await runAdvisoryMigrations(client);
    expect(again.applied).toEqual([]);
    expect(again.skipped).toEqual(coreMigrations.map((m) => m.id));

    const cols = client.sqlite
      .prepare<[], { name: string }>('PRAGMA table_info(local_users)')
      .all()
      .map((c) => c.name);
    expect(cols).toContain('password_changed_at');
    expect(cols).toContain('session_version');
  });

  it('upgrades an existing 0002_local_users schema with 0003_local_user_revocation and backfills session_version=1', async () => {
    client = (await createDbClient({ env: sqliteEnv() })) as SqliteDbClient;
    const pre0003 = coreMigrations.filter((m) => m.id !== '0003_local_user_revocation');
    await runAdvisoryMigrations(client, { migrations: pre0003 });

    const now = Date.now();
    client.sqlite
      .prepare(
        'INSERT INTO local_users (id, tenant_id, username, password_hash, role, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('u-pre', 'default', 'legacy', 'hash', 'admin', 1, now, now);

    const upgrade = await runAdvisoryMigrations(client);
    expect(upgrade.applied).toEqual(['0003_local_user_revocation']);
    expect(upgrade.skipped).toEqual(coreMigrations.map((m) => m.id).filter((id) => id !== '0003_local_user_revocation'));

    const row = client.sqlite
      .prepare<[string], { session_version: number; password_changed_at: number | null }>(
        'SELECT session_version, password_changed_at FROM local_users WHERE id = ?',
      )
      .get('u-pre');
    expect(row).toEqual({ session_version: 1, password_changed_at: null });

    const rerun = await runAdvisoryMigrations(client);
    expect(rerun.applied).toEqual([]);
    expect(rerun.skipped).toEqual(coreMigrations.map((m) => m.id));
  });

  it('handles upgrading when 0002_local_users was initially skipped and reruns idempotently', async () => {
    client = (await createDbClient({ env: sqliteEnv() })) as SqliteDbClient;
    const without0002 = coreMigrations.filter((m) => m.id !== '0002_local_users');
    const first = await runAdvisoryMigrations(client, { migrations: without0002 });
    expect(first.applied).toEqual(without0002.map((m) => m.id));

    const upgrade = await runAdvisoryMigrations(client);
    expect(upgrade.applied).toEqual(['0002_local_users']);

    const again = await runAdvisoryMigrations(client);
    expect(again.applied).toEqual([]);
    expect(again.skipped).toEqual(coreMigrations.map((m) => m.id));
  });

  it('exposes extended shared columns on Drizzle tables and supports opt-in migrations', async () => {
    expect(corePgTables.usersExtended.issuer).toBeDefined();
    expect(corePgTables.usersExtended.oidcSubject).toBeDefined();
    expect(corePgTables.usersExtended.groups).toBeDefined();
    expect(corePgTables.usersExtended.sessionVersion).toBeDefined();
    expect(corePgTables.usersExtended.preferences).toBeDefined();
    expect(corePgTables.usersExtended.lastLoginAt).toBeDefined();
    expect(corePgTables.apiKeysExtended.scopes).toBeDefined();
    expect(corePgTables.apiKeysExtended.expiresAt).toBeDefined();
    expect(corePgTables.apiKeysExtended.createdBy).toBeDefined();
    expect(corePgTables.apiKeysExtended.hashKind).toBeDefined();
    expect(corePgTables.auditLogsExtended.ip).toBeDefined();
    expect(corePgTables.auditLogsExtended.userAgent).toBeDefined();
    expect(corePgTables.auditLogsExtended.detailData).toBeDefined();

    client = (await createDbClient({ env: sqliteEnv() })) as SqliteDbClient;
    await runAdvisoryMigrations(client, {
      migrations: [...coreMigrations, ...usersMigrations, ...apiKeysMigrations, ...auditMigrations],
    });

    const now = new Date();
    await client.db.insert(coreSqliteTables.usersExtended).values({
      id: 'u-ext',
      email: null,
      issuer: 'https://idp.example',
      oidcSubject: 'sub-ext',
      groups: ["admins"],
      sessionVersion: 2,
      preferences: { theme: "dark" },
      lastLoginAt: now,
      tenantId: 'tenant-x',
    });
    const [u] = await client.db.select().from(coreSqliteTables.usersExtended);
    expect(u?.email).toBeNull();
    expect(u?.issuer).toBe('https://idp.example');
    expect(u?.oidcSubject).toBe('sub-ext');
    expect(u?.groups).toEqual(["admins"]);
    expect(u?.sessionVersion).toBe(2);
    expect(u?.preferences).toEqual({ theme: "dark" });

    await client.db.insert(coreSqliteTables.apiKeysExtended).values({
      id: 'k-ext',
      userId: 'u-ext',
      name: 'service-key',
      keyHash: 'hash-ext',
      keyPrefix: 'af_',
      scopes: ["read", "write"],
      expiresAt: now,
      createdBy: 'u-ext',
      hashKind: 'sha256',
      tenantId: 'tenant-x',
    });
    const [k] = await client.db.select().from(coreSqliteTables.apiKeysExtended);
    expect(k?.scopes).toEqual(["read", "write"]);
    expect(k?.createdBy).toBe('u-ext');
    expect(k?.hashKind).toBe('sha256');

    await client.db.insert(coreSqliteTables.auditLogsExtended).values({
      id: 'a-ext',
      action: 'key.create',
      ip: '127.0.0.1',
      userAgent: 'af-cli/1.0',
      detailData: { keyId: "k-ext" },
      tenantId: 'tenant-x',
    });
    const [a] = await client.db.select().from(coreSqliteTables.auditLogsExtended);
    expect(a?.ip).toBe('127.0.0.1');
    expect(a?.userAgent).toBe('af-cli/1.0');
    expect(a?.detailData).toEqual({ keyId: "k-ext" });
  });
});

describe('createDbClient (postgres pool options & errors)', () => {
  afterEach(() => {
    vi.doUnmock('pg');
    vi.resetModules();
    vi.restoreAllMocks();
  });

  async function setupPgMock() {
    const poolConfigs: Record<string, unknown>[] = [];
    const pools: Array<EventEmitter & { end: ReturnType<typeof vi.fn> }> = [];

    class MockPool extends EventEmitter {
      end = vi.fn().mockResolvedValue(undefined);
      constructor(config: Record<string, unknown>) {
        super();
        poolConfigs.push(config);
        pools.push(this);
      }
    }

    vi.resetModules();
    vi.doMock('pg', () => ({ default: { Pool: MockPool }, Pool: MockPool }));
    const mod = await import('../../src/db/client.js');
    return { createPgClientMod: mod.createDbClient, poolConfigs, pools };
  }

  it('passes default pool limits to pg.Pool', async () => {
    const { createPgClientMod, poolConfigs } = await setupPgMock();
    const pgClient = await createPgClientMod({
      env: { DATABASE_URL: 'postgres://u:p@localhost:5432/app' },
    });
    expect(pgClient.backend).toBe('postgres');
    expect(poolConfigs).toHaveLength(1);
    expect(poolConfigs[0]).toMatchObject({
      connectionString: 'postgres://u:p@localhost:5432/app',
      max: 10,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 30000,
    });
    expect(poolConfigs[0]).not.toHaveProperty('statement_timeout');
    expect(poolConfigs[0]).not.toHaveProperty('ssl');
    if (pgClient.backend === 'postgres') await pgClient.close();
  });

  it('passes options.pool and keeps poolMax working', async () => {
    const { createPgClientMod, poolConfigs } = await setupPgMock();
    const clientWithPoolMax = await createPgClientMod({
      env: { DATABASE_URL: 'postgres://u:p@localhost:5432/app', DB_POOL_MAX: '5' },
      poolMax: 12,
    });
    expect(poolConfigs[0]).toMatchObject({ max: 12 });
    if (clientWithPoolMax.backend === 'postgres') await clientWithPoolMax.close();

    const clientWithPoolOpts = await createPgClientMod({
      env: {
        DATABASE_URL: 'postgres://u:p@localhost:5432/app',
        DB_POOL_MAX: '5',
        DB_CONNECT_TIMEOUT_MS: '2000',
        DB_IDLE_TIMEOUT_MS: '4000',
        DB_STATEMENT_TIMEOUT_MS: '1500',
        DB_SSL: 'disable',
      },
      poolMax: 12,
      pool: {
        max: 25,
        connectTimeoutMs: 3000,
        idleTimeoutMs: 6000,
        statementTimeoutMs: 5000,
        ssl: 'require',
      },
    } as never);
    expect(poolConfigs[1]).toMatchObject({
      max: 25,
      connectionTimeoutMillis: 3000,
      idleTimeoutMillis: 6000,
      statement_timeout: 5000,
      ssl: { rejectUnauthorized: false },
    });
    if (clientWithPoolOpts.backend === 'postgres') await clientWithPoolOpts.close();
  });

  it('reads pool limits and SSL settings from environment including DB_SSL_CA_FILE', async () => {
    const { createPgClientMod, poolConfigs } = await setupPgMock();
    const caPath = join(dir, 'ca.pem');
    writeFileSync(caPath, '---BEGIN CERTIFICATE---\nFAKE\n---END CERTIFICATE---\n');

    const pgClient = await createPgClientMod({
      env: {
        DATABASE_URL: 'postgres://u:p@localhost:5432/app',
        DB_POOL_MAX: '15',
        DB_CONNECT_TIMEOUT_MS: '2500',
        DB_IDLE_TIMEOUT_MS: '45000',
        DB_STATEMENT_TIMEOUT_MS: '8000',
        DB_SSL: 'verify-full',
        DB_SSL_CA_FILE: caPath,
      },
    });
    expect(poolConfigs[0]).toMatchObject({
      max: 15,
      connectionTimeoutMillis: 2500,
      idleTimeoutMillis: 45000,
      statement_timeout: 8000,
      ssl: {
        rejectUnauthorized: true,
        ca: '---BEGIN CERTIFICATE---\nFAKE\n---END CERTIFICATE---\n',
      },
    });
    if (pgClient.backend === 'postgres') await pgClient.close();

    const disabledClient = await createPgClientMod({
      env: {
        DATABASE_URL: 'postgres://u:p@localhost:5432/app',
        DB_SSL: 'disable',
      },
    });
    expect(poolConfigs[1]).toMatchObject({ ssl: false });
    if (disabledClient.backend === 'postgres') await disabledClient.close();

    await expect(
      createPgClientMod({
        env: { DATABASE_URL: 'postgres://u:p@localhost:5432/app', DB_SSL: 'bogus' },
      }),
    ).rejects.toThrow(/DB_SSL/);
  });

  it('supports connection parts from options and env/_FILE and rejects mixing parts with address', async () => {
    const { createPgClientMod, poolConfigs } = await setupPgMock();
    const passFile = join(dir, 'db-pass');
    writeFileSync(passFile, 's3cr3t\n');

    const envPartsClient = await createPgClientMod({
      env: {
        DB_HOST: 'pg.example.test',
        DB_PORT: '5433',
        DB_NAME: 'appdb',
        DB_USER: 'appuser',
        DB_PASSWORD_FILE: passFile,
      },
    });
    expect(poolConfigs[0]).toMatchObject({
      host: 'pg.example.test',
      port: 5433,
      database: 'appdb',
      user: 'appuser',
      password: 's3cr3t',
    });
    expect(poolConfigs[0]).not.toHaveProperty('connectionString');
    if (envPartsClient.backend === 'postgres') await envPartsClient.close();

    const optsPartsClient = await createPgClientMod({
      env: { DB_HOST: 'ignored.example.test' },
      host: 'opt.example.test',
      port: 5434,
      database: 'optdb',
      user: 'optuser',
      password: 'optpassword',
    } as never);
    expect(poolConfigs[1]).toMatchObject({
      host: 'opt.example.test',
      port: 5434,
      database: 'optdb',
      user: 'optuser',
      password: 'optpassword',
    });
    if (optsPartsClient.backend === 'postgres') await optsPartsClient.close();

    await expect(
      createPgClientMod({
        env: {
          DATABASE_URL: 'postgres://u:p@localhost:5432/app',
          DB_HOST: 'pg.example.test',
        },
      }),
    ).rejects.toThrow(/DATABASE_URL|address|parts/i);

    await expect(
      createPgClientMod({
        databaseUrl: 'postgres://u:p@localhost:5432/app',
        host: 'pg.example.test',
      } as never),
    ).rejects.toThrow(/DATABASE_URL|address|parts/i);
  });

  it('attaches error listeners to both pools so emitted errors do not throw and call onPoolError', async () => {
    const { createPgClientMod, pools } = await setupPgMock();
    const onPoolError = vi.fn();

    const pgClient = await createPgClientMod({
      env: {
        DATABASE_URL: 'postgres://u:p@localhost:5432/primary',
        DATABASE_READ_URL: 'postgres://u:p@localhost:5432/replica',
      },
      onPoolError,
    } as never);

    expect(pools).toHaveLength(2);
    const primaryErr = new Error('idle primary lost');
    const readErr = new Error('idle replica lost');
    expect(() => pools[0]!.emit('error', primaryErr)).not.toThrow();
    expect(() => pools[1]!.emit('error', readErr)).not.toThrow();
    expect(onPoolError).toHaveBeenCalledTimes(2);
    expect(onPoolError).toHaveBeenNthCalledWith(1, primaryErr, 'primary');
    expect(onPoolError).toHaveBeenNthCalledWith(2, readErr, 'read');
    if (pgClient.backend === 'postgres') await pgClient.close();

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const defaultClient = await createPgClientMod({
      env: { DATABASE_URL: 'postgres://u:p@localhost:5432/primary' },
    });
    expect(() => pools[2]!.emit('error', new Error('idle lost without handler'))).not.toThrow();
    expect(warnSpy).toHaveBeenCalled();
    if (defaultClient.backend === 'postgres') await defaultClient.close();
  });

  it('throws when DB_SSL or pool.ssl is set together with SSL params in the main or read address', async () => {
    const { createPgClientMod, pools } = await setupPgMock();

    for (const param of ['sslmode=disable', 'ssl=true', 'sslrootcert=/ca.pem', 'sslcert=/cert.pem', 'sslkey=/key.pem']) {
      const paramName = param.split('=')[0]!;
      await expect(
        createPgClientMod({
          env: {
            DATABASE_URL: `postgres://u:p@localhost:5432/app?${param}`,
            DB_SSL: 'verify-full',
          },
        }),
      ).rejects.toThrow(new RegExp(`DB_SSL.*${paramName}|${paramName}.*DB_SSL`, 'i'));

      await expect(
        createPgClientMod({
          env: {
            DATABASE_URL: `postgres://u:p@localhost:5432/app?${param}`,
          },
          pool: { ssl: 'require' },
        }),
      ).rejects.toThrow(new RegExp(`pool\\.ssl.*${paramName}|${paramName}.*pool\\.ssl`, 'i'));

      await expect(
        createPgClientMod({
          env: {
            DATABASE_URL: 'postgres://u:p@localhost:5432/primary',
            DATABASE_READ_URL: `postgres://u:p@localhost:5432/replica?${param}`,
            DB_SSL: 'require',
          },
        }),
      ).rejects.toThrow(new RegExp(`DB_SSL.*${paramName}|${paramName}.*DB_SSL`, 'i'));

      await expect(
        createPgClientMod({
          env: {
            DATABASE_URL: 'postgres://u:p@localhost:5432/primary',
          },
          readUrl: `postgres://u:p@localhost:5432/replica?${param}`,
          pool: { ssl: false },
        }),
      ).rejects.toThrow(new RegExp(`pool\\.ssl.*${paramName}|${paramName}.*pool\\.ssl`, 'i'));
    }

    await expect(
      createPgClientMod({
        env: {
          DATABASE_URL: 'host=localhost dbname=app sslmode=disable',
          DB_SSL: 'require',
        },
      }),
    ).rejects.toThrow(/DB_SSL.*sslmode|sslmode.*DB_SSL/i);

    expect(pools).toHaveLength(0);
  });

  it('configures DB_SSL=require with DB_SSL_CA_FILE to verify CA without hostname check, and without CA as before', async () => {
    const { createPgClientMod, poolConfigs } = await setupPgMock();
    const caPath = join(dir, 'require-ca.pem');
    const caPem = '---BEGIN CERTIFICATE---\nREQUIRE-CA\n---END CERTIFICATE---\n';
    writeFileSync(caPath, caPem);

    const withCa = await createPgClientMod({
      env: {
        DATABASE_URL: 'postgres://u:p@localhost:5432/app',
        DB_SSL: 'require',
        DB_SSL_CA_FILE: caPath,
      },
    });
    const sslWithCa = poolConfigs[0]?.ssl as {
      rejectUnauthorized?: boolean;
      ca?: string;
      checkServerIdentity?: (host: string, cert: unknown) => Error | undefined;
    };
    expect(sslWithCa).toMatchObject({
      rejectUnauthorized: true,
      ca: caPem,
    });
    expect(typeof sslWithCa.checkServerIdentity).toBe('function');
    expect(sslWithCa.checkServerIdentity?.('wrong.example.test', {})).toBeUndefined();
    if (withCa.backend === 'postgres') await withCa.close();

    const poolOptWithCa = await createPgClientMod({
      env: {
        DATABASE_URL: 'postgres://u:p@localhost:5432/app',
        DB_SSL_CA_FILE: caPath,
      },
      pool: { ssl: 'require' },
    });
    const poolSslWithCa = poolConfigs[1]?.ssl as typeof sslWithCa;
    expect(poolSslWithCa).toMatchObject({
      rejectUnauthorized: true,
      ca: caPem,
    });
    expect(typeof poolSslWithCa.checkServerIdentity).toBe('function');
    if (poolOptWithCa.backend === 'postgres') await poolOptWithCa.close();

    const withoutCa = await createPgClientMod({
      env: {
        DATABASE_URL: 'postgres://u:p@localhost:5432/app',
        DB_SSL: 'require',
      },
    });
    expect(poolConfigs[2]?.ssl).toEqual({ rejectUnauthorized: false });
    if (withoutCa.backend === 'postgres') await withoutCa.close();
  });

  it('allows sslmode in the address when neither DB_SSL nor pool.ssl is set', async () => {
    const { createPgClientMod, poolConfigs } = await setupPgMock();

    const pgClient = await createPgClientMod({
      env: {
        DATABASE_URL: 'postgres://u:p@localhost:5432/primary?sslmode=disable',
        DATABASE_READ_URL: 'postgres://u:p@localhost:5432/replica?sslmode=require',
      },
    });
    expect(poolConfigs).toHaveLength(2);
    expect(poolConfigs[0]).toMatchObject({
      connectionString: 'postgres://u:p@localhost:5432/primary?sslmode=disable',
    });
    expect(poolConfigs[0]).not.toHaveProperty('ssl');
    expect(poolConfigs[1]).toMatchObject({
      connectionString: 'postgres://u:p@localhost:5432/replica?sslmode=require',
    });
    expect(poolConfigs[1]).not.toHaveProperty('ssl');
    if (pgClient.backend === 'postgres') await pgClient.close();
  });
});

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(`migration callbacks (${backend})`, () => {
    let db: DbClient;
    let schema: PgTestSchema | undefined;

    beforeEach(async () => {
      if (backend === 'postgres') {
        schema = await createPgTestSchema(getTestDatabaseUrl()!, 'migration_callbacks');
        db = await schema.createClient({ env: {} });
      } else {
        db = await createDbClient({ env: {}, sqlitePath: ':memory:' });
      }
    });

    afterEach(async () => {
      await db?.close();
      await schema?.drop();
    });

    async function rows(statement: string): Promise<Record<string, unknown>[]> {
      return db.backend === 'postgres' ? (await db.pool.query(statement)).rows : db.sqlite.prepare(statement).all() as Record<string, unknown>[];
    }

    const setup: Migration = {
      id: 'setup',
      pg: ['CREATE TABLE values_to_convert (value text)', "INSERT INTO values_to_convert VALUES ('old')"],
      sqlite: ['CREATE TABLE values_to_convert (value text)', "INSERT INTO values_to_convert VALUES ('old')"],
    };

    it('runs code after SQL on the transaction handle and records it only once', async () => {
      const env = { MIGRATION_VALUE: 'converted' };
      const run = vi.fn<NonNullable<Migration['run']>>((tx, context) => {
        expect(context).toEqual({ backend, env });
        if (tx.backend === 'postgres') {
          return tx.client.query('UPDATE values_to_convert SET value = $1', [context.env.MIGRATION_VALUE]).then(() => undefined);
        }
        tx.sqlite.prepare('UPDATE values_to_convert SET value = ?').run(context.env.MIGRATION_VALUE);
      });
      const migrations = [{ ...setup, run }];
      expect(await runAdvisoryMigrations(db, { migrations, env })).toEqual({ applied: ['setup'], skipped: [] });
      expect(await rows('SELECT value FROM values_to_convert')).toEqual([{ value: 'converted' }]);
      expect(await pendingMigrations(db, migrations)).toEqual([]);
      await runAdvisoryMigrations(db, { migrations, env });
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('rolls back SQL, callback writes and the migration record when code fails', async () => {
      await runAdvisoryMigrations(db, { migrations: [setup] });
      const failure: Migration = {
        id: 'failure',
        pg: ['CREATE TABLE rolled_back (id text)'],
        sqlite: ['CREATE TABLE rolled_back (id text)'],
        run(tx) {
          if (tx.backend === 'postgres') {
            return tx.client.query("UPDATE values_to_convert SET value = 'bad'").then(() => { throw new Error('conversion failed'); });
          }
          tx.sqlite.exec("UPDATE values_to_convert SET value = 'bad'");
          throw new Error('conversion failed');
        },
      };
      await expect(runAdvisoryMigrations(db, { migrations: [failure] })).rejects.toThrow('conversion failed');
      expect(await rows('SELECT value FROM values_to_convert')).toEqual([{ value: 'old' }]);
      expect(await rows('SELECT id FROM ran_migrations')).toEqual([{ id: 'setup' }]);
      const tables = await rows(db.backend === 'postgres'
        ? "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()"
        : "SELECT name FROM sqlite_master WHERE type = 'table'");
      expect(tables.map((row) => row.name)).not.toContain('rolled_back');
      expect(await pendingMigrations(db, [setup, failure])).toEqual(['failure']);
    });

    it('only reads pending ids and dry-runs without creating a ledger or calling code', async () => {
      const run = vi.fn();
      const migrations = [{ ...setup, run }];
      expect(await pendingMigrations(db, migrations)).toEqual(['setup']);
      expect(await runAdvisoryMigrations(db, { migrations, dryRun: true })).toEqual({ applied: [], skipped: [], pending: ['setup'] });
      const tables = await rows(db.backend === 'postgres'
        ? "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()"
        : "SELECT name FROM sqlite_master WHERE type = 'table'");
      expect(tables).toEqual([]);
      expect(run).not.toHaveBeenCalled();
      await runAdvisoryMigrations(db, { migrations: [setup] });
      expect(await runAdvisoryMigrations(db, { migrations, dryRun: true })).toEqual({ applied: [], skipped: ['setup'], pending: [] });
      expect(await rows('SELECT value FROM values_to_convert')).toEqual([{ value: 'old' }]);
      expect(run).not.toHaveBeenCalled();
    });

    if (backend === 'sqlite') {
      it('rejects a returned promise and rolls back SQL and the record', async () => {
        await expect(runAdvisoryMigrations(db, {
          migrations: [{ ...setup, run: () => Promise.resolve() }],
        })).rejects.toThrow(/synchronous/i);
        expect(await rows("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([]);
      });
    }
  });
}

describe('createDbSingleton', () => {
  const keys: string[] = [];

  function uniqueKey(): string {
    const key = `test.db-singleton.${keys.length}.${Math.random()}`;
    keys.push(key);
    return key;
  }

  afterEach(() => {
    for (const key of keys.splice(0)) delete (globalThis as Record<symbol, unknown>)[Symbol.for(key)];
    vi.doUnmock('pg');
    vi.resetModules();
  });

  function sqliteOpen() {
    return vi.fn(() => createDbClient({ env: sqliteEnv(), sqlitePath: ':memory:' }));
  }

  it('opens once for concurrent and later calls, across helpers with the same key', async () => {
    const key = uniqueKey();
    const open = sqliteOpen();
    const first = createDbSingleton({ globalKey: key, open });
    const otherOpen = sqliteOpen();
    const second = createDbSingleton({ globalKey: key, open: otherOpen });
    const [a, b] = await Promise.all([first.connectDb(), second.connectDb()]);
    expect(b).toBe(a);
    expect(await first.connectDb()).toBe(a);
    expect(second.getCoreDbClient()).toBe(a);
    expect(open).toHaveBeenCalledTimes(1);
    expect(otherOpen).not.toHaveBeenCalled();
    expect((globalThis as Record<symbol, unknown>)[Symbol.for(key)]).toMatchObject({ client: a });
    await first.closeDbConnections();
  });

  it('opens through createDbClient when no open is given', async () => {
    const single = createDbSingleton({ globalKey: uniqueKey(), env: sqliteEnv() });
    const opened = await single.connectDb();
    expect(opened.backend).toBe('sqlite');
    expect(single.getSqliteInstance().open).toBe(true);
    await single.closeDbConnections();
  });

  it('closeDbConnections closes, resets, and allows a new connection', async () => {
    const open = sqliteOpen();
    const single = createDbSingleton({ globalKey: uniqueKey(), open });
    const first = await single.connectDb();
    const sqlite = single.getSqliteInstance();
    await single.closeDbConnections();
    expect(sqlite.open).toBe(false);
    expect(() => single.getCoreDbClient()).toThrow(/connectDb/);
    const second = await single.connectDb();
    expect(second).not.toBe(first);
    expect(open).toHaveBeenCalledTimes(2);
    await single.closeDbConnections();
    await single.closeDbConnections();
  });

  it('closes a client that is still opening', async () => {
    const single = createDbSingleton({ globalKey: uniqueKey(), open: sqliteOpen() });
    const pending = single.connectDb();
    await single.closeDbConnections();
    const opened = await pending;
    expect(opened.backend === 'sqlite' && opened.sqlite.open).toBe(false);
    expect(() => single.getCoreDbClient()).toThrow(/connectDb/);
  });

  it('retries after a failed open', async () => {
    let calls = 0;
    const single = createDbSingleton({
      globalKey: uniqueKey(),
      open: () => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new Error('boom'))
          : createDbClient({ env: sqliteEnv(), sqlitePath: ':memory:' });
      },
    });
    await expect(single.connectDb()).rejects.toThrow('boom');
    await single.closeDbConnections();
    await expect(single.connectDb()).resolves.toMatchObject({ backend: 'sqlite' });
    await single.closeDbConnections();
  });

  it('accessors throw before connect and work after connect', async () => {
    const single = createDbSingleton({ globalKey: uniqueKey(), open: sqliteOpen() });
    for (const get of [
      single.getCoreDbClient,
      single.getSqliteInstance,
      single.getSqliteDb,
      single.getPgPool,
      single.getPgReadPool,
      single.getPgDb,
      single.getPgReadDb,
    ]) {
      expect(get).toThrow(/connectDb/);
    }
    await expect(single.withDbTransaction(() => 1)).rejects.toThrow(/connectDb/);

    const notYet = { backend: 'sqlite' } as Parameters<typeof single.getTxSqliteDb>[0];
    expect(() => single.getTxSqliteDb(notYet)).toThrow(/connectDb/);
    expect(() => single.getTxPgDb(notYet)).toThrow(/connectDb/);

    const opened = await single.connectDb();
    if (opened.backend !== 'sqlite') throw new Error('expected sqlite');
    expect(single.getSqliteInstance()).toBe(opened.sqlite);
    expect(single.getSqliteDb()).toBe(opened.db);
    expect(() => single.getPgPool()).toThrow(/sqlite/);
    expect(() => single.getPgDb()).toThrow(/sqlite/);

    await single.withDbTransaction(async (tx) => {
      expect(single.getTxSqliteDb(tx)).toBe(opened.db);
      expect(() => single.getTxPgDb(tx)).toThrow(/sqlite/);
    }, { isolation: 'serializable' });
    await single.closeDbConnections();
  });

  it('gives postgres handles, with the primary standing in for a missing replica', async () => {
    class MockPool extends EventEmitter {
      query = vi.fn().mockResolvedValue({ rows: [] });
      end = vi.fn().mockResolvedValue(undefined);
      connect = vi.fn(async () => Object.assign(new EventEmitter(), { query: this.query, release: vi.fn() }));
      constructor(readonly config: Record<string, unknown>) {
        super();
      }
    }
    vi.resetModules();
    vi.doMock('pg', () => ({ default: { Pool: MockPool }, Pool: MockPool }));
    const mod = await import('../../src/db/index.js');
    const single = mod.createDbSingleton({
      globalKey: uniqueKey(),
      env: { DATABASE_URL: 'postgres://u:p@localhost:5432/app' },
    });
    const opened = await single.connectDb();
    if (opened.backend !== 'postgres') throw new Error('expected postgres');
    expect(single.getPgPool()).toBe(opened.pool);
    expect(single.getPgReadPool()).toBe(opened.pool);
    expect(single.getPgDb()).toBe(opened.db);
    expect(single.getPgReadDb()).toBe(opened.db);
    expect(() => single.getSqliteDb()).toThrow(/postgres/);
    await single.withDbTransaction((tx) => {
      expect(tx.backend).toBe('postgres');
      expect(single.getTxPgDb(tx)).toBe(tx.db);
      expect(() => single.getTxSqliteDb(tx)).toThrow(/postgres/);
    });
    await single.closeDbConnections();
    expect((opened.pool as unknown as MockPool).end).toHaveBeenCalledTimes(1);
  });

  it.each([true, false, undefined])('forwards pool.allowExitOnIdle=%s to both pools', async (allowExitOnIdle) => {
    const configs: Record<string, unknown>[] = [];
    class MockPool extends EventEmitter {
      end = vi.fn().mockResolvedValue(undefined);
      constructor(config: Record<string, unknown>) {
        super();
        configs.push(config);
      }
    }
    vi.resetModules();
    vi.doMock('pg', () => ({ default: { Pool: MockPool }, Pool: MockPool }));
    const mod = await import('../../src/db/index.js');
    const single = mod.createDbSingleton({
      globalKey: uniqueKey(),
      env: {
        DATABASE_URL: 'postgres://u:p@localhost:5432/app',
        DATABASE_READ_URL: 'postgres://u:p@replica:5432/app',
      },
      pool: { allowExitOnIdle },
    });
    await single.connectDb();
    expect(configs).toHaveLength(2);
    for (const config of configs) {
      if (allowExitOnIdle === undefined) expect(config).not.toHaveProperty('allowExitOnIdle');
      else expect(config.allowExitOnIdle).toBe(allowExitOnIdle);
    }
    await single.closeDbConnections();
  });
});

describe('createDbSingleton with a service schema', () => {
  const things = sqliteTable('things', { name: text('name').notNull() });
  const globalKey = 'test.db-singleton.service-schema';

  it('keeps the schema types on the handles and on transactions', async () => {
    const single = createDbSingleton({
      globalKey,
      env: sqliteEnv(),
      sqlitePath: ':memory:',
      sqliteSchema: { things },
    });
    try {
      await single.connectDb();
      single.getSqliteInstance().exec('CREATE TABLE things (name text NOT NULL)');
      await single.withDbTransaction((tx) => {
        single.getTxSqliteDb(tx).insert(things).values({ name: 'a' }).run();
      });
      expect(single.getSqliteDb().query.things.findMany().sync()).toEqual([{ name: 'a' }]);
    } finally {
      await single.closeDbConnections();
      delete (globalThis as Record<symbol, unknown>)[Symbol.for(globalKey)];
    }
  });
});
