import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDbClient, type SqliteDbClient } from '../../src/db/client.js';
import { runAdvisoryMigrations } from '../../src/db/migrate.js';
import {
  DEFAULT_TENANT_ID,
  resolveTenantId,
  setLocalTenant,
  withTenant,
  type PgQueryExecutor,
} from '../../src/db/tenant.js';

let dir: string;
let client: SqliteDbClient | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'af-core-tenant-'));
});

afterEach(() => {
  client?.close();
  client = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function migrated(): Promise<SqliteDbClient> {
  const db = (await createDbClient({ env: { DATA_DIR: dir } })) as SqliteDbClient;
  await runAdvisoryMigrations(db);
  return db;
}

describe('resolveTenantId', () => {
  it('defaults to "default" for missing/empty actors', () => {
    expect(resolveTenantId()).toBe(DEFAULT_TENANT_ID);
    expect(resolveTenantId(null)).toBe(DEFAULT_TENANT_ID);
    expect(resolveTenantId({})).toBe(DEFAULT_TENANT_ID);
    expect(resolveTenantId({ tenantId: '   ' })).toBe(DEFAULT_TENANT_ID);
    expect(resolveTenantId({ tenantId: null })).toBe(DEFAULT_TENANT_ID);
  });

  it('trims and returns an explicit tenant id', () => {
    expect(resolveTenantId({ tenantId: '  acme  ' })).toBe('acme');
    expect(resolveTenantId('tenant-b')).toBe('tenant-b');
  });
});

describe('withTenant', () => {
  it('pairs a db handle with the resolved tenant and stamps rows', () => {
    const scope = withTenant({ marker: 1 } as const, { tenantId: 'acme' });
    expect(scope.tenantId).toBe('acme');
    expect(scope.db).toEqual({ marker: 1 });
    expect(scope.apply({ key: 'a', value: 'b' })).toEqual({ key: 'a', value: 'b', tenantId: 'acme' });
  });

  it('defaults the tenant when the actor has none', () => {
    const scope = withTenant({}, undefined);
    expect(scope.tenantId).toBe('default');
    expect(scope.match({ id: 'x' })).toEqual({ id: 'x', tenantId: 'default' });
  });
});

describe('setLocalTenant', () => {
  it('runs SET LOCAL via set_config with the resolved tenant', async () => {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const executor: PgQueryExecutor = {
      query(text, values) {
        calls.push({ text, values });
        return undefined;
      },
    };
    const tenantId = await setLocalTenant(executor, { tenantId: 'acme' });
    expect(tenantId).toBe('acme');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain("set_config('app.tenant_id'");
    expect(calls[0]?.values).toEqual(['acme']);
  });

  it('defaults the tenant when no actor is supplied', async () => {
    const calls: unknown[][] = [];
    const executor: PgQueryExecutor = {
      query(_text, values) {
        calls.push(values ?? []);
        return undefined;
      },
    };
    expect(await setLocalTenant(executor)).toBe('default');
    expect(calls).toEqual([['default']]);
  });
});

describe('tenant_id columns', () => {
  it('adds tenant_id DEFAULT \'default\' to every core table', async () => {
    client = await migrated();
    const tables = ['app_config', 'users', 'user_sessions', 'api_keys', 'audit_logs'];
    for (const table of tables) {
      const columns = client.sqlite
        .prepare<[], { name: string; dflt_value: string | null }>(`PRAGMA table_info(${table})`)
        .all();
      const tenant = columns.find((column) => column.name === 'tenant_id');
      expect(tenant, table).toBeDefined();
      expect(tenant?.dflt_value).toBe("'default'");
    }
  });

  it('inserts rows that inherit the default tenant', async () => {
    client = await migrated();
    client.sqlite
      .prepare(
        'INSERT INTO audit_logs (id, action, created_at) VALUES (?, ?, ?)',
      )
      .run('a1', 'test.action', Date.now());
    const row = client.sqlite
      .prepare<[string], { tenant_id: string }>('SELECT tenant_id FROM audit_logs WHERE id = ?')
      .get('a1');
    expect(row?.tenant_id).toBe('default');
  });

  it('stores an explicit tenant id', async () => {
    client = await migrated();
    client.sqlite
      .prepare(
        'INSERT INTO app_config (key, value, tenant_id, updated_at) VALUES (?, ?, ?, ?)',
      )
      .run('k', 'v', 'acme', Date.now());
    const row = client.sqlite
      .prepare<[string], { tenant_id: string }>('SELECT tenant_id FROM app_config WHERE key = ?')
      .get('k');
    expect(row?.tenant_id).toBe('acme');
  });
});