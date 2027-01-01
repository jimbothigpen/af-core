/**
 * Drizzle-backed `ApiKeyStore` for `@agent-fabric/core/auth`.
 *
 * Supports both PostgreSQL (`pgSchema.apiKeysExtended`) and SQLite
 * (`sqliteSchema.apiKeysExtended`) via a single shared implementation on the
 * extended `api_keys` table from `core-206`.
 */

import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { DbClient } from '../db/client.js';
import { withWriteLock } from '../db/transaction.js';
import * as pgSchema from '../db/schema.pg.js';
import * as sqliteSchema from '../db/schema.sqlite.js';
import { normalizeTenantId } from './actor.js';
import {
  DEFAULT_KEY_PREFIX_LENGTH,
  generateApiKey,
  hashApiKey,
  type ApiKeyHasher,
  type ApiKeyRecord,
  type ApiKeyStore,
} from './apiKeys.js';
import { scheduleApiKeyPurge } from './apiKeyPurge.js';

export interface DbApiKeyStoreOptions {
  /** Tenant scope for all operations; defaults to `'default'`. */
  tenantId?: string;
  /** Generator for new key ids; defaults to `crypto.randomUUID()`. */
  idFactory?: () => string;
  /** Required service prefix used by `generateApiKey` when creating keys (never `'af'`). */
  service: string;
  /** Custom hasher for plaintext keys; defaults to `hashApiKey` (SHA-256). */
  hasher?: ApiKeyHasher;
  /** Hash kind stored in `hash_kind`; defaults to `'sha256'` when using the default hasher. */
  hashKind?: string;
  /** Prefix length passed to `generateApiKey`; defaults to `DEFAULT_KEY_PREFIX_LENGTH`. */
  prefixLength?: number;
}

export interface CreateDbApiKeyInput {
  name: string;
  userId?: string | null;
  scopes?: string[];
  rateLimitRpm?: number | null;
  expiresAt?: Date | string | null;
  createdBy?: string | null;
  /** Optional service prefix override for `generateApiKey(service)`. */
  service?: string;
  /** Optional random byte length override for `generateApiKey`. */
  bytes?: number;
  /** Optional prefix length override for `generateApiKey`. */
  prefixLength?: number;
  /** Optional hash kind override stored in `hash_kind`. */
  hashKind?: string | null;
}

export interface ListDbApiKeysOptions {
  userId?: string;
  /** Whether to include revoked keys; defaults to `true`. */
  includeRevoked?: boolean;
}

/** Public API key metadata (never includes plaintext key or `keyHash`). */
export interface PublicApiKeyRecord {
  id: string;
  name: string;
  keyPrefix: string;
  userId: string | null;
  scopes: string[];
  rateLimitRpm: number | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdBy: string | null;
  hashKind: string | null;
  tenantId: string;
  createdAt: Date;
}

/** Result of creating an API key; `key` is returned once and never stored. */
export interface CreatedApiKey {
  key: string;
  record: PublicApiKeyRecord;
}

/** Stored API key record returned by `findByHash` for verification. */
export interface DbApiKeyRecord extends ApiKeyRecord {
  id: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  userId: string | null;
  scopes: string[];
  grants: string[];
  rateLimitRpm: number | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdBy: string | null;
  hashKind: string | null;
  tenantId: string;
  createdAt: Date;
}

export interface DbApiKeyStore extends ApiKeyStore {
  readonly tenantId: string;
  create(input: CreateDbApiKeyInput): Promise<CreatedApiKey>;
  list(options?: ListDbApiKeysOptions): Promise<PublicApiKeyRecord[]>;
  revoke(id: string, at?: Date): Promise<PublicApiKeyRecord | null>;
  findByHash(hash: string): Promise<DbApiKeyRecord | null>;
  touchLastUsed(id: string, at?: Date): Promise<void>;
}

interface ApiKeyRow {
  id: string;
  userId: string | null;
  name: string;
  keyHash: string;
  keyPrefix: string;
  rateLimitRpm: number | null;
  scopes: string[];
  expiresAt: Date | null;
  createdBy: string | null;
  hashKind: string | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  tenantId: string;
  createdAt: Date;
}

function toDate(value: Date | string | number): Date {
  return value instanceof Date ? value : new Date(value);
}

function toDateOrNull(value: Date | string | number | null | undefined): Date | null {
  return value == null ? null : toDate(value);
}

function parseOptionalTimestamp(value: Date | string | null | undefined): Date | null {
  if (value === undefined || value === null) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('Invalid expiresAt timestamp');
  }
  return parsed;
}

function parseScopes(stored: unknown): string[] {
  return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === 'string') : [];
}

/** A row with this prefix holds local state of a central key, not a key of this service. */
const CENTRAL_KEY_PREFIX = 'af_live_';

