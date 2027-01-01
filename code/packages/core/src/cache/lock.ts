import type { Redis } from 'ioredis';
import type { Pool } from 'pg';

import { connectWithErrorGuard, type AcquiredPoolClient } from '../db/poolClient.js';
import type { OnStoreError } from './rateLimit.js';
import { redactDbError } from '../db/errors.js';

export interface LockHandle {
  /** Monotonically increasing fencing token for this key. */
  readonly token: number;
  /** Extends the lock TTL. Returns false (and does nothing) if the lock was lost or released. */
  renew(ttlMs: number): Promise<boolean>;
  /** Releases the lock. Returns false (and does nothing) if the lock was lost or released. */
  release(): Promise<boolean>;
}

export interface Lock {
  acquire(key: string, ttlMs: number): Promise<LockHandle | null>;
}

export interface CreateLockOptions {
  /** Redis client; when provided (and pg is not), uses Redis locks. */
  client?: Redis | null;
  /** Postgres Pool or DbClient-like `{ pool }`; when provided, uses Postgres advisory locks. */
  pg?: Pool | { pool: Pool } | null;
  /** Prefix for Redis keys (default: 'af:lock:'). */
  keyPrefix?: string;
  /** Behavior when store errors: 'open' returns a fallback handle, 'closed' returns null. */
  onStoreError?: Exclude<OnStoreError, 'local'>;
  /** Optional clock function (default: Date.now). */
  now?: () => number;
  /** Optional logger (default: console.warn). */
  log?: (message: string) => void;
  /** When true and neither pg nor client is provided, grant a no-op LockHandle instead of in-memory mutual exclusion (default: false). */
  allowWhenNoClient?: boolean;
}

const DEFAULT_LOCK_PREFIX = 'af:lock:';
const SEQ_TTL_SECONDS = 7 * 24 * 60 * 60;

const REDIS_ACQUIRE_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  return nil
end
local token = redis.call('INCR', KEYS[2])
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[2]))
redis.call('SET', KEYS[1], tostring(token), 'PX', ARGV[1])
return token
`;

const REDIS_RENEW_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
return 0
`;

const REDIS_RELEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

function assertValidTtl(ttlMs: number): void {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError(`Lock ttlMs must be a positive finite number, got ${String(ttlMs)}`);
  }
}

interface MemoryLockEntry {
  token: number;
  expiresAt: number;
}

class MemoryLock implements Lock {
  private readonly entries = new Map<string, MemoryLockEntry>();
  private readonly clock: () => number;
  private lastToken = 0;

  constructor(clock: () => number = Date.now) {
    this.clock = clock;
  }

  async acquire(key: string, ttlMs: number): Promise<LockHandle | null> {
    assertValidTtl(ttlMs);
    const now = this.clock();
    this.pruneExpired(now);
    const existing = this.entries.get(key);
    if (existing && existing.expiresAt > now) {
      return null;
    }

    const token = ++this.lastToken;
    this.entries.set(key, { token, expiresAt: now + ttlMs });
    let released = false;

    return {
      token,
      renew: async (nextTtlMs: number): Promise<boolean> => {
        assertValidTtl(nextTtlMs);
        if (released) return false;
        const current = this.entries.get(key);
        const currentNow = this.clock();
        if (!current || current.token !== token || current.expiresAt <= currentNow) {
          released = true;
          if (current && current.token === token) {
            this.entries.delete(key);
          }
          return false;
        }
        current.expiresAt = currentNow + nextTtlMs;
        return true;
      },
      release: async (): Promise<boolean> => {
        if (released) return false;
        released = true;
        const current = this.entries.get(key);
        if (!current || current.token !== token) {
          return false;
        }
        const active = current.expiresAt > this.clock();
        this.entries.delete(key);
        return active;
      },
    };
  }

  private pruneExpired(now: number): void {
    for (const [entryKey, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(entryKey);
      }
    }
  }
}

class RedisLock implements Lock {
  private readonly client: Redis;
  private readonly prefix: string;
  private readonly onStoreError: Exclude<OnStoreError, 'local'>;
  private readonly fallback: MemoryLock;
  private readonly log: (message: string) => void;

  constructor(options: CreateLockOptions & { client: Redis }) {
    this.client = options.client;
    this.prefix = options.keyPrefix ?? DEFAULT_LOCK_PREFIX;
    this.onStoreError = options.onStoreError ?? 'closed';
    this.fallback = new MemoryLock(options.now);
    this.log = options.log ?? console.warn;
  }

  private lockKey(key: string): string {
    return key.startsWith(this.prefix) ? key : `${this.prefix}${key}`;
  }

