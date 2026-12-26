import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  apiKeysMigrations,
  auditMigrations,
  checkTableShape,
  coreMigrations,
  createDbClient,
  runAdvisoryMigrations,
  TableShapeError,
  usersMigrations,
  type SqliteDbClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

const AF_TASK_PG_USERS = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE,
  email text UNIQUE,
  role text NOT NULL DEFAULT 'viewer',
  subject text UNIQUE,
  tenant_id text NOT NULL DEFAULT 'default',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

const AF_TASK_PG_API_KEYS = `
CREATE TABLE IF NOT EXISTS api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  prefix text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  key_cipher text,
  key_iv text,
  key_auth_tag text,
  tenant_id text NOT NULL DEFAULT 'default',
  scopes text[] NOT NULL DEFAULT '{}',
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now()
)`;

const AF_TASK_PG_AUDIT_LOGS = `
CREATE TABLE IF NOT EXISTS audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor text NOT NULL,
  action text NOT NULL,
  target_type text,
  target_id text,
  auth_method text,
  summary text,
  tenant_id text NOT NULL DEFAULT 'default',
  detail_json jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
)`;

const AF_WIKI_SQLITE_USERS = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY NOT NULL,
  issuer TEXT NOT NULL,
  oidcSub TEXT NOT NULL,
  username TEXT,
  passwordHash TEXT,
  email TEXT,
  name TEXT,
  avatarUrl TEXT,
  groups TEXT NOT NULL DEFAULT '[]',
  role TEXT NOT NULL DEFAULT 'user',
  preferences TEXT NOT NULL DEFAULT '{}',
  personalization TEXT NOT NULL DEFAULT '{}',
  tenantId TEXT NOT NULL DEFAULT 'default',
  createdAt TEXT NOT NULL,
  lastLoginAt TEXT NOT NULL
)`;

const AF_WIKI_SQLITE_API_KEYS = `
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY NOT NULL,
  userId TEXT,
  name TEXT NOT NULL,
  keyPrefix TEXT NOT NULL,
  keyHash TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  rateLimitRpm INTEGER NOT NULL DEFAULT 300,
  expiresAt TEXT,
  lastUsedAt TEXT,
  revokedAt TEXT,
  tenantId TEXT NOT NULL DEFAULT 'default',
  createdAt TEXT NOT NULL
)`;

const AF_WIKI_SQLITE_AUDIT_LOGS = `
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY NOT NULL,
  actor TEXT,
  authMethod TEXT,
  resourceType TEXT,
  resourceId TEXT,
  action TEXT NOT NULL,
  summary TEXT,
  detail TEXT,
  tenantId TEXT NOT NULL DEFAULT 'default',
  createdAt TEXT NOT NULL
)`;

const AF_WIKI_PG_USERS = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY NOT NULL,
  issuer TEXT NOT NULL,
  oidc_sub TEXT NOT NULL,
  username TEXT,
  password_hash TEXT,
  email TEXT,
  name TEXT,
  avatar_url TEXT,
  groups JSONB NOT NULL DEFAULT '[]'::jsonb,
  role TEXT NOT NULL DEFAULT 'user',
  preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
  personalization JSONB NOT NULL DEFAULT '{}'::jsonb,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  created_at TEXT NOT NULL,
  last_login_at TEXT NOT NULL
)`;

const AF_WIKI_PG_API_KEYS = `
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
  rate_limit_rpm INTEGER NOT NULL DEFAULT 60,
  expires_at TEXT,
  last_used_at TEXT,
  revoked_at TEXT,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  created_at TEXT NOT NULL
)`;

