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
        detail: { password: 'hunter2', apiKey: 'af_rsch_live_secret12345', nested: { token: 'abc' }, user: 'ada' }, // af-verify-scrub-ignore
      },
      fixedNow,
    );
    expect(row.detail).not.toContain('hunter2');
    expect(row.detail).not.toContain('af_rsch_live_secret12345'); // af-verify-scrub-ignore
    const parsed = JSON.parse(row.detail!) as Record<string, unknown>;
    expect(parsed.password).toBe('[REDACTED]');
    expect(parsed.apiKey).toBe('[REDACTED]');
    expect((parsed.nested as Record<string, unknown>).token).toBe('[REDACTED]');
    expect(parsed.user).toBe('ada');
  });

  it('redacts secret-looking values in top-level string fields', () => {
    const row = buildAuditLogRow(
      { action: 'auth.login', summary: 'used Bearer af_live_abcdefgh12345', actor: 'af_live_abcdefgh12345' }, // af-verify-scrub-ignore
      fixedNow,
    );
    expect(row.summary).not.toContain('af_live_abcdefgh12345'); // af-verify-scrub-ignore
    expect(row.actor).toBe('[REDACTED]');
  });

  it('redacts every bearer / sk- / <svc>_live_ / af_live_ token shape (U3 parity)', () => {
    const tokens = [
      'Bearer abc.def.ghi',
      'sk-abcdefghijklmnop',
      'rsch_live_abcdefghijklmnop', // af-verify-scrub-ignore
      'wiki_live_abcdefghijklmnop', // af-verify-scrub-ignore
      'mmry_live_abcdefghijklmnop', // af-verify-scrub-ignore
      'af_live_abcdefghijklmnop', // af-verify-scrub-ignore
    ];
    const row = buildAuditLogRow(
      {
        action: 'auth.apikey',
        summary: `attempt with ${tokens.join(' ')}`,
        detail: { authorization: 'Bearer abc.def.ghi', key: 'af_live_abcdefghijklmnop', note: 'sk-abcdefghijklmnop' }, // af-verify-scrub-ignore
      },
      fixedNow,
    );
    for (const token of tokens) expect(row.summary).not.toContain(token);
    expect(row.detail).not.toContain('abc.def.ghi');
    expect(row.detail).not.toContain('af_live_abcdefghijklmnop'); // af-verify-scrub-ignore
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
    expect(row.detail).toBe('{"self":"[Circular]"}');
  });

  it('includes redacted ip and userAgent in detail when provided', () => {
    const row = buildAuditLogRow(
      {
        action: 'auth.login',
        ip: '203.0.113.42',
        userAgent: 'Mozilla/5.0 Bearer sk-' + 'secret-ua-token-1234',
        detail: { method: 'password', note: 'password=mysecret' },
      },
      fixedNow,
    );
    expect(row.detail).not.toBeNull();
    expect(row.detail).not.toContain('sk-' + 'secret-ua-token-1234');
    expect(row.detail).not.toContain('mysecret');
    const parsed = JSON.parse(row.detail!) as Record<string, unknown>;
    expect(parsed.ip).toBe('203.0.113.42');
    expect(parsed.userAgent).toContain('[REDACTED]');
    expect(parsed.method).toBe('password');
    expect(parsed.note).toBe('password=[REDACTED]');
  });

  it('stores ip and userAgent in detail even when detail is omitted or a string', () => {
    const rowNoDetail = buildAuditLogRow(
      { action: 'auth.logout', ip: '198.51.100.1', userAgent: 'curl/8.0' },
      fixedNow,
    );
    expect(JSON.parse(rowNoDetail.detail!)).toEqual({
      ip: '198.51.100.1',
      userAgent: 'curl/8.0',
    });

    const rowStrDetail = buildAuditLogRow(
      { action: 'auth.logout', ip: '198.51.100.2', detail: 'token=af_live_secretvalue123' }, // af-verify-scrub-ignore
      fixedNow,
    );
    expect(rowStrDetail.detail).not.toContain('af_live_secretvalue123'); // af-verify-scrub-ignore
    const parsed = JSON.parse(rowStrDetail.detail!) as Record<string, unknown>;
    expect(parsed.ip).toBe('198.51.100.2');
    expect(parsed.detail).toBe('token=[REDACTED]');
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