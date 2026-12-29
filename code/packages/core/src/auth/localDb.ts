/**
 * Drizzle-backed `LocalUserStore` and composite resolver for `@agent-fabric/core/auth`.
 *
 * Supports both PostgreSQL (`pgSchema.localUsers`) and SQLite
 * (`sqliteSchema.localUsers`) via a single shared implementation.
 */

import { randomUUID } from 'node:crypto';
import { and, asc, count, eq, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { DbClient } from '../db/client.js';
import * as pgSchema from '../db/schema.pg.js';
import * as sqliteSchema from '../db/schema.sqlite.js';
import { withWriteLock } from '../db/transaction.js';
import { normalizeTenantId } from './actor.js';
import {
  LocalUserConflictError,
  LocalUserLastAdminError,
  SET_PASSWORD_CAS_MARKER,
  createCompositeLocalUserStore,
  createEnvLocalAdminStore,
  foldAsciiLower,
  type LocalUserCreateInput,
  type LocalUserRecord,
  type LocalUserRole,
  type LocalUserStore,
  type LocalUserUpdateInput,
  type SetPasswordOptions,
} from './local.js';

export interface DbLocalUserStoreOptions {
  /** Default tenant id when callers omit `tenantId`; defaults to `'default'`. */
  tenantId?: string;
  /** Generator for new user ids; defaults to `crypto.randomUUID()`. */
  idFactory?: () => string;
}

interface LocalUserRow {
  id: string;
  tenantId: string;
  username: string;
  email: string | null;
  displayName: string | null;
  passwordHash: string;
  role: string;
  isActive: boolean;
  passwordChangedAt: Date | null;
  sessionVersion: number;
  createdAt: Date;
  updatedAt: Date;
}

function normalizeRole(role: string | undefined): LocalUserRole {
  return role === 'admin' ? 'admin' : 'user';
}

function toRecord(row: LocalUserRow): LocalUserRecord {
  return {
    id: row.id,
    username: row.username,
    passwordHash: row.passwordHash,
    role: normalizeRole(row.role),
    isActive: Boolean(row.isActive),
    tenantId: normalizeTenantId(row.tenantId),
    email: row.email ?? null,
    displayName: row.displayName ?? null,
    sessionVersion: typeof row.sessionVersion === 'number' ? row.sessionVersion : 1,
    passwordChangedAt:
      row.passwordChangedAt == null
        ? null
        : row.passwordChangedAt instanceof Date
          ? row.passwordChangedAt
          : new Date(row.passwordChangedAt),
    createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt : new Date(row.updatedAt),
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth += 1) {
    const err = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (err.code === '23505') return true;
    if (typeof err.code === 'string' && err.code.startsWith('SQLITE_CONSTRAINT')) return true;
    if (typeof err.message === 'string' && /unique constraint|duplicate key/i.test(err.message)) return true;
    current = err.cause;
  }
  return false;
}

/**
 * Unifies `pg` and `sqlite` Drizzle handles behind one query surface so the
 * store never duplicates query logic across backends.
 */
const UUID = /^[0-9a-f]{8}-?([0-9a-f]{4}-?){3}[0-9a-f]{12}$/i;

function resolveQueryTarget(client: DbClient): {
  db: NodePgDatabase<typeof pgSchema>;
  table: typeof pgSchema.localUsers;
} {
  if (client.backend === 'postgres') {
    return { db: client.db, table: pgSchema.localUsers };
  }
  // BetterSQLite3Database and NodePgDatabase share identical Drizzle query-builder
  // methods and column shapes for `local_users`, and SQLite builders are thenable.
  return {
    db: client.db as unknown as NodePgDatabase<typeof pgSchema>,
    table: sqliteSchema.localUsers as unknown as typeof pgSchema.localUsers,
  };
}

/**
 * Creates a Drizzle-backed `LocalUserStore` supporting both PostgreSQL and
 * SQLite {@link DbClient} instances.
 */
export function createDbLocalUserStore(
  client: DbClient,
  options: DbLocalUserStoreOptions = {},
): LocalUserStore {
  const defaultTenantId = normalizeTenantId(options.tenantId);
  const idFactory = options.idFactory ?? (() => randomUUID());
  const { db, table } = resolveQueryTarget(client);
  // PostgreSQL ids are `uuid`: any other string names no row and must not reach the query.
  const idIs = (id: string) =>
    client.backend !== 'postgres' || UUID.test(id) ? eq(table.id, id) : sql`false`;

  const scopeTenant = (tenantId?: string | null): string =>
    tenantId !== undefined && tenantId !== null ? normalizeTenantId(tenantId) : defaultTenantId;

  const foldedUsernameExpr =
    client.backend === 'postgres'
      ? sql`translate(${table.username}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')`
      : sql`lower(${table.username})`;

  const buildNewUserValues = (input: LocalUserCreateInput) => {
    const username = input.username.trim();
    if (!username) {
      throw new Error('Username must not be empty');
    }
    if (!input.passwordHash) {
      throw new Error('Password hash must not be empty');
    }
    const tenant = scopeTenant(input.tenantId);
    const now = new Date();
    return {
      id: idFactory(),
      tenantId: tenant,
      username,
      email: input.email ?? null,
      displayName: input.displayName ?? null,
      passwordHash: input.passwordHash,
      role: normalizeRole(input.role),
      isActive: input.isActive ?? true,
      passwordChangedAt: null,
      sessionVersion: 1,
      createdAt: now,
      updatedAt: now,
    };
  };

  const buildUpdates = (existing: { role: string }, patch: LocalUserUpdateInput) => {
    const now = new Date();
    const updates: Partial<typeof table.$inferInsert> = {
      updatedAt: now,
    };
    if (patch.role !== undefined) updates.role = normalizeRole(patch.role);
    if (patch.email !== undefined) updates.email = patch.email;
    if (patch.displayName !== undefined) updates.displayName = patch.displayName;
    if (patch.isActive !== undefined) updates.isActive = patch.isActive;

    const roleChanged = patch.role !== undefined && normalizeRole(patch.role) !== normalizeRole(existing.role);
    const disabled = patch.isActive === false;
    if (roleChanged || disabled) {
      updates.sessionVersion = sql<number>`${table.sessionVersion} + 1` as unknown as number;
      updates.passwordChangedAt = now;
    }
    return updates;
  };

  const removesAdmin = (patch: LocalUserUpdateInput): boolean =>
    patch.isActive === false || (patch.role !== undefined && normalizeRole(patch.role) !== 'admin');

  const compareAndSetPassword = async (
    id: string,
    passwordHash: string,
    expectedPasswordHash: string,
    tenantId?: string,
  ): Promise<boolean> => {
    if (!id) return false;
    const tenant = scopeTenant(tenantId);
    return withWriteLock(client, async () => {
      const rows = await db
        .update(table)
        .set({ passwordHash, updatedAt: new Date() })
        .where(and(eq(table.tenantId, tenant), idIs(id), eq(table.passwordHash, expectedPasswordHash)))
        .returning({ id: table.id });
      return rows.length > 0;
    });
  };

  const setPassword: NonNullable<LocalUserStore['setPassword']> = async (
    id: string,
    passwordHash: string,
    tenantIdOrOptions?: string | SetPasswordOptions,
    expectedPasswordHash?: string,
  ): Promise<boolean | void> => {
    const tenantId =
      typeof tenantIdOrOptions === 'string' ? tenantIdOrOptions : tenantIdOrOptions?.tenantId;
    const expected =
      expectedPasswordHash ??
      (typeof tenantIdOrOptions === 'object' && tenantIdOrOptions !== null
        ? tenantIdOrOptions.expectedPasswordHash
        : undefined);
    if (expected !== undefined) {
      return await compareAndSetPassword(id, passwordHash, expected, tenantId);
    }
    if (!id) return;
    const tenant = scopeTenant(tenantId);
    await withWriteLock(client, async () => {
      const now = new Date();
      await db
        .update(table)
        .set({
          passwordHash,
          passwordChangedAt: now,
          sessionVersion: sql<number>`${table.sessionVersion} + 1` as unknown as number,
          updatedAt: now,
        })
        .where(and(eq(table.tenantId, tenant), idIs(id)));
    });
  };

  return {
    [SET_PASSWORD_CAS_MARKER]: { set: setPassword, cas: compareAndSetPassword },
    async findByUsername(username, tenantId) {
      const normalized = username.trim();
      if (!normalized) return null;
      const tenant = scopeTenant(tenantId);
      const rows = await db
        .select()
        .from(table)
        .where(and(eq(table.tenantId, tenant), sql`${foldedUsernameExpr} = ${foldAsciiLower(normalized)}`))
        .limit(2);
      if (rows.length > 1) {
        throw new LocalUserConflictError(
          `Multiple local users match "${normalized}" differing only in case: ${rows.map((r) => r.username).join(', ')}`,
        );
      }
      return rows[0] ? toRecord(rows[0]) : null;
    },

    async findCandidatesByUsername(username, tenantId) {
      const normalized = username.trim();
      if (!normalized) return [];
      const tenant = scopeTenant(tenantId);
      const rows = await db
        .select()
        .from(table)
        .where(and(eq(table.tenantId, tenant), sql`${foldedUsernameExpr} = ${foldAsciiLower(normalized)}`));
      return rows.map(toRecord);
    },

    async findById(id, tenantId) {
      if (!id) return null;
      const tenant = scopeTenant(tenantId);
      const rows = await db
        .select()
        .from(table)
        .where(and(eq(table.tenantId, tenant), idIs(id)))
        .limit(1);
      return rows[0] ? toRecord(rows[0]) : null;
    },

    async listUsers(tenantId) {
      const tenant = scopeTenant(tenantId);
      const rows = await db
        .select()
        .from(table)
        .where(eq(table.tenantId, tenant))
        .orderBy(asc(table.username));
      return rows.map(toRecord);
    },

    async countUsers(tenantId) {
      const tenant = scopeTenant(tenantId);
      const rows = await db
        .select({ total: count() })
        .from(table)
        .where(eq(table.tenantId, tenant));
      return Number(rows[0]?.total ?? 0);
    },

    async createUser(input: LocalUserCreateInput) {
      const values = buildNewUserValues(input);
      return withWriteLock(client, async () => {
        const existing = await db
          .select({ id: table.id })
          .from(table)
          .where(and(eq(table.tenantId, values.tenantId), sql`${foldedUsernameExpr} = ${foldAsciiLower(values.username)}`))
          .limit(1);
        if (existing.length > 0) {
          throw new LocalUserConflictError(`Local user "${values.username}" already exists`);
        }
        try {
          const rows = await db.insert(table).values(values).returning();
          return toRecord(rows[0] ?? values);
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            throw new LocalUserConflictError(`Local user "${values.username}" already exists`);
          }
          throw error;
        }
      });
    },

    async createFirstUser(input: { username: string; passwordHash: string; role: 'admin' }) {
      const values = buildNewUserValues(input);
      if (client.backend === 'postgres') {
        const lockKey = `af-core:local-first-user:${defaultTenantId}`;
        return await client.db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);
          const rows = await tx
            .select({ total: count() })
            .from(pgSchema.localUsers)
            .where(eq(pgSchema.localUsers.tenantId, defaultTenantId));
          if (Number(rows[0]?.total ?? 0) > 0) {
            return false;
          }
          await tx.insert(pgSchema.localUsers).values(values);
          return true;
        });
      }
      return withWriteLock(client, () => client.db.transaction(
        (tx) => {
          const rows = tx
            .select({ total: count() })
            .from(sqliteSchema.localUsers)
            .where(eq(sqliteSchema.localUsers.tenantId, defaultTenantId))
            .all();
          if (Number(rows[0]?.total ?? 0) > 0) {
            return false;
          }
          tx.insert(sqliteSchema.localUsers).values(values).run();
          return true;
        },
        { behavior: 'immediate' },
      ));
    },

    async updateUser(id: string, patch: LocalUserUpdateInput, tenantId?: string) {
      if (!id) return null;
      const tenant = scopeTenant(tenantId);
      return withWriteLock(client, async () => {
        const existingRows = await db
          .select()
          .from(table)
          .where(and(eq(table.tenantId, tenant), idIs(id)))
          .limit(1);
        const existing = existingRows[0];
        if (!existing) return null;

        const updates = buildUpdates(existing, patch);

        const rows = await db
          .update(table)
          .set(updates)
          .where(and(eq(table.tenantId, tenant), idIs(id)))
          .returning();
        return rows[0] ? toRecord(rows[0]) : null;
      });
    },

    async updateUserKeepingAdmin(id, patch, tenantId, options) {
      if (!id) return null;
      const tenant = scopeTenant(tenantId);
      const assertAdminRemains = (activeAdmins: { id: string }[], targetId: string): void => {
        if (
          removesAdmin(patch) &&
          !options?.otherActiveAdmin &&
          activeAdmins.length === 1 &&
          activeAdmins[0]!.id === targetId
        ) {
          throw new LocalUserLastAdminError();
        }
      };

      if (client.backend === 'postgres') {
        const lockKey = `af-core:local-last-admin:${tenant}`;
        return await client.db.transaction(async (tx) => {
          // Held to commit, so the count below sees every earlier guarded change.
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);
          const users = pgSchema.localUsers;
          const target = and(eq(users.tenantId, tenant), idIs(id));
          const [existing] = await tx.select().from(users).where(target).limit(1);
          if (!existing) return null;
          const admins = await tx
            .select({ id: users.id })
            .from(users)
            .where(and(eq(users.tenantId, tenant), eq(users.role, 'admin'), eq(users.isActive, true)))
            .limit(2);
          assertAdminRemains(admins, existing.id);
          const rows = await tx.update(users).set(buildUpdates(existing, patch)).where(target).returning();
          return rows[0] ? toRecord(rows[0]) : null;
        });
      }
      return withWriteLock(client, () => client.db.transaction(
        (tx) => {
          const users = sqliteSchema.localUsers;
          const target = and(eq(users.tenantId, tenant), eq(users.id, id));
          const [existing] = tx.select().from(users).where(target).limit(1).all();
          if (!existing) return null;
          const admins = tx
            .select({ id: users.id })
            .from(users)
            .where(and(eq(users.tenantId, tenant), eq(users.role, 'admin'), eq(users.isActive, true)))
            .limit(2)
            .all();
          assertAdminRemains(admins, existing.id);
          const updates = buildUpdates(existing, patch) as Partial<typeof users.$inferInsert>;
          const rows = tx.update(users).set(updates).where(target).returning().all();
          return rows[0] ? toRecord(rows[0]) : null;
        },
        { behavior: 'immediate' },
      ));
    },

    setPassword,

    compareAndSetPassword,

    async setActive(id: string, isActive: boolean, tenantId?: string) {
      if (!id) return;
      const tenant = scopeTenant(tenantId);
      await withWriteLock(client, async () => {
        const now = new Date();
        await db
          .update(table)
          .set(
            isActive
              ? { isActive, updatedAt: now }
              : {
                  isActive,
                  passwordChangedAt: now,
                  sessionVersion: sql<number>`${table.sessionVersion} + 1` as unknown as number,
                  updatedAt: now,
                },
          )
          .where(and(eq(table.tenantId, tenant), idIs(id)));
      });
    },

    async bumpSessionVersion(id: string, tenantId?: string) {
      if (!id) return undefined;
      const tenant = scopeTenant(tenantId);
      return withWriteLock(client, async () => {
        const now = new Date();
        const rows = await db
          .update(table)
          .set({
            sessionVersion: sql<number>`${table.sessionVersion} + 1` as unknown as number,
            updatedAt: now,
          })
          .where(and(eq(table.tenantId, tenant), idIs(id)))
          .returning({ sessionVersion: table.sessionVersion });
        const next = rows[0]?.sessionVersion;
        return typeof next === 'number' ? next : undefined;
      });
    },
  };
}