const UUID = /^[0-9a-f]{8}-?([0-9a-f]{4}-?){3}[0-9a-f]{12}$/i;

function toPublicRecord(row: ApiKeyRow): PublicApiKeyRecord {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    userId: row.userId ?? null,
    scopes: parseScopes(row.scopes),
    rateLimitRpm: row.rateLimitRpm ?? null,
    expiresAt: toDateOrNull(row.expiresAt),
    lastUsedAt: toDateOrNull(row.lastUsedAt),
    revokedAt: toDateOrNull(row.revokedAt),
    createdBy: row.createdBy ?? null,
    hashKind: row.hashKind ?? null,
    tenantId: normalizeTenantId(row.tenantId),
    createdAt: toDate(row.createdAt),
  };
}

function toDbApiKeyRecord(row: ApiKeyRow): DbApiKeyRecord {
  const pub = toPublicRecord(row);
  return {
    ...pub,
    keyHash: row.keyHash,
    grants: pub.scopes,
  };
}

/**
 * Unifies `pg` and `sqlite` Drizzle handles behind one query surface so the
 * store never duplicates query logic across backends.
 */
function resolveQueryTarget(client: DbClient): {
  db: NodePgDatabase<typeof pgSchema>;
  table: typeof pgSchema.apiKeysExtended;
  usersTable: typeof pgSchema.usersExtended;
  localUsersTable: typeof pgSchema.localUsers;
} {
  if (client.backend === 'postgres') {
    return {
      db: client.db,
      table: pgSchema.apiKeysExtended,
      usersTable: pgSchema.usersExtended,
      localUsersTable: pgSchema.localUsers,
    };
  }
  // BetterSQLite3Database and NodePgDatabase share identical Drizzle query-builder
  // methods and column shapes for `api_keys`, `users`, and `local_users`, and SQLite builders are thenable.
  return {
    db: client.db as unknown as NodePgDatabase<typeof pgSchema>,
    table: sqliteSchema.apiKeysExtended as unknown as typeof pgSchema.apiKeysExtended,
    usersTable: sqliteSchema.usersExtended as unknown as typeof pgSchema.usersExtended,
    localUsersTable: sqliteSchema.localUsers as unknown as typeof pgSchema.localUsers,
  };
}

const clientsWithLocalUsers = new WeakSet<DbClient>();

