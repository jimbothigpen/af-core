/**
 * Database-backed audit persistence and mutation-audit helpers for
 * `@agent-fabric/core/db`.
 *
 * Re-exports the core redaction/writer primitives from `../auth/audit.js` and
 * adds a unified Drizzle `audit_logs` store + `writeMutationAudit` helper that
 * work identically across PostgreSQL and SQLite.
 */

import { randomUUID } from 'node:crypto';
import { and, desc, eq, getTableColumns, gte, inArray, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DEFAULT_TENANT_ID, normalizeTenantId } from '../auth/actor.js';
import { withKeyHolder } from '../auth/keyHolders.js';
import { isAuditExcluded } from '../contract/audit.js';
import { redactText, type SecretDetectionOptions } from '../ops/logger.js';
import {
  buildAuditLogRow,
  createAuditWriter,
  createInMemoryAuditStore,
  writeAuditLog,
  type AuditExtraColumns,
  type AuditEntryInput,
  type AuditLogRow,
  type AuditStore,
  type WriteAuditLogOptions,
} from '../auth/audit.js';
import type { DbBackend, DbClient, SqliteDbClient } from './client.js';
import { decodeCursor, encodeCursor, InvalidCursorError } from './cursor.js';
import { searchFullText, type FullTextExcerptPart, type FullTextWhereClause } from './fullText.js';
import type { Migration } from './migrate.js';
import {
  createTextFilter,
  DEFAULT_TEXT_FILTER_MAX_CHARS,
  TextFilterError,
  type TextFilterResult,
} from './textSearch.js';
import type { TransactionClient } from './transaction.js';
import { withWriteLock } from './transaction.js';
import * as pgSchema from './schema.pg.js';
import * as sqliteSchema from './schema.sqlite.js';

