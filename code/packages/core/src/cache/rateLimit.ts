import type { Redis } from 'ioredis';

/**
 * What to do when the store fails: `'open'` allows, `'closed'` denies, `'local'` lets each
 * process count by itself until the store answers again.
 */
export type OnStoreError = 'open' | 'closed' | 'local';

export interface AsyncRateLimitOptions {
  /** Maximum number of allowed requests per window. Values <= 0 disable limiting. */
  limit: number;
  /** Window duration in milliseconds. Values <= 0 disable limiting. */
  windowMs: number;
  /** Optional epoch milliseconds override (used in memory mode or error fallback). */
  now?: number;
  onStoreError?: OnStoreError;
}

export interface CheckRateLimitOptions extends AsyncRateLimitOptions {
  hasStore?: boolean;
}

export interface AsyncRateLimitInfo {
  limit: number;
  remaining: number;
  /** Epoch milliseconds when the current window resets. */
  resetAt: number;
  /** Seconds until the window resets (always >= 1 when a limit exists). */
  retryAfter: number;
}

export interface AsyncRateLimitDecision {
  allowed: boolean;
  info?: AsyncRateLimitInfo;
  /** Optional indicator that the decision was made in degraded/failover mode. */
  degraded?: boolean;
}

export interface MappedRateLimitDecision {
  allowed: boolean;
  remaining: number;
  resetAtMs: number;
  degraded: boolean;
}

export interface MapRateLimitDecisionOptions {
  limit: number;
  windowMs: number;
  now?: number;
  /** Whether a distributed store (e.g. Redis) is configured. */
  hasStore?: boolean;
}

export interface AsyncRateLimiter {
  check(key: string, options: AsyncRateLimitOptions): Promise<AsyncRateLimitDecision>;
  peek?(key: string, options: AsyncRateLimitOptions): Promise<AsyncRateLimitDecision>;
}

export interface CreateRateLimiterOptions {
  /** Redis client; when null or omitted, uses in-memory storage. */
  client?: Redis | null;
  /** Prefix for Redis keys (default: 'af:rl:'). */
  keyPrefix?: string;
  /**
   * Behavior when Redis store errors: 'open' allows requests, 'closed' denies requests,
   * 'local' counts per process until Redis answers again.
   */
  onStoreError?: OnStoreError;
  /** Max keys tracked in memory mode (default: 10_000). */
  maxKeys?: number;
  onCapacity?: 'evict' | 'deny';
  /** Optional clock function (default: Date.now). */
  now?: () => number;
  /** Optional logger (default: console.warn). */
  log?: (message: string) => void;
}

const DEFAULT_MAX_KEYS = 10_000;
const DEFAULT_KEY_PREFIX = 'af:rl:';
const LOCAL_WARN_INTERVAL_MS = 60_000;

const REDIS_RATE_LIMIT_LUA = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local limit = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local pttl = redis.call('PTTL', KEYS[1])
if current >= limit then
  if pttl < 0 then
    redis.call('PEXPIRE', KEYS[1], windowMs)
    pttl = windowMs
  end
  return {current, pttl, 0}
end
current = redis.call('INCR', KEYS[1])
if current == 1 or pttl < 0 then
  redis.call('PEXPIRE', KEYS[1], windowMs)
  pttl = windowMs
end
return {current, pttl, 1}
`;

const REDIS_RATE_LIMIT_PEEK_LUA = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
if current == 0 then
  return {0, -2, 1}
end
local limit = tonumber(ARGV[1])
local pttl = redis.call('PTTL', KEYS[1])
if pttl == -2 then
  return {0, -2, 1}
end
if current >= limit then
  return {current, pttl, 0}
end
return {current, pttl, 1}
`;

interface MemoryWindow {
  start: number;
  count: number;
  limit: number;
  windowMs: number;
}

class MemoryAsyncRateLimiter implements AsyncRateLimiter {
  private readonly windows = new Map<string, MemoryWindow>();
  private readonly maxKeys: number;
  private readonly clock: () => number;
  private sweepCounter = 0;

  constructor(
    maxKeys = DEFAULT_MAX_KEYS,
    clock: () => number = Date.now,
    private readonly onCapacity: 'evict' | 'deny' = 'evict',
  ) {
    this.maxKeys = Math.max(1, Math.trunc(maxKeys));
    this.clock = clock;
  }

  private evictToLimit(now: number, reserve = 0): void {
    const budget = this.maxKeys - reserve;
    while (this.windows.size > budget) {
      let candidate: string | undefined;
      let candidateStart: number | undefined;
      for (const [key, entry] of this.windows) {
        if (entry.count < entry.limit || now - entry.start >= entry.windowMs) {
          if (candidateStart === undefined || entry.start < candidateStart) {
            candidate = key;
            candidateStart = entry.start;
          }
        }
      }
      if (candidate === undefined) {
        candidate = this.windows.keys().next().value;
        if (candidate === undefined) break;
      }
      this.windows.delete(candidate);
    }
  }

