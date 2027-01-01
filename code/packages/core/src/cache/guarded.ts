import type { Redis } from 'ioredis';

import { createRedisClient, probeRedis, publishChannel, subscribeChannel } from './client.js';
import type { RedisConnectionConfig } from './config.js';

export const DEFAULT_GUARDED_OP_TIMEOUT_MS = 250;
export const DEFAULT_GUARDED_BREAKER_MS = 5_000;

export interface GuardedCacheInvalidationTarget {
  /** Exact cache keys to delete (prefixed with `keyPrefix` if not already prefixed). */
  keys?: readonly string[];
  /** Key prefixes to delete via `SCAN` + `DEL` (prefixed with `keyPrefix` if not already prefixed). */
  prefixes?: readonly string[];
  /** When true, delete all keys under `keyPrefix` via `SCAN` + `DEL`. */
  all?: boolean;
}

export interface GuardedCacheOptions<E = unknown> {
  /** Normalized Redis connection config (`memory` disables the cache). */
  redisConfig?: RedisConnectionConfig;
  /** Standalone Redis URL (ignored if `redisConfig` is provided). */
  redisUrl?: string;
  /**
   * Required key prefix per service and purpose (for example `'af:keys:cache:'`).
   * Counters (`countInWindow`) under the same prefix are cleared by a full sweep,
   * so give counters their own prefix. Must be non-empty and not `'af:'`.
   */
  keyPrefix: string;
  /** Pub/sub channel for invalidation events; defaults to `${keyPrefix}invalidate`. */
  invalidationChannel?: string;
  /** Maps a domain invalidation event to exact keys, prefixes, or a full sweep. */
  keysFor?: (event: E) => GuardedCacheInvalidationTarget | null | undefined;
  /** Optional event payload published when >64 queued events collapse into a full sweep. */
  allEvent?: E;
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

export interface GuardedCache<E = unknown> {
  readonly enabled: boolean;
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlSeconds?: number): Promise<void>;
  del(...keys: string[]): Promise<void>;
  invalidate(event: E): Promise<boolean>;
  subscribe(handler: (event: E) => void): Promise<() => Promise<void>>;
  countInWindow(name: string, windowMs: number): Promise<GuardedCacheCounterResult | null>;
  probe(): Promise<GuardedCacheProbeResult>;
  close(): Promise<void>;
}

interface BreakerState {
  openUntil: number;
}

function resolveOptionsRedisConfig(
  options: Pick<GuardedCacheOptions<unknown>, 'redisConfig' | 'redisUrl'>,
): RedisConnectionConfig {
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
  // A port alone means localhost, as in `buildRedisOptions`.
  return Boolean(cfg.url?.trim() || cfg.host?.trim() || cfg.port);
}

function escapeGlob(value: string): string {
  return value.replace(/[\\*?[\]]/g, '\\$&');
}

/**
 * Deletes every key matching `pattern` using `SCAN` cursors (never `KEYS`).
 */
async function deleteByPattern(client: Redis, pattern: string): Promise<void> {
  let cursor = '0';
  do {
    const [next, batch] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
    cursor = next;
    if (batch.length > 0) await client.del(...batch);
  } while (cursor !== '0');
}

async function retryOnce(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch {
    await work();
  }
}

/**
 * Builds a fail-open Redis cache and fixed-window counter with per-operation
 * deadlines and independent circuit breakers for cache operations and counters.
 *
 * Use one `keyPrefix` per service and purpose (for example `'af:keys:cache:'`).
 * Counters (`countInWindow`) below the same prefix are cleared by a full sweep
 * (`invalidate` with `all: true` or >64 queued events), so counters get a cache
 * of their own prefix. `del` is best effort; what must be gone after an outage
 * goes through `invalidate`.
 */
