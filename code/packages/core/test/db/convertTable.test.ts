import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  apiKeysMigrations,
  auditMigrations,
  booleanToInt,
  convertTable,
  coreMigrations,
  createDbClient,
  intToBoolean,
  isoTextToTimestamp,
  MigrationValueError,
  revertTable,
  runAdvisoryMigrations,
  toBoolean,
  toJsonText,
  usersMigrations,
  uuidToText,
  withTransaction,
  type ConvertTableResult,
  type DbClient,
  type SqliteDbClient,
} from '../../src/db/index.js';
import { createDbConfigStore } from '../../src/config/index.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

describe('ready-made converters', () => {
  it('converts uuids to text and preserves nulls', () => {
    expect(uuidToText('550e8400-e29b-41d4-a716-446655440000')).toBe('550e8400-e29b-41d4-a716-446655440000');
    expect(uuidToText(null)).toBeNull();
    expect(uuidToText(undefined)).toBeNull();
  });

  it('converts ISO text to timestamp Date and rejects invalid strings', () => {
    const d = isoTextToTimestamp('2025-06-15T12:30:00.000Z');
    expect(d).toBeInstanceOf(Date);
    expect(d?.toISOString()).toBe('2025-06-15T12:30:00.000Z');
    expect(isoTextToTimestamp(null)).toBeNull();
    expect(isoTextToTimestamp(undefined)).toBeNull();
    expect(() => isoTextToTimestamp('not-a-date')).toThrow();
  });

  it('converts text[] and jsonb values to JSON text', () => {
    expect(toJsonText(['read', 'write'])).toBe('["read","write"]');
    expect(toJsonText({ ok: true, count: 2 })).toBe('{"ok":true,"count":2}');
    expect(toJsonText('{"already":"json"}')).toBe('{"already":"json"}');
    expect(toJsonText(null)).toBeNull();
    expect(toJsonText(undefined)).toBeNull();
  });

  it('converts boolean and 0/1 values both ways', () => {
    expect(toBoolean(true)).toBe(true);
    expect(toBoolean(false)).toBe(false);
    expect(toBoolean(1)).toBe(true);
    expect(toBoolean(0)).toBe(false);
    expect(toBoolean(null)).toBeNull();

    expect(booleanToInt(true)).toBe(1);
    expect(booleanToInt(false)).toBe(0);
    expect(booleanToInt(1)).toBe(1);
    expect(booleanToInt(0)).toBe(0);
    expect(booleanToInt(null)).toBeNull();

    expect(intToBoolean(1)).toBe(true);
    expect(intToBoolean(0)).toBe(false);
    expect(intToBoolean(null)).toBeNull();
  });
});

