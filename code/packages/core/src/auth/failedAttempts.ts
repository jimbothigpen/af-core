import { createRateLimiter, type AsyncRateLimiter, type OnStoreError } from '../cache/rateLimit.js';
import { hashApiKey } from './apiKeys.js';
import { clientIp, type ClientIpInput, type ClientIpOptions } from './login.js';

/** Default window for failed-attempt limiting in milliseconds. */
export const DEFAULT_FAILED_ATTEMPT_WINDOW_MS = 60_000;

const MAX_BLOCKED_CACHE_ENTRIES = 10_000;

export interface CreateFailedAttemptLimiterOptions extends ClientIpOptions {
  /** Async rate limiter store; defaults to an in-memory limiter. */
  limiter?: AsyncRateLimiter;
  /** Maximum failed attempts allowed per credential SHA-256 per window; `<= 0` or unset disables. */
  perCredential?: number;
  /** Maximum failed attempts allowed per client address per window; `<= 0` or unset disables. */
  perAddress?: number;
  /** Window duration in milliseconds (default: 60_000). */
  windowMs?: number;
  /** Behavior when the rate-limit store errors: `'closed'` (default) blocks; `'open'` allows. */
  onStoreError?: OnStoreError;
  /** Optional clock override for tests. */
  now?: () => number;
}

export interface FailedAttemptCallOptions {
  /** Runtime-provided socket peer address override. */
  socketAddress?: string | null;
  /** Optional epoch milliseconds override for tests. */
  now?: number;
}

export interface FailedAttemptLimiter {
  /** Returns `true` when the credential or client address is currently blocked from prior failures. */
  isBlocked(request: ClientIpInput, credential: string, options?: FailedAttemptCallOptions): Promise<boolean>;
  /** Records a failed authentication attempt (stores only SHA-256 of the credential). */
  recordFailure(request: ClientIpInput, credential: string, options?: FailedAttemptCallOptions): Promise<boolean>;
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 0;
  return limit > 0 ? Math.trunc(limit) : 0;
}

/**
 * Creates a failed-attempt limiter keyed by SHA-256(credential) and trusted client address.
 *
 * `isBlocked` never increments the store, so successful sign-ins are never counted.
 * Setting `perCredential` or `perAddress` to `0` disables that limit.
 */
export function createFailedAttemptLimiter(options: CreateFailedAttemptLimiterOptions = {}): FailedAttemptLimiter {
  const limiter = options.limiter ?? createRateLimiter();
  const perCredential = normalizeLimit(options.perCredential);
  const perAddress = normalizeLimit(options.perAddress);
  const windowMs =
    options.windowMs !== undefined && Number.isFinite(options.windowMs) && options.windowMs > 0
      ? Math.trunc(options.windowMs)
      : DEFAULT_FAILED_ATTEMPT_WINDOW_MS;
  const onStoreError: OnStoreError = options.onStoreError ?? 'closed';
  const clock = options.now ?? Date.now;
  const baseIpOptions: ClientIpOptions = {
    trustProxy: options.trustProxy,
    env: options.env,
    socketAddress: options.socketAddress,
  };

  // Tracks buckets whose failure budget is exhausted so `isBlocked` never mutates `limiter`.
  const blockedUntil = new Map<string, number>();

  function sweepExpired(nowMs: number): void {
    for (const [key, resetAt] of blockedUntil) {
      if (resetAt <= nowMs) blockedUntil.delete(key);
    }
    while (blockedUntil.size > MAX_BLOCKED_CACHE_ENTRIES) {
      const oldest = blockedUntil.keys().next().value;
      if (oldest === undefined) break;
      blockedUntil.delete(oldest);
    }
  }

  function markBlocked(bucket: string, resetAt: number, nowMs: number): void {
    if (blockedUntil.size >= MAX_BLOCKED_CACHE_ENTRIES) sweepExpired(nowMs);
    const existing = blockedUntil.get(bucket) ?? 0;
    if (resetAt > existing) blockedUntil.set(bucket, resetAt);
  }

  function isBucketBlocked(bucket: string, nowMs: number): boolean {
    const resetAt = blockedUntil.get(bucket);
    if (resetAt === undefined) return false;
    if (resetAt > nowMs) return true;
    blockedUntil.delete(bucket);
    return false;
  }

  function resolveBuckets(
    request: ClientIpInput,
    credential: string,
    callOptions?: FailedAttemptCallOptions,
  ): Array<{ bucket: string; limit: number }> {
    const buckets: Array<{ bucket: string; limit: number }> = [];
    if (perCredential > 0 && credential) {
      buckets.push({ bucket: `fa:cred:${hashApiKey(credential)}`, limit: perCredential });
    }
    if (perAddress > 0) {
      const ipOpts =
        callOptions?.socketAddress !== undefined
          ? { ...baseIpOptions, socketAddress: callOptions.socketAddress }
          : baseIpOptions;
      const ip = clientIp(request, ipOpts);
      if (ip) buckets.push({ bucket: `fa:addr:${ip}`, limit: perAddress });
    }
    return buckets;
  }

  return {
    async isBlocked(request, credential, callOptions) {
      const nowMs = callOptions?.now ?? clock();
      const buckets = resolveBuckets(request, credential, callOptions);
      if (buckets.some(({ bucket }) => isBucketBlocked(bucket, nowMs))) {
        return true;
      }
      if (typeof limiter.peek === 'function') {
        for (const { bucket, limit } of buckets) {
          try {
            const decision = await limiter.peek(bucket, {
              limit,
              windowMs,
              now: nowMs,
              onStoreError,
            });
            if (!decision.allowed) return true;
          } catch {
            if (onStoreError !== 'open') return true;
          }
        }
      }
      return false;
    },

    async recordFailure(request, credential, callOptions) {
      const nowMs = callOptions?.now ?? clock();
      const buckets = resolveBuckets(request, credential, callOptions);
      let blocked = false;
      for (const { bucket, limit } of buckets) {
        try {
          const decision = await limiter.check(bucket, {
            limit,
            windowMs,
            now: nowMs,
            onStoreError,
          });
          if (!decision.allowed || (decision.info !== undefined && decision.info.remaining <= 0)) {
            markBlocked(bucket, decision.info?.resetAt ?? nowMs + windowMs, nowMs);
            blocked = true;
          }
        } catch {
          if (onStoreError !== 'open') {
            markBlocked(bucket, nowMs + windowMs, nowMs);
            blocked = true;
          }
        }
      }
      return blocked;
    },
  };
}
