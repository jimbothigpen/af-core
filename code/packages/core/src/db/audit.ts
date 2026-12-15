/**
 * Database-backed audit persistence and mutation-audit helpers for
 * `@agent-fabric/core/db`.
 *
 * Re-exports the core redaction/writer primitives from `../auth/audit.js` and
 * adds a unified Drizzle `audit_logs` store + `writeMutationAudit` helper that
 * work identically across PostgreSQL and SQLite.
 */

import { randomUUID } from 'node:crypto';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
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

function resolveInsertTarget(
  target: DbAuditTarget,
  backendOverride?: DbBackend,
): { db: NodePgDatabase<typeof pgSchema>; table: typeof pgSchema.auditLogs } {
  const backend = isDbClient(target) ? target.backend : detectBackend(target, backendOverride);
  const db = isDbClient(target) ? target.db : target;
  const table = backend === 'sqlite' ? sqliteSchema.auditLogs : pgSchema.auditLogs;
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
    detail: input.detail,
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

  return {
    async insert(row: AuditLogRow) {
      await db.insert(table).values({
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
    },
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
  const store = isAuditStore(target) ? target : createDbAuditStore(target, options);
  return writeAuditLog(toAuditEntryInput(input), { store, now: options.now });
}

/**
 * Creates a bound mutation-audit writer for a service or transaction.
 */
export function createMutationAuditor(
  target: MutationAuditTarget,
  options: MutationAuditOptions = {},
): (input: MutationAuditInput) => Promise<AuditLogRow> {
  const store = isAuditStore(target) ? target : createDbAuditStore(target, options);
  return (input) => writeAuditLog(toAuditEntryInput(input), { store, now: options.now });
}
