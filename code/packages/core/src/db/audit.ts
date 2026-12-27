/**
 * Database-backed audit persistence and mutation-audit helpers for
 * `@agent-fabric/core/db`.
 *
 * Re-exports the core redaction/writer primitives from `../auth/audit.js` and
 * adds a unified Drizzle `audit_logs` store + `writeMutationAudit` helper that
 * work identically across PostgreSQL and SQLite.
 */

import { randomUUID } from 'node:crypto';
import { and, desc, eq, getTableColumns, gte, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DEFAULT_TENANT_ID, normalizeTenantId } from '../auth/actor.js';
import { redactSensitiveFields, redactText } from '../ops/logger.js';
import {
  buildAuditLogRow,
  createAuditWriter,
  createInMemoryAuditStore,
  writeAuditLog,
  type AuditEntryInput,
  type AuditLogRow,
  type AuditStore,
  type WriteAuditLogOptions,
} from '../auth/audit.js';
import type { DbBackend, DbClient } from './client.js';
import { decodeCursor, encodeCursor, InvalidCursorError } from './cursor.js';
import type { Migration } from './migrate.js';
import { withWriteLock } from './transaction.js';
import * as pgSchema from './schema.pg.js';
import * as sqliteSchema from './schema.sqlite.js';

export {
  buildAuditLogRow,
  createAuditWriter,
  createInMemoryAuditStore,
  writeAuditLog,
  type AuditEntryInput,
  type AuditLogRow,
  type AuditStore,
  type WriteAuditLogOptions,
};

/** Drizzle database or transaction handle accepted by {@link createDbAuditStore}. */
export type DrizzleAuditDb =
  | NodePgDatabase<typeof pgSchema>
  | BetterSQLite3Database<typeof sqliteSchema>
  | NodePgDatabase<Record<string, unknown>>
  | BetterSQLite3Database<Record<string, unknown>>;

/** Accepted database targets for {@link createDbAuditStore}. */
export type DbAuditTarget = DbClient | DrizzleAuditDb;

/** Accepted persistence targets for {@link writeMutationAudit}. */
export type MutationAuditTarget = AuditStore | DbAuditTarget;

/** Structural actor shape accepted by {@link MutationAuditInput}. */
export interface MutationAuditActor {
  subject?: string | null;
  tenantId?: string | null;
  authMethod?: string | null;
}

/** Input accepted by {@link writeMutationAudit} and {@link createMutationAuditor}. */
export interface MutationAuditInput extends Omit<AuditEntryInput, 'actor'> {
  actor?: string | MutationAuditActor | null;
}

export interface DbAuditStoreOptions {
  /** Backend hint when passing a raw Drizzle handle instead of a {@link DbClient}. */
  backend?: DbBackend;
  /** Generator for `audit_logs.id`; defaults to `crypto.randomUUID()`. */
  idFactory?: () => string;
}

export interface MutationAuditOptions extends DbAuditStoreOptions {
  /** Clock override forwarded to {@link writeAuditLog}. */
  now?: () => Date;
}

export interface WriteAuditOptions extends MutationAuditOptions {
  /** Error reporter invoked when building or persisting an audit row fails. */
  onAuditError?: (error: unknown, input: MutationAuditInput) => void | Promise<void>;
}

export interface AuditListFilter {
  actor?: string;
  authMethod?: string;
  resourceType?: string;
  resourceId?: string;
  action?: string;
  ip?: string;
  from?: Date | string;
  to?: Date | string;
}

export interface ListAuditParams {
  tenantId?: string | null;
  filter?: AuditListFilter;
  cursor?: string | null;
  limit?: number;
}

export interface ListAuditOptions extends DbAuditStoreOptions {
  /** Upper bound for `limit`; defaults to {@link MAX_AUDIT_LIST_LIMIT}. */
  maxLimit?: number;
}

export interface AuditLogRecord extends AuditLogRow {
  id: string;
  ip?: string | null;
  userAgent?: string | null;
  detailJson?: string | null;
}

export interface ListAuditResult {
  items: AuditLogRecord[];
  nextCursor: string | null;
}

export const DEFAULT_AUDIT_LIST_LIMIT = 50;
export const MAX_AUDIT_LIST_LIMIT = 200;

/**
 * Optional migration that installs `BEFORE UPDATE` and `BEFORE DELETE`
 * triggers on `audit_logs` so entries are append-only on both PostgreSQL and SQLite.
 */