  private sweep(now: number): void {
    for (const [key, entry] of this.windows) {
      if (now - entry.start >= entry.windowMs) {
        this.windows.delete(key);
      }
    }
    this.evictToLimit(now);
  }

  private capacityDecision(key: string, limit: number, now: number): AsyncRateLimitDecision | undefined {
    if (this.onCapacity !== 'deny' || this.windows.has(key) || this.windows.size < this.maxKeys) {
      return undefined;
    }
    this.sweep(now);
    if (this.windows.size < this.maxKeys) return undefined;

    let resetAt = Number.POSITIVE_INFINITY;
    for (const entry of this.windows.values()) {
      resetAt = Math.min(resetAt, entry.start + entry.windowMs);
    }
    return {
      allowed: false,
      info: {
        limit,
        remaining: 0,
        resetAt,
        retryAfter: Math.max(1, Math.ceil((resetAt - now) / 1000)),
      },
    };
  }

  async check(key: string, options: AsyncRateLimitOptions): Promise<AsyncRateLimitDecision> {
    const { limit, windowMs } = options;
    if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(windowMs) || windowMs <= 0) {
      return { allowed: true };
    }

    const now = options.now ?? this.clock();
    this.sweepCounter += 1;
    if (this.sweepCounter % 256 === 0) {
      this.sweep(now);
    }

    const capacity = this.capacityDecision(key, limit, now);
    if (capacity) return capacity;

    const existing = this.windows.get(key);
    if (!existing || now - existing.start >= windowMs) {
      if (existing) this.windows.delete(key);
      this.evictToLimit(now, 1);
      this.windows.set(key, { start: now, count: 1, limit, windowMs });
      return {
        allowed: true,
        info: {
          limit,
          remaining: Math.max(0, limit - 1),
          resetAt: now + windowMs,
          retryAfter: Math.max(1, Math.ceil(windowMs / 1000)),
        },
      };
    }

    if (existing.count >= limit) {
      const resetAt = existing.start + windowMs;
      return {
        allowed: false,
        info: {
          limit,
          remaining: 0,
          resetAt,
          retryAfter: Math.max(1, Math.ceil((resetAt - now) / 1000)),
        },
      };
    }

    existing.count += 1;
    const resetAt = existing.start + windowMs;
    return {
      allowed: true,
      info: {
        limit,
        remaining: Math.max(0, limit - existing.count),
        resetAt,
        retryAfter: Math.max(1, Math.ceil((resetAt - now) / 1000)),
      },
    };
  }

  async peek(key: string, options: AsyncRateLimitOptions): Promise<AsyncRateLimitDecision> {
    const { limit, windowMs } = options;
    if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(windowMs) || windowMs <= 0) {
      return { allowed: true };
    }

    const now = options.now ?? this.clock();
    const capacity = this.capacityDecision(key, limit, now);
    if (capacity) return capacity;

    const existing = this.windows.get(key);
    if (!existing || now - existing.start >= windowMs) {
      return {
        allowed: true,
        info: {
          limit,
          remaining: limit,
          resetAt: now + windowMs,
          retryAfter: Math.max(1, Math.ceil(windowMs / 1000)),
        },
      };
    }

    const resetAt = existing.start + windowMs;
    const allowed = existing.count < limit;
    return {
      allowed,
      info: {
        limit,
        remaining: allowed ? Math.max(0, limit - existing.count) : 0,
        resetAt,
        retryAfter: Math.max(1, Math.ceil(Math.max(1, resetAt - now) / 1000)),
      },
    };
  }
}

class RedisAsyncRateLimiter implements AsyncRateLimiter {
  private readonly client: Redis;
  private readonly prefix: string;
  private readonly onStoreError: OnStoreError;
  private readonly clock: () => number;
  private readonly log: (message: string) => void;
  /** Spent on every `'local'` request, so it already holds earlier traffic when an outage starts. */
  private readonly localFallback: MemoryAsyncRateLimiter;
  private lastLocalWarnAt = Number.NEGATIVE_INFINITY;

  constructor(options: CreateRateLimiterOptions & { client: Redis }) {
    this.client = options.client;
    this.prefix = options.keyPrefix ?? DEFAULT_KEY_PREFIX;
    this.onStoreError = options.onStoreError ?? 'closed';
    this.clock = options.now ?? Date.now;
    this.log = options.log ?? console.warn;
    this.localFallback = new MemoryAsyncRateLimiter(options.maxKeys, this.clock, options.onCapacity);
  }

  /** One line per interval and without the key: an outage hits every request. */
  private warnLocal(now: number, error: unknown): void {
    if (now - this.lastLocalWarnAt < LOCAL_WARN_INTERVAL_MS) return;
    this.lastLocalWarnAt = now;
    const message = error instanceof Error ? error.message : String(error);
    this.log(`redis rate limit unavailable, counting per process: ${message}`);
  }

  private fullKey(key: string): string {
    return key.startsWith(this.prefix) ? key : `${this.prefix}${key}`;
  }

