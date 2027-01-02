import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { encodeCursor, InvalidCursorError } from '../../src/db/cursor.js';
import { paginate } from '../../src/mcp/paginate.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as auth from '../../src/auth/index.js';
import {
  auditAppendOnly,
  auditLogsExtendedSqlite,
  auditMigrations,
  buildAuditLogRow,
  buildAuditRow,
  coreMigrations,
  type Migration,
  corePgTables,
  coreSqliteTables,
  createAuditWriter,
  createDbAuditStore,
  createDbClient,
  createInMemoryAuditStore,
  createMutationAuditor,
  fullTextMigrations,
  listAudit,
  runAdvisoryMigrations,
  withTransaction,
  writeAudit,
  writeAuditLog,
  writeMutationAudit,
  type AuditEntryInput,
  type AuditLogRow,
  type AuditStore,
  type SqliteDbClient,
  type WriteAuditLogOptions,
  DEFAULT_TEXT_FILTER_MAX_CHARS,
  TextFilterError,
} from '../../src/db/index.js';
import { core044 } from './normalizeFixture.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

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

async function setupSqlite(migrations?: Migration[]): Promise<SqliteDbClient> {
  const c = (await createDbClient({ env: { DATA_DIR: dir } })) as SqliteDbClient;
  await runAdvisoryMigrations(c, migrations ? { migrations } : {});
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

  it('detects a raw SQLite handle with a minified dialect constructor name', async () => {
    const c = await setupSqlite();
    const dialect = (c.db as unknown as { dialect: object }).dialect;
    Object.defineProperty(dialect, 'constructor', { value: { name: 'a' }, configurable: true });
    const execute = vi.fn(() => { throw new Error('Unexpected PostgreSQL query'); });
    const db = Object.assign(c.db, { execute });
    const prepareSpy = vi.spyOn(c.sqlite, 'prepare');
    const store = createDbAuditStore(db, { idFactory: () => 'minified-db-1' });

    await writeAuditLog({ actor: 'system', action: 'migration.run' }, { store });

    expect(execute).not.toHaveBeenCalled();
    expect(prepareSpy.mock.calls.some(([text]) => text.includes('PRAGMA table_info'))).toBe(true);
    expect(prepareSpy.mock.calls.some(([text]) => text.includes('information_schema.columns'))).toBe(false);
    const rows = await c.db.select().from(coreSqliteTables.auditLogs);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'minified-db-1', action: 'migration.run' });
    prepareSpy.mockRestore();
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

describe('writeAudit & onAuditError', () => {
it('awaits and contains asynchronous reporter failures', async () => {
let reported = false;
const onAuditError = vi.fn(async () => {
await new Promise((resolve) => setTimeout(resolve, 10));
reported = true;
throw new Error('async reporter failed');
});
await expect(writeAudit(createInMemoryAuditStore(), { action: '' }, { onAuditError })).resolves.toBeNull();
expect(reported).toBe(true);
expect(onAuditError).toHaveBeenCalledOnce();
});
  it('writes ip, userAgent, and detail cleaned with redactText', async () => {
    const c = await setupSqlite();
    const row = await writeAudit(
      c,
      {
        actor: 'alice',
        action: 'session.create',
        ip: '192.0.2.10',
        userAgent: 'TestAgent/1.0',
        detail: 'logged in with Bearer sk-secret-value-12345 and password=topsecret',
        tenantId: 'tenant-1',
      },
      { idFactory: () => 'wa-1' },
    );

    expect(row).not.toBeNull();
    expect(row?.detail).not.toContain('sk-secret-value-12345');
    expect(row?.detail).not.toContain('topsecret');

    const persisted = await c.db.select().from(coreSqliteTables.auditLogs);
    expect(persisted).toHaveLength(1);
    const parsed = JSON.parse(persisted[0]?.detail ?? '{}') as Record<string, unknown>;
    expect(parsed.ip).toBe('192.0.2.10');
    expect(parsed.userAgent).toBe('TestAgent/1.0');
    expect(String(parsed.detail)).toContain('[REDACTED]');
    expect(String(parsed.detail)).not.toContain('sk-secret-value-12345');
    expect(String(parsed.detail)).not.toContain('topsecret');
  });

  it('never throws on a failing write and reports via onAuditError', async () => {
    const failingStore: AuditStore = {
      async insert() {
        throw new Error('disk full');
      },
    };
    const onAuditError = vi.fn();

    const result = await writeAudit(
      failingStore,
      { actor: 'alice', action: 'doc.delete' },
      { onAuditError },
    );

    expect(result).toBeNull();
    expect(onAuditError).toHaveBeenCalledTimes(1);
    expect(onAuditError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect((onAuditError.mock.calls[0]?.[0] as Error).message).toBe('disk full');
  });

  it('never throws even when action is invalid or onAuditError throws', async () => {
    const store = createInMemoryAuditStore();
    const onAuditError = vi.fn(() => {
      throw new Error('reporter failed');
    });

    const result = await writeAudit(store, { action: '   ' }, { onAuditError });
    expect(result).toBeNull();
    expect(onAuditError).toHaveBeenCalledTimes(1);
  });

  it('leaves out reads of health, readiness and pages, and heartbeats (rule 7)', async () => {
    const c = await setupSqlite();
    const excluded = [
      { action: 'health.read' },
      { action: 'readiness.read' },
      { action: 'ready.read' },
      { action: 'page.read', resourceType: 'page' },
      { action: 'pages.view' },
      { action: 'worker.heartbeat' },
      { action: 'heartbeat.send' },
    ];
    for (const entry of excluded) {
      await writeMutationAudit(c, entry);
      const res = await writeAudit(c, entry);
      expect(res).toBeNull();
    }
    const persisted = await c.db.select().from(coreSqliteTables.auditLogs);
    expect(persisted).toHaveLength(0);

    await writeMutationAudit(c, { action: 'page.create', resourceType: 'page' });
    const afterMutation = await c.db.select().from(coreSqliteTables.auditLogs);
    expect(afterMutation).toHaveLength(1);
  });
});

describe('listAudit', () => {
it('returns all SQLite timestamp ties exactly once', async () => {
const c = await setupSqlite();
for (let i = 0; i < 9; i += 1) {
await writeMutationAudit(c, { action: 'tie' }, { idFactory: () => `tie-${i}`, now: () => new Date('2026-01-01T00:00:00.000Z') });
}
const ids: string[] = [];
let cursor: string | null = null;
do {
const page = await listAudit(c, { cursor, limit: 2 });
ids.push(...page.items.map((item) => item.id));
cursor = page.nextCursor;
expect(ids.length).toBeLessThanOrEqual(9);
} while (cursor);
expect(ids).toEqual(Array.from({ length: 9 }, (_, i) => `tie-${8 - i}`));
});

it('paginate preserves every item across budget-limited pages', () => {
const items = Array.from({ length: 9 }, (_, id) => ({ id, text: 'x'.repeat(60) }));
const seen: typeof items = [];
let cursor: string | undefined;
do {
const page = paginate(items, { cursor, maxChars: 200 });
seen.push(...page.items);
cursor = page.nextCursor;
expect(seen.length).toBeLessThanOrEqual(items.length);
} while (cursor);
expect(seen).toEqual(items);
});
  it('filters by tenantId and filter fields and paginates with cursor and limit', async () => {
    const c = await setupSqlite();
    const times = [
      new Date('2026-01-01T00:00:01.000Z'),
      new Date('2026-01-01T00:00:02.000Z'),
      new Date('2026-01-01T00:00:03.000Z'),
      new Date('2026-01-01T00:00:03.000Z'),
    ];

    await writeAudit(c, { actor: 'alice', action: 'key.create', tenantId: 't1', resourceType: 'api_key' }, { idFactory: () => 'id-1', now: () => times[0]! });
    await writeAudit(c, { actor: 'bob', action: 'key.revoke', tenantId: 't1', resourceType: 'api_key' }, { idFactory: () => 'id-2', now: () => times[1]! });
    await writeAudit(c, { actor: 'alice', action: 'key.create', tenantId: 't1', resourceType: 'api_key' }, { idFactory: () => 'id-3', now: () => times[2]! });
    await writeAudit(c, { actor: 'alice', action: 'key.create', tenantId: 't1', resourceType: 'api_key' }, { idFactory: () => 'id-4', now: () => times[3]! });
    await writeAudit(c, { actor: 'alice', action: 'key.create', tenantId: 't2', resourceType: 'api_key' }, { idFactory: () => 'id-other', now: () => times[3]! });

    // Tenant isolation + filter by action
    const page1 = await listAudit(c, {
      tenantId: 't1',
      filter: { action: 'key.create', actor: 'alice' },
      limit: 2,
    });
    expect(page1.items.map((r) => r.id)).toEqual(['id-4', 'id-3']);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await listAudit(c, {
      tenantId: 't1',
      filter: { action: 'key.create', actor: 'alice' },
      cursor: page1.nextCursor,
      limit: 2,
    });
    expect(page2.items.map((r) => r.id)).toEqual(['id-1']);
    expect(page2.nextCursor).toBeNull();

    // Other tenant only sees its own row
    const t2Page = await listAudit(c, { tenantId: 't2' });
    expect(t2Page.items.map((r) => r.id)).toEqual(['id-other']);
    expect(t2Page.nextCursor).toBeNull();
  });

  it('preserves SQLite audit writes when another request transaction is open and fails', async () => {
    const c = await setupSqlite();

    let started!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const txPromise = withTransaction(c, async () => {
      started();
      await gate;
      throw new Error('abort');
    });
    const failed = expect(txPromise).rejects.toThrow('abort');
    await ready;

    const auditPromise = writeMutationAudit(
      c,
      { actor: 'alice', action: 'key.create', tenantId: 't1' },
      { idFactory: () => 'audit-concurrent-1' },
    );
    void auditPromise.catch(() => {});
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      release();
      await failed;
    }

    await auditPromise;
    const persisted = await c.db.select().from(coreSqliteTables.auditLogs);
    expect(persisted.map((r) => r.id)).toEqual(['audit-concurrent-1']);
  });

  it('preserves SQLite audit writes through the Drizzle handle when another request transaction is open and fails', async () => {
    const c = await setupSqlite();

    let started!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const txPromise = withTransaction(c, async () => {
      started();
      await gate;
      throw new Error('abort');
    });
    const failed = expect(txPromise).rejects.toThrow('abort');
    await ready;

    const auditPromise = writeMutationAudit(
      c.db,
      { actor: 'alice', action: 'key.create', tenantId: 't1' },
      { idFactory: () => 'audit-handle-concurrent-1' },
    );
    void auditPromise.catch(() => {});
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      release();
      await failed;
    }

    await auditPromise;
    const persisted = await c.db.select().from(coreSqliteTables.auditLogs);
    expect(persisted.map((r) => r.id)).toEqual(['audit-handle-concurrent-1']);
  });

  it('rolls back SQLite audit writes through the Drizzle handle when its own transaction fails', async () => {
    const c = await setupSqlite();

    await expect(
      withTransaction(c, async (tx) => {
        await writeMutationAudit(
          tx.db,
          { actor: 'alice', action: 'key.create', tenantId: 't1' },
          { idFactory: () => 'audit-handle-own-tx-1' },
        );
        throw new Error('own-tx-abort');
      }),
    ).rejects.toThrow('own-tx-abort');

    const persisted = await c.db.select().from(coreSqliteTables.auditLogs);
    expect(persisted).toHaveLength(0);
  });

  it('rejects filter.ip on SQLite without auditMigrations while keeping legacy behavior', async () => {
    const c = await setupSqlite(core044);
    await writeAudit(
      c,
      { actor: 'alice', action: 'session.create', ip: '192.0.2.10', userAgent: 'Agent/1', tenantId: 't1' },
      { idFactory: () => 'no-mig-1' },
    );

    const listed = await listAudit(c, { tenantId: 't1' });
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).not.toHaveProperty('ip');
    expect(listed.items[0]).not.toHaveProperty('userAgent');
    expect(listed.items[0]).not.toHaveProperty('detailJson');
    expect(JSON.parse(listed.items[0]?.detail ?? '{}')).toEqual({ ip: '192.0.2.10', userAgent: 'Agent/1' });

    await expect(listAudit(c, { tenantId: 't1', filter: { ip: '192.0.2.10' } })).rejects.toThrow(/auditMigrations/);
  });

  it('fills ip, user_agent, detail_json and filters by ip on SQLite with auditMigrations (checked once)', async () => {
    const c = (await createDbClient({ env: { DATA_DIR: dir } })) as SqliteDbClient;
    client = c;
    await runAdvisoryMigrations(c, { migrations: [...coreMigrations, ...auditMigrations] });

    const prepareSpy = vi.spyOn(c.sqlite, 'prepare');

    await writeAudit(
      c,
      {
        actor: 'alice',
        action: 'session.create',
        ip: '192.0.2.10',
        userAgent: 'TestAgent/1.0',
        detail: { label: 'ci', token: 'secret-tok' },
        tenantId: 't1',
      },
      { idFactory: () => 'ext-1', now: () => new Date('2026-01-01T00:00:01.000Z') },
    );
    await writeAudit(
      c,
      {
        actor: 'bob',
        action: 'session.create',
        ip: '198.51.100.20',
        userAgent: 'TestAgent/2.0',
        tenantId: 't1',
      },
      { idFactory: () => 'ext-2', now: () => new Date('2026-01-01T00:00:02.000Z') },
    );
    await writeAudit(
      c,
      {
        actor: 'alice',
        action: 'session.create',
        ip: '192.0.2.10',
        userAgent: 'TestAgent/1.0',
        tenantId: 't2',
      },
      { idFactory: () => 'ext-other-tenant', now: () => new Date('2026-01-01T00:00:03.000Z') },
    );

    const rows = await c.db.select().from(coreSqliteTables.auditLogsExtended);
    const r1 = rows.find((r) => r.id === 'ext-1');
    const r2 = rows.find((r) => r.id === 'ext-2');
    expect(r1).toMatchObject({
      ip: '192.0.2.10',
      userAgent: 'TestAgent/1.0',
      detailData: { label: 'ci', token: '[REDACTED]' },
    });
    expect(JSON.parse(r1?.detail ?? '{}')).toMatchObject({
      label: 'ci',
      token: '[REDACTED]',
      ip: '192.0.2.10',
      userAgent: 'TestAgent/1.0',
    });
    expect(r2).toMatchObject({
      ip: '198.51.100.20',
      userAgent: 'TestAgent/2.0',
      detailData: null,
    });
    expect(JSON.parse(r2?.detail ?? '{}')).toEqual({
      ip: '198.51.100.20',
      userAgent: 'TestAgent/2.0',
    });

    const filtered = await listAudit(c, { tenantId: 't1', filter: { ip: '192.0.2.10' } });
    expect(filtered.items.map((r) => r.id)).toEqual(['ext-1']);
    expect(filtered.items[0]).toMatchObject({
      id: 'ext-1',
      ip: '192.0.2.10',
      userAgent: 'TestAgent/1.0',
      detailJson: JSON.stringify({ label: 'ci', token: '[REDACTED]' }),
    });

    const tableInfoCalls = prepareSpy.mock.calls.filter(([sqlText]) =>
      String(sqlText).includes('PRAGMA table_info'),
    );
    expect(tableInfoCalls).toHaveLength(1);
    prepareSpy.mockRestore();
  });
});