export const auditAppendOnly: Migration = {
  id: 'audit_append_only',
  pg: [
    `CREATE OR REPLACE FUNCTION audit_logs_append_only()
     RETURNS trigger AS $$
     BEGIN
       RAISE EXCEPTION 'audit_logs is append-only: % is not permitted', TG_OP;
     END;
     $$ LANGUAGE plpgsql`,
    `DROP TRIGGER IF EXISTS audit_logs_append_only_trg ON audit_logs`,
    `CREATE TRIGGER audit_logs_append_only_trg
     BEFORE UPDATE OR DELETE ON audit_logs
     FOR EACH ROW
     EXECUTE FUNCTION audit_logs_append_only()`,
  ],
  sqlite: [
    `CREATE TRIGGER IF NOT EXISTS audit_logs_no_update
     BEFORE UPDATE ON audit_logs
     BEGIN
       SELECT RAISE(ABORT, 'audit_logs is append-only: UPDATE is not permitted');
     END`,
    `CREATE TRIGGER IF NOT EXISTS audit_logs_no_delete
     BEFORE DELETE ON audit_logs
     BEGIN
       SELECT RAISE(ABORT, 'audit_logs is append-only: DELETE is not permitted');
     END`,
  ],
};

function isDbClient(target: unknown): target is DbClient {
  return (
    typeof target === 'object' &&
    target !== null &&
    'backend' in target &&
    'db' in target &&
    ((target as DbClient).backend === 'postgres' || (target as DbClient).backend === 'sqlite')
  );
}

function isAuditStore(target: unknown): target is AuditStore {
  return (
    typeof target === 'object' &&
    target !== null &&
    typeof (target as AuditStore).insert === 'function' &&
    !('select' in target)
  );
}

function detectBackend(db: DrizzleAuditDb, override?: DbBackend): DbBackend {
  if (override) return override;
  const dialectName = (db as { dialect?: { constructor?: { name?: string } } }).dialect?.constructor?.name ?? '';
  return /sqlite/i.test(dialectName) ? 'sqlite' : 'postgres';
}

const auditExtendedColumnsCache = new WeakMap<object, Promise<boolean>>();

function getDatabaseCacheKey(target: DbAuditTarget): object {
  if (isDbClient(target)) {
    return target.backend === 'postgres' ? target.pool : target.sqlite;
  }
  return (target as { $client?: object }).$client ?? target;
}

async function detectAuditExtendedColumns(
  target: DbAuditTarget,
  backendOverride?: DbBackend,
): Promise<boolean> {
  const backend = isDbClient(target) ? target.backend : detectBackend(target, backendOverride);
  if (backend === 'sqlite') {
    const rows = isDbClient(target) && 'sqlite' in target
      ? target.sqlite.prepare<[], { name: string }>('PRAGMA table_info("audit_logs")').all()
      : (target as BetterSQLite3Database<Record<string, unknown>>).all<{ name: string }>(
          sql`PRAGMA table_info("audit_logs")`,
        );
    const names = new Set(rows.map((r) => r.name));
    return names.has('ip') && names.has('user_agent') && names.has('detail_json');
  }

  const db = isDbClient(target) ? target.db : target;
  const res = await (db as NodePgDatabase<Record<string, unknown>>).execute<{ column_name: string }>(sql`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'audit_logs'
      AND column_name IN ('ip', 'user_agent', 'detail_json')
  `);
  const names = new Set(res.rows.map((r) => r.column_name));
  return names.has('ip') && names.has('user_agent') && names.has('detail_json');
}

function hasAuditExtendedColumns(
  target: DbAuditTarget,
  backendOverride?: DbBackend,
): Promise<boolean> {
  const key = getDatabaseCacheKey(target);
  const cached = auditExtendedColumnsCache.get(key);
  if (cached) return cached;

  const pending = detectAuditExtendedColumns(target, backendOverride).catch((err) => {
    auditExtendedColumnsCache.delete(key);
    throw err;
  });
  auditExtendedColumnsCache.set(key, pending);
  return pending;
}

function resolveInsertTarget(
  target: DbAuditTarget,
  backendOverride?: DbBackend,
  extended = false,
): { db: NodePgDatabase<typeof pgSchema>; table: typeof pgSchema.auditLogs } {
  const backend = isDbClient(target) ? target.backend : detectBackend(target, backendOverride);
  const db = isDbClient(target) ? target.db : target;
  const table = backend === 'sqlite'
    ? (extended ? sqliteSchema.auditLogsExtended : sqliteSchema.auditLogs)
    : (extended ? pgSchema.auditLogsExtended : pgSchema.auditLogs);
  return {
    db: db as unknown as NodePgDatabase<typeof pgSchema>,
    table: table as unknown as typeof pgSchema.auditLogs,
  };
}

function redactOptional(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value === '') return null;
  return redactText(value);
}

