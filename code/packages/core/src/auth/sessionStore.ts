/**
 * Server-side session stores for `@agent-fabric/core/auth`.
 *
 * Provides SQL (`user_sessions` via Drizzle for PostgreSQL and SQLite) and
 * Redis implementations of {@link SessionStore}. Cookies hold only a random
 * session id; stores persist its SHA-256 hash.
 */

import { createHash, randomBytes } from 'node:crypto';
import { and, eq, lte } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Redis } from 'ioredis';
import type { DbClient } from '../db/client.js';
import { withWriteLock } from '../db/transaction.js';
import * as pgSchema from '../db/schema.pg.js';
import * as sqliteSchema from '../db/schema.sqlite.js';
import { normalizeTenantId } from './actor.js';
import { isPlainObject } from './util.js';

export interface SessionRecord {
  /** SHA-256 hex digest of the opaque session id. */
  idHash: string;
  /** Subject identifier (`sub`, stored in `user_id` in SQL). */
  sub: string;
  /** Normalized tenant identifier. */
  tenantId: string;
  /** Arbitrary session data. */
  data: Record<string, unknown>;
  /** Session creation timestamp. */
  createdAt: Date;
  /** Last activity timestamp (updated by `touch`). */
  lastAccessedAt: Date;
  /** Absolute expiration timestamp. */
  expiresAt: Date;
}

export interface CreateSessionInput {
  idHash: string;
  sub: string;
  tenantId?: string;
  data?: Record<string, unknown>;
  expiresAt: Date;
  now?: Date;
}

export interface SessionStore {
  create(input: CreateSessionInput): Promise<SessionRecord>;
  get(idHash: string, tenantId?: string): Promise<SessionRecord | null>;
  touch(idHash: string, now?: Date, tenantId?: string): Promise<SessionRecord | null>;
  revoke(idHash: string, tenantId?: string): Promise<boolean>;
  revokeSubject(sub: string, tenantId?: string): Promise<number>;
}

export interface SqlSessionStoreOptions {
  /** Default tenant id when callers omit `tenantId`; defaults to `'default'`. */
  tenantId?: string;
  /** Clock override for testing. */
  now?: () => Date;
}

export interface RedisSessionStoreOptions {
  /** Key prefix; defaults to `'af:sess'`. */
  prefix?: string;
  /** Default tenant id when callers omit `tenantId`; defaults to `'default'`. */
  tenantId?: string;
  /** Clock override for testing. */
  now?: () => Date;
}

/** Generates a cryptographically random opaque session id for cookie storage. */
export function generateSessionId(): string {
  return randomBytes(32).toString('base64url');
}

/** Computes the SHA-256 hex digest stored in {@link SessionStore} for a session id. */
export function hashSessionId(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex');
}

interface StoredSqlEnvelope {
  data: Record<string, unknown>;
  lastAccessedAt: number;
}

function encodeSqlData(data: Record<string, unknown>, lastAccessedAt: Date): string {
  const envelope: StoredSqlEnvelope = { data, lastAccessedAt: lastAccessedAt.getTime() };
  return JSON.stringify(envelope);
}

function decodeSqlData(raw: string | null, fallbackDate: Date): StoredSqlEnvelope {
  if (!raw) return { data: {}, lastAccessedAt: fallbackDate.getTime() };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isPlainObject(parsed)) {
      const data = isPlainObject(parsed.data) ? parsed.data : {};
      const lastAccessedAt =
        typeof parsed.lastAccessedAt === 'number' && Number.isFinite(parsed.lastAccessedAt)
          ? parsed.lastAccessedAt
          : fallbackDate.getTime();
      return { data, lastAccessedAt };
    }
  } catch {
    // Ignore malformed JSON and fall back to empty session data.
  }
  return { data: {}, lastAccessedAt: fallbackDate.getTime() };
}

function toDate(value: Date | number): Date {
  return value instanceof Date ? value : new Date(value);
}

function resolveQueryTarget(client: DbClient): {
  db: NodePgDatabase<typeof pgSchema>;
  table: typeof pgSchema.userSessions;
} {
  if (client.backend === 'postgres') {
    return { db: client.db, table: pgSchema.userSessions };
  }
  return {
    db: client.db as unknown as NodePgDatabase<typeof pgSchema>,
    table: sqliteSchema.userSessions as unknown as typeof pgSchema.userSessions,
  };
}

/**
 * Creates a Drizzle-backed {@link SessionStore} on `user_sessions` supporting
 * both PostgreSQL and SQLite {@link DbClient} instances.
 */