describe('buildAuditRow', () => {
  const fixed = new Date('2026-03-01T00:00:00.000Z');
  const options = { idFactory: () => 'built-1', now: () => fixed };

  it('builds a redacted row with id, createdAt, ip, userAgent and detailData', () => {
    const row = buildAuditRow(
      {
        actor: { subject: 'alice', authMethod: 'oidc', tenantId: 'acme' },
        resourceType: 'api_key',
        resourceId: 'key-1',
        action: ' api_key.create ',
        summary: 'Created with Bearer sk-secret-token-value',
        detail: { label: 'ci', password: 'hunter2' },
        ip: '192.0.2.10',
        userAgent: 'Agent/1.0 Bearer sk-secret-token-value',
      },
      options,
    );

    expect(row).toMatchObject({
      id: 'built-1',
      actor: 'alice',
      authMethod: 'oidc',
      resourceType: 'api_key',
      resourceId: 'key-1',
      action: 'api_key.create',
      tenantId: 'acme',
      createdAt: fixed,
      ip: '192.0.2.10',
      detailData: { label: 'ci', password: '[REDACTED]' },
    });
    expect(JSON.stringify(row)).not.toMatch(/sk-secret|hunter2/);
  });

  it('defaults tenantId, id, createdAt and the optional columns', () => {
    const row = buildAuditRow({ action: 'doc.delete' });
    expect(row).toMatchObject({ tenantId: 'default', ip: null, userAgent: null, detail: null, detailData: null });
    expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row.createdAt).toBeInstanceOf(Date);
  });

  it('keeps a string detail as a redacted string in detailData', () => {
    const row = buildAuditRow({ action: 'doc.update', detail: '{"a":1} password=topsecret' }, options);
    expect(typeof row.detailData).toBe('string');
    expect(row.detailData).not.toContain('topsecret');
  });

  it('stores the same values as writeMutationAudit when inserted in a caller transaction', async () => {
    const c = await setupSqlite([...coreMigrations, ...auditMigrations]);
    const input = {
      actor: 'alice',
      action: 'doc.update',
      detail: { token: 'tok-1', n: 1 },
      ip: '192.0.2.10',
      userAgent: 'Agent/1.0',
    };
    const built = buildAuditRow(input, options);
    expect(await c.db.select().from(auditLogsExtendedSqlite)).toHaveLength(0);

    c.db.transaction((tx) => {
      tx.insert(auditLogsExtendedSqlite).values(built).run();
    });
    await writeMutationAudit(c, input, { idFactory: () => 'written-1', now: () => fixed });

    const rows = await c.db.select().from(auditLogsExtendedSqlite);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect({ ...byId['built-1'], id: 'written-1' }).toEqual(byId['written-1']);
  });

  it('rejects empty actions', () => {
    expect(() => buildAuditRow({ action: '  ' })).toThrow(/non-empty action/);
  });
});

