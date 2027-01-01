import { describe, expect, it } from 'vitest';
import { buildAuditLogRow, createInMemoryAuditStore, writeAuditLog } from '../../src/auth/audit.js';
import { buildAuditRow } from '../../src/db/audit.js';
import { containsSecret, redactText, REDACTED, redactSensitiveFields, scanTextForSecrets } from '../../src/ops/index.js';

describe('strict secret detection and redaction', () => {
  it('refuses incomplete markers and opaque values without changing default behavior', () => {
    for (const text of ['A'.repeat(64), 'Z'.repeat(40), 'af_live_', 'hvs.x', 'Bearer abc', 'PRIVATE KEY']) {
      expect(containsSecret(text)).toBe(false);
      expect(containsSecret(text, { strict: true })).toBe(true);
      expect(redactText(text, { strict: true })).toContain(REDACTED);
    }
  });

  it('accepts SHA-1 hashes and ordinary paths, including long segments', () => {
    for (const text of ['a94c88a5f1fa8649e5e65170db3a39bc3a751cd2', '/opt/project/src/driver/validate.ts', '/home/user/' + 'x'.repeat(50) + '/file.txt', 'src/driver/validate.ts']) {
      expect(containsSecret(text, { strict: true })).toBe(false);
      expect(redactText(text, { strict: true })).toBe(text);
    }
  });

  it('finds a long opaque token at the end of a sentence', () => {
    const token = 'Z'.repeat(45);
    expect(containsSecret(`secret leaked: ${token}.`, { strict: true })).toBe(true);
    expect(redactText(`secret leaked: ${token}.`, { strict: true })).toBe(`secret leaked: ${REDACTED}.`);
  });

  it('keeps a SHA-1 and a path with an extension accepted before a full stop', () => {
    const sha = 'a94c88a5f1fa8649e5e65170db3a39bc3a751cd2';
    const path = '/home/user/' + 'x'.repeat(50) + '/file.txt';
    const name = 'x'.repeat(50) + '.txt';
    for (const text of [`commit ${sha}.`, `${path}.`, name]) {
      expect(containsSecret(text, { strict: true })).toBe(false);
      expect(redactText(text, { strict: true })).toBe(text);
    }
  });

  it('opts audit rows, nested details and extended columns into strict redaction', async () => {
    const input = { action: 'driver.reject', summary: 'af_live_', ip: 'hvs.x', detail: { note: 'Z'.repeat(40) } };
    const row = buildAuditLogRow(input, undefined, { strict: true });
    expect(row.summary).toBe(REDACTED);
    expect(row.detail).not.toContain('Z'.repeat(40));
    expect(buildAuditLogRow(input).summary).toBe('af_live_');
    const store = createInMemoryAuditStore();
    await writeAuditLog(input, { store, strict: true });
    expect(store.rows[0]).toMatchObject({ summary: REDACTED });
    const extended = buildAuditRow(input, { strict: true });
    expect(extended.ip).toBe(REDACTED);
    expect(extended.detailData).toEqual({ note: REDACTED });
    expect(redactSensitiveFields({ items: ['PRIVATE KEY'] }, { strict: true })).toEqual({ items: [REDACTED] });
    expect(scanTextForSecrets('af_live_', { strict: true })).toMatchObject({ hasSecrets: true, redacted: REDACTED });
  });

  it('detects embedded secrets without matching a partial SHA or path', () => {
    expect(containsSecret('credential: ' + 'Z'.repeat(40), { strict: true })).toBe(true);
    expect(redactText('credential: ' + 'Z'.repeat(40), { strict: true })).toBe('credential: ' + REDACTED);
    expect(containsSecret('commit a94c88a5f1fa8649e5e65170db3a39bc3a751cd2', { strict: true })).toBe(false);
  });
});
