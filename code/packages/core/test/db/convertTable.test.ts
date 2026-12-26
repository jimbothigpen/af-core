import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  booleanToInt,
  convertTable,
  createDbClient,
  intToBoolean,
  isoTextToTimestamp,
  revertTable,
  runAdvisoryMigrations,
  toBoolean,
  toJsonText,
  uuidToText,
  withTransaction,
  type ConvertTableResult,
  type SqliteDbClient,
} from '../../src/db/index.js';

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
        { name: 'users_email_key', tbl_name: 'users' },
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
    expect(idxs).toEqual([{ name: 'users_email_key', tbl_name: 'users' }]);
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
