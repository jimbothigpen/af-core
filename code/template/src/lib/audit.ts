// af-verify-adapter: audit rows for what core's handlers do not record themselves
// (sign-in, sign-out and MCP tool calls). A failed write never fails the request.

import { createAuditRecorder } from '@agent-fabric/core/db';
import { getDb, log, migrate } from './server';

export const recordAudit = createAuditRecorder({
  target: async () => {
    await migrate();
    return getDb();
  },
  onError: (error, entry) => {
    log.warn('audit write failed', {
      action: entry.action,
      errorClass: error instanceof Error ? error.name : typeof error,
    });
  },
});
