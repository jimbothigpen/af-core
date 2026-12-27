import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { coreMigrations, runAdvisoryMigrations } from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from './helpers.js';

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) {
  logPgSkip('migrate.pg.test.ts');
}

describe.skipIf(!testDbUrl)('runAdvisoryMigrations (PostgreSQL)', () => {
  let schema: PgTestSchema;

  beforeAll(async () => {
    schema = await createPgTestSchema(testDbUrl!, 'af_migrate');
  });

  beforeEach(async () => {
    await schema.reset();
  });

  afterAll(async () => {
    await schema?.drop();
  });

  it('applies fresh core migrations and creates all shared tables and constraints', async () => {
    const client = await schema.createClient();
    const result = await runAdvisoryMigrations(client);

    expect(result.applied).toEqual(coreMigrations.map((m) => m.id));
    expect(result.skipped).toEqual([]);

    const { rows: tableRows } = await client.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1`,
      [schema.schemaName],
    );
    const tables = tableRows.map((r) => r.table_name);
    for (const table of [
      'app_config',
      'users',
      'local_users',
      'user_sessions',
      'api_keys',
      'audit_logs',
      'ran_migrations',
    ]) {
      expect(tables).toContain(table);
    }

    const { rows: colRows } = await client.pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'local_users'`,
      [schema.schemaName],
    );
    const cols = colRows.map((r) => r.column_name);
    expect(cols).toContain('password_changed_at');
    expect(cols).toContain('session_version');

    // Enforces (tenant_id, username) uniqueness on local_users across tenants
    await client.pool.query(
      `INSERT INTO local_users (id, tenant_id, username, password_hash) VALUES ($1, $2, $3, $4)`,
      ['u1', 'tenant-a', 'alice', 'hash-a'],
    );
    await client.pool.query(
      `INSERT INTO local_users (id, tenant_id, username, password_hash) VALUES ($1, $2, $3, $4)`,
      ['u2', 'tenant-b', 'alice', 'hash-b'],
    );
    await expect(
      client.pool.query(
        `INSERT INTO local_users (id, tenant_id, username, password_hash) VALUES ($1, $2, $3, $4)`,
        ['u3', 'tenant-a', 'alice', 'hash-c'],
      ),
    ).rejects.toMatchObject({ code: '23505' });

    // Enforces foreign key on api_keys.user_id -> users.id and allows text user_id on user_sessions
    await expect(
      client.pool.query(
        `INSERT INTO api_keys (id, user_id, name, key_prefix, key_hash) VALUES ($1, $2, $3, $4, $5)`,
        ['k1', '00000000-0000-0000-0000-000000000000', 'n', 'af_', 'h1'],
      ),
    ).rejects.toMatchObject({ code: '23503' });

    await expect(
      client.pool.query(
        `INSERT INTO user_sessions (id, user_id, expires_at) VALUES ($1, $2, now())`,
        ['s1', 'oidc|4711'],
      ),
    ).resolves.toBeDefined();
  });

  it('changes nothing on a second run and across a fresh connection', async () => {
    const client = await schema.createClient();
    const first = await runAdvisoryMigrations(client);
    const second = await runAdvisoryMigrations(client);

    expect(first.applied).toEqual(coreMigrations.map((m) => m.id));
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(coreMigrations.map((m) => m.id));

    const { rows } = await client.pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ran_migrations`);
    expect(rows[0]?.n).toBe(coreMigrations.length);

    const freshClient = await schema.createClient();
    const third = await runAdvisoryMigrations(freshClient);
    expect(third.applied).toEqual([]);
    expect(third.skipped).toEqual(coreMigrations.map((m) => m.id));
  });

  it('serializes two parallel starts safely via pg_advisory_lock', async () => {
    const clientA = await schema.createClient();
    const clientB = await schema.createClient();
    const lockKey = `af_core_parallel_${schema.schemaName}`;

    const [resA, resB] = await Promise.all([
      runAdvisoryMigrations(clientA, { lockKey }),
      runAdvisoryMigrations(clientB, { lockKey }),
    ]);

    const appliedCounts = [resA.applied.length, resB.applied.length].sort((a, b) => a - b);
    const skippedCounts = [resA.skipped.length, resB.skipped.length].sort((a, b) => a - b);

    expect(appliedCounts).toEqual([0, coreMigrations.length]);
    expect(skippedCounts).toEqual([0, coreMigrations.length]);

    const { rows } = await clientA.pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ran_migrations`);
    expect(rows[0]?.n).toBe(coreMigrations.length);
  });

  it('creates the ledger safely for simultaneous runners with different lock keys', async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      await schema.reset();
      const [clientA, clientB] = await Promise.all([schema.createClient(), schema.createClient()]);
      await Promise.all([clientA.pool.query('SELECT 1'), clientB.pool.query('SELECT 1')]);
      const outcomes = await Promise.allSettled([
        runAdvisoryMigrations(clientA, { lockKey: 'core-ledger-race', migrations: [{ id: 'core-test', pg: [], sqlite: [] }] }),
        runAdvisoryMigrations(clientB, { lockKey: 'secrets-ledger-race', migrations: [{ id: 'secrets-test', pg: [], sqlite: [] }] }),
      ]);
      expect(outcomes.map(outcome => outcome.status)).toEqual(['fulfilled', 'fulfilled']);
      const { rows } = await clientA.pool.query('SELECT id FROM ran_migrations ORDER BY id');
      expect(rows).toEqual([{ id: 'core-test' }, { id: 'secrets-test' }]);
    }
  });

  it('upgrades incrementally from 0001_core_tables to latest and reruns idempotently', async () => {
    const client = await schema.createClient();
    const only0001 = coreMigrations.filter((m) => m.id === '0001_core_tables');

    const first = await runAdvisoryMigrations(client, { migrations: only0001 });
    expect(first.applied).toEqual(['0001_core_tables']);

    const upgrade = await runAdvisoryMigrations(client);
    expect(upgrade.applied).toEqual([
      '0002_local_users',
      '0003_local_user_revocation',
      '0004_tenant_app_config',
      '0005_user_sessions_text_user_id',
      '0006_idempotency',
      '0007_events',
      '0008_event_webhooks',
      '0009_event_cursors',
      '0010_event_webhook_deliveries',
    ]);
    expect(upgrade.skipped).toEqual(['0001_core_tables']);

    const again = await runAdvisoryMigrations(client);
    expect(again.applied).toEqual([]);
    expect(again.skipped).toEqual(coreMigrations.map((m) => m.id));
  });
});
