import { describe, expect, it, vi } from 'vitest';
import { createAuditRecorder, listAudit } from '../../src/db/index.js';
import { temporaryDb } from '../../src/testing/index.js';

const ENTRY = {
  actor: 'alice',
  resourceType: 'session',
  resourceId: 'alice',
  action: 'session.logout',
  summary: 'Signed out',
};

describe('createAuditRecorder', () => {
  it('writes the entry to audit_logs', async () => {
    const temp = await temporaryDb('sqlite');
    try {
      const record = createAuditRecorder({ target: async () => temp.client });
      await record(ENTRY);
      const { items } = await listAudit(temp.client);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ actor: 'alice', action: 'session.logout' });
    } finally {
      await temp.cleanup();
    }
  });

  it('reports a failed write to onError and does not reject', async () => {
    const onError = vi.fn(() => {
      throw new Error('hook failure');
    });
    const record = createAuditRecorder({
      target: async () => {
        throw new Error('database down');
      },
      onError,
    });
    await expect(record(ENTRY)).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(expect.any(Error), ENTRY);
  });
});
