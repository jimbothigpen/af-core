import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as auth from '../../src/auth/index.js';
import {
  buildAuditLogRow,
  coreSqliteTables,
  createAuditWriter,
  createDbAuditStore,
  createDbClient,
  createInMemoryAuditStore,
  createMutationAuditor,
  runAdvisoryMigrations,
  writeAuditLog,
  writeMutationAudit,
  type AuditEntryInput,
  type AuditLogRow,
  type AuditStore,
  type SqliteDbClient,
  type WriteAuditLogOptions,
} from '../../src/db/index.js';

let dir: string;
let client: SqliteDbClient | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'af-core-db-audit-'));
});

afterEach(() => {
  client?.close();
  client = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function setupSqlite(): Promise<SqliteDbClient> {
  const c = (await createDbClient({ env: { DATA_DIR: dir } })) as SqliteDbClient;
  await runAdvisoryMigrations(c);
  client = c;
  return c;
}

describe('@agent-fabric/core/db audit re-exports', () => {
  it('re-exports the auth audit primitives identically while preserving auth exports', () => {
    expect(writeAuditLog).toBe(auth.writeAuditLog);
    expect(buildAuditLogRow).toBe(auth.buildAuditLogRow);
    expect(createAuditWriter).toBe(auth.createAuditWriter);
    expect(createInMemoryAuditStore).toBe(auth.createInMemoryAuditStore);
  });

  it('supports writing through createInMemoryAuditStore and createAuditWriter', async () => {
    const store: AuditStore & { rows: AuditLogRow[] } = createInMemoryAuditStore();
    const fixed = new Date('2026-01-01T00:00:00.000Z');
    const options: WriteAuditLogOptions = { store, now: () => fixed };
    const writer = createAuditWriter(options);
    const input: AuditEntryInput = {
      actor: 'alice',
      action: 'config.update',
      tenantId: 'tenant-1',
    };

    const row = await writer(input);
    expect(store.rows).toHaveLength(1);
    expect(row.createdAt).toEqual(fixed);
    expect(row.tenantId).toBe('tenant-1');
  });
});

describe('createDbAuditStore & writeMutationAudit', () => {
  it('persists redacted audit_logs rows via DbClient (sqlite)', async () => {
    const c = await setupSqlite();
    const fixed = new Date('2026-06-01T12:00:00.000Z');

    const row = await writeMutationAudit(
      c,
      {
        actor: 'user-1',
        authMethod: 'oidc',
        resourceType: 'api_key',
        resourceId: 'key-42',
        action: 'api_key.create',
        summary: 'Created key with Bearer sk-secret-token-value',
        detail: {
          label: 'ci-runner',
          apiKey: 'af_live_supersecret',
          password: 'hunter2',
          nested: { token: 'tok-999' },
        },
        tenantId: 'acme',
      },
      { idFactory: () => 'audit-id-1', now: () => fixed },
    );

    expect(row.tenantId).toBe('acme');
    expect(row.summary).not.toContain('sk-secret-token-value');
    expect(row.detail).not.toContain('af_live_supersecret');
    expect(row.detail).not.toContain('hunter2');
    expect(row.detail).not.toContain('tok-999');

    const persisted = await c.db.select().from(coreSqliteTables.auditLogs);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      id: 'audit-id-1',
      actor: 'user-1',
      authMethod: 'oidc',
      resourceType: 'api_key',
      resourceId: 'key-42',
      action: 'api_key.create',
      tenantId: 'acme',
    });
    expect(persisted[0]?.summary).not.toContain('sk-secret-token-value');
    expect(JSON.parse(persisted[0]?.detail ?? '{}')).toMatchObject({
      label: 'ci-runner',
      apiKey: '[REDACTED]',
      password: '[REDACTED]',
      nested: { token: '[REDACTED]' },
    });
  });

  it('accepts a raw Drizzle db handle and detects sqlite dialect', async () => {
    const c = await setupSqlite();
    const store = createDbAuditStore(c.db, { idFactory: () => 'raw-db-1' });

    await writeAuditLog(
      {
        actor: 'system',
        action: 'migration.run',
        resourceType: 'schema',
      },
      { store },
    );

    const rows = await c.db.select().from(coreSqliteTables.auditLogs);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'raw-db-1',
      actor: 'system',
      action: 'migration.run',
      resourceType: 'schema',
      tenantId: 'default',
    });
  });

  it('extracts subject, authMethod, and tenantId from an Actor object and allows overrides', async () => {
    const store = createInMemoryAuditStore();
    const actor = auth.createActor({
      subject: 'usr_123',
      tenantId: 'org-alpha',
      authMethod: 'af_keys',
    });

    const row1 = await writeMutationAudit(store, {
      actor,
      resourceType: 'agent',
      resourceId: 'ag-1',
      action: 'agent.delete',
    });

    expect(row1).toMatchObject({
      actor: 'usr_123',
      authMethod: 'af_keys',
      tenantId: 'org-alpha',
      action: 'agent.delete',
    });

    const row2 = await writeMutationAudit(store, {
      actor,
      authMethod: 'local',
      tenantId: 'org-override',
      action: 'agent.update',
    });

    expect(row2).toMatchObject({
      actor: 'usr_123',
      authMethod: 'local',
      tenantId: 'org-override',
      action: 'agent.update',
    });
  });

  it('supports createMutationAuditor for bound service-level auditing', async () => {
    const c = await setupSqlite();
    const audit = createMutationAuditor(c);

    await audit({
      actor: 'bob',
      action: 'user.update',
      resourceType: 'local_user',
      resourceId: 'u-9',
    });
    await audit({
      actor: 'bob',
      action: 'user.disable',
      resourceType: 'local_user',
      resourceId: 'u-9',
      tenantId: 'tenant-b',
    });

    const rows = await c.db.select().from(coreSqliteTables.auditLogs);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => ({ action: r.action, tenantId: r.tenantId }))).toEqual([
      { action: 'user.update', tenantId: 'default' },
      { action: 'user.disable', tenantId: 'tenant-b' },
    ]);
  });

  it('rejects empty actions', async () => {
    const store = createInMemoryAuditStore();
    await expect(writeMutationAudit(store, { action: '   ' })).rejects.toThrow(/non-empty action/);
  });
});