describe('convertTable & revertTable (sqlite / af-wiki)', () => {
  let client: SqliteDbClient;

  beforeEach(async () => {
    const c = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', assertHa: false });
    if (c.backend !== 'sqlite') throw new Error('Expected sqlite client');
    client = c;
  });

  afterEach(() => {
    client.close();
  });

  function createAfWikiSqliteTables() {
    client.sqlite.exec(`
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
      );
      CREATE UNIQUE INDEX IF NOT EXISTS users_email_key ON users (email);
      CREATE INDEX IF NOT EXISTS users_oidc_idx ON users (issuer, oidcSub);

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
      );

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
      );
    `);
  }

  it('converts af-wiki users, api_keys, and audit_logs (3 rows each incl. nulls) and preserves all values', async () => {
    createAfWikiSqliteTables();

    const insertUser = client.sqlite.prepare(
      `INSERT INTO users (id, issuer, oidcSub, username, passwordHash, email, name, avatarUrl, groups, role, preferences, personalization, tenantId, createdAt, lastLoginAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertUser.run('u1', 'https://idp.example', 'sub-1', 'alice', 'hash-1', 'alice@example.com', 'Alice', null, '["admin"]', 'admin', '{}', '{}', 'tenant-a', '2025-01-01T00:00:00.000Z', '2025-01-02T00:00:00.000Z');
    insertUser.run('u2', 'https://idp.example', 'sub-2', null, null, 'bob@example.com', null, null, '[]', 'user', '{}', '{}', 'default', '2025-01-03T00:00:00.000Z', '2025-01-04T00:00:00.000Z');
    insertUser.run('u3', 'https://idp.example', 'sub-3', 'carol', 'hash-3', null, 'Carol', null, '["editors"]', 'editor', '{}', '{}', 'tenant-b', '2025-01-05T00:00:00.000Z', '2025-01-06T00:00:00.000Z');

    const insertKey = client.sqlite.prepare(
      `INSERT INTO api_keys (id, userId, name, keyPrefix, keyHash, scopes, rateLimitRpm, expiresAt, lastUsedAt, revokedAt, tenantId, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertKey.run('k1', 'u1', 'CI Key', 'af_1', 'hash_k1', '["read"]', 120, '2026-01-01T00:00:00.000Z', '2025-02-01T00:00:00.000Z', null, 'tenant-a', '2025-01-01T00:00:00.000Z');
    insertKey.run('k2', null, 'Service Key', 'af_2', 'hash_k2', '[]', 300, null, null, '2025-03-01T00:00:00.000Z', 'default', '2025-01-02T00:00:00.000Z');
    insertKey.run('k3', 'u3', 'Bot Key', 'af_3', 'hash_k3', '["write"]', 60, null, null, null, 'tenant-b', '2025-01-03T00:00:00.000Z');

    const insertAudit = client.sqlite.prepare(
      `INSERT INTO audit_logs (id, actor, authMethod, resourceType, resourceId, action, summary, detail, tenantId, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertAudit.run('a1', 'alice', 'oidc', 'page', 'p1', 'page.update', 'Updated page', '{"diff":1}', 'tenant-a', '2025-01-01T10:00:00.000Z');
    insertAudit.run('a2', null, null, null, null, 'system.boot', null, null, 'default', '2025-01-02T10:00:00.000Z');
    insertAudit.run('a3', 'carol', 'api_key', 'space', 's1', 'space.create', 'Created space', '{"name":"docs"}', 'tenant-b', '2025-01-03T10:00:00.000Z');

    await withTransaction(client, async (tx) => {
      await convertTable(tx, {
        table: 'users',
        batchSize: 2,
        columns: {
          id: 'id',
          email: (row) => (row.email as string | null) ?? `${String(row.username)}@local.invalid`,
          username: 'username',
          display_name: 'name',
          password_hash: 'passwordHash',
          role: 'role',
          tenant_id: 'tenantId',
          created_at: (row) => isoTextToTimestamp(row.createdAt),
          updated_at: (row) => isoTextToTimestamp(row.lastLoginAt),
        },
      });

      await convertTable(tx, {
        table: 'api_keys',
        batchSize: 2,
        columns: {
          id: 'id',
          user_id: 'userId',
          name: 'name',
          key_hash: 'keyHash',
          key_prefix: 'keyPrefix',
          rate_limit_rpm: 'rateLimitRpm',
          last_used_at: (row) => isoTextToTimestamp(row.lastUsedAt),
          revoked_at: (row) => isoTextToTimestamp(row.revokedAt),
          tenant_id: 'tenantId',
          created_at: (row) => isoTextToTimestamp(row.createdAt),
        },
      });

      await convertTable(tx, {
        table: 'audit_logs',
        batchSize: 2,
        columns: {
          id: 'id',
          actor: 'actor',
          auth_method: 'authMethod',
          resource_type: 'resourceType',
          resource_id: 'resourceId',
          action: 'action',
          summary: 'summary',
          detail: 'detail',
          tenant_id: 'tenantId',
          created_at: (row) => isoTextToTimestamp(row.createdAt),
        },
      });
    });

    const users = client.sqlite.prepare('SELECT * FROM users ORDER BY id').all() as Array<Record<string, unknown>>;
    expect(users).toHaveLength(3);
    expect(users[0]).toMatchObject({
      id: 'u1',
      email: 'alice@example.com',
      username: 'alice',
      display_name: 'Alice',
      password_hash: 'hash-1',
      role: 'admin',
      is_active: 1,
      tenant_id: 'tenant-a',
      created_at: Date.parse('2025-01-01T00:00:00.000Z'),
      updated_at: Date.parse('2025-01-02T00:00:00.000Z'),
    });
    expect(users[1]).toMatchObject({
      id: 'u2',
      email: 'bob@example.com',
      username: null,
      display_name: null,
      password_hash: null,
    });
    expect(users[2]).toMatchObject({
      id: 'u3',
      email: 'carol@local.invalid',
      username: 'carol',
    });

    // Non-clashing old index kept on backup table; clashing users_email_key recreated on new users table
    const backupUsers = client.sqlite.prepare('SELECT COUNT(*) AS n FROM users_before_core').get() as { n: number };
    expect(backupUsers.n).toBe(3);
    const idxRows = client.sqlite
      .prepare(`SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name IN ('users_email_key', 'users_oidc_idx')`)
      .all() as Array<{ name: string; tbl_name: string }>;
    expect(idxRows).toEqual(
      expect.arrayContaining([
        { name: 'users_email_key', tbl_name: 'users_before_core' },
        { name: 'users_oidc_idx', tbl_name: 'users_before_core' },
      ]),
    );

    const keys = client.sqlite.prepare('SELECT * FROM api_keys ORDER BY id').all() as Array<Record<string, unknown>>;
    expect(keys).toHaveLength(3);
    expect(keys[0]).toMatchObject({
      id: 'k1',
      user_id: 'u1',
      key_prefix: 'af_1',
      key_hash: 'hash_k1',
      rate_limit_rpm: 120,
      last_used_at: Date.parse('2025-02-01T00:00:00.000Z'),
      revoked_at: null,
    });
    expect(keys[1]).toMatchObject({
      id: 'k2',
      user_id: null,
      last_used_at: null,
      revoked_at: Date.parse('2025-03-01T00:00:00.000Z'),
    });

    const audits = client.sqlite.prepare('SELECT * FROM audit_logs ORDER BY id').all() as Array<Record<string, unknown>>;
    expect(audits).toHaveLength(3);
    expect(audits[1]).toMatchObject({
      id: 'a2',
      actor: null,
      auth_method: null,
      resource_type: null,
      resource_id: null,
      action: 'system.boot',
      summary: null,
      detail: null,
      created_at: Date.parse('2025-01-02T10:00:00.000Z'),
    });
  });

  it('revertTable restores the original table and keeps the converted one as <table>_core', async () => {
    createAfWikiSqliteTables();
    client.sqlite
      .prepare(
        `INSERT INTO users (id, issuer, oidcSub, email, createdAt, lastLoginAt) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('u1', 'idp', 'sub1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');

    const beforeCols = client.sqlite.prepare('PRAGMA table_info(users)').all();
    const beforeRows = client.sqlite.prepare('SELECT * FROM users').all();

    await withTransaction(client, async (tx) => {
      await convertTable(tx, {
        table: 'users',
        columns: {
          id: 'id',
          email: 'email',
          created_at: (r) => isoTextToTimestamp(r.createdAt),
          updated_at: (r) => isoTextToTimestamp(r.lastLoginAt),
        },
      });
    });

    await withTransaction(client, async (tx) => {
      await revertTable(tx, 'users');
    });

    const afterCols = client.sqlite.prepare('PRAGMA table_info(users)').all();
    const afterRows = client.sqlite.prepare('SELECT * FROM users').all();
    expect(afterCols).toEqual(beforeCols);
    expect(afterRows).toEqual(beforeRows);

    const coreRows = client.sqlite.prepare('SELECT id, email FROM users_core').all();
    expect(coreRows).toEqual([{ id: 'u1', email: 'a@example.com' }]);
  });

  it('changes nothing when a converter throws', async () => {
    createAfWikiSqliteTables();
    client.sqlite
      .prepare(
        `INSERT INTO users (id, issuer, oidcSub, email, createdAt, lastLoginAt) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('u1', 'idp', 'sub1', 'a@example.com', 'bad-date', '2025-01-01T00:00:00.000Z');

    await expect(
      withTransaction(client, async (tx) => {
        await convertTable(tx, {
          table: 'users',
          columns: {
            id: 'id',
            email: 'email',
            created_at: (r) => isoTextToTimestamp(r.createdAt),
            updated_at: (r) => isoTextToTimestamp(r.lastLoginAt),
          },
        });
      }),
    ).rejects.toThrow();

    const tables = (
      client.sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(tables).not.toContain('users_before_core');
    const rows = client.sqlite.prepare('SELECT id, oidcSub FROM users').all();
    expect(rows).toEqual([{ id: 'u1', oidcSub: 'sub1' }]);
  });

  it('stops and names the referencing table when a foreign key points to the old table', async () => {
    createAfWikiSqliteTables();
    client.sqlite.exec(`
      CREATE TABLE user_notes (
        id TEXT PRIMARY KEY,
        author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
      );
    `);

    await expect(
      withTransaction(client, async (tx) => {
        await convertTable(tx, {
          table: 'users',
          columns: {
            id: 'id',
            email: 'email',
            created_at: (r) => isoTextToTimestamp(r.createdAt),
            updated_at: (r) => isoTextToTimestamp(r.lastLoginAt),
          },
        });
      }),
    ).rejects.toThrow(/user_notes/);
  });

  it('works synchronously inside runAdvisoryMigrations on SQLite and returns ConvertTableResult directly', async () => {
    createAfWikiSqliteTables();
    client.sqlite
      .prepare(
        `INSERT INTO users (id, issuer, oidcSub, email, createdAt, lastLoginAt) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('u1', 'idp', 'sub1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');

    let syncResult: unknown;
    const res = await runAdvisoryMigrations(client, {
      migrations: [
        {
          id: '0001_convert_users',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run(tx) {
            syncResult = convertTable(tx, {
              table: 'users',
              columns: {
                id: 'id',
                email: 'email',
                created_at: (r) => isoTextToTimestamp(r.createdAt),
                updated_at: (r) => isoTextToTimestamp(r.lastLoginAt),
              },
            });
          },
        },
      ],
    });

    expect(res.applied).toEqual(['0001_convert_users']);
    expect(syncResult).toBeDefined();
    expect(typeof (syncResult as { then?: unknown }).then).not.toBe('function');
    expect(syncResult).toMatchObject({ table: 'users', copiedRows: 1 });
  });

  it('refuses an async converter on SQLite before any table changes', async () => {
    createAfWikiSqliteTables();
    client.sqlite
      .prepare(
        `INSERT INTO users (id, issuer, oidcSub, email, createdAt, lastLoginAt) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('u1', 'idp', 'sub1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');

    await expect(
      withTransaction(client, async (tx) => {
        await convertTable(tx, {
          table: 'users',
          columns: {
            id: 'id',
            email: async (r) => String(r.email),
            created_at: (r) => isoTextToTimestamp(r.createdAt),
            updated_at: (r) => isoTextToTimestamp(r.lastLoginAt),
          },
        });
      }),
    ).rejects.toThrow(/async/i);

    const tables = (
      client.sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(tables).not.toContain('users_before_core');
  });

  it('restores original index names on revertTable for local_users', async () => {
    client.sqlite.exec(`
      CREATE TABLE local_users (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL DEFAULT 'default',
        username TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX local_users_tenant_username_key ON local_users (tenant_id, username);
      CREATE INDEX local_users_tenant_idx ON local_users (tenant_id);
    `);
    client.sqlite
      .prepare(
        `INSERT INTO local_users (id, tenant_id, username, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('lu1', 'default', 'alice', 'hash', 1000, 1000);

    await withTransaction(client, (tx) => {
      convertTable(tx, {
        table: 'local_users',
        columns: {
          id: 'id',
          tenant_id: 'tenant_id',
          username: 'username',
          password_hash: 'password_hash',
          created_at: 'created_at',
          updated_at: 'updated_at',
        },
      });
    });

    await withTransaction(client, (tx) => {
      revertTable(tx, 'local_users');
    });

    const idxs = client.sqlite
      .prepare(`SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'local_users' AND sql IS NOT NULL`)
      .all() as Array<{ name: string; tbl_name: string }>;
    expect(idxs.map((i) => i.name).sort()).toEqual([
      'local_users_tenant_idx',
      'local_users_tenant_username_key',
    ]);
  });

  it('rewires foreign keys on SQLite via sqliteForeignKeysOff and restores them on revertTable', async () => {
    createAfWikiSqliteTables();
    client.sqlite.exec(`
      CREATE TABLE user_notes (
        id TEXT PRIMARY KEY,
        author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
      );
    `);
    client.sqlite
      .prepare(
        `INSERT INTO users (id, issuer, oidcSub, email, createdAt, lastLoginAt) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('u1', 'idp', 'sub1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
    client.sqlite.prepare(`INSERT INTO user_notes (id, author_id) VALUES (?, ?)`).run('n1', 'u1');

    let convertRes: ConvertTableResult | undefined;
    await runAdvisoryMigrations(client, {
      migrations: [
        {
          id: '0001_convert_users_fk',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run(tx) {
            if (tx.backend !== 'sqlite') throw new Error('Expected sqlite');
            convertRes = convertTable(tx, {
              table: 'users',
              rewireForeignKeys: true,
              columns: {
                id: 'id',
                email: 'email',
                created_at: (r) => isoTextToTimestamp(r.createdAt),
                updated_at: (r) => isoTextToTimestamp(r.lastLoginAt),
              },
            });
          },
        },
      ],
    });

    expect(convertRes?.rewiredForeignKeys).toEqual(
      expect.arrayContaining([expect.objectContaining({ table: 'user_notes' })]),
    );
    const fkAfterConvert = client.sqlite.prepare(`PRAGMA foreign_key_list(user_notes)`).all() as Array<{
      table: string;
      from: string;
      to: string;
    }>;
    expect(fkAfterConvert[0]).toMatchObject({ table: 'users', from: 'author_id', to: 'id' });

    // Nonexistent user should fail FK check
    expect(() =>
      client.sqlite.prepare(`INSERT INTO user_notes (id, author_id) VALUES ('n2', 'missing')`).run(),
    ).toThrow(/FOREIGN KEY/i);

    // Revert should restore FK pointing back to restored users
    await runAdvisoryMigrations(client, {
      migrations: [
        {
          id: '0002_revert_users_fk',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run(tx) {
            if (tx.backend !== 'sqlite') throw new Error('Expected sqlite');
            revertTable(tx, 'users');
          },
        },
      ],
    });

    const fkAfterRevert = client.sqlite.prepare(`PRAGMA foreign_key_list(user_notes)`).all() as Array<{
      table: string;
      from: string;
      to: string;
    }>;
    expect(fkAfterRevert[0]).toMatchObject({ table: 'users', from: 'author_id', to: 'id' });

    // Inserting a new user after revert and referencing it must work without FK violation
    client.sqlite
      .prepare(
        `INSERT INTO users (id, issuer, oidcSub, email, createdAt, lastLoginAt) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('u2', 'idp', 'sub2', 'b@example.com', '2025-01-02T00:00:00.000Z', '2025-01-02T00:00:00.000Z');
    client.sqlite.prepare(`INSERT INTO user_notes (id, author_id) VALUES (?, ?)`).run('n2', 'u2');
  });

  it('re-converts after a revert and ensures all core indexes exist on the new table', async () => {
    createAfWikiSqliteTables();
    client.sqlite
      .prepare(
        `INSERT INTO users (id, issuer, oidcSub, email, createdAt, lastLoginAt) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('u1', 'idp', 'sub1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');

    await withTransaction(client, (tx) => {
      convertTable(tx, {
        table: 'users',
        columns: {
          id: 'id',
          email: 'email',
          created_at: (r) => isoTextToTimestamp(r.createdAt),
          updated_at: (r) => isoTextToTimestamp(r.lastLoginAt),
        },
      });
    });

    await withTransaction(client, (tx) => {
      revertTable(tx, 'users');
    });

    // Convert again while users_core still exists
    await withTransaction(client, (tx) => {
      convertTable(tx, {
        table: 'users',
        backupName: 'users_before_core_2',
        columns: {
          id: 'id',
          email: 'email',
          created_at: (r) => isoTextToTimestamp(r.createdAt),
          updated_at: (r) => isoTextToTimestamp(r.lastLoginAt),
        },
      });
    });

    const idxs = client.sqlite
      .prepare(`SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name = 'users_email_key'`)
      .all() as Array<{ name: string; tbl_name: string }>;
    expect(idxs).toEqual([{ name: 'users_email_key', tbl_name: 'users_before_core_2' }]);
  });

  it('preserves 3-level ON DELETE CASCADE FKs and triggers across convertTable and revertTable via runAdvisoryMigrations', async () => {
    createAfWikiSqliteTables();
    client.sqlite.exec(`
      CREATE TABLE trigger_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        msg TEXT NOT NULL
      );
      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE TABLE comments (
        id TEXT PRIMARY KEY,
        note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        body TEXT NOT NULL
      );
      CREATE TRIGGER notes_after_insert AFTER INSERT ON notes
      BEGIN
        INSERT INTO trigger_log (msg) VALUES ('note:' || NEW.id);
      END;
      CREATE TRIGGER comments_after_insert AFTER INSERT ON comments
      BEGIN
        INSERT INTO trigger_log (msg) VALUES ('comment:' || NEW.id);
      END;
    `);
    client.sqlite
      .prepare(
        `INSERT INTO users (id, issuer, oidcSub, email, createdAt, lastLoginAt) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('u1', 'idp', 'sub1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
    client.sqlite.prepare(`INSERT INTO notes (id, author_id) VALUES (?, ?)`).run('n1', 'u1');
    client.sqlite.prepare(`INSERT INTO comments (id, note_id, body) VALUES (?, ?, ?)`).run('c1', 'n1', 'hello');

    await runAdvisoryMigrations(client, {
      migrations: [
        {
          id: '0001_convert_users',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run(tx) {
            convertTable(tx, {
              table: 'users',
              rewireForeignKeys: true,
              columns: {
                id: 'id',
                email: 'email',
                created_at: (r) => isoTextToTimestamp(r.createdAt),
                updated_at: (r) => isoTextToTimestamp(r.lastLoginAt),
              },
            });
          },
        },
      ],
    });

    expect(client.sqlite.prepare(`SELECT id, author_id FROM notes`).all()).toEqual([{ id: 'n1', author_id: 'u1' }]);
    expect(client.sqlite.prepare(`SELECT id, note_id, body FROM comments`).all()).toEqual([
      { id: 'c1', note_id: 'n1', body: 'hello' },
    ]);

    const triggersAfterConvert = (
      client.sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`)
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(triggersAfterConvert).toEqual(['comments_after_insert', 'notes_after_insert']);

    // Triggers still fire after convertTable
    client.sqlite.prepare(`INSERT INTO notes (id, author_id) VALUES (?, ?)`).run('n2', 'u1');
    client.sqlite.prepare(`INSERT INTO comments (id, note_id, body) VALUES (?, ?, ?)`).run('c2', 'n2', 'world');
    expect(
      (client.sqlite.prepare(`SELECT msg FROM trigger_log ORDER BY id`).all() as Array<{ msg: string }>).map(
        (r) => r.msg,
      ),
    ).toEqual(['note:n1', 'comment:c1', 'note:n2', 'comment:c2']);

    await runAdvisoryMigrations(client, {
      migrations: [
        {
          id: '0002_revert_users',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run(tx) {
            revertTable(tx, 'users');
          },
        },
      ],
    });

    expect(client.sqlite.prepare(`SELECT id, author_id FROM notes ORDER BY id`).all()).toEqual([
      { id: 'n1', author_id: 'u1' },
      { id: 'n2', author_id: 'u1' },
    ]);
    expect(client.sqlite.prepare(`SELECT id, note_id, body FROM comments ORDER BY id`).all()).toEqual([
      { id: 'c1', note_id: 'n1', body: 'hello' },
      { id: 'c2', note_id: 'n2', body: 'world' },
    ]);

    const triggersAfterRevert = (
      client.sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`)
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(triggersAfterRevert).toEqual(['comments_after_insert', 'notes_after_insert']);

    // Triggers still fire after revertTable
    client.sqlite.prepare(`INSERT INTO notes (id, author_id) VALUES (?, ?)`).run('n3', 'u1');
    expect(
      (client.sqlite.prepare(`SELECT msg FROM trigger_log ORDER BY id`).all() as Array<{ msg: string }>).map(
        (r) => r.msg,
      ),
    ).toEqual(['note:n1', 'comment:c1', 'note:n2', 'comment:c2', 'note:n3']);
  });

  it('preserves 3-level ON DELETE SET NULL FKs without nullifying child rows across convertTable and revertTable via runAdvisoryMigrations', async () => {
    createAfWikiSqliteTables();
    client.sqlite.exec(`
      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        author_id TEXT REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE TABLE comments (
        id TEXT PRIMARY KEY,
        note_id TEXT REFERENCES notes(id) ON DELETE SET NULL,
        body TEXT NOT NULL
      );
    `);
    client.sqlite
      .prepare(
        `INSERT INTO users (id, issuer, oidcSub, email, createdAt, lastLoginAt) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('u1', 'idp', 'sub1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
    client.sqlite.prepare(`INSERT INTO notes (id, author_id) VALUES (?, ?)`).run('n1', 'u1');
    client.sqlite.prepare(`INSERT INTO comments (id, note_id, body) VALUES (?, ?, ?)`).run('c1', 'n1', 'hello');

    await runAdvisoryMigrations(client, {
      migrations: [
        {
          id: '0001_convert_users_set_null',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run(tx) {
            convertTable(tx, {
              table: 'users',
              rewireForeignKeys: true,
              columns: {
                id: 'id',
                email: 'email',
                created_at: (r) => isoTextToTimestamp(r.createdAt),
                updated_at: (r) => isoTextToTimestamp(r.lastLoginAt),
              },
            });
          },
        },
      ],
    });

    expect(client.sqlite.prepare(`SELECT id, author_id FROM notes`).all()).toEqual([{ id: 'n1', author_id: 'u1' }]);
    expect(client.sqlite.prepare(`SELECT id, note_id, body FROM comments`).all()).toEqual([
      { id: 'c1', note_id: 'n1', body: 'hello' },
    ]);

    await runAdvisoryMigrations(client, {
      migrations: [
        {
          id: '0002_revert_users_set_null',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run(tx) {
            revertTable(tx, 'users');
          },
        },
      ],
    });

    expect(client.sqlite.prepare(`SELECT id, author_id FROM notes`).all()).toEqual([{ id: 'n1', author_id: 'u1' }]);
    expect(client.sqlite.prepare(`SELECT id, note_id, body FROM comments`).all()).toEqual([
      { id: 'c1', note_id: 'n1', body: 'hello' },
    ]);
  });

  function snapshotSqliteState(excludeTables: string[] = []) {
    const excluded = new Set(['ran_migrations', ...excludeTables]);
    const masterRows = client.sqlite
      .prepare<[], { type: string; name: string; tbl_name: string; sql: string | null }>(
        `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_autoindex_%' ORDER BY type, name`,
      )
      .all()
      .filter((r) => !excluded.has(r.name) && !excluded.has(r.tbl_name));

    const tableNames = masterRows
      .filter((r) => r.type === 'table')
      .map((r) => r.name);

    const tables: Record<string, unknown[]> = {};
    for (const tbl of tableNames) {
      tables[tbl] = client.sqlite.prepare(`SELECT * FROM "${tbl}" ORDER BY rowid`).all();
    }
    return { masterRows, tables };
  }

  for (const onDeleteAction of ['CASCADE', 'SET NULL', 'RESTRICT'] as const) {
    it(`preserves 3-level, diamond, self-FK, view, triggers, and sqlite_sequence with ON DELETE ${onDeleteAction} across convertTable and revertTable`, async () => {
      createAfWikiSqliteTables();
      client.sqlite.exec(`
        CREATE TABLE trigger_log (
          seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
          msg TEXT NOT NULL
        );
        CREATE TABLE notes (
          id TEXT PRIMARY KEY,
          seq INTEGER,
          author_id TEXT REFERENCES users(id) ON DELETE ${onDeleteAction},
          parent_id TEXT REFERENCES notes(id) ON DELETE ${onDeleteAction},
          title TEXT NOT NULL
        );
        CREATE INDEX notes_author_idx ON notes (author_id);
        CREATE TABLE comments (
          id TEXT PRIMARY KEY,
          author_id TEXT REFERENCES users(id) ON DELETE ${onDeleteAction},
          note_id TEXT REFERENCES notes(id) ON DELETE ${onDeleteAction},
          body TEXT NOT NULL
        );
        CREATE INDEX comments_note_idx ON comments (note_id);
        CREATE VIEW user_note_comments AS
          SELECT u.id AS user_id, u.email, n.id AS note_id, n.parent_id, c.id AS comment_id, c.body
          FROM users u
          JOIN notes n ON n.author_id = u.id
          JOIN comments c ON c.note_id = n.id;
        CREATE TRIGGER notes_ai AFTER INSERT ON notes
        BEGIN
          INSERT INTO trigger_log (msg) VALUES ('note:' || NEW.id);
        END;
        CREATE TRIGGER comments_ai AFTER INSERT ON comments
        BEGIN
          INSERT INTO trigger_log (msg) VALUES ('comment:' || NEW.id);
        END;
      `);

      client.sqlite
        .prepare(
          `INSERT INTO users (id, issuer, oidcSub, email, createdAt, lastLoginAt) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run('u1', 'idp', 'sub1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
      client.sqlite
        .prepare(
          `INSERT INTO users (id, issuer, oidcSub, email, createdAt, lastLoginAt) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run('u2', 'idp', 'sub2', 'b@example.com', '2025-01-02T00:00:00.000Z', '2025-01-02T00:00:00.000Z');

      client.sqlite
        .prepare(`INSERT INTO notes (id, seq, author_id, parent_id, title) VALUES (?, ?, ?, ?, ?)`)
        .run('n1', 1, 'u1', null, 'Root note');
      client.sqlite
        .prepare(`INSERT INTO notes (id, seq, author_id, parent_id, title) VALUES (?, ?, ?, ?, ?)`)
        .run('n2', 2, 'u2', 'n1', 'Child note');
      client.sqlite
        .prepare(`INSERT INTO comments (id, author_id, note_id, body) VALUES (?, ?, ?, ?)`)
        .run('c1', 'u2', 'n1', 'First comment');
      client.sqlite
        .prepare(`INSERT INTO comments (id, author_id, note_id, body) VALUES (?, ?, ?, ?)`)
        .run('c2', 'u1', 'n2', 'Reply comment');

      const beforeAll = snapshotSqliteState();
      const beforeViewRows = client.sqlite.prepare(`SELECT * FROM user_note_comments ORDER BY comment_id`).all();

      await runAdvisoryMigrations(client, {
        migrations: [
          {
            id: `0001_convert_${onDeleteAction}`,
            pg: [],
            sqlite: [],
            sqliteForeignKeysOff: true,
            run(tx) {
              convertTable(tx, {
                table: 'users',
                rewireForeignKeys: true,
                columns: {
                  id: 'id',
                  email: 'email',
                  created_at: (r) => isoTextToTimestamp(r.createdAt),
                  updated_at: (r) => isoTextToTimestamp(r.lastLoginAt),
                },
              });
            },
          },
        ],
      });

      expect(client.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(client.sqlite.pragma('legacy_alter_table', { simple: true })).toBe(0);
      expect(client.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      const afterConvert = snapshotSqliteState(['users', 'users_before_core']);
      expect(afterConvert.tables).toEqual(
        Object.fromEntries(Object.entries(beforeAll.tables).filter(([k]) => k !== 'users')),
      );
      expect(afterConvert.masterRows).toEqual(
        beforeAll.masterRows.filter((r) => r.name !== 'users' && r.tbl_name !== 'users'),
      );
      expect(client.sqlite.prepare(`SELECT * FROM user_note_comments ORDER BY comment_id`).all()).toEqual(beforeViewRows);

      // Revert via runAdvisoryMigrations with sqliteForeignKeysOff: true
      await runAdvisoryMigrations(client, {
        migrations: [
          {
            id: `0002_revert_${onDeleteAction}`,
            pg: [],
            sqlite: [],
            sqliteForeignKeysOff: true,
            run(tx) {
              revertTable(tx, 'users');
            },
          },
        ],
      });

      expect(client.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(client.sqlite.pragma('legacy_alter_table', { simple: true })).toBe(0);
      expect(client.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      const afterRevert = snapshotSqliteState(['users_core']);
      expect(afterRevert.tables).toEqual(beforeAll.tables);
      // SQLite's ALTER TABLE ... RENAME TO double-quotes the renamed table/index identifiers in sqlite_master.sql
      const normalizeTargetQuotes = (rows: typeof beforeAll.masterRows) =>
        rows.map((r) => ({
          ...r,
          sql: r.sql ? r.sql.replace(/"users"/g, 'users').replace(/"users_email_key"/g, 'users_email_key') : r.sql,
        }));
      expect(normalizeTargetQuotes(afterRevert.masterRows)).toEqual(beforeAll.masterRows);
      expect(client.sqlite.prepare(`SELECT * FROM user_note_comments ORDER BY comment_id`).all()).toEqual(beforeViewRows);
    });
  }

  it('refuses convertTable and revertTable with clear error naming sqliteForeignKeysOff when PRAGMA foreign_keys = ON', async () => {
    createAfWikiSqliteTables();
    client.sqlite.exec(`
      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
      );
    `);
    client.sqlite
      .prepare(
        `INSERT INTO users (id, issuer, oidcSub, email, createdAt, lastLoginAt) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('u1', 'idp', 'sub1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
    client.sqlite.prepare(`INSERT INTO notes (id, author_id) VALUES (?, ?)`).run('n1', 'u1');

    await expect(
      runAdvisoryMigrations(client, {
        migrations: [
          {
            id: '0001_missing_fk_off',
            pg: [],
            sqlite: [],
            run(tx) {
              convertTable(tx, {
                table: 'users',
                rewireForeignKeys: true,
                columns: {
                  id: 'id',
                  email: 'email',
                  created_at: (r) => isoTextToTimestamp(r.createdAt),
                  updated_at: (r) => isoTextToTimestamp(r.lastLoginAt),
                },
              });
            },
          },
        ],
      }),
    ).rejects.toThrow(/sqliteForeignKeysOff/);

    expect(client.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(client.sqlite.pragma('legacy_alter_table', { simple: true })).toBe(0);

    // Convert properly with sqliteForeignKeysOff: true, then attempt revert without it
    await runAdvisoryMigrations(client, {
      migrations: [
        {
          id: '0001_convert_ok',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run(tx) {
            convertTable(tx, {
              table: 'users',
              rewireForeignKeys: true,
              columns: {
                id: 'id',
                email: 'email',
                created_at: (r) => isoTextToTimestamp(r.createdAt),
                updated_at: (r) => isoTextToTimestamp(r.lastLoginAt),
              },
            });
          },
        },
      ],
    });

    await expect(
      runAdvisoryMigrations(client, {
        migrations: [
          {
            id: '0002_revert_missing_fk_off',
            pg: [],
            sqlite: [],
            run(tx) {
              revertTable(tx, 'users');
            },
          },
        ],
      }),
    ).rejects.toThrow(/sqliteForeignKeysOff/);

    expect(client.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(client.sqlite.pragma('legacy_alter_table', { simple: true })).toBe(0);
  });

  it('rolls back everything and restores PRAGMA foreign_keys = ON and legacy_alter_table = OFF on error halfway through', async () => {
    createAfWikiSqliteTables();
    client.sqlite.exec(`
      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
      );
    `);
    client.sqlite
      .prepare(
        `INSERT INTO users (id, issuer, oidcSub, email, createdAt, lastLoginAt) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('u1', 'idp', 'sub1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
    client.sqlite.prepare(`INSERT INTO notes (id, author_id) VALUES (?, ?)`).run('n1', 'u1');

    const before = snapshotSqliteState();

    await expect(
      runAdvisoryMigrations(client, {
        migrations: [
          {
            id: '0001_fail_halfway',
            pg: [],
            sqlite: [],
            sqliteForeignKeysOff: true,
            run(tx) {
              convertTable(tx, {
                table: 'users',
                rewireForeignKeys: true,
                columns: {
                  id: 'id',
                  email: 'email',
                  created_at: (r) => isoTextToTimestamp(r.createdAt),
                  updated_at: (r) => isoTextToTimestamp(r.lastLoginAt),
                },
              });
              throw new Error('boom after convertTable');
            },
          },
        ],
      }),
    ).rejects.toThrow('boom after convertTable');

    expect(client.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(client.sqlite.pragma('legacy_alter_table', { simple: true })).toBe(0);

    const after = snapshotSqliteState();
    expect(after.tables).toEqual(before.tables);
    expect(after.masterRows).toEqual(before.masterRows);
  });

  it('rolls back and restores PRAGMA foreign_keys = ON when PRAGMA foreign_key_check fails before COMMIT', async () => {
    createAfWikiSqliteTables();
    client.sqlite.exec(`
      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
      );
    `);
    client.sqlite
      .prepare(
        `INSERT INTO users (id, issuer, oidcSub, email, createdAt, lastLoginAt) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('u1', 'idp', 'sub1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
    client.sqlite.prepare(`INSERT INTO notes (id, author_id) VALUES (?, ?)`).run('n1', 'u1');

    const before = snapshotSqliteState();

    await expect(
      runAdvisoryMigrations(client, {
        migrations: [
          {
            id: '0001_orphan_fk',
            pg: [],
            sqlite: [],
            sqliteForeignKeysOff: true,
            run(tx) {
              if (tx.backend !== 'sqlite') throw new Error('Expected sqlite');
              tx.sqlite.prepare(`INSERT INTO notes (id, author_id) VALUES ('n_orphan', 'missing_user')`).run();
            },
          },
        ],
      }),
    ).rejects.toThrow(/foreign_key_check/i);

    expect(client.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    const after = snapshotSqliteState();
    expect(after.tables).toEqual(before.tables);
    expect(after.masterRows).toEqual(before.masterRows);
  });
});

interface TableSchemaSnapshot {
  columns: Array<{ name: string; type: string; notnull: boolean }>;
  primaryKey: string[];
}

async function snapshotTableSchema(client: DbClient, table: string): Promise<TableSchemaSnapshot> {
  if (client.backend === 'sqlite') {
    const rows = client.sqlite
      .prepare<[], { name: string; type: string; notnull: number; pk: number }>(`PRAGMA table_info("${table}")`)
      .all();
    return {
      columns: rows
        .map((r) => ({
          name: r.name,
          type: r.type.toLowerCase(),
          notnull: Boolean(r.notnull),
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      primaryKey: rows
        .filter((r) => r.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((r) => r.name),
    };
  }

  const colRes = await client.pool.query<{
    column_name: string;
    udt_name: string;
    is_nullable: string;
  }>(
    `SELECT column_name, udt_name, is_nullable
     FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = $1
     ORDER BY column_name`,
    [table],
  );
  const pkRes = await client.pool.query<{ column_name: string }>(
    `SELECT a.attname AS column_name
     FROM pg_index i
     JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
     WHERE i.indrelid = to_regclass($1)
       AND i.indisprimary
     ORDER BY array_position(i.indkey, a.attnum)`,
    [table],
  );
  return {
    columns: colRes.rows.map((r) => ({
      name: r.column_name,
      type: r.udt_name.toLowerCase(),
      notnull: r.is_nullable === 'NO',
    })),
    primaryKey: pkRes.rows.map((r) => r.column_name),
  };
}

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(
    `convertTable schema parity & extended (${backend})`,
    () => {
      let client: DbClient;
      let schema: PgTestSchema | undefined;

      beforeEach(async () => {
        if (backend === 'postgres') {
          schema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_conv_parity');
          client = await schema.createClient({ env: {} });
        } else {
          client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {} });
        }
      });

      afterEach(async () => {
        if (schema) await schema.drop();
        else await client?.close();
      });

      if (backend === 'postgres') it('keeps the microseconds of a time that is copied as it is, across batches', async () => {
        if (client.backend !== 'postgres') return;
        await client.pool.query(`CREATE TABLE audit_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), what text NOT NULL, created_at timestamptz NOT NULL)`);
        await client.pool.query(`INSERT INTO audit_logs (what, created_at)
          SELECT 'n' || n, timestamptz '2026-12-27 10:00:00.123456+00' + n * interval '1 microsecond' FROM generate_series(1, 7) n`);
        await runAdvisoryMigrations(client, {
          migrations: [{ id: 'conv', pg: [], sqlite: [], run: (tx) =>
            convertTable(tx, { table: 'audit_logs', batchSize: 3, columns: { id: 'id', action: 'what', summary: (row) => Object.keys(row).sort().join(), created_at: 'created_at' } }) }],
        });
        const { rows } = await client.pool.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE a.created_at = b.created_at AND a.action = b.what)::int AS same,
          min(a.summary) AS seen FROM audit_logs a JOIN audit_logs_before_core b USING (id)`);
        expect(rows[0]).toEqual({ n: 7, same: 7, seen: 'created_at,id,what' });
      });

      it('matches coreMigrations columns and primary key for every supported table', async () => {
        // Build reference schema via coreMigrations in a separate client/schema
        let refClient: DbClient;
        let refSchema: PgTestSchema | undefined;
        if (backend === 'postgres') {
          refSchema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_conv_ref');
          refClient = await refSchema.createClient({ env: {} });
        } else {
          refClient = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {} });
        }

        try {
          await runAdvisoryMigrations(refClient, { migrations: coreMigrations });

          const tables: Array<{ name: string; col: string }> = [
            { name: 'app_config', col: 'key' },
            { name: 'users', col: 'id' },
            { name: 'user_sessions', col: 'id' },
            { name: 'api_keys', col: 'id' },
            { name: 'audit_logs', col: 'id' },
            { name: 'local_users', col: 'id' },
          ];

          for (const { name, col } of tables) {
            if (client.backend === 'postgres') {
              await client.pool.query(`CREATE TABLE "${name}" (src_col text)`);
            } else {
              client.sqlite.exec(`CREATE TABLE "${name}" (src_col text)`);
            }
          }

          // Convert in dependency order (users before user_sessions/api_keys)
          await withTransaction(client, async (tx) => {
            for (const { name, col } of tables) {
              await convertTable(tx, {
                table: name,
                columns: { [col]: 'src_col' },
              });
            }
          });

          for (const { name } of tables) {
            const actual = await snapshotTableSchema(client, name);
            const expected = await snapshotTableSchema(refClient, name);
            expect(actual, `schema mismatch for ${name}`).toEqual(expected);
          }
        } finally {
          if (refSchema) await refSchema.drop();
          else await refClient.close();
        }
      });

      it('allows createDbConfigStore().upsert across tenants after convertTable on app_config', async () => {
        if (client.backend === 'postgres') {
          await client.pool.query(`CREATE TABLE app_config (k text PRIMARY KEY, v text NOT NULL)`);
          await client.pool.query(`INSERT INTO app_config (k, v) VALUES ('existing', 'val')`);
        } else {
          client.sqlite.exec(`CREATE TABLE app_config (k text PRIMARY KEY, v text NOT NULL)`);
          client.sqlite.prepare(`INSERT INTO app_config (k, v) VALUES ('existing', 'val')`).run();
        }

        await withTransaction(client, async (tx) => {
          await convertTable(tx, {
            table: 'app_config',
            columns: {
              key: 'k',
              value: 'v',
              updated_at: () => new Date('2025-01-01T00:00:00.000Z'),
            },
          });
        });

        const storeA = createDbConfigStore(client, { tenantId: 'tenant-a' });
        const storeB = createDbConfigStore(client, { tenantId: 'tenant-b' });
        await storeA.upsert({ key: 'shared', value: 'a1' });
        await storeB.upsert({ key: 'shared', value: 'b1' });
        await storeA.upsert({ key: 'shared', value: 'a2' });

        expect((await storeA.loadAll()).map((r) => ({ key: r.key, value: r.value }))).toEqual([
          { key: 'shared', value: 'a2' },
        ]);
        expect((await storeB.loadAll()).map((r) => ({ key: r.key, value: r.value }))).toEqual([
          { key: 'shared', value: 'b1' },
        ]);
      });

      it('supports extended: true for users, api_keys, and audit_logs and runs follow-up migrations cleanly', async () => {
        const userId = '550e8400-e29b-41d4-a716-446655440010';
        const auditId = '550e8400-e29b-41d4-a716-446655440020';
        const now = new Date('2025-03-01T00:00:00.000Z');

        if (client.backend === 'postgres') {
          await client.pool.query(`
            CREATE TABLE users (
              id text PRIMARY KEY, email text, issuer text, sub text,
              groups_json text, sv integer, prefs text, last_login text, created text, updated text
            );
            CREATE TABLE api_keys (
              id text PRIMARY KEY, uid text, label text, hash text, prefix text,
              scopes_json text, exp text, author text, hkind text, created text
            );
            CREATE TABLE audit_logs (
              id text PRIMARY KEY, act text, src_ip text, ua text, djson text, created text
            );
          `);
          await client.pool.query(
            `INSERT INTO users VALUES ($1, NULL, 'https://idp.example', 'sub-1', '["admin"]', 3, '{"theme":"dark"}', '2025-03-01T00:00:00.000Z', '2025-03-01T00:00:00.000Z', '2025-03-01T00:00:00.000Z')`,
            [userId],
          );
          await client.pool.query(
            `INSERT INTO api_keys VALUES ('cccccccc-0000-4000-8000-000000000001', $1, 'ci', 'h1', 'af_1', '["read"]', '2026-01-01T00:00:00.000Z', $1, 'sha256', '2025-03-01T00:00:00.000Z')`,
            [userId],
          );
          await client.pool.query(
            `INSERT INTO audit_logs VALUES ($1, 'login', '127.0.0.1', 'vitest', '{"ok":true}', '2025-03-01T00:00:00.000Z')`,
            [auditId],
          );
        } else {
          client.sqlite.exec(`
            CREATE TABLE users (
              id text PRIMARY KEY, email text, issuer text, sub text,
              groups_json text, sv integer, prefs text, last_login text, created text, updated text
            );
            CREATE TABLE api_keys (
              id text PRIMARY KEY, uid text, label text, hash text, prefix text,
              scopes_json text, exp text, author text, hkind text, created text
            );
            CREATE TABLE audit_logs (
              id text PRIMARY KEY, act text, src_ip text, ua text, djson text, created text
            );
          `);
          client.sqlite
            .prepare(`INSERT INTO users VALUES (?, NULL, 'https://idp.example', 'sub-1', '["admin"]', 3, '{"theme":"dark"}', ?, ?, ?)`)
            .run(userId, now.toISOString(), now.toISOString(), now.toISOString());
          client.sqlite
            .prepare(`INSERT INTO api_keys VALUES ('cccccccc-0000-4000-8000-000000000001', ?, 'ci', 'h1', 'af_1', '["read"]', ?, ?, 'sha256', ?)`)
            .run(userId, '2026-01-01T00:00:00.000Z', userId, now.toISOString());
          client.sqlite
            .prepare(`INSERT INTO audit_logs VALUES (?, 'login', '127.0.0.1', 'vitest', '{"ok":true}', ?)`)
            .run(auditId, now.toISOString());
        }

        await withTransaction(client, async (tx) => {
          await convertTable(tx, {
            table: 'users',
            extended: true,
            columns: {
              id: 'id',
              email: 'email',
              issuer: 'issuer',
              oidc_subject: 'sub',
              groups: 'groups_json',
              session_version: 'sv',
              preferences: 'prefs',
              last_login_at: (r) => isoTextToTimestamp(r.last_login),
              created_at: (r) => isoTextToTimestamp(r.created),
              updated_at: (r) => isoTextToTimestamp(r.updated),
            },
          });
          await convertTable(tx, {
            table: 'api_keys',
            extended: true,
            columns: {
              id: 'id',
              user_id: 'uid',
              name: 'label',
              key_hash: 'hash',
              key_prefix: 'prefix',
              scopes: 'scopes_json',
              expires_at: (r) => isoTextToTimestamp(r.exp),
              created_by: 'author',
              hash_kind: 'hkind',
              created_at: (r) => isoTextToTimestamp(r.created),
            },
          });
          await convertTable(tx, {
            table: 'audit_logs',
            extended: true,
            columns: {
              id: 'id',
              action: 'act',
              ip: 'src_ip',
              user_agent: 'ua',
              detail_data: 'djson',
              created_at: (r) => isoTextToTimestamp(r.created),
            },
          });
        });

        await expect(
          runAdvisoryMigrations(client, {
            migrations: [...usersMigrations, ...apiKeysMigrations, ...auditMigrations],
          }),
        ).resolves.toMatchObject({
          applied: [
            '0004_users_shared_columns',
            '0013_users_form',
            '0024_users_identity_key',
            '0005_api_keys_shared_columns',
            '0015_api_keys_form',
            '0006_audit_logs_shared_columns',
            '0007_audit_logs_tenant_created_id_idx',
            '0016_audit_logs_form',
          ],
        });

        if (client.backend === 'postgres') {
          const u = await client.pool.query<{
            email: string | null;
            issuer: string;
            oidc_subject: string;
            groups: string[];
            session_version: number;
            preferences: unknown;
          }>(`SELECT email, issuer, oidc_subject, groups, session_version, preferences FROM users WHERE id = $1`, [userId]);
          expect(u.rows[0]).toEqual({
            email: null,
            issuer: 'https://idp.example',
            oidc_subject: 'sub-1',
            groups: ['admin'],
            session_version: 3,
            preferences: { theme: 'dark' },
          });
          const idx = await client.pool.query<{ indexname: string }>(
            `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'users' AND indexname = 'users_tenant_id_email_key'`,
          );
          expect(idx.rows).toHaveLength(1);
          const k = await client.pool.query<{ scopes: string; created_by: string; hash_kind: string }>(
            `SELECT scopes, created_by, hash_kind FROM api_keys WHERE id = 'cccccccc-0000-4000-8000-000000000001'`,
          );
          expect(k.rows[0]).toEqual({ scopes: ['read'], created_by: userId, hash_kind: 'sha256' });
          const a = await client.pool.query<{ ip: string; user_agent: string; detail_data: unknown }>(
            `SELECT ip, user_agent, detail_data FROM audit_logs WHERE id = $1`,
            [auditId],
          );
          expect(a.rows[0]).toEqual({ ip: '127.0.0.1', user_agent: 'vitest', detail_data: { ok: true } });
        } else {
          const u = client.sqlite
            .prepare(`SELECT email, issuer, oidc_subject, groups, session_version, preferences FROM users WHERE id = ?`)
            .get(userId);
          expect(u).toEqual({
            email: null,
            issuer: 'https://idp.example',
            oidc_subject: 'sub-1',
            groups: '["admin"]',
            session_version: 3,
            preferences: '{"theme":"dark"}',
          });
          const idx = client.sqlite
            .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users' AND name = 'users_tenant_id_email_key'`)
            .get();
          expect(idx).toEqual({ name: 'users_tenant_id_email_key' });
          const k = client.sqlite
            .prepare(`SELECT scopes, created_by, hash_kind FROM api_keys WHERE id = 'cccccccc-0000-4000-8000-000000000001'`)
            .get();
          expect(k).toEqual({ scopes: '["read"]', created_by: userId, hash_kind: 'sha256' });
          const a = client.sqlite
            .prepare(`SELECT ip, user_agent, detail_data FROM audit_logs WHERE id = ?`)
            .get(auditId);
          expect(a).toEqual({ ip: '127.0.0.1', user_agent: 'vitest', detail_data: '{"ok":true}' });
        }
      });

      it('restores original index names on revertTable when extended: true', async () => {
        const listIndexes = async (table: string): Promise<string[]> => {
          if (client.backend === 'postgres') {
            const res = await client.pool.query<{ indexname: string }>(
              `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1 ORDER BY indexname`,
              [table],
            );
            return res.rows.map((r) => r.indexname);
          }
          const rows = client.sqlite
            .prepare<[string], { name: string }>(
              `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name`,
            )
            .all(table);
          return rows.map((r) => r.name);
        };

        if (client.backend === 'postgres') {
          await client.pool.query(`
            CREATE TABLE users (
              id text PRIMARY KEY, email text, tenant_id text NOT NULL DEFAULT 'default',
              created text NOT NULL, updated text NOT NULL
            );
            CREATE UNIQUE INDEX users_tenant_email_key ON users (tenant_id, email);
            CREATE INDEX users_custom_idx ON users (email);
            CREATE TABLE api_keys (
              id text PRIMARY KEY, user_id text, name text NOT NULL,
              key_hash text NOT NULL, key_prefix text NOT NULL, created text NOT NULL
            );
            CREATE UNIQUE INDEX api_keys_key_hash_key ON api_keys (key_hash);
            CREATE INDEX api_keys_prefix_idx ON api_keys (key_prefix);
            CREATE TABLE audit_logs (
              id text PRIMARY KEY, action text NOT NULL, created text NOT NULL
            );
            CREATE INDEX audit_logs_created_at_idx ON audit_logs (created);
          `);
        } else {
          client.sqlite.exec(`
            CREATE TABLE users (
              id text PRIMARY KEY, email text, tenant_id text NOT NULL DEFAULT 'default',
              created text NOT NULL, updated text NOT NULL
            );
            CREATE UNIQUE INDEX users_tenant_email_key ON users (tenant_id, email);
            CREATE INDEX users_custom_idx ON users (email);
            CREATE TABLE api_keys (
              id text PRIMARY KEY, user_id text, name text NOT NULL,
              key_hash text NOT NULL, key_prefix text NOT NULL, created text NOT NULL
            );
            CREATE UNIQUE INDEX api_keys_key_hash_key ON api_keys (key_hash);
            CREATE INDEX api_keys_prefix_idx ON api_keys (key_prefix);
            CREATE TABLE audit_logs (
              id text PRIMARY KEY, action text NOT NULL, created text NOT NULL
            );
            CREATE INDEX audit_logs_created_at_idx ON audit_logs (created);
          `);
        }

        const beforeUsersIdx = await listIndexes('users');
        const beforeApiKeysIdx = await listIndexes('api_keys');
        const beforeAuditLogsIdx = await listIndexes('audit_logs');

        await withTransaction(client, async (tx) => {
          await convertTable(tx, {
            table: 'users',
            extended: true,
            columns: {
              id: 'id',
              email: 'email',
              tenant_id: 'tenant_id',
              created_at: (r) => isoTextToTimestamp(r.created),
              updated_at: (r) => isoTextToTimestamp(r.updated),
            },
          });
          await convertTable(tx, {
            table: 'api_keys',
            extended: true,
            columns: {
              id: 'id',
              user_id: 'user_id',
              name: 'name',
              key_hash: 'key_hash',
              key_prefix: 'key_prefix',
              created_at: (r) => isoTextToTimestamp(r.created),
            },
          });
          await convertTable(tx, {
            table: 'audit_logs',
            extended: true,
            columns: {
              id: 'id',
              action: 'action',
              created_at: (r) => isoTextToTimestamp(r.created),
            },
          });
        });

        await runAdvisoryMigrations(client, {
          migrations: [
            {
              id: '0001_revert_extended',
              pg: [],
              sqlite: [],
              sqliteForeignKeysOff: true,
              run(tx) {
                if (tx.backend === 'sqlite') {
                  revertTable(tx, 'audit_logs', { extended: true });
                  revertTable(tx, 'api_keys', { extended: true });
                  revertTable(tx, 'users', { extended: true });
                  return;
                }
                return (async () => {
                  await revertTable(tx, 'audit_logs', { extended: true });
                  await revertTable(tx, 'api_keys', { extended: true });
                  await revertTable(tx, 'users', { extended: true });
                })();
              },
            },
          ],
        });

        expect(await listIndexes('users')).toEqual(beforeUsersIdx);
        expect(await listIndexes('api_keys')).toEqual(beforeApiKeysIdx);
        expect(await listIndexes('audit_logs')).toEqual(beforeAuditLogsIdx);
      });
    },
  );
}

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(`convertTable value check (${backend})`, () => {
    let client: DbClient;
    let schema: PgTestSchema | undefined;
    const pg = backend === 'postgres';

    beforeEach(async () => {
      if (pg) {
        schema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_conv_values');
        client = await schema.createClient({ env: {} });
      } else {
        client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {} });
      }
    });

    afterEach(async () => {
      if (schema) await schema.drop();
      else await client?.close();
    });

    const query = async (sql: string): Promise<Record<string, unknown>[]> =>
      client.backend === 'postgres'
        ? (await client.pool.query(sql)).rows
        : (client.sqlite.prepare(sql).all() as Record<string, unknown>[]);
    const exec = async (sql: string): Promise<void> => {
      if (client.backend === 'postgres') await client.pool.query(sql);
      else client.sqlite.exec(sql);
    };

    const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const lit = (value: string | null) => (value === null ? 'NULL' : `'${value}'`);

    /** A source table `audit_logs` with its own key, so that a bad id is not the key. */
    async function source(rows: Array<{ id?: string | null; at?: string | null; detail?: string | null }>) {
      await exec('CREATE TABLE audit_logs (row_no integer PRIMARY KEY, id text, what text, "createdAt" text, detail text)');
      for (const [i, row] of rows.entries()) {
        const { id = UUID(i + 1), at = '2026-01-01T10:00:00.000Z', detail = null } = row;
        await exec(`INSERT INTO audit_logs VALUES (${i + 1}, ${lit(id)}, 'n', ${lit(at)}, ${lit(detail)})`);
      }
    }

    const direct = { id: 'id', action: 'what', created_at: 'createdAt', detail_data: 'detail' };

    /** Converts, expects a refusal and checks, inside the same transaction, that nothing changed. */
    async function refused(options: Parameters<typeof convertTable>[1], keyColumn = 'row_no'): Promise<MigrationValueError> {
      const table = options.table;
      const select = `SELECT * FROM "${table}" ORDER BY "${keyColumn}"`;
      const before = await query(select);
      let caught: unknown;
      await withTransaction(client, async (tx) => {
        try {
          await convertTable(tx, options);
        } catch (error) {
          caught = error;
        }
        const found = tx.backend === 'postgres'
          ? (await tx.client.query(`SELECT to_regclass('${table}_before_core') AS t`)).rows[0].t
          : (tx.sqlite.prepare(`SELECT name FROM sqlite_master WHERE name = '${table}_before_core'`).get() ?? null);
        expect(found).toBeNull();
        const now = tx.backend === 'postgres'
          ? (await tx.client.query(select)).rows
          : tx.sqlite.prepare(select).all();
        expect(now).toEqual(before);
      });
      expect(caught).toBeInstanceOf(MigrationValueError);
      return caught as MigrationValueError;
    }

    it('names every bad time, id and JSON value and changes nothing', async () => {
      const badId = pg ? 'not-a-uuid' : '';
      await source([{}, { at: '{now_iso}' }, { id: badId }, { detail: '{oops' }, { id: null }]);

      const error = await refused({ table: 'audit_logs', columns: direct });

      expect(error.message).toBe(
        [
          'Migration stopped, nothing was changed:',
          '- audit_logs.id: 2 values do not fit uuid',
          `    row_no=3: string of length ${badId.length}`,
          '    row_no=5: null',
          '- audit_logs.created_at (from "createdAt"): 1 value does not fit timestamptz',
          '    row_no=2: string of length 9',
          '- audit_logs.detail_data (from "detail"): 1 value does not fit jsonb',
          '    row_no=4: string of length 5',
        ].join('\n'),
      );
      expect(error.misfits.map((m) => [m.table, m.column, m.count])).toEqual([
        ['audit_logs', 'id', 2],
        ['audit_logs', 'created_at', 1],
        ['audit_logs', 'detail_data', 1],
      ]);
      expect(error.message).not.toMatch(/now_iso|oops|not-a-uuid/);
    });

    it('names the row on which a converter throws, without its message', async () => {
      await source([{}, { at: '{now_iso}' }]);

      const error = await refused({
        table: 'audit_logs',
        columns: { ...direct, created_at: (row) => isoTextToTimestamp(row.createdAt) },
      });

      expect(error.message).toContain('- audit_logs.created_at: 1 value does not fit its converter\n    row_no=2: converter threw Error');
      expect(error.message).not.toContain('now_iso');
    });

    it('lists the first ten rows and counts all of them, across batches', async () => {
      await source(Array.from({ length: 13 }, (_, i) => (i === 0 ? {} : { at: '2026-02-30' })));

      const error = await refused({ table: 'audit_logs', batchSize: 4, columns: direct });

      expect(error.misfits[0]!.count).toBe(12);
      expect(error.misfits[0]!.rows!.map((r) => r.key)).toEqual(Array.from({ length: 10 }, (_, i) => `row_no=${i + 2}`));
      expect(error.message).toContain('12 values do not fit timestamptz (first 10 rows)');
    });

    it('never prints a bad value that is the primary key itself', async () => {
      await exec('CREATE TABLE audit_logs (id text PRIMARY KEY, what text, "createdAt" text, detail text)');
      const secret = pg ? 'sk-secret-value' : '';
      await exec(`INSERT INTO audit_logs VALUES ('${secret}', 'n', '2026-01-01T10:00:00Z', NULL)`);

      const error = await refused({ table: 'audit_logs', columns: direct }, 'id');

      expect(error.message).toContain(`    ${pg ? 'ctid=(0,1)' : 'rowid=1'}: string of length ${secret.length}`);
      expect(error.message).not.toContain('sk-secret');
    });

    it('checks yes/no, number, required and JSON values', async () => {
      await exec('CREATE TABLE users (row_no integer PRIMARY KEY, id text, active text, version text, groups text)');
      await exec(`INSERT INTO users VALUES (1, '${UUID(1)}', 'maybe', '1.5', NULL)`);

      const error = await refused({
        table: 'users',
        columns: { id: 'id', is_active: 'active', session_version: 'version', groups: 'groups', created_at: () => new Date('x'), updated_at: () => new Date(0) },
      });

      expect(error.misfits.map((m) => [m.column, m.expected])).toEqual([
        ['is_active', 'boolean'],
        ['session_version', 'integer'],
        ['groups', 'a value (the column is NOT NULL)'],
        ['created_at', 'timestamptz'],
      ]);
      expect(error.message).not.toMatch(/maybe|1\.5/);
    });

    if (pg) it('passes on a database error from a converter as it is', async () => {
      await source([{}]);
      await expect(
        withTransaction(client, async (tx) => {
          if (tx.backend !== 'postgres') return;
          await convertTable(tx, {
            table: 'audit_logs',
            columns: { ...direct, summary: async () => (await tx.client.query('SELECT 1/0 AS n')).rows[0].n },
          });
        }),
      ).rejects.toThrow('division by zero');
    });

    if (pg) it('refuses an upper-case id, which a cast would rewrite', async () => {
      await source([{ id: UUID(1).replace(/0000-4000/, 'ABCD-4000') }]);
      const error = await refused({ table: 'audit_logs', columns: direct });
      expect(error.misfits.map((m) => m.column)).toEqual(['id']);
    });

    if (pg) it('copies typed times whatever the DateStyle of the session', async () => {
      await exec(`CREATE TABLE audit_logs (id uuid PRIMARY KEY, what text, at timestamptz)`);
      await exec(`INSERT INTO audit_logs VALUES ('${UUID(1)}', 'n', '2026-03-04T05:06:07Z')`);
      await withTransaction(client, async (tx) => {
        if (tx.backend !== 'postgres') return;
        await tx.client.query(`SET LOCAL DateStyle = 'German'`);
        await convertTable(tx, { table: 'audit_logs', columns: { id: 'id', action: 'what', created_at: 'at' } });
      });
      expect((await query('SELECT count(*)::int AS n FROM audit_logs'))[0]).toEqual({ n: 1 });
    });
  });
}