function serializeDetailJson(detail: unknown): string | null {
  if (detail === undefined || detail === null) return null;
  const redacted = redactSensitiveFields(detail);
  try {
    return JSON.stringify(redacted);
  } catch {
    return null;
  }
}

function toAuditEntryInput(input: MutationAuditInput): AuditEntryInput {
  const actorObj = typeof input.actor === 'object' && input.actor !== null ? input.actor : null;
  return {
    actor: typeof input.actor === 'string' ? input.actor : (actorObj?.subject ?? null),
    authMethod: input.authMethod !== undefined ? input.authMethod : (actorObj?.authMethod ?? null),
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    action: input.action,
    summary: input.summary,
    detail: input.detail,
    ip: input.ip,
    userAgent: input.userAgent,
    tenantId: input.tenantId !== undefined ? input.tenantId : actorObj?.tenantId,
  };
}

/**
 * Creates an {@link AuditStore} that persists redacted rows to `audit_logs`
 * on either PostgreSQL or SQLite via a {@link DbClient} or Drizzle handle.
 */
export function createDbAuditStore(target: DbAuditTarget, options: DbAuditStoreOptions = {}): AuditStore {
  const { db, table } = resolveInsertTarget(target, options.backend);
  const idFactory = options.idFactory ?? (() => randomUUID());
  const shouldLockSqlite = isDbClient(target) && target.backend === 'sqlite';

  return {
    async insert(row: AuditLogRow) {
      const write = () => db.insert(table).values({
        id: idFactory(),
        actor: row.actor,
        authMethod: row.authMethod,
        resourceType: row.resourceType,
        resourceId: row.resourceId,
        action: row.action,
        summary: row.summary,
        detail: row.detail,
        tenantId: row.tenantId,
        createdAt: row.createdAt,
      });
      if (shouldLockSqlite) {
        await withWriteLock(target, write);
        return;
      }
      await write();
    },
  };
}

async function writeDbAuditRow(
  target: DbAuditTarget,
  input: MutationAuditInput,
  options: MutationAuditOptions = {},
): Promise<AuditLogRow> {
  const entryInput = toAuditEntryInput(input);
  const row = buildAuditLogRow(entryInput, options.now);
  const extended = await hasAuditExtendedColumns(target, options.backend);
  const { db, table } = resolveInsertTarget(target, options.backend, extended);
  const idFactory = options.idFactory ?? (() => randomUUID());
  const shouldLockSqlite = isDbClient(target) && target.backend === 'sqlite';

  const baseValues = {
    id: idFactory(),
    actor: row.actor,
    authMethod: row.authMethod,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    action: row.action,
    summary: row.summary,
    detail: row.detail,
    tenantId: row.tenantId,
    createdAt: row.createdAt,
  };

  const write = () => (extended
    ? db.insert(table as typeof pgSchema.auditLogsExtended).values({
        ...baseValues,
        ip: redactOptional(entryInput.ip),
        userAgent: redactOptional(entryInput.userAgent),
        detailJson: serializeDetailJson(entryInput.detail),
      })
    : db.insert(table).values(baseValues));

  if (shouldLockSqlite) {
    await withWriteLock(target, write);
  } else {
    await write();
  }
  return row;
}

/**
 * Persists a single redacted `audit_logs` row for a database mutation.
 * Accepts either an {@link AuditStore} or a {@link DbClient} / Drizzle handle.
 */
export async function writeMutationAudit(
  target: MutationAuditTarget,
  input: MutationAuditInput,
  options: MutationAuditOptions = {},
): Promise<AuditLogRow> {
  if (isAuditStore(target)) {
    return writeAuditLog(toAuditEntryInput(input), { store: target, now: options.now });
  }
  return writeDbAuditRow(target, input, options);
}

/**
 * Creates a bound mutation-audit writer for a service or transaction.
 */
export function createMutationAuditor(
  target: MutationAuditTarget,
  options: MutationAuditOptions = {},
): (input: MutationAuditInput) => Promise<AuditLogRow> {
  if (isAuditStore(target)) {
    return (input) => writeAuditLog(toAuditEntryInput(input), { store: target, now: options.now });
  }
  return (input) => writeDbAuditRow(target, input, options);
}

/**
 * Best-effort audit writer that accepts `ip`, `userAgent`, and `detail`
 * (redacted via `redactText`), never throws, and reports failures via
 * `options.onAuditError`.
 */
export async function writeAudit(
  target: MutationAuditTarget,
  input: MutationAuditInput,
  options: WriteAuditOptions = {},
): Promise<AuditLogRow | null> {
  try {
    return await writeMutationAudit(target, input, options);
  } catch (error) {
    try {
      await options.onAuditError?.(error, input);
    } catch {
      // Never allow error reporting to throw out of writeAudit.
    }
    return null;
  }
}

