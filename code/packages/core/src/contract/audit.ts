/**
 * Audit action contract (`<thing>.<verb>`, lower case; rule 7).
 * Tools are recorded as `mcp.tool.call` with the tool name in `resource_id`.
 * Reads of health, readiness and pages, and heartbeats, are not audited.
 */
export const auditVerbs = Object.freeze([
  'read',
  'write',
  'create',
  'created',
  'update',
  'updated',
  'delete',
  'deleted',
  'run',
  'approve',
  'reject',
  'revoke',
  'revoked',
  'call',
  'login',
  'logout',
  'reset',
  'password_reset',
  'password_changed',
] as const);
export type AuditVerb = (typeof auditVerbs)[number];

export const auditContract = Object.freeze({
  verbs: auditVerbs,
  mcpToolAction: 'mcp.tool.call' as const,
  excludedReadThings: Object.freeze(['health', 'readiness', 'ready', 'page', 'pages'] as const),
  excludedThings: Object.freeze(['heartbeat', 'heartbeats'] as const),
});

const READ_VERBS = new Set(['read', 'get', 'view', 'list']);

/** True when rule 7 excludes this action/resourceType from auditing. */
export function isAuditExcluded(action: string, resourceType?: string | null): boolean {
  const normAction = action.trim().toLowerCase();
  const normType = resourceType?.trim().toLowerCase() ?? '';
  const parts = normAction.split('.');
  const thing = parts[0] ?? '';
  const verb = parts.at(-1) ?? '';

  if (
    parts.some((part) => (auditContract.excludedThings as readonly string[]).includes(part)) ||
    (auditContract.excludedThings as readonly string[]).includes(normType)
  ) {
    return true;
  }

  if (READ_VERBS.has(verb)) {
    if (
      (auditContract.excludedReadThings as readonly string[]).includes(thing) ||
      (auditContract.excludedReadThings as readonly string[]).includes(normType)
    ) {
      return true;
    }
  }
  return false;
}
