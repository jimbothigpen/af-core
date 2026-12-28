import { createHash } from 'node:crypto';
import {
  createRateLimiter,
  type AsyncRateLimitDecision,
  type AsyncRateLimiter,
  type OnStoreError,
} from '../cache/rateLimit.js';
import { clientIp, type ClientIpInput, type ClientIpOptions } from './login.js';

/** Default window for failed-attempt limiting in milliseconds. */
export const DEFAULT_FAILED_ATTEMPT_WINDOW_MS = 60_000;

/** Cap per kind of entry. Each kind has its own map, so one cannot push out another. */
const MAX_ENTRIES = 10_000;
const STORE_WARN_INTERVAL_MS = 60_000;
const UNKNOWN_ADDRESS = 'anonymous';

export interface CreateFailedAttemptLimiterOptions extends ClientIpOptions {
  /** Async rate limiter store; defaults to an in-memory limiter. */
  limiter?: AsyncRateLimiter;
  /** Maximum failed attempts allowed per credential SHA-256 per window; `<= 0` or unset disables. */
  perCredential?: number;
  /**
   * Maximum failed attempts per (client address, credential) per window; `<= 0` or unset disables.
   * A bad credential then never blocks another one from the same address.
   */
  perAddressCredential?: number;
  /** Maximum failed attempts allowed per client address per window; `<= 0` or unset disables. */
  perAddress?: number;
  /** Count requests without a trusted client address in one `anonymous` bucket (default: false). */
  countUnknownAddress?: boolean;
  /** Window duration in milliseconds (default: 60_000). */
  windowMs?: number;
  /**
   * Behavior when the rate-limit store errors: `'closed'` (default) blocks; `'open'` allows;
   * `'local'` counts per process until the store answers again.
   */
  onStoreError?: OnStoreError;
  /**
   * Where `isBlocked` looks: `'store'` (default) also asks the store; `'local'` reads only this
   * process's memory and learns peer counts from the answer to `recordFailure`.
   */
  probe?: 'store' | 'local';
  /** Receives one line per address window that reaches `perAddress` (default: `console.warn`). */
  warn?: (message: string, fields?: Record<string, unknown>) => void;
  /** Optional clock override for tests. */
  now?: () => number;
}

export interface FailedAttemptCallOptions {
  /** Runtime-provided socket peer address override. */
  socketAddress?: string | null;
  /** Optional epoch milliseconds override for tests. */
  now?: number;
}

export interface FailedAttemptResult {
  blocked: boolean;
  /** Seconds until the last exhausted window resets; `0` when not blocked. */
  retryAfter: number;
}

export interface FailedAttemptLimiter {
  /** Returns `true` when the credential or client address is currently blocked from prior failures. */
  isBlocked(request: ClientIpInput, credential: string, options?: FailedAttemptCallOptions): Promise<boolean>;
  /** Like `isBlocked`, with `retryAfter`. */
  checkBlocked(
    request: ClientIpInput,
    credential: string,
    options?: FailedAttemptCallOptions,
  ): Promise<FailedAttemptResult>;
  /** Records a failed authentication attempt (stores only SHA-256 of the credential). */
  recordFailure(request: ClientIpInput, credential: string, options?: FailedAttemptCallOptions): Promise<boolean>;
  /** Like `recordFailure`, with `retryAfter`. */
  recordFailureDetailed(
    request: ClientIpInput,
    credential: string,
    options?: FailedAttemptCallOptions,
  ): Promise<FailedAttemptResult>;
  /**
   * Remembers a credential that signed in on this process: it is exempt from `perAddress`
   * until it fails. Its own limits still apply.
   */
  recordSuccess(request: ClientIpInput, credential: string): void;
}

type BucketKind = 'credential' | 'addressCredential' | 'address';

interface Bucket {
  kind: BucketKind;
  key: string;
  limit: number;
  addressHash?: string;
}

interface Window {
  count: number;
  resetAt: number;
  blocked: boolean;
  warned?: boolean;
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 0;
  return limit > 0 ? Math.trunc(limit) : 0;
}

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