function resolveAuditLimit(limit: number | undefined, maxLimit = MAX_AUDIT_LIST_LIMIT): number {
  if (limit === undefined) return Math.min(DEFAULT_AUDIT_LIST_LIMIT, maxLimit);
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) {
    throw new Error('listAudit limit must be a positive number');
  }
  return Math.min(Math.floor(limit), maxLimit);
}

function resolveFilterDate(value: Date | string, field: 'from' | 'to'): Date {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error(`listAudit filter.${field} must be a valid Date`);
    }
    return value;
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new Error(`listAudit filter.${field} must be a valid ISO date string`);
  }
  return new Date(ms);
}

const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;

function isValidPgCursorTimestamp(value: string): boolean {
  const m = ISO_DATETIME_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() + 1 !== month || probe.getUTCDate() !== day) {
    return false;
  }
  return !Number.isNaN(Date.parse(value));
}

/**
 * Lists `audit_logs` rows for a single tenant with optional field filters and
 * keyset cursor pagination (`createdAt DESC, id DESC`).
 */
export async function listAudit(
  target: DbAuditTarget,
  params: ListAuditParams = {},
  options: ListAuditOptions = {},
): Promise<ListAuditResult> {
  const extended = await hasAuditExtendedColumns(target, options.backend);
  const { db, table } = resolveInsertTarget(target, options.backend, extended);
  const backend = isDbClient(target) ? target.backend : detectBackend(target, options.backend);
  const maxLimit = options.maxLimit ?? MAX_AUDIT_LIST_LIMIT;
  const limit = resolveAuditLimit(params.limit, maxLimit);
  const tenantId = normalizeTenantId(params.tenantId ?? DEFAULT_TENANT_ID);

  const conditions: SQL[] = [eq(table.tenantId, tenantId)];
  const filter = params.filter;
  if (filter) {
    if (filter.actor !== undefined) conditions.push(eq(table.actor, filter.actor));
    if (filter.authMethod !== undefined) conditions.push(eq(table.authMethod, filter.authMethod));
    if (filter.resourceType !== undefined) conditions.push(eq(table.resourceType, filter.resourceType));
    if (filter.resourceId !== undefined) conditions.push(eq(table.resourceId, filter.resourceId));
    if (filter.action !== undefined) conditions.push(eq(table.action, filter.action));
    if (filter.ip !== undefined) {
      if (!extended) {
        throw new Error('listAudit filter.ip requires auditMigrations');
      }
      conditions.push(eq((table as typeof pgSchema.auditLogsExtended).ip, filter.ip));
    }
    if (filter.from !== undefined) conditions.push(gte(table.createdAt, resolveFilterDate(filter.from, 'from')));
    if (filter.to !== undefined) conditions.push(lte(table.createdAt, resolveFilterDate(filter.to, 'to')));
  }

  if (params.cursor) {
    const { createdAt, id } = decodeCursor(params.cursor);
    if (
      backend === 'postgres' &&
      (!isValidPgCursorTimestamp(createdAt) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
    ) {
      throw new InvalidCursorError();
    }
    const cursorDate = backend === 'postgres' ? sql`${createdAt}::timestamptz` : new Date(createdAt);
    const cursorCondition = or(
      lt(table.createdAt, cursorDate),
      and(eq(table.createdAt, cursorDate), lt(table.id, id)),
    );
    if (cursorCondition) conditions.push(cursorCondition);
  }

  const rows = await db
    .select({
      ...getTableColumns(table),
      cursorCreatedAt: backend === 'postgres'
        ? sql<string>`${table.createdAt}::text`
        : sql<string | null>`null`,
    })
    .from(table)
    .where(and(...conditions))
    .orderBy(desc(table.createdAt), desc(table.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;
  const items: AuditLogRecord[] = slice.map((r) => {
    const base: AuditLogRecord = {
      id: r.id,
      actor: r.actor,
      authMethod: r.authMethod,
      resourceType: r.resourceType,
      resourceId: r.resourceId,
      action: r.action,
      summary: r.summary,
      detail: r.detail,
      tenantId: r.tenantId,
      createdAt: r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt),
    };
    if (extended) {
      const ext = r as unknown as { ip: string | null; userAgent: string | null; detailJson: string | null };
      base.ip = ext.ip;
      base.userAgent = ext.userAgent;
      base.detailJson = ext.detailJson;
    }
    return base;
  });

  const last = slice[slice.length - 1];
  const nextCursor = hasMore && last ? encodeCursor({ createdAt: last.cursorCreatedAt ?? last.createdAt, id: last.id }) : null;
  return { items, nextCursor };
}