  async acquire(key: string, ttlMs: number): Promise<LockHandle | null> {
    assertValidTtl(ttlMs);
    const lockKey = this.lockKey(key);
    const seqKey = `${lockKey}:seq`;
    const ttlInt = Math.max(1, Math.ceil(ttlMs));

    try {
      const rawToken = await this.client.eval(
        REDIS_ACQUIRE_LUA,
        2,
        lockKey,
        seqKey,
        String(ttlInt),
        String(SEQ_TTL_SECONDS),
      );
      if (rawToken === null || rawToken === undefined) {
        return null;
      }

      const token = Number(rawToken);
      let released = false;

      return {
        token,
        renew: async (nextTtlMs: number): Promise<boolean> => {
          assertValidTtl(nextTtlMs);
          if (released) return false;
          try {
            const res = await this.client.eval(
              REDIS_RENEW_LUA,
              1,
              lockKey,
              String(token),
              String(Math.max(1, Math.ceil(nextTtlMs))),
            );
            if (Number(res) !== 1) {
              released = true;
              return false;
            }
            return true;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.log(`redis lock renew failed key=${lockKey}: ${message}`);
            return false;
          }
        },
        release: async (): Promise<boolean> => {
          if (released) return false;
          released = true;
          try {
            const res = await this.client.eval(
              REDIS_RELEASE_LUA,
              1,
              lockKey,
              String(token),
            );
            return Number(res) === 1;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.log(`redis lock release failed key=${lockKey}: ${message}`);
            return false;
          }
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`redis lock acquire failed key=${lockKey}: ${message}`);
      if (this.onStoreError === 'open') {
        return this.fallback.acquire(key, ttlMs);
      }
      return null;
    }
  }
}

function resolvePgPool(pgOption: Pool | { pool: Pool }): Pool {
  return 'pool' in pgOption ? pgOption.pool : pgOption;
}

class PostgresAdvisoryLock implements Lock {
  private readonly pool: Pool;
  private readonly onStoreError: Exclude<OnStoreError, 'local'>;
  private readonly fallback: MemoryLock;
  private readonly log: (message: string) => void;

  constructor(options: CreateLockOptions & { pg: Pool | { pool: Pool } }) {
    this.pool = resolvePgPool(options.pg);
    this.onStoreError = options.onStoreError ?? 'closed';
    this.fallback = new MemoryLock(options.now);
    this.log = options.log ?? console.warn;
  }

  async acquire(key: string, ttlMs: number): Promise<LockHandle | null> {
    assertValidTtl(ttlMs);
    let acquired: AcquiredPoolClient | undefined;
    let onLost: ((error: Error) => void) | undefined;

    try {
      acquired = await connectWithErrorGuard(this.pool, (error) => {
        onLost?.(error);
      });
      const client = acquired.client;
      const res = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock(hashtext($1)) AS acquired',
        [key],
      );
      if (!res.rows[0]?.acquired) {
        acquired.release();
        return null;
      }

      const tokenRes = await client.query<{ token: string }>(
        'SELECT pg_current_xact_id()::text AS token',
      );
      const token = Number(tokenRes.rows[0]?.token);
      if (!Number.isSafeInteger(token) || token <= 0) {
        throw new Error(`Invalid Postgres fencing token: ${String(tokenRes.rows[0]?.token)}`);
      }

      const held = acquired;
      let active = true;
      let timer: ReturnType<typeof setTimeout> | undefined;

      onLost = (error: Error) => {
        if (active) {
          active = false;
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
          this.log(`postgres advisory lock connection lost key=${key}: ${redactDbError(error)}`);
        }
        held.release(true);
      };

      if (held.error) {
        onLost(held.error);
        throw held.error;
      }

      const unlockAndRelease = async () => {
        if (!active) return false;
        active = false;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        try {
          await held.client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
          held.release(false);
          return true;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.log(`postgres advisory lock unlock failed key=${key}: ${message}`);
          held.release(true);
          return false;
        }
      };

      const scheduleExpiry = (ms: number) => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          void unlockAndRelease();
        }, Math.max(1, Math.ceil(ms)));
        timer.unref?.();
      };

      scheduleExpiry(ttlMs);

      return {
        token,
        renew: async (nextTtlMs: number): Promise<boolean> => {
          assertValidTtl(nextTtlMs);
          if (!active) return false;
          scheduleExpiry(nextTtlMs);
          return true;
        },
        release: async (): Promise<boolean> => unlockAndRelease(),
      };
    } catch (error) {
      try {
        acquired?.release(true);
      } catch {
        // ignore
      }
      const message = error instanceof Error ? error.message : String(error);
      this.log(`postgres advisory lock acquire failed key=${key}: ${message}`);
      if (this.onStoreError === 'open') {
        return this.fallback.acquire(key, ttlMs);
      }
      return null;
    }
  }
}

class NoopLock implements Lock {
  private lastToken = 0;

  async acquire(_key: string, ttlMs: number): Promise<LockHandle> {
    assertValidTtl(ttlMs);
    const token = ++this.lastToken;
    let released = false;
    return {
      token,
      renew: async (nextTtlMs: number): Promise<boolean> => {
        assertValidTtl(nextTtlMs);
        return !released;
      },
      release: async (): Promise<boolean> => {
        if (released) return false;
        released = true;
        return true;
      },
    };
  }
}

/**
 * Creates a {@link Lock} backed by Postgres advisory locks when `options.pg` is
 * provided, Redis when `options.client` is provided, or in-memory storage by
 * default (or a no-op lock when `allowWhenNoClient` is `true`).
 */
export function createLock(options: CreateLockOptions = {}): Lock {
  if (options.pg) {
    return new PostgresAdvisoryLock({ ...options, pg: options.pg });
  }
  if (options.client) {
    return new RedisLock({ ...options, client: options.client });
  }
  if (options.allowWhenNoClient) {
    return new NoopLock();
  }
  return new MemoryLock(options.now);
}