describe('tableShape and opt-in shared table migrations (SQLite)', () => {
  let dir: string;
  let client: SqliteDbClient | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'af-core-shape-'));
  });

  afterEach(() => {
    client?.close();
    client = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  async function openSqlite(): Promise<SqliteDbClient> {
    client = (await createDbClient({ env: { DATA_DIR: dir } })) as SqliteDbClient;
    return client;
  }

  it('reports non-existent tables as matching with exists=false', async () => {
    const db = await openSqlite();
    for (const table of ['users', 'api_keys', 'audit_logs'] as const) {
      const res = await checkTableShape(db, table);
      expect(res).toEqual({ table, exists: false, matches: true, differences: [] });
    }
  });

  it('applies opt-in migrations on a fresh database and enforces nullable email + (tenant_id, email) uniqueness', async () => {
    const db = await openSqlite();
    const allMigrations = [...coreMigrations, ...usersMigrations, ...apiKeysMigrations, ...auditMigrations];

    const first = await runAdvisoryMigrations(db, { migrations: allMigrations });
    expect(first.applied).toEqual(allMigrations.map((m) => m.id));

    const second = await runAdvisoryMigrations(db, { migrations: allMigrations });
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(allMigrations.map((m) => m.id));

    for (const table of ['users', 'api_keys', 'audit_logs'] as const) {
      const shape = await checkTableShape(db, table);
      expect(shape).toEqual({ table, exists: true, matches: true, differences: [] });
    }

    const now = Date.now();
    // Nullable email: multiple NULL emails in the same tenant are allowed
    db.sqlite
      .prepare('INSERT INTO users (id, email, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('u1', null, 'tenant-a', now, now);
    db.sqlite
      .prepare('INSERT INTO users (id, email, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('u2', null, 'tenant-a', now, now);

    // Same non-null email in different tenants is allowed
    db.sqlite
      .prepare('INSERT INTO users (id, email, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('u3', 'shared@example.com', 'tenant-a', now, now);
    db.sqlite
      .prepare('INSERT INTO users (id, email, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('u4', 'shared@example.com', 'tenant-b', now, now);

    // Duplicate non-null email in the same tenant is rejected
    expect(() =>
      db.sqlite
        .prepare('INSERT INTO users (id, email, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('u5', 'shared@example.com', 'tenant-a', now, now),
    ).toThrow(/UNIQUE/);
  });

  it('extends a pre-task database and preserves all existing rows and foreign keys', async () => {
    const db = await openSqlite();
    await runAdvisoryMigrations(db, { migrations: coreMigrations });

    const now = Date.now();
    db.sqlite
      .prepare('INSERT INTO users (id, email, username, role, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('u1', 'alice@example.com', 'alice', 'admin', 'tenant-a', now, now);
    db.sqlite
      .prepare('INSERT INTO user_sessions (id, user_id, expires_at, tenant_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('s1', 'u1', now + 60_000, 'tenant-a', now);
    db.sqlite
      .prepare('INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, tenant_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('k1', 'u1', 'ci-key', 'hash-1', 'af_1234', 'tenant-a', now);
    db.sqlite
      .prepare('INSERT INTO audit_logs (id, actor, action, tenant_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('a1', 'alice', 'login', 'tenant-a', now);

    const optIn = [...coreMigrations, ...usersMigrations, ...apiKeysMigrations, ...auditMigrations];
    const upgrade = await runAdvisoryMigrations(db, { migrations: optIn });
    expect(upgrade.skipped).toEqual(coreMigrations.map((m) => m.id));
    expect(upgrade.applied).toEqual([
      ...usersMigrations.map((m) => m.id),
      ...apiKeysMigrations.map((m) => m.id),
      ...auditMigrations.map((m) => m.id),
    ]);

    const userRow = db.sqlite.prepare('SELECT * FROM users WHERE id = ?').get('u1') as Record<string, unknown>;
    expect(userRow.email).toBe('alice@example.com');
    expect(userRow.groups).toBe('[]');
    expect(userRow.session_version).toBe(1);
    expect(userRow.preferences).toBe('{}');
    expect(userRow.issuer).toBeNull();
    expect(userRow.oidc_subject).toBeNull();
    expect(userRow.last_login_at).toBeNull();

    const keyRow = db.sqlite.prepare('SELECT * FROM api_keys WHERE id = ?').get('k1') as Record<string, unknown>;
    expect(keyRow.name).toBe('ci-key');
    expect(keyRow.scopes).toBe('[]');
    expect(keyRow.expires_at).toBeNull();
    expect(keyRow.created_by).toBeNull();
    expect(keyRow.hash_kind).toBeNull();

    const auditRow = db.sqlite.prepare('SELECT * FROM audit_logs WHERE id = ?').get('a1') as Record<string, unknown>;
    expect(auditRow.action).toBe('login');
    expect(auditRow.ip).toBeNull();
    expect(auditRow.user_agent).toBeNull();
    expect(auditRow.detail_json).toBeNull();

    // Foreign key to users still works
    expect(db.sqlite.prepare('SELECT id FROM user_sessions WHERE user_id = ?').all('u1')).toHaveLength(1);
  });

  it('stops with a list of differences and changes nothing for af-wiki SQLite tables', async () => {
    const db = await openSqlite();
    db.sqlite.exec(AF_WIKI_SQLITE_USERS);
    db.sqlite.exec(AF_WIKI_SQLITE_API_KEYS);
    db.sqlite.exec(AF_WIKI_SQLITE_AUDIT_LOGS);

    db.sqlite
      .prepare('INSERT INTO users (id, issuer, oidcSub, createdAt, lastLoginAt) VALUES (?, ?, ?, ?, ?)')
      .run('u-wiki', 'https://idp.example', 'sub-1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    db.sqlite
      .prepare('INSERT INTO api_keys (id, name, keyPrefix, keyHash, createdAt) VALUES (?, ?, ?, ?, ?)')
      .run('k-wiki', 'wiki-key', 'wk_', 'h1', '2026-01-01T00:00:00Z');
    db.sqlite
      .prepare('INSERT INTO audit_logs (id, action, createdAt) VALUES (?, ?, ?)')
      .run('a-wiki', 'page.edit', '2026-01-01T00:00:00Z');

    const cases = [
      { table: 'users' as const, migrations: usersMigrations, rowTable: 'users' },
      { table: 'api_keys' as const, migrations: apiKeysMigrations, rowTable: 'api_keys' },
      { table: 'audit_logs' as const, migrations: auditMigrations, rowTable: 'audit_logs' },
    ];

    for (const c of cases) {
      const shape = await checkTableShape(db, c.table);
      expect(shape.exists).toBe(true);
      expect(shape.matches).toBe(false);
      expect(shape.differences.length).toBeGreaterThan(0);

      const colsBefore = db.sqlite.prepare(`PRAGMA table_info(${c.table})`).all();

      let caught: unknown;
      try {
        await runAdvisoryMigrations(db, { migrations: c.migrations });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TableShapeError);
      const shapeErr = caught as TableShapeError;
      expect(shapeErr.table).toBe(c.table);
      expect(shapeErr.differences).toEqual(shape.differences);

      const colsAfter = db.sqlite.prepare(`PRAGMA table_info(${c.table})`).all();
      expect(colsAfter).toEqual(colsBefore);
      expect(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${c.rowTable}`).get()).toEqual({ n: 1 });
    }
  });
});

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) {
  logPgSkip('tableShape.test.ts');
}

describe.skipIf(!testDbUrl)('tableShape and opt-in shared table migrations (PostgreSQL)', () => {
  let schema: PgTestSchema;

  beforeAll(async () => {
    schema = await createPgTestSchema(testDbUrl!, 'af_shape');
  });

  beforeEach(async () => {
    await schema.reset();
  });

  afterAll(async () => {
    await schema?.drop();
  });

  it('reports non-existent tables as matching with exists=false', async () => {
    const client = await schema.createClient();
    for (const table of ['users', 'api_keys', 'audit_logs'] as const) {
      const res = await checkTableShape(client, table);
      expect(res).toEqual({ table, exists: false, matches: true, differences: [] });
    }
  });

  it('applies opt-in migrations on a fresh database and enforces nullable email + (tenant_id, email) uniqueness', async () => {
    const client = await schema.createClient();
    const allMigrations = [...coreMigrations, ...usersMigrations, ...apiKeysMigrations, ...auditMigrations];

    const first = await runAdvisoryMigrations(client, { migrations: allMigrations });
    expect(first.applied).toEqual(allMigrations.map((m) => m.id));

    const second = await runAdvisoryMigrations(client, { migrations: allMigrations });
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(allMigrations.map((m) => m.id));

    for (const table of ['users', 'api_keys', 'audit_logs'] as const) {
      const shape = await checkTableShape(client, table);
      expect(shape).toEqual({ table, exists: true, matches: true, differences: [] });
    }

    // Nullable email: multiple NULL emails in the same tenant are allowed
    await client.pool.query('INSERT INTO users (email, tenant_id) VALUES ($1, $2)', [null, 'tenant-a']);
    await client.pool.query('INSERT INTO users (email, tenant_id) VALUES ($1, $2)', [null, 'tenant-a']);

    // Same non-null email in different tenants is allowed
    await client.pool.query('INSERT INTO users (email, tenant_id) VALUES ($1, $2)', ['shared@example.com', 'tenant-a']);
    await client.pool.query('INSERT INTO users (email, tenant_id) VALUES ($1, $2)', ['shared@example.com', 'tenant-b']);

    // Duplicate non-null email in the same tenant is rejected
    await expect(
      client.pool.query('INSERT INTO users (email, tenant_id) VALUES ($1, $2)', ['shared@example.com', 'tenant-a']),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('extends a pre-task database and preserves all existing rows', async () => {
    const client = await schema.createClient();
    await runAdvisoryMigrations(client, { migrations: coreMigrations });

    const { rows: userInsert } = await client.pool.query<{ id: string }>(
      `INSERT INTO users (email, username, role, tenant_id) VALUES ($1, $2, $3, $4) RETURNING id`,
      ['alice@example.com', 'alice', 'admin', 'tenant-a'],
    );
    const userId = userInsert[0]!.id;

    await client.pool.query(
      `INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, tenant_id) VALUES ($1, $2, $3, $4, $5, $6)`,
      ['k1', userId, 'ci-key', 'hash-1', 'af_1234', 'tenant-a'],
    );
    await client.pool.query(
      `INSERT INTO audit_logs (actor, action, tenant_id) VALUES ($1, $2, $3)`,
      ['alice', 'login', 'tenant-a'],
    );

    const optIn = [...coreMigrations, ...usersMigrations, ...apiKeysMigrations, ...auditMigrations];
    const upgrade = await runAdvisoryMigrations(client, { migrations: optIn });
    expect(upgrade.skipped).toEqual(coreMigrations.map((m) => m.id));
    expect(upgrade.applied).toEqual([
      ...usersMigrations.map((m) => m.id),
      ...apiKeysMigrations.map((m) => m.id),
      ...auditMigrations.map((m) => m.id),
    ]);

    const { rows: usersRows } = await client.pool.query<Record<string, unknown>>(
      'SELECT * FROM users WHERE id = $1',
      [userId],
    );
    expect(usersRows[0]).toMatchObject({
      email: 'alice@example.com',
      groups: '[]',
      session_version: 1,
      preferences: '{}',
      issuer: null,
      oidc_subject: null,
      last_login_at: null,
    });

    const { rows: keyRows } = await client.pool.query<Record<string, unknown>>(
      'SELECT * FROM api_keys WHERE id = $1',
      ['k1'],
    );
    expect(keyRows[0]).toMatchObject({
      name: 'ci-key',
      scopes: '[]',
      expires_at: null,
      created_by: null,
      hash_kind: null,
    });

    const { rows: auditRows } = await client.pool.query<Record<string, unknown>>(
      'SELECT * FROM audit_logs WHERE actor = $1',
      ['alice'],
    );
    expect(auditRows[0]).toMatchObject({
      action: 'login',
      ip: null,
      user_agent: null,
      detail_json: null,
    });
  });

  it('stops with a list of differences and changes nothing for af-task PostgreSQL tables', async () => {
    const client = await schema.createClient();
    await client.pool.query(AF_TASK_PG_USERS);
    await client.pool.query(AF_TASK_PG_API_KEYS);
    await client.pool.query(AF_TASK_PG_AUDIT_LOGS);

    await client.pool.query(`INSERT INTO users (username, email) VALUES ('u1', 'u1@example.com')`);
    await client.pool.query(`INSERT INTO api_keys (name, prefix, key_hash) VALUES ('k1', 'af_', 'h1')`);
    await client.pool.query(`INSERT INTO audit_logs (actor, action) VALUES ('u1', 'create')`);

    const cases = [
      { table: 'users' as const, migrations: usersMigrations },
      { table: 'api_keys' as const, migrations: apiKeysMigrations },
      { table: 'audit_logs' as const, migrations: auditMigrations },
    ];

    for (const c of cases) {
      const shape = await checkTableShape(client, c.table);
      expect(shape.exists).toBe(true);
      expect(shape.matches).toBe(false);
      expect(shape.differences.length).toBeGreaterThan(0);

      const { rows: colsBefore } = await client.pool.query(
        `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
        [schema.schemaName, c.table],
      );

      let caught: unknown;
      try {
        await runAdvisoryMigrations(client, { migrations: c.migrations });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TableShapeError);
      expect((caught as TableShapeError).table).toBe(c.table);
      expect((caught as TableShapeError).differences).toEqual(shape.differences);

      const { rows: colsAfter } = await client.pool.query(
        `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
        [schema.schemaName, c.table],
      );
      expect(colsAfter).toEqual(colsBefore);

      const { rows: countRows } = await client.pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${c.table}`);
      expect(countRows[0]?.n).toBe(1);
    }
  });

  it('stops with a list of differences and changes nothing for af-wiki PostgreSQL tables', async () => {
    const client = await schema.createClient();
    await client.pool.query(AF_WIKI_PG_USERS);
    await client.pool.query(AF_WIKI_PG_API_KEYS);

    await client.pool.query(
      `INSERT INTO users (id, issuer, oidc_sub, created_at, last_login_at) VALUES ('u1', 'https://idp', 'sub1', '2026-01-01', '2026-01-01')`,
    );
    await client.pool.query(
      `INSERT INTO api_keys (id, name, key_prefix, key_hash, created_at) VALUES ('k1', 'wiki', 'wk_', 'h1', '2026-01-01')`,
    );

    const cases = [
      { table: 'users' as const, migrations: usersMigrations },
      { table: 'api_keys' as const, migrations: apiKeysMigrations },
    ];

    for (const c of cases) {
      const shape = await checkTableShape(client, c.table);
      expect(shape.exists).toBe(true);
      expect(shape.matches).toBe(false);
      expect(shape.differences.length).toBeGreaterThan(0);

      const { rows: colsBefore } = await client.pool.query(
        `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
        [schema.schemaName, c.table],
      );

      await expect(runAdvisoryMigrations(client, { migrations: c.migrations })).rejects.toBeInstanceOf(TableShapeError);

      const { rows: colsAfter } = await client.pool.query(
        `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
        [schema.schemaName, c.table],
      );
      expect(colsAfter).toEqual(colsBefore);
    }
  });
});
