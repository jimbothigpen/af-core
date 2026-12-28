/**
 * Audit rows for what core's handlers do not record themselves: sign-in,
 * sign-out and MCP tool calls. A failed write is logged and never fails the request.
 */

import { writeAuditLog, type AuditEntryInput } from '@agent-fabric/core/auth';
import { createDbAuditStore } from '@agent-fabric/core/db';
import { getDb, log, migrate } from './server';

export async function recordAudit(entry: AuditEntryInput): Promise<void> {
  try {
    await migrate();
    await writeAuditLog(entry, { store: createDbAuditStore(await getDb()) });
  } catch (error) {
    log.warn('audit write failed', {
      action: entry.action,
      errorClass: error instanceof Error ? error.name : typeof error,
    });
  }
}
