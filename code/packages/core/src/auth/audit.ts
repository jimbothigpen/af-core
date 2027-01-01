/**
 * Unified audit writer for `@agent-fabric/core/auth`.
 *
 * Persists a normalized `audit_logs` row. Every string field, and every key in
 * the structured `detail`, is passed through the same sensitive-value
 * redaction used by the structured logger so secrets never reach the table.
 */

import { redactSensitiveFields, redactText, type SecretDetectionOptions } from '../ops/logger.js';
import { DEFAULT_TENANT_ID, normalizeTenantId } from './actor.js';
import { withKeyHolder } from './keyHolders.js';

export interface AuditEntryInput {
  actor?: string | null;
  authMethod?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
  action: string;
  summary?: string | null;
  detail?: unknown;
  /** Alias of `detail`, used when `detail` is `undefined`. */
  details?: unknown;
  ip?: string | null;
  userAgent?: string | null;
  /** Tenant scope; defaults to `'default'`. */
  tenantId?: string | null;
}

export interface AuditLogRow {
  actor: string | null;
  authMethod: string | null;
  resourceType: string | null;
  resourceId: string | null;
  action: string;
  summary: string | null;
  detail: string | null;
  tenantId: string;
  createdAt: Date;
}

/** Persistence contract; adapters for pg/SQLite live with the caller. */
export interface AuditStore {
  insert(row: AuditLogRow, columns?: AuditExtraColumns): Promise<void> | void;
}

/** Redacted values for the columns added by `auditMigrations`; `row.detail` holds them too. */
export interface AuditExtraColumns {
  ip: string | null;
  userAgent: string | null;
  detailJson: string | null;
}

export interface WriteAuditLogOptions extends SecretDetectionOptions {
  store: AuditStore;
  now?: () => Date;
}

function redactOptional(value: string | null | undefined, options: SecretDetectionOptions): string | null {
  if (value === undefined || value === null || value === '') return null;
  return redactText(value, options);
}

function mergeContextDetail(detail: unknown, ip: string | null, userAgent: string | null): unknown {
  if (!ip && !userAgent) return detail;
  const extra: Record<string, string> = {};
  if (ip) extra.ip = ip;
  if (userAgent) extra.userAgent = userAgent;

  if (detail === undefined || detail === null) {
    return extra;
  }
  if (
    typeof detail === 'object' &&
    !Array.isArray(detail) &&
    !(detail instanceof Date) &&
    !(detail instanceof Error)
  ) {
    return { ...(detail as Record<string, unknown>), ...extra };
  }
  return { detail, ...extra };
}

function inputDetail(input: AuditEntryInput): unknown {
  return input.detail !== undefined ? input.detail : input.details;
}

function serializeDetail(detail: unknown, options: SecretDetectionOptions): string | null {
  if (detail === undefined || detail === null) return null;
  const redacted = redactSensitiveFields(detail, options);
  if (typeof redacted === 'string') return redactText(redacted, options);
  try {
    return JSON.stringify(redacted);
  } catch {
    return null;
  }
}

/** Builds the redacted row without persisting it (useful for assertions). */
export function buildAuditLogRow(input: AuditEntryInput, now: () => Date = () => new Date(), options: SecretDetectionOptions = {}): AuditLogRow {
  if (!input.action || input.action.trim() === '') {
    throw new Error('writeAuditLog requires a non-empty action');
  }
  const ip = redactOptional(input.ip, options);
  const userAgent = redactOptional(input.userAgent, options);
  const mergedDetail = mergeContextDetail(withKeyHolder(inputDetail(input), input.actor), ip, userAgent);

  return {
    actor: redactOptional(input.actor, options),
    authMethod: redactOptional(input.authMethod, options),
    resourceType: redactOptional(input.resourceType, options),
    resourceId: redactOptional(input.resourceId, options),
    action: input.action.trim(),
    summary: redactOptional(input.summary, options),
    detail: serializeDetail(mergedDetail, options),
    tenantId: normalizeTenantId(input.tenantId ?? DEFAULT_TENANT_ID),
    createdAt: now(),
  };
}

/** Writes one redacted audit row through the supplied store. */
export async function writeAuditLog(input: AuditEntryInput, options: WriteAuditLogOptions): Promise<AuditLogRow> {
  const row = buildAuditLogRow(input, options.now, options);
  const rawDetail = withKeyHolder(inputDetail(input), input.actor);
  const detail = serializeDetail(rawDetail, options);
  await options.store.insert(row, {
    ip: redactOptional(input.ip, options),
    userAgent: redactOptional(input.userAgent, options),
    detailJson: typeof rawDetail === 'string' ? JSON.stringify(detail) : detail,
  });
  return row;
}

/** Creates a bound audit writer for a service (keeps call sites terse). */
export function createAuditWriter(options: WriteAuditLogOptions): (input: AuditEntryInput) => Promise<AuditLogRow> {
  return (input) => writeAuditLog(input, options);
}

/** Convenience in-memory store for tests and standalone installs. */
export function createInMemoryAuditStore(): AuditStore & { rows: AuditLogRow[] } {
  const rows: AuditLogRow[] = [];
  return {
    rows,
    insert(row) {
      rows.push(row);
    },
  };
}