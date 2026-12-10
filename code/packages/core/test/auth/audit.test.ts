import { describe, expect, it } from 'vitest';
import {
  buildAuditLogRow,
  createAuditWriter,
  createInMemoryAuditStore,
  writeAuditLog,
} from '../../src/auth/audit.js';

const fixedNow = () => new Date('2026-01-02T03:04:05.000Z');

describe('buildAuditLogRow', () => {
  it('normalizes the documented fields', () => {
    const row = buildAuditLogRow(
      {
        actor: 'user@example.test',
        authMethod: 'oidc',
        resourceType: 'document',
        resourceId: 'doc-1',
        action: 'document.delete',
        summary: 'Deleted a document',
        detail: { count: 1 },
      },
      fixedNow,
    );
    expect(row).toMatchObject({
      actor: 'user@example.test',
      authMethod: 'oidc',
      resourceType: 'document',
      resourceId: 'doc-1',
      action: 'document.delete',
      summary: 'Deleted a document',
      detail: '{"count":1}',
    });
    expect(row.createdAt.toISOString()).toBe('2026-01-02T03:04:05.000Z');
  });

  it('requires a non-empty action', () => {
    expect(() => buildAuditLogRow({ action: '  ' })).toThrow(/action/);
  });

  it('redacts sensitive keys in detail', () => {
    const row = buildAuditLogRow(
      {
        action: 'auth.login',
        detail: { password: 'hunter2', apiKey: 'af_rsch_live_secret12345', nested: { token: 'abc' }, user: 'ada' },
      },
      fixedNow,
    );
    expect(row.detail).not.toContain('hunter2');
    expect(row.detail).not.toContain('af_rsch_live_secret12345');
    const parsed = JSON.parse(row.detail!) as Record<string, unknown>;
    expect(parsed.password).toBe('[REDACTED]');
    expect(parsed.apiKey).toBe('[REDACTED]');
    expect((parsed.nested as Record<string, unknown>).token).toBe('[REDACTED]');
    expect(parsed.user).toBe('ada');
  });

  it('redacts secret-looking values in top-level string fields', () => {
    const row = buildAuditLogRow(
      { action: 'auth.login', summary: 'used Bearer af_live_abcdefgh12345', actor: 'af_live_abcdefgh12345' },
      fixedNow,
    );
    expect(row.summary).not.toContain('af_live_abcdefgh12345');
    expect(row.actor).toBe('[REDACTED]');
  });

  it('redacts every bearer / sk- / <svc>_live_ / af_live_ token shape (U3 parity)', () => {
    const tokens = [
      'Bearer abc.def.ghi',
      'sk-abcdefghijklmnop',
      'rsch_live_abcdefghijklmnop',
      'wiki_live_abcdefghijklmnop',
      'mmry_live_abcdefghijklmnop',
      'af_live_abcdefghijklmnop',
    ];
    const row = buildAuditLogRow(
      {
        action: 'auth.apikey',
        summary: `attempt with ${tokens.join(' ')}`,
        detail: { authorization: 'Bearer abc.def.ghi', key: 'af_live_abcdefghijklmnop', note: 'sk-abcdefghijklmnop' },
      },
      fixedNow,
    );
    for (const token of tokens) expect(row.summary).not.toContain(token);
    expect(row.detail).not.toContain('abc.def.ghi');
    expect(row.detail).not.toContain('af_live_abcdefghijklmnop');
    expect(row.detail).not.toContain('sk-abcdefghijklmnop');
  });

  it('serializes string details and nulls empty fields', () => {
    const row = buildAuditLogRow({ action: 'x', detail: 'plain summary', actor: '', summary: null }, fixedNow);
    expect(row.detail).toBe('plain summary');
    expect(row.actor).toBeNull();
    expect(row.summary).toBeNull();
  });

  it('tolerates non-serializable detail without throwing', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const row = buildAuditLogRow({ action: 'x', detail: circular }, fixedNow);
    expect(row.detail).toBe('{"self":"[REDACTED]"}');
  });
});

describe('writeAuditLog', () => {
  it('persists the redacted row through the store', async () => {
    const store = createInMemoryAuditStore();
    const row = await writeAuditLog(
      { action: 'key.create', actor: 'admin', detail: { secret: 'shh' } },
      { store, now: fixedNow },
    );
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toBe(row);
    expect(store.rows[0]?.detail).not.toContain('shh');
  });

  it('supports a bound writer', async () => {
    const store = createInMemoryAuditStore();
    const write = createAuditWriter({ store, now: fixedNow });
    await write({ action: 'a' });
    await write({ action: 'b' });
    expect(store.rows.map((row) => row.action)).toEqual(['a', 'b']);
  });
});