export function createGuardedCache<E = unknown>(options: GuardedCacheOptions<E>): GuardedCache<E> {
  const trimmedPrefix = typeof options.keyPrefix === 'string' ? options.keyPrefix.trim() : '';
  if (!trimmedPrefix || trimmedPrefix === 'af:') {
    throw new Error("createGuardedCache: keyPrefix must be a non-empty prefix per service and purpose (not 'af:')");
  }
  const prefix = options.keyPrefix;
  const channel = options.invalidationChannel ?? `${prefix}invalidate`;
  const opTimeoutMs = options.opTimeoutMs ?? DEFAULT_GUARDED_OP_TIMEOUT_MS;
  const invalidateTimeoutMs = Math.max(opTimeoutMs, 1000);
  const breakerMs = options.breakerMs ?? DEFAULT_GUARDED_BREAKER_MS;
  const defaultTtlSeconds = options.defaultTtlSeconds ?? 60;
  const redisConfig = resolveOptionsRedisConfig(options);
  const enabled = isConfigEnabled(redisConfig);

  const cacheBreaker: BreakerState = { openUntil: 0 };
  const counterBreaker: BreakerState = { openUntil: 0 };
  let clientReady = false;
  let closed = false;
  let clientPromise: Promise<Redis | null> | undefined;
  let subscriberPromise: Promise<Redis | null> | undefined;
  let subscriber: Redis | null = null;
  let unsubscribeFn: (() => void) | null = null;
  const handlers = new Set<(event: E) => void>();

  let pending: E[] = [];
  let pendingAll = false;
  let pendingVersion = 0;
  let flushInFlight: Promise<void> | null = null;

  const cacheKey = (key: string) => (key.startsWith(prefix) ? key : `${prefix}${key}`);

  function resolveTarget(event: E): GuardedCacheInvalidationTarget {
    if (options.keysFor) return options.keysFor(event) ?? {};
    if (typeof event === 'string') return { keys: [event] };
    if (event && typeof event === 'object' && ('keys' in event || 'prefixes' in event || 'all' in event)) {
      return event as GuardedCacheInvalidationTarget;
    }
    return {};
  }

  async function applyTarget(client: Redis, target: GuardedCacheInvalidationTarget): Promise<void> {
    if (target.all) {
      await deleteByPattern(client, `${escapeGlob(prefix)}*`);
      return;
    }
    if (target.keys && target.keys.length > 0) {
      await client.del(...target.keys.map(cacheKey));
    }
    if (target.prefixes && target.prefixes.length > 0) {
      for (const p of target.prefixes) {
        await deleteByPattern(client, `${escapeGlob(cacheKey(p))}*`);
      }
    }
  }

  async function applyEvent(client: Redis, event: E): Promise<void> {
    await retryOnce(() => applyTarget(client, resolveTarget(event)));
    if (!(await publishChannel(client, channel, event))) throw new Error('redis publish failed');
  }

  async function applySweep(client: Redis): Promise<void> {
    await retryOnce(() => deleteByPattern(client, `${escapeGlob(prefix)}*`));
    const payload = options.allEvent !== undefined ? options.allEvent : { sweep: true };
    if (!(await publishChannel(client, channel, payload))) throw new Error('redis publish failed');
  }

  function addPending(event: E): void {
    pendingVersion += 1;
    if (pendingAll) return;
    if (resolveTarget(event).all || pending.length >= 64) {
      pendingAll = true;
      pending = [];
      return;
    }
    pending.push(event);
  }

  /**
   * Applies queued invalidations one pass at a time before any read proceeds.
   * Events leave the queue only after deletion and publish succeed.
   */
  function flushPending(client: Redis): Promise<void> {
    if (flushInFlight) return flushInFlight;
    if (!pendingAll && pending.length === 0) return Promise.resolve();
    const run = (async () => {
      while (pendingAll || pending.length > 0) {
        const version = pendingVersion;
        const wasAll = pendingAll;
        if (wasAll) {
          await applySweep(client);
        } else {
          const batch = [...pending];
          for (const event of batch) await applyEvent(client, event);
          if (version === pendingVersion) {
            pending = [];
            pendingAll = false;
            continue;
          }
          if (!pendingAll) {
            pending = pending.slice(batch.length);
            continue;
          }
          pending = [];
          continue;
        }
        if (version === pendingVersion) {
          pending = [];
          pendingAll = false;
        }
      }
    })();
    const tracked = run.finally(() => {
      flushInFlight = null;
    });
    flushInFlight = tracked;
    return tracked;
  }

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

  function getSubscriber(): Promise<Redis | null> {
    if (!enabled || closed) return Promise.resolve(null);
    if (!subscriberPromise) {
      subscriberPromise = (async () => {
        try {
          let sub: Redis | null = null;
          if (options.connect) {
            const base = await getClient();
            if (!base) return null;
            sub = base.duplicate();
            if (typeof sub.on === 'function') {
              sub.on('error', () => {
                // Fail-open: prevent unhandled 'error' event crashes on duplicated clients.
              });
            }
          } else {
            sub = createRedisClient(redisConfig, { role: 'subscriber' });
          }
          if (!sub) return null;
          subscriber = sub;
          return sub;
        } catch {
          return null;
        }
      })();
    }
    return subscriberPromise;
  }

  async function closeClient(client: Redis | null): Promise<void> {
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
  }

  return {
    enabled,

    get<T = unknown>(key: string): Promise<T | null> {
      return guarded(async (client) => {
        await flushPending(client);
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

    async invalidate(event: E): Promise<boolean> {
      if (!enabled) return true;
      addPending(event);
      return guarded(
        async (client) => {
          await flushPending(client);
          return true;
        },
        false,
        invalidateTimeoutMs,
      );
    },

    async subscribe(handler: (event: E) => void): Promise<() => Promise<void>> {
      if (!enabled || closed) return async () => {};
      try {
        const activeSub = await getSubscriber();
        if (!activeSub) {
          subscriberPromise = undefined;
          return async () => {};
        }
        handlers.add(handler);
        if (!unsubscribeFn) {
          unsubscribeFn = subscribeChannel(activeSub, channel, (payload) => {
            if (payload !== null && payload !== undefined) {
              const event = payload as E;
              for (const fn of handlers) {
                try {
                  fn(event);
                } catch {
                  // Fail-open: one handler failure must not block others.
                }
              }
            }
          });
        }
        return async () => {
          handlers.delete(handler);
          if (handlers.size === 0 && unsubscribeFn) {
            const unsub = unsubscribeFn;
            unsubscribeFn = null;
            if (typeof activeSub.unsubscribe === 'function') {
              unsub();
            }
          }
        };
      } catch {
        return async () => {};
      }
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
      handlers.clear();
      if (unsubscribeFn) {
        try {
          if (subscriber && typeof subscriber.unsubscribe === 'function') {
            unsubscribeFn();
          }
        } catch {
          // Ignore.
        }
        unsubscribeFn = null;
      }
      if (subscriberPromise) {
        const pendingSub = subscriberPromise;
        subscriberPromise = undefined;
        const sub = await pendingSub.catch(() => null);
        subscriber = null;
        await closeClient(sub);
      } else if (subscriber) {
        const sub = subscriber;
        subscriber = null;
        await closeClient(sub);
      }
      if (!clientPromise) return;
      const pendingClient = clientPromise;
      clientPromise = undefined;
      clientReady = false;
      const client = await pendingClient.catch(() => null);
      await closeClient(client);
    },
  };
}