describe('listAudit allTenants', () => {
  async function seed(count: number): Promise<SqliteDbClient> {
    const c = await setupSqlite();
    await c.db.insert(coreSqliteTables.auditLogs).values(
      Array.from({ length: count }, (_, i) =>
        buildAuditLogRow(
          { action: 'seed', tenantId: ['default', 'acme', 'globex'][i % 3] },
          () => new Date(Date.UTC(2026, 0, 1) + i * 1000),
        ),
      ).map((row, i) => ({ ...row, id: `seed-${String(i).padStart(5, '0')}` })),
    );
    return c;
  }

  it('returns rows from every tenant up to maxLimit 1000 and pages the rest', async () => {
    const c = await seed(1005);
    const first = await listAudit(c, { allTenants: true, limit: 5000 }, { maxLimit: 1000 });
    expect(first.items).toHaveLength(1000);
    expect(new Set(first.items.map((r) => r.tenantId))).toEqual(new Set(['default', 'acme', 'globex']));
    expect(first.items[0]?.createdAt).toBeInstanceOf(Date);

    const rest = await listAudit(c, { allTenants: true, cursor: first.nextCursor, limit: 1000 }, { maxLimit: 1000 });
    expect(rest.items).toHaveLength(5);
    expect(rest.nextCursor).toBeNull();
    expect(new Set([...first.items, ...rest.items].map((r) => r.id)).size).toBe(1005);
  });

  it('isolates the tenant by default', async () => {
    const c = await seed(9);
    for (const params of [{}, { allTenants: false }, { tenantId: 'acme' }, { tenantId: 'acme', allTenants: false }]) {
      const { items } = await listAudit(c, params);
      expect(items).toHaveLength(3);
      expect(new Set(items.map((r) => r.tenantId))).toEqual(new Set([params.tenantId ?? 'default']));
    }
  });

  it('accepts an empty tenantId with allTenants', async () => {
    const c = await seed(9);
    for (const tenantId of ['', null, undefined]) {
      expect((await listAudit(c, { allTenants: true, tenantId })).items).toHaveLength(9);
    }
  });

  it('rejects allTenants together with a tenantId', async () => {
    const c = await seed(3);
    await expect(listAudit(c, { allTenants: true, tenantId: 'acme' })).rejects.toThrow(/allTenants.*tenantId/);
  });
});