export function createSqlSessionStore(
  client: DbClient,
  options: SqlSessionStoreOptions = {},
): SessionStore {
  const defaultTenantId = normalizeTenantId(options.tenantId);
  const clock = options.now ?? (() => new Date());
  const { db, table } = resolveQueryTarget(client);

  const idWhere = (idHash: string, tenantId?: string) =>
    tenantId !== undefined
      ? and(eq(table.id, idHash), eq(table.tenantId, normalizeTenantId(tenantId)))
      : eq(table.id, idHash);

  const rowToRecord = (row: typeof pgSchema.userSessions.$inferSelect): SessionRecord => {
    const createdAt = toDate(row.createdAt);
    const expiresAt = toDate(row.expiresAt);
    const { data, lastAccessedAt } = decodeSqlData(row.data, createdAt);
    return {
      idHash: row.id,
      sub: row.userId,
      tenantId: normalizeTenantId(row.tenantId),
      data,
      createdAt,
      lastAccessedAt: new Date(lastAccessedAt),
      expiresAt,
    };
  };

  let lastCleanupAt = 0;

  return {
    async create(input) {
      const now = input.now ?? clock();
      const tenantId = normalizeTenantId(input.tenantId ?? defaultTenantId);
      const data = input.data ?? {};
      await withWriteLock(client, async () => {
        await db.insert(table).values({
          id: input.idHash,
          userId: input.sub,
          data: encodeSqlData(data, now),
          expiresAt: input.expiresAt,
          tenantId,
          createdAt: now,
        });
        if (now.getTime() - lastCleanupAt >= 60_000) {
          lastCleanupAt = now.getTime();
          try {
            await db.delete(table).where(lte(table.expiresAt, now));
          } catch {
            // Best-effort expired-row cleanup must not break sign-in.
          }
        }
      });
      return {
        idHash: input.idHash,
        sub: input.sub,
        tenantId,
        data,
        createdAt: now,
        lastAccessedAt: now,
        expiresAt: input.expiresAt,
      };
    },

    async get(idHash, tenantId) {
      const [row] = await db.select().from(table).where(idWhere(idHash, tenantId)).limit(1);
      if (!row) return null;
      const record = rowToRecord(row);
      if (record.expiresAt.getTime() <= clock().getTime()) {
        await withWriteLock(client, () => db.delete(table).where(eq(table.id, idHash)));
        return null;
      }
      return record;
    },

    async touch(idHash, now, tenantId) {
      const at = now ?? clock();
      const [row] = await db.select().from(table).where(idWhere(idHash, tenantId)).limit(1);
      if (!row) return null;
      const record = rowToRecord(row);
      if (record.expiresAt.getTime() <= at.getTime()) {
        await withWriteLock(client, () => db.delete(table).where(eq(table.id, idHash)));
        return null;
      }
      await withWriteLock(client, () =>
        db
          .update(table)
          .set({ data: encodeSqlData(record.data, at) })
          .where(idWhere(idHash, tenantId)),
      );
      return {
        ...record,
        lastAccessedAt: at,
      };
    },

    async revoke(idHash, tenantId) {
      const deleted = await withWriteLock(client, () =>
        db
          .delete(table)
          .where(idWhere(idHash, tenantId))
          .returning({ id: table.id }),
      );
      return deleted.length > 0;
    },

    async revokeSubject(sub, tenantId) {
      const resolvedTenant = normalizeTenantId(tenantId ?? defaultTenantId);
      const deleted = await withWriteLock(client, () =>
        db
          .delete(table)
          .where(and(eq(table.userId, sub), eq(table.tenantId, resolvedTenant)))
          .returning({ id: table.id }),
      );
      return deleted.length;
    },
  };
}

interface RedisStoredSession {
  idHash: string;
  sub: string;
  tenantId: string;
  data: Record<string, unknown>;
  createdAt: number;
  lastAccessedAt: number;
  expiresAt: number;
}

function parseRedisSession(raw: string | null): RedisStoredSession | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return null;
    if (typeof parsed.idHash !== 'string' || typeof parsed.sub !== 'string') return null;
    if (typeof parsed.expiresAt !== 'number' || typeof parsed.createdAt !== 'number') return null;
    return {
      idHash: parsed.idHash,
      sub: parsed.sub,
      tenantId: normalizeTenantId(typeof parsed.tenantId === 'string' ? parsed.tenantId : undefined),
      data: isPlainObject(parsed.data) ? parsed.data : {},
      createdAt: parsed.createdAt,
      lastAccessedAt:
        typeof parsed.lastAccessedAt === 'number' ? parsed.lastAccessedAt : parsed.createdAt,
      expiresAt: parsed.expiresAt,
    };
  } catch {
    return null;
  }
}

