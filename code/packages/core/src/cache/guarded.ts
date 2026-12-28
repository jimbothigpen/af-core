import type { Redis } from 'ioredis';

import { createRedisClient, probeRedis } from './client.js';
import type { RedisConnectionConfig } from './config.js';

export const DEFAULT_GUARDED_OP_TIMEOUT_MS = 250;
export const DEFAULT_GUARDED_BREAKER_MS = 5_000;

export interface GuardedCacheOptions {
  /** Normalized Redis connection config (`memory` disables the cache). */
  redisConfig?: RedisConnectionConfig;
  /** Standalone Redis URL (ignored if `redisConfig` is provided). */
  redisUrl?: string;
  /** Key prefix prepended to keys not already starting with it; defaults to `'af:'`. */
  keyPrefix?: string;
  /** Hard deadline per Redis operation in ms; defaults to `250`. */
  opTimeoutMs?: number;
  /** Duration in ms to skip Redis after a failure or timeout; defaults to `5000`. */
  breakerMs?: number;
  /** Fallback TTL in seconds used when `set()` is called without an explicit TTL. */
  defaultTtlSeconds?: number;
  /** Injectable Redis client factory for tests. */
  connect?: (url: string, cfg: RedisConnectionConfig) => Promise<Redis | null>;
}

export interface GuardedCacheCounterResult {
  count: number;
  ttlMs: number;
}

export interface GuardedCacheProbeResult {
  ok: boolean;
  latencyMs: number;
  error?: string;
}

export interface GuardedCache {
  readonly enabled: boolean;
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlSeconds?: number): Promise<void>;
  del(...keys: string[]): Promise<void>;
  countInWindow(name: string, windowMs: number): Promise<GuardedCacheCounterResult | null>;
  probe(): Promise<GuardedCacheProbeResult>;
  close(): Promise<void>;
}

interface BreakerState {
  openUntil: number;
}

function resolveOptionsRedisConfig(options: GuardedCacheOptions): RedisConnectionConfig {
  if (options.redisConfig) return options.redisConfig;
  const url = options.redisUrl?.trim();
  if (url) {
    return { backend: 'standalone', url };
  }
  return { backend: 'memory' };
}

function isConfigEnabled(cfg: RedisConnectionConfig): boolean {
  if (cfg.backend === 'memory') return false;
  if (cfg.backend === 'sentinel') return Boolean(cfg.sentinelHosts?.trim());
  return Boolean(cfg.url?.trim() || cfg.host?.trim());
}

/**
 * Builds a fail-open Redis cache and fixed-window counter with per-operation
 * deadlines and independent circuit breakers for cache operations and counters.
 */
export function createGuardedCache(options: GuardedCacheOptions = {}): GuardedCache {
  const prefix = options.keyPrefix ?? 'af:';
  const opTimeoutMs = options.opTimeoutMs ?? DEFAULT_GUARDED_OP_TIMEOUT_MS;
  const breakerMs = options.breakerMs ?? DEFAULT_GUARDED_BREAKER_MS;
  const defaultTtlSeconds = options.defaultTtlSeconds ?? 60;
  const redisConfig = resolveOptionsRedisConfig(options);
  const enabled = isConfigEnabled(redisConfig);

  const cacheBreaker: BreakerState = { openUntil: 0 };
  const counterBreaker: BreakerState = { openUntil: 0 };
  let clientReady = false;
  let closed = false;
  let clientPromise: Promise<Redis | null> | undefined;

  const cacheKey = (key: string) => (key.startsWith(prefix) ? key : `${prefix}${key}`);

  function getClient(): Promise<Redis | null> {
    if (!enabled || closed) return Promise.resolve(null);
    if (!clientPromise) {
      const pending = options.connect
        ? options.connect(redisConfig.url ?? redisConfig.sentinelHosts ?? '', redisConfig).catch(() => null)
        : Promise.resolve(createRedisClient(redisConfig, { role: 'publisher' })).catch(() => null);
      clientPromise = pending.then((client) => {
        clientReady = client !== null;
        return client;
      });
    }
    return clientPromise;
  }

  async function guarded<T>(
    work: (client: Redis) => Promise<T>,
    fallback: T,
    limitMs = opTimeoutMs,
    bypassBreaker = false,
    breaker: BreakerState = cacheBreaker,
  ): Promise<T> {
    if (!enabled || closed) return fallback;
    if (!bypassBreaker && Date.now() < breaker.openUntil) return fallback;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('redis deadline')), limitMs);
        timer.unref?.();
      });
      const run = (async () => {
        const client = await getClient();
        if (!client) throw new Error('redis unavailable');
        return work(client);
      })();
      // Prevent unhandled rejections if the deadline wins the race.
      run.catch(() => {});
      const result = await Promise.race([run, deadline]);
      breaker.openUntil = 0;
      return result;
    } catch {
      breaker.openUntil = Date.now() + breakerMs;
      // Retry failed or unsettled connections after the breaker pause.
      if (!clientReady) clientPromise = undefined;
      return fallback;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    enabled,

    get<T = unknown>(key: string): Promise<T | null> {
      return guarded(async (client) => {
        const raw = await client.get(cacheKey(key));
        return raw === null ? null : (JSON.parse(raw) as T);
      }, null);
    },

    async set(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
      const ttl = Math.max(1, Math.floor(ttlSeconds ?? defaultTtlSeconds));
      await guarded(async (client) => {
        await client.set(cacheKey(key), JSON.stringify(value), 'EX', ttl);
      }, undefined);
    },

    async del(...keys: string[]): Promise<void> {
      if (keys.length === 0) return;
      const prefixed = keys.map(cacheKey);
      await guarded(async (client) => {
        await client.del(...prefixed);
      }, undefined);
    },

    countInWindow(name: string, windowMs: number): Promise<GuardedCacheCounterResult | null> {
      if (!Number.isFinite(windowMs)) return Promise.resolve(null);
      const ttl = Math.max(1, Math.floor(windowMs));
      return guarded(
        async (client) => {
          const key = cacheKey(name);
          // Single transaction so the counter key is never created without an expiry.
          const replies = await client.multi().set(key, '0', 'PX', ttl, 'NX').incr(key).pttl(key).exec();
          const failed = !replies || replies.some(([error]) => error);
          const count = Number(replies?.[1]?.[1]);
          const ttlMs = Number(replies?.[2]?.[1]);
          if (failed || !(count >= 1) || !(ttlMs >= 0)) throw new Error('redis counter failed');
          return { count, ttlMs };
        },
        null,
        opTimeoutMs,
        false,
        counterBreaker,
      );
    },

    async probe(): Promise<GuardedCacheProbeResult> {
      const startedAt = Date.now();
      // Bypass an open breaker so readiness detects recovery at once; a failed PING re-opens it.
      const result = await guarded(
        (client) => probeRedis(client),
        { ok: false, latencyMs: Date.now() - startedAt, error: 'redis unavailable' },
        opTimeoutMs,
        true,
      );
      if (!result.ok) cacheBreaker.openUntil = Date.now() + breakerMs;
      return result;
    },

    async close(): Promise<void> {
      closed = true;
      if (!clientPromise) return;
      const pendingClient = clientPromise;
      clientPromise = undefined;
      clientReady = false;
      const client = await pendingClient.catch(() => null);
      if (!client) return;
      try {
        await Promise.race([
          client.quit(),
          new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              client.disconnect();
              resolve();
            }, opTimeoutMs);
            timer.unref?.();
          }),
        ]);
      } catch {
        client.disconnect();
      }
    },
  };
}