export {
  buildAuditLogRow,
  createAuditWriter,
  createInMemoryAuditStore,
  writeAuditLog,
  type AuditExtraColumns,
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
export type DbAuditTarget = DbClient | TransactionClient | DrizzleAuditDb;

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

export interface MutationAuditOptions extends DbAuditStoreOptions, SecretDetectionOptions {
  /** Clock override forwarded to {@link writeAuditLog}. */
  now?: () => Date;
}

export interface WriteAuditOptions extends MutationAuditOptions {
  /** Error reporter invoked when building or persisting an audit row fails. */
  onAuditError?: (error: unknown, input: MutationAuditInput) => void | Promise<void>;
}

export interface AuditListFilter {
  actor?: string | readonly string[];
  authMethod?: string;
  resourceType?: string;
  resourceId?: string;
  action?: string;
  ip?: string;
  from?: Date | string;
  to?: Date | string;
  q?: string;
}

export interface ListAuditParams {
  tenantId?: string | null;
  /**
   * Cross-tenant admin listing; defaults to `false`. The caller must authorize it.
   * Passing it with a non-empty `tenantId` throws.
   */
  allTenants?: boolean;
  filter?: AuditListFilter;
  search?: string;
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
  rank?: number;
  excerpt?: string;
  parts?: FullTextExcerptPart[];
}

/** A redacted `audit_logs` row, including the `auditMigrations` columns, ready to insert. */
export interface BuiltAuditRow extends AuditLogRow {
  id: string;
  ip: string | null;
  userAgent: string | null;
  detailData: unknown;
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

function isDbClient(target: unknown): target is DbClient | TransactionClient {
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
  if (typeof (db as { all?: unknown }).all === 'function') return 'sqlite';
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
    return names.has('ip') && names.has('user_agent') && names.has('detail_data');
  }

  const db = isDbClient(target) ? target.db : target;
  const res = await (db as NodePgDatabase<Record<string, unknown>>).execute<{ column_name: string }>(sql`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'audit_logs'
      AND column_name IN ('ip', 'user_agent', 'detail_data')
  `);
  const names = new Set(res.rows.map((r) => r.column_name));
  return names.has('ip') && names.has('user_agent') && names.has('detail_data');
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

function toAuditEntryInput(input: MutationAuditInput): AuditEntryInput {
  const actorObj = typeof input.actor === 'object' && input.actor !== null ? input.actor : null;
  return {
    actor: typeof input.actor === 'string' ? input.actor : (actorObj?.subject ?? null),
    authMethod: input.authMethod !== undefined ? input.authMethod : (actorObj?.authMethod ?? null),
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    action: input.action,
    summary: input.summary,
    detail: input.detail !== undefined ? input.detail : input.details,
    ip: input.ip,
    userAgent: input.userAgent,
    tenantId: input.tenantId !== undefined ? input.tenantId : actorObj?.tenantId,
  };
}

function resolveWriteLockClient(
  target: DbAuditTarget,
  backendOverride?: DbBackend,
): DbClient | TransactionClient | null {
  if (isDbClient(target)) {
    return target;
  }
  if (detectBackend(target, backendOverride) !== 'sqlite') {
    return null;
  }
  const sqlite = (target as { $client?: SqliteDbClient['sqlite'] }).$client;
  if (typeof sqlite !== 'object' || sqlite === null) {
    return null;
  }
  return {
    backend: 'sqlite',
    db: target as unknown as SqliteDbClient['db'],
    sqlite,
    path: '',
    close() {},
  };
}

/**
 * Builds the redacted row {@link writeMutationAudit} would persist, without
 * inserting it, so callers can insert it inside their own Drizzle transaction.
 * Insert into `auditLogsExtended*` to keep `ip`, `userAgent` and `detailData`
 * (needs `auditMigrations`). Excluded actions (`isAuditExcluded`) are not
 * filtered here; the caller decides whether to insert them.
 */
export function buildAuditRow(
  input: MutationAuditInput,
  options: Pick<MutationAuditOptions, 'idFactory' | 'now' | 'strict'> = {},
): BuiltAuditRow {
  const entry = toAuditEntryInput(input);
  const row = buildAuditLogRow(entry, options.now, options);
  // Without ip and userAgent, `detail` is serialized unmerged, as the `detail_data` column stores it.
  const { detail } = buildAuditLogRow({ action: entry.action, actor: entry.actor, detail: entry.detail }, options.now, options);
  return {
    id: (options.idFactory ?? randomUUID)(),
    ...row,
    ip: entry.ip ? redactText(entry.ip, options) : null,
    userAgent: entry.userAgent ? redactText(entry.userAgent, options) : null,
    detailData: typeof withKeyHolder(entry.detail, entry.actor) === 'string' || detail === null ? detail : (JSON.parse(detail) as unknown),
  };
}

/**
 * Creates an {@link AuditStore} that persists redacted rows to `audit_logs`
 * on either PostgreSQL or SQLite via a {@link DbClient} or Drizzle handle.
 */
export function createDbAuditStore(target: DbAuditTarget, options: DbAuditStoreOptions = {}): AuditStore {
  const idFactory = options.idFactory ?? (() => randomUUID());

  return {
    async insert(row, columns) {
      const extended = await hasAuditExtendedColumns(target, options.backend);
      const { db, table } = resolveInsertTarget(target, options.backend, extended);
      const values = {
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
        ...(extended && columns
          ? {
              ip: columns.ip,
              userAgent: columns.userAgent,
              detailData: typeof columns.detailJson === 'string' ? (JSON.parse(columns.detailJson) as unknown) : null,
            }
          : {}),
      };
      const write = () => db.insert(table).values(values);
      const lockClient = resolveWriteLockClient(target, options.backend);
      if (lockClient) await withWriteLock(lockClient, write);
      else await write();
    },
  };
}

export interface AuditRecorderOptions extends SecretDetectionOptions {
  /** Opens the database (run migrations here); called for every entry. */
  target: () => DbAuditTarget | Promise<DbAuditTarget>;
  /** Called when a write fails. Defaults to a console warning naming the action. */
  onError?: (error: unknown, entry: AuditEntryInput) => void;
}

/**
 * Returns a writer for events outside a mutation transaction (sign-in,
 * sign-out, tool calls). A failed write goes to `onError` and never rejects.
 */
export function createAuditRecorder(options: AuditRecorderOptions): (entry: AuditEntryInput) => Promise<void> {
  return async (entry) => {
    try {
      await writeAuditLog(entry, { strict: options.strict, store: createDbAuditStore(await options.target()) });
    } catch (error) {
      try {
        if (options.onError) options.onError(error, entry);
        else console.warn(`[audit] write failed action=${entry.action}`);
      } catch {
        // A failing onError hook must not fail the request.
      }
    }
  };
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
  const entry = toAuditEntryInput(input);
  if (isAuditExcluded(entry.action, entry.resourceType)) {
    return buildAuditLogRow(entry, options.now, options);
  }
  const store = isAuditStore(target) ? target : createDbAuditStore(target, options);
  return writeAuditLog(entry, { store, now: options.now, strict: options.strict });
}

/**
 * Creates a bound mutation-audit writer for a service or transaction.
 */
export function createMutationAuditor(
  target: MutationAuditTarget,
  options: MutationAuditOptions = {},
): (input: MutationAuditInput) => Promise<AuditLogRow> {
  const store = isAuditStore(target) ? target : createDbAuditStore(target, options);
  return (input) => {
    const entry = toAuditEntryInput(input);
    if (isAuditExcluded(entry.action, entry.resourceType)) {
      return Promise.resolve(buildAuditLogRow(entry, options.now, options));
    }
    return writeAuditLog(entry, { store, now: options.now, strict: options.strict });
  };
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
    const entry = toAuditEntryInput(input);
    if (isAuditExcluded(entry.action, entry.resourceType)) {
      return null;
    }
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

const AUDIT_TEXT_COLUMNS = ['action', 'actor', 'resource_type', 'resource_id', 'summary', 'detail'] as const;

function textFilterToDrizzleSql(result: TextFilterResult, backend: DbBackend): SQL {
  const chunks: SQL[] = [];
  if (backend === 'postgres') {
    let lastIndex = 0;
    for (const match of result.sql.matchAll(/\$(\d+)/g)) {
      const idx = match.index!;
      if (idx > lastIndex) {
        chunks.push(sql.raw(result.sql.slice(lastIndex, idx)));
      }
      chunks.push(sql`${result.params[Number(match[1]) - 1]}`);
      lastIndex = idx + match[0].length;
    }
    if (lastIndex < result.sql.length) {
      chunks.push(sql.raw(result.sql.slice(lastIndex)));
    }
  } else {
    const parts = result.sql.split('?');
    for (let i = 0; i < parts.length; i++) {
      if (parts[i]) chunks.push(sql.raw(parts[i]!));
      if (i < parts.length - 1) {
        chunks.push(sql`${result.params[i]}`);
      }
    }
  }
  return sql.join(chunks, sql.empty());
}

function buildFullTextWhere(
  backend: DbBackend,
  extended: boolean,
  allTenants: boolean,
  tenantId: string | null | undefined,
  filter: AuditListFilter | undefined,
): FullTextWhereClause | undefined {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const ph = (): string => (backend === 'postgres' ? `$${params.length + 1}` : '?');
  const eqCol = (col: string, value: unknown): void => {
    clauses.push(`"audit_logs"."${col}" = ${ph()}`);
    params.push(value);
  };

  if (!allTenants) {
    eqCol('tenant_id', normalizeTenantId(tenantId ?? DEFAULT_TENANT_ID));
  }
  if (filter) {
    if (filter.actor !== undefined) {
      if (typeof filter.actor === 'string') {
        eqCol('actor', filter.actor);
      } else if (filter.actor.length === 0) {
        clauses.push('1 = 0');
      } else {
        const placeholders = filter.actor.map((a) => {
          const p = ph();
          params.push(a);
          return p;
        });
        clauses.push(`"audit_logs"."actor" IN (${placeholders.join(', ')})`);
      }
    }
    if (filter.authMethod !== undefined) eqCol('auth_method', filter.authMethod);
    if (filter.resourceType !== undefined) eqCol('resource_type', filter.resourceType);
    if (filter.resourceId !== undefined) eqCol('resource_id', filter.resourceId);
    if (filter.action !== undefined) eqCol('action', filter.action);
    if (filter.ip !== undefined) {
      if (!extended) {
        throw new Error('listAudit filter.ip requires auditMigrations');
      }
      eqCol('ip', filter.ip);
    }
    if (filter.from !== undefined) {
      const fromDate = resolveFilterDate(filter.from, 'from');
      clauses.push(`"audit_logs"."created_at" >= ${ph()}`);
      params.push(backend === 'postgres' ? fromDate : fromDate.getTime());
    }
    if (filter.to !== undefined) {
      const toDate = resolveFilterDate(filter.to, 'to');
      clauses.push(`"audit_logs"."created_at" <= ${ph()}`);
      params.push(backend === 'postgres' ? toDate : toDate.getTime());
    }
  }

  return clauses.length > 0 ? { sql: clauses.join(' AND '), params } : undefined;
}

function mapAuditRow(
  r: {
    id: string;
    actor: string | null;
    authMethod: string | null;
    resourceType: string | null;
    resourceId: string | null;
    action: string;
    summary: string | null;
    detail: string | null;
    tenantId: string;
    createdAt: Date | string | number;
    detailJsonText: string | null;
  },
  extended: boolean,
): AuditLogRecord {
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
    const ext = r as unknown as { ip: string | null; userAgent: string | null; detailJsonText: string | null };
    base.ip = ext.ip;
    base.userAgent = ext.userAgent;
    // jsonb prints with spaces; give the compact form every backend wrote.
    base.detailJson = ext.detailJsonText === null ? null : JSON.stringify(JSON.parse(ext.detailJsonText));
  }
  return base;
}

/**
 * Lists `audit_logs` rows for a single tenant, or for every tenant with
 * `params.allTenants`, with optional field filters and keyset cursor
 * pagination (`createdAt DESC, id DESC`).
 */
export async function listAudit(
  target: DbAuditTarget,
  params: ListAuditParams = {},
  options: ListAuditOptions = {},
): Promise<ListAuditResult> {
  const allTenants = params.allTenants === true;
  if (allTenants && params.tenantId) {
    throw new Error('listAudit cannot combine allTenants with a tenantId');
  }
  if (params.search !== undefined) {
    if (params.cursor) {
      throw new Error('listAudit cannot combine search with cursor');
    }
    if (params.filter?.q !== undefined) {
      throw new Error('listAudit cannot combine search with q');
    }
    if (!isDbClient(target)) {
      throw new Error('listAudit with search requires a DbClient');
    }
    if (params.search.length > DEFAULT_TEXT_FILTER_MAX_CHARS) {
      throw new TextFilterError(`Text search query exceeds maximum of ${DEFAULT_TEXT_FILTER_MAX_CHARS} characters`);
    }
  }

  const extended = await hasAuditExtendedColumns(target, options.backend);
  const { db, table } = resolveInsertTarget(target, options.backend, extended);
  const backend = isDbClient(target) ? target.backend : detectBackend(target, options.backend);
  const maxLimit = options.maxLimit ?? MAX_AUDIT_LIST_LIMIT;
  const limit = resolveAuditLimit(params.limit, maxLimit);

  if (params.search !== undefined) {
    const where = buildFullTextWhere(backend, extended, allTenants, params.tenantId, params.filter);
    const hits = await searchFullText(target as DbClient, {
      table: 'audit_logs',
      query: params.search,
      where,
      limit,
    });
    if (hits.length === 0) {
      return { items: [], nextCursor: null };
    }
    const fetchConditions: SQL[] = [inArray(table.id, hits.map((h) => String(h.id)))];
    if (!allTenants) {
      fetchConditions.push(eq(table.tenantId, normalizeTenantId(params.tenantId ?? DEFAULT_TENANT_ID)));
    }
    const rows = await db
      .select({
        ...getTableColumns(table),
        detailJsonText: extended
          ? sql<string | null>`cast(${(table as unknown as typeof pgSchema.auditLogsExtended).detailData} as text)`
          : sql<string | null>`null`,
      })
      .from(table)
      .where(and(...fetchConditions));

    const byId = new Map(rows.map((r) => [r.id, mapAuditRow(r, extended)]));
    const items: AuditLogRecord[] = [];
    for (const hit of hits) {
      const record = byId.get(String(hit.id));
      if (record) {
        items.push({
          ...record,
          rank: hit.rank,
          excerpt: hit.excerpt,
          parts: hit.parts,
        });
      }
    }
    return { items, nextCursor: null };
  }

  const conditions: SQL[] = allTenants
    ? []
    : [eq(table.tenantId, normalizeTenantId(params.tenantId ?? DEFAULT_TENANT_ID))];
  const filter = params.filter;
  if (filter) {
    if (filter.actor !== undefined) {
      if (typeof filter.actor === 'string') {
        conditions.push(eq(table.actor, filter.actor));
      } else if (filter.actor.length === 0) {
        conditions.push(sql`1 = 0`);
      } else {
        conditions.push(inArray(table.actor, [...filter.actor]));
      }
    }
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
    if (filter.q !== undefined) {
      const textFilter = createTextFilter({
        backend,
        columns: AUDIT_TEXT_COLUMNS,
        query: filter.q,
      });
      if (textFilter) {
        conditions.push(textFilterToDrizzleSql(textFilter, backend));
      }
    }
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
      // The text PostgreSQL or SQLite holds, so a JSON string is not parsed a second time.
      detailJsonText: extended
        ? sql<string | null>`cast(${(table as unknown as typeof pgSchema.auditLogsExtended).detailData} as text)`
        : sql<string | null>`null`,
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
  const items: AuditLogRecord[] = slice.map((r) => mapAuditRow(r, extended));

  const last = slice[slice.length - 1];
  const nextCursor = hasMore && last ? encodeCursor({ createdAt: last.cursorCreatedAt ?? last.createdAt, id: last.id }) : null;
  return { items, nextCursor };
}