function toRecordFromRedis(s: RedisStoredSession): SessionRecord {
  return {
    idHash: s.idHash,
    sub: s.sub,
    tenantId: s.tenantId,
    data: s.data,
    createdAt: new Date(s.createdAt),
    lastAccessedAt: new Date(s.lastAccessedAt),
    expiresAt: new Date(s.expiresAt),
  };
}

/** Creates a Redis-backed {@link SessionStore} using `ioredis`. */
export function createRedisSessionStore(
  redis: Redis,
  options: RedisSessionStoreOptions = {},
): SessionStore {
  const prefix = (options.prefix ?? 'af:sess').replace(/:+$/, '');
  const defaultTenantId = normalizeTenantId(options.tenantId);
  const clock = options.now ?? (() => new Date());

  const sessKey = (idHash: string) => `${prefix}:s:${idHash}`;
  const subKey = (tenantId: string, sub: string) => `${prefix}:sub:${tenantId}:${sub}`;

  return {
    async create(input) {
      const now = input.now ?? clock();
      const tenantId = normalizeTenantId(input.tenantId ?? defaultTenantId);
      const data = input.data ?? {};
      const ttlMs = Math.max(1, input.expiresAt.getTime() - now.getTime());
      const payload: RedisStoredSession = {
        idHash: input.idHash,
        sub: input.sub,
        tenantId,
        data,
        createdAt: now.getTime(),
        lastAccessedAt: now.getTime(),
        expiresAt: input.expiresAt.getTime(),
      };
      const sKey = sessKey(input.idHash);
      const uKey = subKey(tenantId, input.sub);
      const currentPttl = await redis.pttl(uKey);
      const setTtlMs = currentPttl > ttlMs ? currentPttl : ttlMs;
      await redis.multi().set(sKey, JSON.stringify(payload), 'PX', ttlMs).sadd(uKey, input.idHash).pexpire(uKey, setTtlMs).exec();
      return toRecordFromRedis(payload);
    },

    async get(idHash, tenantId) {
      const parsed = parseRedisSession(await redis.get(sessKey(idHash)));
      if (!parsed) return null;
      if (tenantId !== undefined && parsed.tenantId !== normalizeTenantId(tenantId)) return null;
      if (parsed.expiresAt <= clock().getTime()) {
        await redis.multi().del(sessKey(idHash)).srem(subKey(parsed.tenantId, parsed.sub), idHash).exec();
        return null;
      }
      return toRecordFromRedis(parsed);
    },

    async touch(idHash, now, tenantId) {
      const at = now ?? clock();
      const parsed = parseRedisSession(await redis.get(sessKey(idHash)));
      if (!parsed) return null;
      if (tenantId !== undefined && parsed.tenantId !== normalizeTenantId(tenantId)) return null;
      const ttlMs = parsed.expiresAt - at.getTime();
      if (ttlMs <= 0) {
        await redis.multi().del(sessKey(idHash)).srem(subKey(parsed.tenantId, parsed.sub), idHash).exec();
        return null;
      }
      const updated: RedisStoredSession = { ...parsed, lastAccessedAt: at.getTime() };
      const written = await redis.set(sessKey(idHash), JSON.stringify(updated), 'PX', ttlMs, 'XX');
      if (written !== 'OK') return null;
      return toRecordFromRedis(updated);
    },

    async revoke(idHash, tenantId) {
      const parsed = parseRedisSession(await redis.get(sessKey(idHash)));
      if (!parsed) return false;
      if (tenantId !== undefined && parsed.tenantId !== normalizeTenantId(tenantId)) return false;
      const deleted = await redis.del(sessKey(idHash));
      await redis.srem(subKey(parsed.tenantId, parsed.sub), idHash);
      return deleted > 0;
    },

    async revokeSubject(sub, tenantId) {
      const resolvedTenant = normalizeTenantId(tenantId ?? defaultTenantId);
      const uKey = subKey(resolvedTenant, sub);
      const idHashes = await redis.smembers(uKey);
      if (idHashes.length === 0) return 0;
      const keys = idHashes.map(sessKey);
      const deleted = await redis.del(...keys);
      await redis.del(uKey);
      return deleted;
    },
  };
}