/** Drops the oldest entries until there is room for one more. */
function makeRoom(entries: Map<string, unknown> | Set<string>): void {
  while (entries.size >= MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/**
 * Creates a failed-attempt limiter keyed by SHA-256(credential) and trusted client address.
 *
 * `isBlocked` never increments the store, so successful sign-ins are never counted.
 * Setting a limit to `0` disables it.
 */
export function createFailedAttemptLimiter(options: CreateFailedAttemptLimiterOptions = {}): FailedAttemptLimiter {
  const limiter = options.limiter ?? createRateLimiter();
  const perCredential = normalizeLimit(options.perCredential);
  const perAddressCredential = normalizeLimit(options.perAddressCredential);
  const perAddress = normalizeLimit(options.perAddress);
  const windowMs =
    options.windowMs !== undefined && Number.isFinite(options.windowMs) && options.windowMs > 0
      ? Math.trunc(options.windowMs)
      : DEFAULT_FAILED_ATTEMPT_WINDOW_MS;
  const onStoreError: OnStoreError = options.onStoreError ?? 'closed';
  const probe = options.probe ?? 'store';
  const warn = options.warn ?? ((message, fields) => console.warn(message, fields));
  const clock = options.now ?? Date.now;
  const baseIpOptions: ClientIpOptions = {
    trustProxy: options.trustProxy,
    env: options.env,
    socketAddress: options.socketAddress,
  };

  // This process's own windows. They answer `isBlocked` without mutating `limiter`.
  const windows: Record<BucketKind, Map<string, Window>> = {
    credential: new Map(),
    addressCredential: new Map(),
    address: new Map(),
  };
  /** Hashes of credentials that signed in on this process. */
  const signedIn = new Set<string>();
  let lastStoreWarnAt = Number.NEGATIVE_INFINITY;

  function liveWindow(bucket: Bucket, nowMs: number): Window | undefined {
    const window = windows[bucket.kind].get(bucket.key);
    if (window && window.resetAt <= nowMs) {
      windows[bucket.kind].delete(bucket.key);
      return undefined;
    }
    return window;
  }

  function openWindow(bucket: Bucket, resetAt: number, nowMs: number): Window {
    let window = liveWindow(bucket, nowMs);
    if (!window) {
      makeRoom(windows[bucket.kind]);
      window = { count: 0, resetAt, blocked: false };
      windows[bucket.kind].set(bucket.key, window);
    }
    return window;
  }

  function block(bucket: Bucket, window: Window, nowMs: number): void {
    window.blocked = true;
    warnAddress(bucket, window, nowMs);
  }

  function warnAddress(bucket: Bucket, window: Window, nowMs: number): void {
    if (bucket.addressHash === undefined || bucket.kind !== 'address' || window.warned) return;
    window.warned = true;
    warn('failed-attempt address limit reached; only credentials already signed in on this process pass', {
      addressHash: bucket.addressHash.slice(0, 16),
      limit: bucket.limit,
      retryAfter: secondsUntil(window.resetAt, nowMs),
    });
  }

  function warnStore(nowMs: number): void {
    if (nowMs - lastStoreWarnAt < STORE_WARN_INTERVAL_MS) return;
    lastStoreWarnAt = nowMs;
    warn('failed-attempt store unavailable; counting per process');
  }

  function secondsUntil(resetAt: number, nowMs: number): number {
    return Math.max(1, Math.ceil((resetAt - nowMs) / 1000));
  }

  function result(retryAfter: number): FailedAttemptResult {
    return { blocked: retryAfter > 0, retryAfter };
  }

  function resolveBuckets(
    request: ClientIpInput,
    credentialHash: string,
    hasCredential: boolean,
    callOptions?: FailedAttemptCallOptions,
  ): Bucket[] {
    const buckets: Bucket[] = [];
    if (perCredential > 0 && hasCredential) {
      buckets.push({ kind: 'credential', key: `fa:cred:${credentialHash}`, limit: perCredential });
    }
    if (perAddress > 0 || perAddressCredential > 0) {
      const ipOpts =
        callOptions?.socketAddress !== undefined
          ? { ...baseIpOptions, socketAddress: callOptions.socketAddress }
          : baseIpOptions;
      const ip = clientIp(request, ipOpts) ?? (options.countUnknownAddress ? UNKNOWN_ADDRESS : null);
      if (ip) {
        const addressHash = sha256(ip);
        // A request without a credential counts here too, so a loop of them stays in its own bucket.
        if (perAddressCredential > 0) {
          buckets.push({
            kind: 'addressCredential',
            key: `fa:addrcred:${addressHash}:${credentialHash}`,
            limit: perAddressCredential,
          });
        }
        if (perAddress > 0) {
          buckets.push({ kind: 'address', key: `fa:addr:${addressHash}`, limit: perAddress, addressHash });
        }
      }
    }
    return buckets;
  }

  async function checkBlocked(
    request: ClientIpInput,
    credential: string,
    callOptions?: FailedAttemptCallOptions,
  ): Promise<FailedAttemptResult> {
    const nowMs = callOptions?.now ?? clock();
    const hash = sha256(credential);
    let buckets = resolveBuckets(request, hash, credential !== '', callOptions);
    if (signedIn.has(hash)) buckets = buckets.filter(({ kind }) => kind !== 'address');

    let retryAfter = 0;
    for (const bucket of buckets) {
      const window = liveWindow(bucket, nowMs);
      if (!window?.blocked) continue;
      warnAddress(bucket, window, nowMs);
      retryAfter = Math.max(retryAfter, secondsUntil(window.resetAt, nowMs));
    }
    if (retryAfter > 0 || probe === 'local' || typeof limiter.peek !== 'function') {
      return result(retryAfter);
    }

    for (const bucket of buckets) {
      try {
        const decision = await limiter.peek(bucket.key, { limit: bucket.limit, windowMs, now: nowMs, onStoreError });
        if (decision.allowed) continue;
        const resetAt = decision.info?.resetAt ?? nowMs + windowMs;
        if (bucket.kind === 'address') warnAddress(bucket, openWindow(bucket, resetAt, nowMs), nowMs);
        retryAfter = Math.max(retryAfter, secondsUntil(resetAt, nowMs));
      } catch {
        if (onStoreError === 'closed') retryAfter = Math.max(retryAfter, secondsUntil(nowMs + windowMs, nowMs));
        // 'local': this process's windows were already read above.
        if (onStoreError === 'local') warnStore(nowMs);
      }
    }
    return result(retryAfter);
  }

  async function recordFailureDetailed(
    request: ClientIpInput,
    credential: string,
    callOptions?: FailedAttemptCallOptions,
  ): Promise<FailedAttemptResult> {
    const nowMs = callOptions?.now ?? clock();
    const hash = sha256(credential);
    signedIn.delete(hash);

    let retryAfter = 0;
    let loopingCredential = false;
    for (const bucket of resolveBuckets(request, hash, credential !== '', callOptions)) {
      // One looping credential must not eat the address budget.
      if (bucket.kind === 'address' && loopingCredential) continue;

      let decision: AsyncRateLimitDecision | undefined;
      try {
        decision = await limiter.check(bucket.key, { limit: bucket.limit, windowMs, now: nowMs, onStoreError });
      } catch {
        if (onStoreError === 'open') continue;
        if (onStoreError === 'local') warnStore(nowMs);
      }

      const info = decision?.info;
      // Without an answer only 'local' counts; 'closed' blocks and 'open' stays unblocked.
      if (!info && onStoreError !== 'local' && decision?.allowed) continue;

      const window = openWindow(bucket, info?.resetAt ?? nowMs + windowMs, nowMs);
      const alreadyBlocked = window.blocked;
      window.count += 1;
      if (!decision && onStoreError === 'closed') window.resetAt = Math.max(window.resetAt, nowMs + windowMs);
      if (info) {
        // The store's total includes what peers counted.
        const shared = decision?.allowed ? bucket.limit - info.remaining : bucket.limit + 1;
        window.count = Math.max(window.count, shared);
        window.resetAt = info.resetAt;
      }
      const refused = decision ? !decision.allowed : onStoreError === 'closed';
      if (refused || window.count >= bucket.limit) block(bucket, window, nowMs);
      if (window.blocked) retryAfter = Math.max(retryAfter, secondsUntil(window.resetAt, nowMs));
      if (bucket.kind === 'addressCredential') loopingCredential = alreadyBlocked;
    }
    return result(retryAfter);
  }

  return {
    checkBlocked,
    recordFailureDetailed,
    async isBlocked(request, credential, callOptions) {
      return (await checkBlocked(request, credential, callOptions)).blocked;
    },
    async recordFailure(request, credential, callOptions) {
      return (await recordFailureDetailed(request, credential, callOptions)).blocked;
    },
    recordSuccess(_request, credential) {
      if (!credential) return;
      const hash = sha256(credential);
      // Re-insert so the most recently used are the last evicted.
      signedIn.delete(hash);
      makeRoom(signedIn);
      signedIn.add(hash);
    },
  };
}