export interface ResolveLocalUserStoreOptions {
  /** Pre-built DB store; when omitted and `client` is passed, creates one. */
  dbStore?: LocalUserStore | null;
  /** Database client used to construct a DB store when `dbStore` is omitted. */
  client?: DbClient | null;
  /** Default tenant id forwarded to `createDbLocalUserStore`. */
  tenantId?: string;
  /** Custom id generator forwarded to `createDbLocalUserStore`. */
  idFactory?: () => string;
  /** Environment variables for `LOCAL_ADMIN_*` and `LOCAL_LOGIN_ENABLED`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolves the active `LocalUserStore` for a service:
 * - When a DB store (or `DbClient`) is provided, returns a composite store
 *   backed by the DB with read-only `LOCAL_ADMIN_*` break-glass fallback.
 * - Otherwise falls back to `createEnvLocalAdminStore(env)`.
 */
export function resolveLocalUserStore(options: ResolveLocalUserStoreOptions = {}): LocalUserStore | null {
  const env = options.env ?? process.env;
  const dbStore =
    options.dbStore ??
    (options.client
      ? createDbLocalUserStore(options.client, { tenantId: options.tenantId, idFactory: options.idFactory })
      : null);
  if (dbStore) {
    return createCompositeLocalUserStore({ dbStore, env });
  }
  return createEnvLocalAdminStore(env);
}

// Re-export type guard reference so BetterSQLite3Database stays type-checked if imported.
export type { BetterSQLite3Database };