async function hasLocalUsers(client: DbClient): Promise<boolean> {
  if (clientsWithLocalUsers.has(client)) return true;
  const exists = client.backend === 'postgres'
    ? (await client.pool.query<{ exists: boolean }>("SELECT to_regclass('local_users') IS NOT NULL AS exists")).rows[0]?.exists === true
    : Boolean(client.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'local_users'").get());
  if (exists) clientsWithLocalUsers.add(client);
  return exists;
}

function assertValidKeyService(service: string | undefined): string {
  const trimmed = typeof service === 'string' ? service.trim() : '';
  if (!trimmed) {
    throw new Error('createDbApiKeyStore requires a non-empty service prefix');
  }
  if (trimmed.toLowerCase() === 'af') {
    throw new Error("createDbApiKeyStore service prefix 'af' is reserved for central keys");
  }
  return trimmed;
}

/**
 * Creates a Drizzle-backed `DbApiKeyStore` on the extended `api_keys` table
 * supporting both PostgreSQL and SQLite {@link DbClient} instances.
 */
export function createDbApiKeyStore(
  client: DbClient,
  options: DbApiKeyStoreOptions,
): DbApiKeyStore {
  const hasExplicitTenant = typeof options.tenantId === 'string' && options.tenantId.trim() !== '';
  const tenant = normalizeTenantId(options.tenantId);
  const idFactory = options.idFactory ?? (() => randomUUID());
  const defaultService = assertValidKeyService(options.service);
  const hasher = options.hasher ?? hashApiKey;
  const defaultHashKind = options.hashKind ?? (options.hasher ? null : 'sha256');
  const defaultPrefixLength = options.prefixLength ?? DEFAULT_KEY_PREFIX_LENGTH;
  const { db, table, usersTable, localUsersTable } = resolveQueryTarget(client);
  scheduleApiKeyPurge(client);
  // PostgreSQL ids are `uuid`: any other string names no row and must not reach the query.
  const isId = (value: string): boolean => client.backend !== 'postgres' || UUID.test(value);
  // `created_by` is free text; `local_users.id` is `uuid` on PostgreSQL.
  const localUserId = client.backend === 'postgres' ? sql`${localUsersTable.id}::text` : sql`${localUsersTable.id}`;

  return {
    async create(input: CreateDbApiKeyInput): Promise<CreatedApiKey> {
      const name = input.name.trim();
      if (!name) {
        throw new Error('API key name must not be empty');
      }
      const keyService =
        input.service !== undefined ? assertValidKeyService(input.service) : defaultService;
      const expiresAt = parseOptionalTimestamp(input.expiresAt);
      const scopes = Array.isArray(input.scopes)
        ? input.scopes.filter((s): s is string => typeof s === 'string')
        : [];
      const generated = generateApiKey(keyService, {
        bytes: input.bytes,
        prefixLength: input.prefixLength ?? defaultPrefixLength,
      });
      const keyHash = options.hasher ? hasher(generated.key) : generated.hash;
      const hashKind = input.hashKind !== undefined ? input.hashKind : defaultHashKind;
      const now = new Date();
      const values = {
        id: idFactory(),
        userId: input.userId ?? null,
        name,
        keyHash,
        keyPrefix: generated.prefix,
        rateLimitRpm: input.rateLimitRpm ?? null,
        scopes,
        expiresAt,
        createdBy: input.createdBy ?? null,
        hashKind,
        lastUsedAt: null,
        revokedAt: null,
        tenantId: tenant,
        createdAt: now,
        updatedAt: now,
      };
      const rows = await withWriteLock(client, () => db.insert(table).values(values).returning());
      const inserted = (rows[0] ?? values) as ApiKeyRow;
      return {
        key: generated.key,
        record: toPublicRecord(inserted),
      };
    },

    async list(listOptions: ListDbApiKeysOptions = {}): Promise<PublicApiKeyRecord[]> {
      const conditions: SQL[] = [eq(table.tenantId, tenant)];
      if (listOptions.userId !== undefined) {
        if (!isId(listOptions.userId)) return [];
        conditions.push(eq(table.userId, listOptions.userId));
      }
      if (listOptions.includeRevoked === false) {
        conditions.push(isNull(table.revokedAt));
      }
      const rows = await db
        .select()
        .from(table)
        .where(and(...conditions))
        .orderBy(desc(table.createdAt), asc(table.id));
      return (rows as ApiKeyRow[]).map(toPublicRecord);
    },

    async revoke(id: string, at: Date = new Date()): Promise<PublicApiKeyRecord | null> {
      if (!id || !isId(id)) return null;
      const rows = await withWriteLock(client, () => db
        .update(table)
        .set({ revokedAt: at, updatedAt: at })
        .where(and(eq(table.tenantId, tenant), eq(table.id, id), isNull(table.revokedAt)))
        .returning());
      return rows[0] ? toPublicRecord(rows[0] as ApiKeyRow) : null;
    },

    async delete(id: string): Promise<boolean> {
      if (!id || !isId(id)) return false;
      const rows = await withWriteLock(client, () => db
        .delete(table)
        .where(and(
          eq(table.tenantId, tenant),
          eq(table.id, id),
          isNotNull(table.revokedAt),
          sql`substr(${table.keyPrefix}, 1, 8) <> ${CENTRAL_KEY_PREFIX}`,
        ))
        .returning({ id: table.id }));
      return rows.length > 0;
    },

    async findByHash(hash: string): Promise<DbApiKeyRecord | null> {
      if (!hash) return null;
      const whereClause = hasExplicitTenant
        ? and(eq(table.tenantId, tenant), eq(table.keyHash, hash))
        : eq(table.keyHash, hash);
      const localUsersExist = await hasLocalUsers(client);
      const query = db
        .select({
          key: table,
          matchedUserId: usersTable.id,
          userActive: usersTable.isActive,
          matchedLocalUserId: localUsersExist ? localUsersTable.id : sql<string | null>`NULL`,
          localUserActive: localUsersExist ? localUsersTable.isActive : sql<boolean | null>`NULL`,
        })
        .from(table)
        .leftJoin(usersTable, eq(table.userId, usersTable.id))
        .$dynamic();
      if (localUsersExist) {
        query.leftJoin(
          localUsersTable,
          and(
            isNull(table.userId),
            eq(table.createdBy, localUserId),
            eq(table.tenantId, localUsersTable.tenantId),
          ),
        );
      }
      const rows = await query.where(whereClause).limit(1);
      const hit = rows[0];
      if (!hit) return null;
      if (hit.key.userId !== null && hit.matchedUserId === null) {
        return null;
      }
      const record = toDbApiKeyRecord(hit.key as ApiKeyRow);
      if (hit.matchedUserId !== null) {
        record.ownerActive = Boolean(hit.userActive);
      } else if (hit.key.userId === null && hit.matchedLocalUserId !== null) {
        record.ownerActive = Boolean(hit.localUserActive);
      }
      return record;
    },

    async touchLastUsed(id: string, at: Date = new Date()): Promise<void> {
      if (!id || !isId(id)) return;
      const whereClause = hasExplicitTenant
        ? and(eq(table.tenantId, tenant), eq(table.id, id))
        : eq(table.id, id);
      await withWriteLock(client, () => db
        .update(table)
        .set({ lastUsedAt: at, updatedAt: at })
        .where(whereClause));
    },

    tenantId: tenant,
  };
}