describe('auditAppendOnly migration', () => {
  it('refuses update and delete on SQLite while allowing inserts', async () => {
    const c = (await createDbClient({ env: { DATA_DIR: dir } })) as SqliteDbClient;
    client = c;
    await runAdvisoryMigrations(c, { migrations: [...coreMigrations, auditAppendOnly] });

    await writeAudit(
      c,
      { actor: 'alice', action: 'user.login', tenantId: 't1' },
      { idFactory: () => 'append-1' },
    );

    await expect(
      c.db
        .update(coreSqliteTables.auditLogs)
        .set({ action: 'tampered' })
        .where(eq(coreSqliteTables.auditLogs.id, 'append-1')),
    ).rejects.toThrow(/append-only/i);

    await expect(
      c.db.delete(coreSqliteTables.auditLogs).where(eq(coreSqliteTables.auditLogs.id, 'append-1')),
    ).rejects.toThrow(/append-only/i);
  });
});

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) {
  logPgSkip('audit.test.ts (PostgreSQL)');
}

describe.skipIf(!testDbUrl)('auditAppendOnly migration (PostgreSQL)', () => {
  let schema: PgTestSchema;

  beforeAll(async () => {
    schema = await createPgTestSchema(testDbUrl!, 'af_audit');
  });

  beforeEach(async () => {
    await schema.reset();
  });

  afterAll(async () => {
    await schema?.drop();
  });

  it('returns every microsecond PostgreSQL row exactly once', async () => {
const pgClient = await schema.createClient();
await runAdvisoryMigrations(pgClient);
await pgClient.pool.query(`INSERT INTO audit_logs (id, action, tenant_id, created_at)
SELECT ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
'microsecond', 'default', '2026-01-01T00:00:00.123000Z'::timestamptz + ((i / 3) * interval '1 microsecond')
FROM generate_series(1, 9) i`);
const expected = await pgClient.pool.query('SELECT id FROM audit_logs ORDER BY created_at DESC, id DESC');
const ids: string[] = [];
let cursor: string | null = null;
do {
const page = await listAudit(pgClient, { cursor, limit: 2 });
ids.push(...page.items.map((item) => item.id));
cursor = page.nextCursor;
expect(ids.length).toBeLessThanOrEqual(9);
} while (cursor);
expect(ids).toEqual(expected.rows.map((row: { id: string }) => row.id));
});

it('rejects a non-UUID PostgreSQL cursor with InvalidCursorError', async () => {
const pgClient = await schema.createClient();
await runAdvisoryMigrations(pgClient);
const cursor = encodeCursor({ createdAt: new Date(), id: 'not-a-uuid' });
await expect(listAudit(pgClient, { cursor })).rejects.toBeInstanceOf(InvalidCursorError);
});

it('rejects a PostgreSQL cursor whose createdAt is not a strict ISO-8601 timestamp with InvalidCursorError', async () => {
  const pgClient = await schema.createClient();
  await runAdvisoryMigrations(pgClient);
  const cursor = encodeCursor({
    createdAt: '1',
    id: '00000000-0000-4000-8000-000000000001',
  });
  await expect(listAudit(pgClient, { cursor })).rejects.toBeInstanceOf(InvalidCursorError);
});

it('refuses update and delete on PostgreSQL while allowing inserts', async () => {
    const pgClient = await schema.createClient();
    await runAdvisoryMigrations(pgClient, { migrations: [...coreMigrations, auditAppendOnly] });

    const id = '00000000-0000-4000-8000-000000000001';
    await writeAudit(
      pgClient,
      { actor: 'alice', action: 'user.login', tenantId: 't1' },
      { idFactory: () => id },
    );

    await expect(
      pgClient.pool.query(`UPDATE audit_logs SET action = 'tampered' WHERE id = $1`, [id]),
    ).rejects.toThrow(/append-only/i);

    await expect(
      pgClient.pool.query(`DELETE FROM audit_logs WHERE id = $1`, [id]),
    ).rejects.toThrow(/append-only/i);
  });

  it('fills the columns also through createDbAuditStore, as the core routes use it', async () => {
    const c = (await createDbClient({ env: { DATA_DIR: dir } })) as SqliteDbClient;
    client = c;
    await runAdvisoryMigrations(c, { migrations: [...coreMigrations, ...auditMigrations] });
    await writeAuditLog({ action: 'api_key.create', ip: '192.0.2.10', userAgent: 'Agent/1', detail: 'text' }, { store: createDbAuditStore(c) });
    const listed = await listAudit(c, { filter: { ip: '192.0.2.10' } });
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({ userAgent: 'Agent/1', detailJson: '"text"' });
  });

  it('rejects filter.ip on PostgreSQL without auditMigrations while keeping legacy behavior', async () => {
    const pgClient = await schema.createClient();
    await runAdvisoryMigrations(pgClient, { migrations: core044 });

    const id = '00000000-0000-4000-8000-000000000010';
    await writeAudit(
      pgClient,
      { actor: 'alice', action: 'session.create', ip: '192.0.2.10', userAgent: 'Agent/1', tenantId: 't1' },
      { idFactory: () => id },
    );

    const listed = await listAudit(pgClient, { tenantId: 't1' });
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).not.toHaveProperty('ip');
    expect(listed.items[0]).not.toHaveProperty('userAgent');
    expect(listed.items[0]).not.toHaveProperty('detailJson');
    expect(JSON.parse(listed.items[0]?.detail ?? '{}')).toEqual({ ip: '192.0.2.10', userAgent: 'Agent/1' });

    await expect(listAudit(pgClient, { tenantId: 't1', filter: { ip: '192.0.2.10' } })).rejects.toThrow(
      /auditMigrations/,
    );
  });

  it('fills ip, user_agent, detail_json and filters by ip on PostgreSQL with auditMigrations (checked once)', async () => {
    const pgClient = await schema.createClient();
    await runAdvisoryMigrations(pgClient, { migrations: [...coreMigrations, ...auditMigrations] });

    const querySpy = vi.spyOn(pgClient.pool, 'query');

    const id1 = '00000000-0000-4000-8000-000000000011';
    const id2 = '00000000-0000-4000-8000-000000000012';
    const idOther = '00000000-0000-4000-8000-000000000013';

    await writeAudit(
      pgClient,
      {
        actor: 'alice',
        action: 'session.create',
        ip: '192.0.2.10',
        userAgent: 'TestAgent/1.0',
        detail: { label: 'ci', token: 'secret-tok' },
        tenantId: 't1',
      },
      { idFactory: () => id1, now: () => new Date('2026-01-01T00:00:01.000Z') },
    );
    await writeAudit(
      pgClient,
      {
        actor: 'bob',
        action: 'session.create',
        ip: '198.51.100.20',
        userAgent: 'TestAgent/2.0',
        tenantId: 't1',
      },
      { idFactory: () => id2, now: () => new Date('2026-01-01T00:00:02.000Z') },
    );
    await writeAudit(
      pgClient,
      {
        actor: 'alice',
        action: 'session.create',
        ip: '192.0.2.10',
        userAgent: 'TestAgent/1.0',
        tenantId: 't2',
      },
      { idFactory: () => idOther, now: () => new Date('2026-01-01T00:00:03.000Z') },
    );

    const rows = await pgClient.db.select().from(corePgTables.auditLogsExtended);
    const r1 = rows.find((r) => r.id === id1);
    const r2 = rows.find((r) => r.id === id2);
    expect(r1).toMatchObject({
      ip: '192.0.2.10',
      userAgent: 'TestAgent/1.0',
      detailData: { label: 'ci', token: '[REDACTED]' },
    });
    expect(JSON.parse(r1?.detail ?? '{}')).toMatchObject({
      label: 'ci',
      token: '[REDACTED]',
      ip: '192.0.2.10',
      userAgent: 'TestAgent/1.0',
    });
    expect(r2).toMatchObject({
      ip: '198.51.100.20',
      userAgent: 'TestAgent/2.0',
      detailData: null,
    });
    expect(JSON.parse(r2?.detail ?? '{}')).toEqual({
      ip: '198.51.100.20',
      userAgent: 'TestAgent/2.0',
    });

    const filtered = await listAudit(pgClient, { tenantId: 't1', filter: { ip: '192.0.2.10' } });
    expect(filtered.items.map((r) => r.id)).toEqual([id1]);
    expect(filtered.items[0]).toMatchObject({
      id: id1,
      ip: '192.0.2.10',
      userAgent: 'TestAgent/1.0',
      detailJson: JSON.stringify({ label: 'ci', token: '[REDACTED]' }),
    });

    const infoSchemaCalls = querySpy.mock.calls.filter(([arg]) => {
      const text = typeof arg === 'string' ? arg : (arg as { text?: string })?.text ?? '';
      return text.includes('information_schema.columns');
    });
    expect(infoSchemaCalls).toHaveLength(1);
    querySpy.mockRestore();
  });
});