  async check(key: string, options: AsyncRateLimitOptions): Promise<AsyncRateLimitDecision> {
    const { limit, windowMs } = options;
    if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(windowMs) || windowMs <= 0) {
      return { allowed: true };
    }

    const now = options.now ?? this.clock();
    const redisKey = this.fullKey(key);
    const windowMsInt = Math.max(1, Math.ceil(windowMs));

    const local =
      (options.onStoreError ?? this.onStoreError) === 'local'
        ? await this.localFallback.check(redisKey, { ...options, now })
        : undefined;

    try {
      const raw = (await this.client.eval(
        REDIS_RATE_LIMIT_LUA,
        1,
        redisKey,
        String(limit),
        String(windowMsInt),
      )) as [number | string, number | string, number | string];

      const count = Number(raw[0]);
      const pttl = Math.max(0, Number(raw[1]));
      const allowed = Number(raw[2]) === 1;

      return {
        allowed,
        info: {
          limit,
          remaining: allowed ? Math.max(0, limit - count) : 0,
          resetAt: now + pttl,
          retryAfter: Math.max(1, Math.ceil(Math.max(1, pttl) / 1000)),
        },
      };
    } catch (error) {
      if (local) {
        this.warnLocal(now, error);
        return local;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.log(`redis rate limit check failed key=${redisKey}: ${message}`);
      if ((options.onStoreError ?? this.onStoreError) === 'open') {
        return { allowed: true };
      }
      return {
        allowed: false,
        info: {
          limit,
          remaining: 0,
          resetAt: now + windowMsInt,
          retryAfter: Math.max(1, Math.ceil(windowMsInt / 1000)),
        },
      };
    }
  }

  async peek(key: string, options: AsyncRateLimitOptions): Promise<AsyncRateLimitDecision> {
    const { limit, windowMs } = options;
    if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(windowMs) || windowMs <= 0) {
      return { allowed: true };
    }

    const now = options.now ?? this.clock();
    const redisKey = this.fullKey(key);
    const windowMsInt = Math.max(1, Math.ceil(windowMs));

    const local =
      (options.onStoreError ?? this.onStoreError) === 'local'
        ? await this.localFallback.peek(redisKey, { ...options, now })
        : undefined;

    try {
      const raw = (await this.client.eval(
        REDIS_RATE_LIMIT_PEEK_LUA,
        1,
        redisKey,
        String(limit),
      )) as [number | string, number | string, number | string];

      const count = Number(raw[0]);
      const rawPttl = Number(raw[1]);
      if (rawPttl === -2) {
        return {
          allowed: true,
          info: {
            limit,
            remaining: limit,
            resetAt: now + windowMsInt,
            retryAfter: Math.max(1, Math.ceil(windowMsInt / 1000)),
          },
        };
      }
      const pttl = Math.max(0, rawPttl);
      const allowed = Number(raw[2]) === 1;

      return {
        allowed,
        info: {
          limit,
          remaining: allowed ? Math.max(0, limit - count) : 0,
          resetAt: now + pttl,
          retryAfter: Math.max(1, Math.ceil(Math.max(1, pttl) / 1000)),
        },
      };
    } catch (error) {
      if (local) {
        this.warnLocal(now, error);
        return local;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.log(`redis rate limit peek failed key=${redisKey}: ${message}`);
      if ((options.onStoreError ?? this.onStoreError) === 'open') {
        return { allowed: true };
      }
      return {
        allowed: false,
        info: {
          limit,
          remaining: 0,
          resetAt: now + windowMsInt,
          retryAfter: Math.max(1, Math.ceil(windowMsInt / 1000)),
        },
      };
    }
  }
}

export async function checkRateLimit(
  limiter: AsyncRateLimiter,
  key: string,
  options: CheckRateLimitOptions,
): Promise<MappedRateLimitDecision> {
  const decision = await limiter.check(key, options);
  return mapRateLimitDecision(decision, options);
}

/**
 * Maps an {@link AsyncRateLimitDecision} to a normalized summary with fallback
 * `remaining`, `resetAtMs`, and `degraded` status when `info` is absent.
 */
export function mapRateLimitDecision(
  decision: AsyncRateLimitDecision,
  options: MapRateLimitDecisionOptions,
): MappedRateLimitDecision {
  const now = options.now ?? Date.now();
  const { limit, windowMs } = options;
  const info = decision.info;
  return {
    allowed: decision.allowed,
    remaining: info ? info.remaining : Math.max(0, limit),
    resetAtMs: info ? info.resetAt : now + windowMs,
    degraded: decision.degraded ?? (!info && Boolean(options.hasStore) && limit > 0),
  };
}

/**
 * Creates an {@link AsyncRateLimiter} backed by Redis when `options.client` is
 * provided, or in-memory storage by default.
 */
export function createRateLimiter(options: CreateRateLimiterOptions = {}): AsyncRateLimiter {
  if (options.client) {
    return new RedisAsyncRateLimiter({ ...options, client: options.client });
  }
  return new MemoryAsyncRateLimiter(options.maxKeys, options.now, options.onCapacity);
}
