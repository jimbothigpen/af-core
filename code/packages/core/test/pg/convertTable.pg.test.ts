import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  convertTable,
  isoTextToTimestamp,
  revertTable,
  runAdvisoryMigrations,
  toJsonText,
  uuidToText,
  withTransaction,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from './helpers.js';

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) {
  logPgSkip('convertTable.pg.test.ts');
}

describe.skipIf(!testDbUrl)('convertTable & revertTable (PostgreSQL)', () => {
  let schema: PgTestSchema;

  beforeAll(async () => {
    schema = await createPgTestSchema(testDbUrl!, 'af_convert');
  });

  beforeEach(async () => {
    await schema.reset();
  });

  afterAll(async () => {
    await schema?.drop();
  });

  async function createAfTaskTables(client: Awaited<ReturnType<PgTestSchema['createClient']>>) {
    await client.pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        username text NOT NULL UNIQUE,
        email text UNIQUE,
        role text NOT NULL DEFAULT 'viewer',
        subject text UNIQUE,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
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
      );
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
      );
    `);
  }

  async function createAfWikiPgTables(client: Awaited<ReturnType<PgTestSchema['createClient']>>) {
    await client.pool.query(`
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
      );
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
      );
    `);
  }

  it('converts af-task users, api_keys, and audit_logs (3 rows each incl. nulls) and rewires FK', async () => {
    const client = await schema.createClient();
    await createAfTaskTables(client);

    const u1 = '11111111-1111-4111-8111-111111111111';
    const u2 = '22222222-2222-4222-8222-222222222222';
    const u3 = '33333333-3333-4333-8333-333333333333';
    await client.pool.query(
      `INSERT INTO users (id, username, email, role, subject, tenant_id) VALUES
       ($1, 'alice', 'alice@example.com', 'admin', 'sub-1', 'tenant-a'),
       ($2, 'bob', NULL, 'viewer', NULL, 'default'),
       ($3, 'carol', 'carol@example.com', 'editor', 'sub-3', 'tenant-b')`,
      [u1, u2, u3],
    );

    const k1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const k2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const k3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await client.pool.query(
      `INSERT INTO api_keys (id, name, prefix, key_hash, tenant_id, scopes, user_id, last_used_at, revoked_at) VALUES
       ($1, 'Key 1', 'af_1', 'hash_1', 'tenant-a', ARRAY['read','write'], $4, '2025-02-01T00:00:00Z', NULL),
       ($2, 'Key 2', 'af_2', 'hash_2', 'default', ARRAY[]::text[], NULL, NULL, '2025-03-01T00:00:00Z'),
       ($3, 'Key 3', 'af_3', 'hash_3', 'tenant-b', ARRAY['admin'], $5, NULL, NULL)`,
      [k1, k2, k3, u1, u3],
    );

    const a1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const a2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const a3 = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    await client.pool.query(
      `INSERT INTO audit_logs (id, actor, action, target_type, target_id, auth_method, summary, tenant_id, detail_json) VALUES
       ($1, 'alice', 'task.create', 'task', 't1', 'jwt', 'Created task', 'tenant-a', '{"priority":1}'::jsonb),
       ($2, 'system', 'cron.run', NULL, NULL, NULL, NULL, 'default', NULL),
       ($3, 'carol', 'task.close', 'task', 't2', 'api_key', 'Closed task', 'tenant-b', '{"ok":true}'::jsonb)`,
      [a1, a2, a3],
    );

    // Without rewireForeignKeys, converting users stops because api_keys has a FK to users
    await expect(
      withTransaction(client, async (tx) => {
        await convertTable(tx, {
          table: 'users',
          columns: {
            id: 'id',
            email: (r) => (r.email as string | null) ?? `${String(r.username)}@local.invalid`,
            username: 'username',
            role: 'role',
            tenant_id: 'tenant_id',
            created_at: 'created_at',
            updated_at: 'updated_at',
          },
        });
      }),
    ).rejects.toThrow(/api_keys/);

    await withTransaction(client, async (tx) => {
      await convertTable(tx, {
        table: 'users',
        rewireForeignKeys: true,
        columns: {
          id: 'id',
          email: (r) => (r.email as string | null) ?? `${String(r.username)}@local.invalid`,
          username: 'username',
          role: 'role',
          tenant_id: 'tenant_id',
          created_at: 'created_at',
          updated_at: 'updated_at',
        },
      });

      await convertTable(tx, {
        table: 'api_keys',
        columns: {
          id: (r) => uuidToText(r.id),
          user_id: 'user_id',
          name: 'name',
          key_hash: 'key_hash',
          key_prefix: 'prefix',
          last_used_at: 'last_used_at',
          revoked_at: 'revoked_at',
          tenant_id: 'tenant_id',
          created_at: 'created_at',
        },
      });

      await convertTable(tx, {
        table: 'audit_logs',
        columns: {
          id: 'id',
          actor: 'actor',
          auth_method: 'auth_method',
          resource_type: 'target_type',
          resource_id: 'target_id',
          action: 'action',
          summary: 'summary',
          detail: (r) => toJsonText(r.detail_json),
          tenant_id: 'tenant_id',
          created_at: 'created_at',
        },
      });
    });

    const { rows: users } = await client.pool.query('SELECT * FROM users ORDER BY username');
    expect(users).toHaveLength(3);
    expect(users[1]).toMatchObject({ id: u2, username: 'bob', email: 'bob@local.invalid', is_active: true });

    const { rows: keys } = await client.pool.query('SELECT * FROM api_keys ORDER BY name');
    expect(keys).toHaveLength(3);
    expect(keys[0]).toMatchObject({ id: k1, user_id: u1, key_prefix: 'af_1', key_hash: 'hash_1' });
    expect(keys[1]).toMatchObject({ id: k2, user_id: null, last_used_at: null });

    const { rows: audits } = await client.pool.query('SELECT * FROM audit_logs ORDER BY action');
    expect(audits).toHaveLength(3);
    expect(audits[0]).toMatchObject({ id: a2, resource_type: null, detail: null });
    expect(audits[2]).toMatchObject({ id: a1, resource_type: 'task', detail: '{"priority":1}' });
  });

  it('converts af-wiki PostgreSQL users and api_keys (3 rows each incl. nulls) and reverts cleanly', async () => {
    const client = await schema.createClient();
    await createAfWikiPgTables(client);

    const u1 = '11111111-1111-4111-8111-111111111111';
    const u2 = '22222222-2222-4222-8222-222222222222';
    const u3 = '33333333-3333-4333-8333-333333333333';
    await client.pool.query(
      `INSERT INTO users (id, issuer, oidc_sub, username, email, name, tenant_id, created_at, last_login_at) VALUES
       ($1, 'idp', 's1', 'alice', 'alice@example.com', 'Alice', 'tenant-a', '2025-01-01T00:00:00.000Z', '2025-01-02T00:00:00.000Z'),
       ($2, 'idp', 's2', NULL, 'bob@example.com', NULL, 'default', '2025-01-03T00:00:00.000Z', '2025-01-04T00:00:00.000Z'),
       ($3, 'idp', 's3', 'carol', NULL, 'Carol', 'tenant-b', '2025-01-05T00:00:00.000Z', '2025-01-06T00:00:00.000Z')`,
      [u1, u2, u3],
    );

    await client.pool.query(
      `INSERT INTO api_keys (id, user_id, name, key_prefix, key_hash, rate_limit_rpm, last_used_at, revoked_at, tenant_id, created_at) VALUES
       ('cccccccc-0000-4000-8000-000000000001', $1, 'K1', 'af_1', 'h1', 60, '2025-02-01T00:00:00.000Z', NULL, 'tenant-a', '2025-01-01T00:00:00.000Z'),
       ('cccccccc-0000-4000-8000-000000000002', NULL, 'K2', 'af_2', 'h2', 60, NULL, '2025-03-01T00:00:00.000Z', 'default', '2025-01-02T00:00:00.000Z'),
       ('cccccccc-0000-4000-8000-000000000003', $2, 'K3', 'af_3', 'h3', 120, NULL, NULL, 'tenant-b', '2025-01-03T00:00:00.000Z')`,
      [u1, u2],
    );

    await withTransaction(client, async (tx) => {
      await convertTable(tx, {
        table: 'users',
        columns: {
          id: 'id',
          email: (r) => (r.email as string | null) ?? `${String(r.username)}@local.invalid`,
          username: 'username',
          display_name: 'name',
          tenant_id: 'tenant_id',
          created_at: (r) => isoTextToTimestamp(r.created_at),
          updated_at: (r) => isoTextToTimestamp(r.last_login_at),
        },
      });
      await convertTable(tx, {
        table: 'api_keys',
        columns: {
          id: 'id',
          user_id: 'user_id',
          name: 'name',
          key_hash: 'key_hash',
          key_prefix: 'key_prefix',
          rate_limit_rpm: 'rate_limit_rpm',
          last_used_at: (r) => isoTextToTimestamp(r.last_used_at),
          revoked_at: (r) => isoTextToTimestamp(r.revoked_at),
          tenant_id: 'tenant_id',
          created_at: (r) => isoTextToTimestamp(r.created_at),
        },
      });
    });

    const { rows: users } = await client.pool.query('SELECT * FROM users ORDER BY id');
    expect(users).toHaveLength(3);
    expect(users[2]).toMatchObject({ id: u3, email: 'carol@local.invalid' });

    await withTransaction(client, async (tx) => {
      await revertTable(tx, 'api_keys');
      await revertTable(tx, 'users');
    });

    const { rows: revertedUsers } = await client.pool.query('SELECT id, oidc_sub FROM users ORDER BY id');
    expect(revertedUsers).toHaveLength(3);
    expect(revertedUsers[0]).toEqual({ id: u1, oidc_sub: 's1' });
    const { rows: coreUsers } = await client.pool.query('SELECT id FROM users_core ORDER BY id');
    expect(coreUsers).toHaveLength(3);
  });

  it('rewires a foreign key with converted column type when rewireForeignKeys is true', async () => {
    const client = await schema.createClient();
    await createAfWikiPgTables(client);
    await client.pool.query(`
      CREATE TABLE wiki_notes (
        id text PRIMARY KEY,
        author_id text REFERENCES users(id) ON DELETE CASCADE
      )
    `);

    const u1 = '11111111-1111-4111-8111-111111111111';
    await client.pool.query(
      `INSERT INTO users (id, issuer, oidc_sub, email, created_at, last_login_at) VALUES ($1, 'idp', 's1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
      [u1],
    );
    await client.pool.query(`INSERT INTO wiki_notes (id, author_id) VALUES ('n1', $1)`, [u1]);

    await withTransaction(client, async (tx) => {
      await convertTable(tx, {
        table: 'users',
        rewireForeignKeys: true,
        columns: {
          id: 'id',
          email: 'email',
          created_at: (r) => isoTextToTimestamp(r.created_at),
          updated_at: (r) => isoTextToTimestamp(r.last_login_at),
        },
      });
    });

    // wiki_notes.author_id should now be uuid and reference users(id)
    const { rows: colRows } = await client.pool.query<{ data_type: string }>(
      `SELECT data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'wiki_notes' AND column_name = 'author_id'`,
      [schema.schemaName],
    );
    expect(colRows[0]?.data_type).toBe('uuid');

    await expect(
      client.pool.query(`INSERT INTO wiki_notes (id, author_id) VALUES ('n2', '00000000-0000-0000-0000-000000000000')`),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('changes nothing on PostgreSQL when a converter throws', async () => {
    const client = await schema.createClient();
    await createAfWikiPgTables(client);
    await client.pool.query(
      `INSERT INTO users (id, issuer, oidc_sub, email, created_at, last_login_at) VALUES ('u1', 'idp', 's1', 'a@example.com', 'not-iso', '2025-01-01T00:00:00.000Z')`,
    );

    await expect(
      withTransaction(client, async (tx) => {
        await convertTable(tx, {
          table: 'users',
          columns: {
            id: 'id',
            email: 'email',
            created_at: (r) => isoTextToTimestamp(r.created_at),
            updated_at: (r) => isoTextToTimestamp(r.last_login_at),
          },
        });
      }),
    ).rejects.toThrow();

    const { rows: tables } = await client.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1`,
      [schema.schemaName],
    );
    expect(tables.map((r) => r.table_name)).not.toContain('users_before_core');
    const { rows } = await client.pool.query('SELECT id, oidc_sub FROM users');
    expect(rows).toEqual([{ id: 'u1', oidc_sub: 's1' }]);
  });

  it('works inside runAdvisoryMigrations on PostgreSQL', async () => {
    const client = await schema.createClient();
    await createAfWikiPgTables(client);
    const u1 = '11111111-1111-4111-8111-111111111111';
    await client.pool.query(
      `INSERT INTO users (id, issuer, oidc_sub, email, created_at, last_login_at) VALUES ($1, 'idp', 's1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
      [u1],
    );

    const res = await runAdvisoryMigrations(client, {
      migrations: [
        {
          id: '0001_convert_users_pg',
          pg: [],
          sqlite: [],
          async run(tx) {
            await convertTable(tx, {
              table: 'users',
              columns: {
                id: 'id',
                email: 'email',
                created_at: (r) => isoTextToTimestamp(r.created_at),
                updated_at: (r) => isoTextToTimestamp(r.last_login_at),
              },
            });
          },
        },
      ],
    });

    expect(res.applied).toEqual(['0001_convert_users_pg']);
    const { rows } = await client.pool.query('SELECT id, email FROM users');
    expect(rows).toEqual([{ id: u1, email: 'a@example.com' }]);
  });

  it('restores original index names on revertTable for local_users', async () => {
    const client = await schema.createClient();
    await client.pool.query(`
      CREATE TABLE local_users (
        id text PRIMARY KEY,
        tenant_id text NOT NULL DEFAULT 'default',
        username text NOT NULL,
        password_hash text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX local_users_tenant_username_key ON local_users (tenant_id, username);
      CREATE INDEX local_users_tenant_idx ON local_users (tenant_id);
      INSERT INTO local_users (id, tenant_id, username, password_hash) VALUES ('cccccccc-0000-4000-8000-000000000004', 'default', 'alice', 'hash');
    `);

    await withTransaction(client, async (tx) => {
      await convertTable(tx, {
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

    await withTransaction(client, async (tx) => {
      await revertTable(tx, 'local_users');
    });

    const { rows: idxRows } = await client.pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'local_users' ORDER BY indexname`,
      [schema.schemaName],
    );
    expect(idxRows.map((r) => r.indexname)).toEqual([
      'local_users_pkey',
      'local_users_tenant_idx',
      'local_users_tenant_username_key',
    ]);
  });

  it('restores FK definitions and column types on revertTable so post-revert inserts succeed', async () => {
    const client = await schema.createClient();
    await createAfWikiPgTables(client);
    await client.pool.query(`
      CREATE TABLE wiki_notes (
        id text PRIMARY KEY,
        author_id text REFERENCES users(id) ON DELETE CASCADE
      )
    `);

    const u1 = '11111111-1111-4111-8111-111111111111';
    await client.pool.query(
      `INSERT INTO users (id, issuer, oidc_sub, email, created_at, last_login_at) VALUES ($1, 'idp', 's1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
      [u1],
    );
    await client.pool.query(`INSERT INTO wiki_notes (id, author_id) VALUES ('n1', $1)`, [u1]);

    await withTransaction(client, async (tx) => {
      await convertTable(tx, {
        table: 'users',
        rewireForeignKeys: true,
        columns: {
          id: 'id',
          email: 'email',
          created_at: (r) => isoTextToTimestamp(r.created_at),
          updated_at: (r) => isoTextToTimestamp(r.last_login_at),
        },
      });
    });

    await withTransaction(client, async (tx) => {
      await revertTable(tx, 'users');
    });

    const { rows: colRows } = await client.pool.query<{ data_type: string }>(
      `SELECT data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'wiki_notes' AND column_name = 'author_id'`,
      [schema.schemaName],
    );
    expect(colRows[0]?.data_type).toBe('text');

    // Insert a non-UUID user into restored users and reference it from wiki_notes
    await client.pool.query(
      `INSERT INTO users (id, issuer, oidc_sub, email, created_at, last_login_at) VALUES ('user-after-revert', 'idp', 's2', 'b@example.com', '2025-01-02T00:00:00.000Z', '2025-01-02T00:00:00.000Z')`,
    );
    await client.pool.query(`INSERT INTO wiki_notes (id, author_id) VALUES ('n2', 'user-after-revert')`);
  });

  it('re-converts after a revert and ensures all core indexes exist on the new table', async () => {
    const client = await schema.createClient();
    await createAfWikiPgTables(client);
    const u1 = '11111111-1111-4111-8111-111111111111';
    await client.pool.query(
      `INSERT INTO users (id, issuer, oidc_sub, email, created_at, last_login_at) VALUES ($1, 'idp', 's1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
      [u1],
    );

    await withTransaction(client, async (tx) => {
      await convertTable(tx, {
        table: 'users',
        columns: {
          id: 'id',
          email: 'email',
          created_at: (r) => isoTextToTimestamp(r.created_at),
          updated_at: (r) => isoTextToTimestamp(r.last_login_at),
        },
      });
    });

    await withTransaction(client, async (tx) => {
      await revertTable(tx, 'users');
    });

    await withTransaction(client, async (tx) => {
      await convertTable(tx, {
        table: 'users',
        backupName: 'users_before_core_2',
        columns: {
          id: 'id',
          email: 'email',
          created_at: (r) => isoTextToTimestamp(r.created_at),
          updated_at: (r) => isoTextToTimestamp(r.last_login_at),
        },
      });
    });

    const { rows: idxRows } = await client.pool.query<{ tablename: string; indexname: string }>(
      `SELECT tablename, indexname FROM pg_indexes WHERE schemaname = $1 AND indexname = 'users_tenant_id_email_key'`,
      [schema.schemaName],
    );
    expect(idxRows).toEqual([{ tablename: 'users', indexname: 'users_tenant_id_email_key' }]);
  });

  it('preserves DEFERRABLE INITIALLY DEFERRED on rewired foreign keys across convertTable and revertTable', async () => {
    const client = await schema.createClient();
    await createAfWikiPgTables(client);
    await client.pool.query(`
      CREATE TABLE wiki_notes (
        id text PRIMARY KEY,
        author_id text CONSTRAINT wiki_notes_author_fkey REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
      )
    `);

    const u1 = '11111111-1111-4111-8111-111111111111';
    await client.pool.query(
      `INSERT INTO users (id, issuer, oidc_sub, email, created_at, last_login_at) VALUES ($1, 'idp', 's1', 'a@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
      [u1],
    );
    await client.pool.query(`INSERT INTO wiki_notes (id, author_id) VALUES ('n1', $1)`, [u1]);

    const getFkDef = async () => {
      const { rows } = await client.pool.query<{ def: string }>(
        `SELECT pg_get_constraintdef(c.oid) AS def
         FROM pg_constraint c
         JOIN pg_class rel ON rel.oid = c.conrelid
         JOIN pg_namespace ns ON ns.oid = rel.relnamespace
         WHERE ns.nspname = $1 AND rel.relname = 'wiki_notes' AND c.conname = 'wiki_notes_author_fkey'`,
        [schema.schemaName],
      );
      return rows[0]?.def;
    };

    const defBefore = await getFkDef();
    expect(defBefore).toContain('DEFERRABLE INITIALLY DEFERRED');

    await withTransaction(client, async (tx) => {
      await convertTable(tx, {
        table: 'users',
        rewireForeignKeys: true,
        columns: {
          id: 'id',
          email: 'email',
          created_at: (r) => isoTextToTimestamp(r.created_at),
          updated_at: (r) => isoTextToTimestamp(r.last_login_at),
        },
      });
    });

    const defAfterConvert = await getFkDef();
    expect(defAfterConvert).toContain('DEFERRABLE INITIALLY DEFERRED');

    await withTransaction(client, async (tx) => {
      await revertTable(tx, 'users');
    });

    const defAfterRevert = await getFkDef();
    expect(defAfterRevert).toBe(defBefore);
  });
});