describe('AuditEntryInput.details', () => {
  it('is used as detail, redacted, when detail is undefined', async () => {
    const store = createInMemoryAuditStore();
    const row = await writeAuditLog({ action: 'a', details: { label: 'ci', token: 'abc' } }, { store });
    expect(JSON.parse(row.detail ?? 'null')).toEqual({ label: 'ci', token: '[REDACTED]' });
  });

  it('loses to detail, including a null detail', () => {
    expect(buildAuditLogRow({ action: 'a', detail: { from: 'detail' }, details: { from: 'details' } }).detail).toBe(
      JSON.stringify({ from: 'detail' }),
    );
    expect(buildAuditLogRow({ action: 'a', detail: null, details: { from: 'details' } }).detail).toBeNull();
  });

  it('reaches the extended columns and the database writers', async () => {
    const columns: unknown[] = [];
    await writeAuditLog(
      { action: 'a', details: { n: 1 } },
      { store: { insert: (_row, extra) => void columns.push(extra?.detailJson) } },
    );
    expect(columns).toEqual([JSON.stringify({ n: 1 })]);
    const built = buildAuditRow({ action: 'a', details: { n: 1 } });
    expect(built.detail).toBe(JSON.stringify({ n: 1 }));
    expect(built.detailData).toEqual({ n: 1 });
  });
});

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !testDbUrl)(`listAudit actor[], q, search (${backend})`, () => {
    let dbClient: import('../../src/db/index.js').DbClient;
    let schema: PgTestSchema | undefined;

    beforeEach(async () => {
      if (backend === 'postgres') {
        const pool = new pg.Pool({ connectionString: testDbUrl!, max: 1 });
        let trgmSchema: string | null = null;
        try {
          await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm').catch(() => {});
          const res = await pool.query<{ nspname: string }>(
            `SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm'`,
          );
          trgmSchema = res.rows[0]?.nspname ?? null;
        } finally {
          await pool.end();
        }
        schema = await createPgTestSchema(testDbUrl!, 'af_audit_search');
        const url = new URL(schema.databaseUrl);
        if (trgmSchema) {
          url.searchParams.set('options', `-csearch_path=${schema.schemaName},${trgmSchema}`);
        }
        dbClient = await createDbClient({ assertHa: false, backend: 'postgres', databaseUrl: url.toString(), env: {} });
      } else {
        dbClient = await createDbClient({ backend, sqlitePath: ':memory:', env: {} });
      }
      await runAdvisoryMigrations(dbClient, { migrations: coreMigrations });
    });

    afterEach(async () => {
      if (schema) await schema.drop();
      else await dbClient?.close();
    });

    it('filters by actor array with cursor paging, handles empty array, and isolates tenants', async () => {
      const ids = [
        '00000000-0000-4000-8000-000000000101',
        '00000000-0000-4000-8000-000000000102',
        '00000000-0000-4000-8000-000000000103',
      ];
      await writeAudit(
        dbClient,
        { actor: 'alice-oidc', action: 'a1', tenantId: 'acme' },
        { idFactory: () => ids[0]!, now: () => new Date('2026-05-01T00:00:01.000Z') },
      );
      await writeAudit(
        dbClient,
        { actor: 'alice-apikey', action: 'a2', tenantId: 'acme' },
        { idFactory: () => ids[1]!, now: () => new Date('2026-05-01T00:00:02.000Z') },
      );
      await writeAudit(
        dbClient,
        { actor: 'alice-oidc', action: 'a3', tenantId: 'acme' },
        { idFactory: () => ids[2]!, now: () => new Date('2026-05-01T00:00:03.000Z') },
      );
      await writeAudit(
        dbClient,
        { actor: 'bob', action: 'a4', tenantId: 'acme' },
        { idFactory: () => '00000000-0000-4000-8000-000000000104', now: () => new Date('2026-05-01T00:00:04.000Z') },
      );
      await writeAudit(
        dbClient,
        { actor: 'alice-oidc', action: 'a5', tenantId: 'other' },
        { idFactory: () => '00000000-0000-4000-8000-000000000105', now: () => new Date('2026-05-01T00:00:05.000Z') },
      );

      const page1 = await listAudit(dbClient, {
        tenantId: 'acme',
        filter: { actor: ['alice-oidc', 'alice-apikey'] },
        limit: 2,
      });
      expect(page1.items.map((r) => r.id)).toEqual([ids[2], ids[1]]);
      expect(page1.nextCursor).not.toBeNull();

      const page2 = await listAudit(dbClient, {
        tenantId: 'acme',
        filter: { actor: ['alice-oidc', 'alice-apikey'] },
        cursor: page1.nextCursor,
        limit: 2,
      });
      expect(page2.items.map((r) => r.id)).toEqual([ids[0]]);
      expect(page2.nextCursor).toBeNull();

      const empty = await listAudit(dbClient, {
        tenantId: 'acme',
        filter: { actor: [] },
      });
      expect(empty).toEqual({ items: [], nextCursor: null });
    });

    it('filters with q across all six text columns, newest first with cursor, and ignores empty q', async () => {
      const entries = [
        { id: '00000000-0000-4000-8000-000000000201', actor: 'alice', action: 'needle.action', tenantId: 'acme', ts: 1 },
        { id: '00000000-0000-4000-8000-000000000202', actor: 'needle-actor', action: 'login', tenantId: 'acme', ts: 2 },
        { id: '00000000-0000-4000-8000-000000000203', actor: 'alice', action: 'login', resourceType: 'needle_type', tenantId: 'acme', ts: 3 },
        { id: '00000000-0000-4000-8000-000000000204', actor: 'alice', action: 'login', resourceId: 'needle-res', tenantId: 'acme', ts: 4 },
        { id: '00000000-0000-4000-8000-000000000205', actor: 'alice', action: 'login', summary: 'Found Needle here', tenantId: 'acme', ts: 5 },
        { id: '00000000-0000-4000-8000-000000000206', actor: 'alice', action: 'login', detail: { note: 'hidden needle' }, tenantId: 'acme', ts: 6 },
        { id: '00000000-0000-4000-8000-000000000207', actor: 'alice', action: 'login', summary: 'unrelated', tenantId: 'acme', ts: 7 },
        { id: '00000000-0000-4000-8000-000000000208', actor: 'alice', action: 'needle.other', tenantId: 'other', ts: 8 },
      ];
      for (const e of entries) {
        await writeAudit(
          dbClient,
          {
            actor: e.actor,
            action: e.action,
            resourceType: e.resourceType,
            resourceId: e.resourceId,
            summary: e.summary,
            detail: e.detail,
            tenantId: e.tenantId,
          },
          { idFactory: () => e.id, now: () => new Date(Date.UTC(2026, 4, 1, 0, 0, e.ts)) },
        );
      }

      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await listAudit(dbClient, {
          tenantId: 'acme',
          filter: { q: 'NEEDLE' },
          cursor,
          limit: 4,
        });
        seen.push(...page.items.map((r) => r.id));
        cursor = page.nextCursor;
      } while (cursor !== null);

      expect(seen).toEqual([
        '00000000-0000-4000-8000-000000000206',
        '00000000-0000-4000-8000-000000000205',
        '00000000-0000-4000-8000-000000000204',
        '00000000-0000-4000-8000-000000000203',
        '00000000-0000-4000-8000-000000000202',
        '00000000-0000-4000-8000-000000000201',
      ]);

      const noWord = await listAudit(dbClient, { tenantId: 'acme', filter: { q: '   ' } });
      expect(noWord.items).toHaveLength(7);
    });

    it('runs ranked searchFullText with other filters as where, isolates tenants, and rejects q or cursor', async () => {
      const fts = fullTextMigrations({
        table: 'audit_logs',
        idColumn: 'id',
        columns: ['action', 'actor', 'resource_type', 'resource_id', 'summary'],
      });
      await runAdvisoryMigrations(dbClient, { migrations: [...coreMigrations, ...fts] });

      const lowId = '00000000-0000-4000-8000-000000000301';
      const highId = '00000000-0000-4000-8000-000000000302';
      const otherActorId = '00000000-0000-4000-8000-000000000303';
      const otherTenantId = '00000000-0000-4000-8000-000000000304';

      await writeAudit(
        dbClient,
        { actor: 'alice-1', action: 'deploy.run', summary: 'Started deployment', tenantId: 'acme' },
        { idFactory: () => lowId, now: () => new Date('2026-05-02T00:00:01.000Z') },
      );
      await writeAudit(
        dbClient,
        {
          actor: 'alice-2',
          action: 'deployment.complete',
          resourceType: 'deployment',
          summary: 'Deployment finished deployment checks',
          tenantId: 'acme',
        },
        { idFactory: () => highId, now: () => new Date('2026-05-02T00:00:02.000Z') },
      );
      await writeAudit(
        dbClient,
        { actor: 'bob', action: 'deploy.run', summary: 'Deployment by bob', tenantId: 'acme' },
        { idFactory: () => otherActorId, now: () => new Date('2026-05-02T00:00:03.000Z') },
      );
      await writeAudit(
        dbClient,
        { actor: 'alice-1', action: 'deployment.run', summary: 'Deployment in other tenant', tenantId: 'other' },
        { idFactory: () => otherTenantId, now: () => new Date('2026-05-02T00:00:04.000Z') },
      );

      const res = await listAudit(dbClient, {
        tenantId: 'acme',
        search: 'deployment',
        filter: { actor: ['alice-1', 'alice-2'] },
      });

      expect(res.nextCursor).toBeNull();
      expect(res.items.map((r) => r.id)).toEqual([highId, lowId]);
      expect(res.items[0]!.rank).toBeGreaterThanOrEqual(res.items[1]!.rank!);
      expect(typeof res.items[0]!.excerpt).toBe('string');
      expect(Array.isArray(res.items[0]!.parts)).toBe(true);
      expect(res.items[0]!.parts!.some((p) => p.match)).toBe(true);

      await expect(
        listAudit(dbClient, { tenantId: 'acme', search: 'deployment', filter: { q: 'deploy' } }),
      ).rejects.toThrow();
      await expect(
        listAudit(dbClient, { tenantId: 'acme', search: 'deployment', cursor: encodeCursor({ createdAt: new Date(), id: lowId }) }),
      ).rejects.toThrow();
    });

    it('refuses a search longer than the text filter maximum and accepts one of exactly that length', async () => {
      const fts = fullTextMigrations({
        table: 'audit_logs',
        idColumn: 'id',
        columns: ['action', 'actor', 'resource_type', 'resource_id', 'summary'],
      });
      await runAdvisoryMigrations(dbClient, { migrations: [...coreMigrations, ...fts] });
      await writeAudit(dbClient, { actor: 'alice', action: 'deploy.run', summary: 'Deployment started', tenantId: 'acme' });

      // Two matching words separated by spaces, so the length is exact and the search still hits.
      const atMax = 'deployment' + 'deployment'.padStart(DEFAULT_TEXT_FILTER_MAX_CHARS - 'deployment'.length);
      expect(atMax).toHaveLength(DEFAULT_TEXT_FILTER_MAX_CHARS);
      const res = await listAudit(dbClient, { tenantId: 'acme', search: atMax });
      expect(res.items).toHaveLength(1);

      await expect(
        listAudit(dbClient, { tenantId: 'acme', search: 'a'.repeat(DEFAULT_TEXT_FILTER_MAX_CHARS + 1) }),
      ).rejects.toThrow(TextFilterError);
    });
  });
}
