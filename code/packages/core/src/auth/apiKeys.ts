/**
 * API key authentication for `@agent-fabric/core/auth`.
 *
 * Two key formats are supported:
 *
 * - Service-local keys: `<svc>_live_<random>`. Only the SHA-256 hash and a
 *   short prefix are persisted; the plaintext key is shown once at creation.
 *   Per-key `rateLimitRpm` is enforced with a `429` + `Retry-After` response.
 * - Central keys: `af_live_*`, verified by HTTP introspection against
 *   `af-keys` (`AF_KEYS_URL` + per-service `AF_KEYS_INTROSPECT_TOKEN` or
 *   `serviceTokens`) with a short TTL cache. Local grants combine with central
 *   grants per `grantMode`: the
 *   default `intersect` mode makes central authority a hard ceiling (a local
 *   row can never widen a centrally attenuated key), while `additive` trusts
 *   the local store to extend central grants. Central revocation and
 *   kill-switch always win in both modes.
 */

import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { AsyncRateLimiter, OnStoreError } from '../cache/rateLimit.js';
import { getEnvOrFile } from '../config/env.js';
import {
  defaultScopeMatcher,
  resolveScopeMatcher,
  type McpScopeMatcher,
  type McpScopeMatcherOptions,
} from '../mcp/server.js';
import { DEFAULT_TENANT_ID, normalizeTenantId } from './actor.js';
import { rememberKeyHolder } from './keyHolders.js';
import { timingSafeEqualString } from './util.js';

export const DEFAULT_KEY_PREFIX_LENGTH = 16;
export const DEFAULT_INTROSPECTION_TTL_MS = 30_000;
export const DEFAULT_INTROSPECTION_TIMEOUT_MS = 5_000;

/**
 * Default maximum number of live caller windows retained in memory by a
 * {@link RateLimiter} instance (`10_000` entries per process).
 *
 * Chosen as the cap between memory safety under key/IP-flooding DoS and
 * eviction resistance under active rate limiting:
 * - **Memory bound:** bounds each limiter's `Map` to at most `10_000` live
 *   entries per Node.js process (multi-replica deployments hold up to `N`
 *   independent tables).
 * - **Eviction priority (`evictToLimit`):** when capacity is reached, expired
 *   windows and unlimited windows (`count < rpm`, oldest `start` first) are
 *   evicted before any actively limited window. Only when all `10_000` live
 *   slots hold active denials does eviction fall back to FIFO order (oldest
 *   inserted limited window).
 * - **Trade-off & mitigation:** an attacker who can saturate all `10_000`
 *   slots with distinct limited keys within one window can force FIFO eviction
 *   of the oldest limited bucket and buy fresh attempts on that key. On local
 *   login (`throttleLocalLogin`), this is mitigated by the per-IP global
 *   attempt ceiling (`g:<ip>`), which stops one source IP from minting 10k
 *   limited `<ip>:<username>` buckets.
 */
export const DEFAULT_LIMITER_MAX_KEYS = 10_000;

/** A generated service-local API key (returned once to the caller). */
export interface GeneratedApiKey {
  key: string;
  prefix: string;
  hash: string;
}

/** Hashes a plaintext API key into a hex digest. */
export type ApiKeyHasher = (key: string) => string;

/** SHA-256 hex digest of a plaintext API key. */
export function hashApiKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** SHA-256 hex digest hasher for API keys (alias of {@link hashApiKey}). */
export const sha256: ApiKeyHasher = hashApiKey;

/** Creates an HMAC-SHA-256 hex digest hasher keyed with `pepper`. */
export function hmacSha256(pepper: string): ApiKeyHasher {
  if (!pepper) throw new Error('API key HMAC pepper must be non-empty');
  return (key: string) => createHmac('sha256', pepper).update(key, 'utf8').digest('hex');
}

const LIVE_KEY_SEPARATOR = '_live_';
const DEFAULT_KEY_PREFIX_RANDOM_CHARS = 6;

function defaultKeyPrefixLength(key: string): number {
  const sepIndex = key.indexOf(LIVE_KEY_SEPARATOR);
  if (sepIndex === -1) return DEFAULT_KEY_PREFIX_LENGTH;
  return Math.max(
    DEFAULT_KEY_PREFIX_LENGTH,
    sepIndex + LIVE_KEY_SEPARATOR.length + DEFAULT_KEY_PREFIX_RANDOM_CHARS,
  );
}

/** Short, non-secret prefix used to index a key without exposing its hash. */
export function keyPrefix(key: string, length?: number): string {
  const targetLength =
    length === undefined || length === DEFAULT_KEY_PREFIX_LENGTH
      ? defaultKeyPrefixLength(key)
      : length;
  return key.slice(0, Math.min(targetLength, key.length));
}

/** Generates a new `<service>_live_<random>` key. */
export function generateApiKey(
  service: string,
  options: { bytes?: number; prefixLength?: number } = {},
): GeneratedApiKey {
  const normalizedService = service.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (!normalizedService) throw new Error('API key service name must be non-empty');
  const random = randomBytes(options.bytes ?? 32).toString('base64url');
  const key = `${normalizedService}_live_${random}`;
  return { key, prefix: keyPrefix(key, options.prefixLength), hash: hashApiKey(key) };
}

/** Structural record returned by an API key store. */
export interface ApiKeyRecord {
  id: string;
  name?: string;
  keyHash: string;
  keyPrefix: string;
  rateLimitRpm?: number | null;
  revokedAt?: Date | string | null;
  userId?: string | null;
  /** Additive local grants (roles/scopes) attached to this key. */
  grants?: string[] | null;
  subject?: string | null;
  /** Tenant scope for this key; defaults to `'default'`. */
  tenantId?: string | null;
  /** Optional key expiration timestamp. Expired keys are rejected. */
  expiresAt?: Date | string | null;
  /** Whether the owning user/principal is active. `false` rejects the key. */
  ownerActive?: boolean | null;
}

/** Persistence contract for service-local API keys. */
export interface ApiKeyStore {
  findByPrefix?(prefix: string): Promise<ApiKeyRecord[] | null> | ApiKeyRecord[] | null;
  findByHash?(hash: string): Promise<ApiKeyRecord | null | undefined> | ApiKeyRecord | null | undefined;
  touchLastUsed?(id: string, at: Date): Promise<void> | void;
  /** Permanently removes a revoked key; optional. Without it the delete address answers 404. */
  delete?(id: string): Promise<boolean> | boolean;
}

export interface RateLimitInfo {
  limit: number;
  remaining: number;
  /** Epoch milliseconds when the current window resets. */
  resetAt: number;
  /** Seconds until the window resets (always >= 1 when a limit exists). */
  retryAfter: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  info?: RateLimitInfo;
}

/**
 * In-memory sliding-window rate limiter keyed by caller.
 * `rpm <= 0` or a missing limit disables limiting.
 *
 * The limiter is **per process**; multi-replica deployments get N times the
 * budget per replica.
 *
 * **Memory bound & eviction trade-off:**
 * - **Per-process cap:** expired windows are swept every 256 `check()` calls,
 *   and live entries are capped at `maxKeys` (default
 *   {@link DEFAULT_LIMITER_MAX_KEYS} = `10_000` entries per limiter).
 * - **Eviction priority (`evictToLimit`):** when at capacity, eviction removes
 *   expired or unlimited (`count < rpm`) windows first (oldest `start` first)
 *   so an active denial is preserved. It falls back to evicting the
 *   oldest-inserted limited window (FIFO) only when every live slot is
 *   actively limited (`count >= rpm` and unexpired).
 * - **Attacker vs. memory trade-off:** the `10_000`-key cap prevents unbounded
 *   `Map` growth under key- or IP-flooding DoS, at the cost that an attacker
 *   capable of saturating all `10_000` slots with limited keys within a single
 *   window can trigger FIFO eviction of the oldest limited bucket. On local
 *   login (`throttleLocalLogin`), the per-IP global attempt ceiling (`g:<ip>`)
 *   mitigates this by capping total attempts per trusted client IP across
 *   usernames.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number; rpm: number }>();
  private readonly maxKeys: number;
  private sweepCounter = 0;

  constructor(
    private readonly windowMs = 60_000,
    maxKeys = DEFAULT_LIMITER_MAX_KEYS,
  ) {
    this.maxKeys = Math.max(1, Math.trunc(maxKeys));
  }

  /**
   * Evicts windows until size is within `maxKeys`, preferring expired or
   * unlimited (`count < rpm`) windows. A limited window is only evicted when
   * no other candidate remains, so an active denial is not reset to buy fresh
   * attempts. `reserve` holds slots for inserts that happen after this call.
   */
  private evictToLimit(now: number, reserve = 0): void {
    const budget = this.maxKeys - reserve;
    while (this.windows.size > budget) {
      // Find the oldest key that is expired or below its limit.
      let candidate: string | undefined;
      let candidateStart: number | undefined;
      for (const [key, window] of this.windows) {
        if (window.count < window.rpm || now - window.start >= this.windowMs) {
          if (candidateStart === undefined || window.start < candidateStart) {
            candidate = key;
            candidateStart = window.start;
          }
        }
      }
      if (candidate === undefined) {
        // No safe candidate: evict the oldest-inserted window so `size` stays
        // bounded even when every live window is currently limited.
        candidate = this.windows.keys().next().value;
        if (candidate === undefined) break;
      }
      this.windows.delete(candidate);
    }
  }

  private sweep(now: number): void {
    for (const [key, window] of this.windows) {
      if (now - window.start >= this.windowMs) this.windows.delete(key);
    }
    this.evictToLimit(now);
  }

  check(key: string, rpm: number | null | undefined, now: number = Date.now()): RateLimitDecision {
    if (!rpm || rpm <= 0) return { allowed: true };
    this.sweepCounter += 1;
    if (this.sweepCounter % 256 === 0) this.sweep(now);
    const existing = this.windows.get(key);
    if (!existing || now - existing.start >= this.windowMs) {
      if (existing) this.windows.delete(key);
      // Evict expired or unlimited windows so an active limited window is not
      // reset to buy fresh attempts. Reserve one slot for the key about to be
      // inserted so `size` never exceeds `maxKeys`.
      this.evictToLimit(now, 1);
      this.windows.set(key, { start: now, count: 1, rpm });
      return {
        allowed: true,
        info: { limit: rpm, remaining: rpm - 1, resetAt: now + this.windowMs, retryAfter: Math.ceil(this.windowMs / 1000) },
      };
    }
    if (existing.count >= rpm) {
      const resetAt = existing.start + this.windowMs;
      return {
        allowed: false,
        info: {
          limit: rpm,
          remaining: 0,
          resetAt,
          retryAfter: Math.max(1, Math.ceil((resetAt - now) / 1000)),
        },
      };
    }
    existing.count += 1;
    return {
      allowed: true,
      info: {
        limit: rpm,
        remaining: rpm - existing.count,
        resetAt: existing.start + this.windowMs,
        retryAfter: Math.max(1, Math.ceil((existing.start + this.windowMs - now) / 1000)),
      },
    };
  }

  /** Current number of tracked windows (bounded by `maxKeys`). */
  get size(): number {
    return this.windows.size;
  }

  /** Clears a single key's window, or all windows when `key` is omitted. */
  reset(key?: string): void {
    if (key === undefined) this.windows.clear();
    else this.windows.delete(key);
  }
}

/** Outcome of one introspection: a definitive answer, or no answer at all. */
export type AfKeysIntrospectionStatus = 'active' | 'inactive' | 'unavailable';

/** Why introspection produced no definitive answer. */
export type AfKeysUnavailableReason =
  /** Per-request timeout elapsed. */
  | 'timeout'
  /** Connection refused/reset, DNS failure, or another transport error. */
  | 'network'
  /** af-keys answered a non-2xx status other than 401, 403 or 429. */
  | 'upstream_status'
  /** af-keys rejected the introspect token (401/403): `AF_KEYS_INTROSPECT_TOKEN` is wrong. */
  | 'introspect_auth_failed'
  /** af-keys answered 429. */
  | 'upstream_throttled'
  /** af-keys answered 2xx with a body that is not a JSON object. */
  | 'invalid_response'
  /** The client-side per-key introspection throttle rejected the call. */
  | 'throttled';

export interface AfKeysUnavailable {
  reason: AfKeysUnavailableReason;
  /** Seconds the caller should wait before retrying (always >= 1). */
  retryAfter: number;
  /** HTTP status af-keys answered, for `upstream_*` and `introspect_auth_failed`. */
  upstreamStatus?: number;
}

export interface AfKeysIntrospection {
  /**
   * Tri-state outcome. `unavailable` means af-keys gave no definitive answer;
   * it never authorizes and must not be reported as an invalid key (use 503,
   * or 429 when `throttled`). Absent only on results from legacy clients;
   * treat absent as `active ? 'active' : 'inactive'`.
   */
  status?: AfKeysIntrospectionStatus;
  /**
   * True only for a definitive active answer. False when the key is revoked,
   * unknown, or disabled by a kill-switch, and also (fail closed) when
   * `status` is `unavailable`.
   */
  active: boolean;
  /** Present when `status` is `unavailable`. */
  unavailable?: AfKeysUnavailable;
  /** Set on `inactive` results the client denied because of `expires_at`. */
  inactiveReason?: AfKeysInactiveReason;
  /** True when the client-side introspection throttle rejected the call. */
  throttled?: boolean;
  /**
   * True when this active answer was served from cache past its TTL because
   * af-keys was unavailable or throttled (bounded by `staleIfErrorMs`).
   */
  stale?: boolean;
  /** Explicit central kill-switch; always denies when true. */
  killSwitch?: boolean;
  /** Central grants (roles/scopes) to merge with local grants. */
  grants?: string[];
  scopes?: string[];
  subject?: string;
  role?: string;
  groups?: string[];
  /** Tenant scope returned by `af-keys`; defaults to `'default'`. */
  tenantId?: string;
  /** Central key identifier returned by `af-keys`, when present. */
  keyId?: string;
  expiresAt?: string;
}

/** Fields of a definitive answer from af-keys. */
interface AfKeysAnswerFields {
  killSwitch?: boolean;
  grants?: string[];
  scopes?: string[];
  subject?: string;
  role?: string;
  groups?: string[];
  tenantId?: string;
  keyId?: string;
  expiresAt?: string;
}

/** Definitive active answer (possibly a bounded stale copy). */
export interface AfKeysActiveIntrospection extends AfKeysAnswerFields {
  status: 'active';
  active: true;
  killSwitch?: false;
  stale?: true;
  inactiveReason?: undefined;
  unavailable?: undefined;
  throttled?: undefined;
}

/** Why the client itself turned an active af-keys answer into a denial. */
export type AfKeysInactiveReason =
  /** `expires_at` is at or before now. */
  | 'expired'
  /** `expires_at` is present, not null, and not an exact round-tripping `toISOString()` value. */
  | 'invalid_expiry';

/** Definitive inactive answer: revoked, expired, unknown or kill-switched. Answer 401 (403 on kill-switch). */
export interface AfKeysInactiveIntrospection extends AfKeysAnswerFields {
  status: 'inactive';
  active: false;
  /** Set when the client denied an active answer because of its expiry. */
  inactiveReason?: AfKeysInactiveReason;
  stale?: undefined;
  unavailable?: undefined;
  throttled?: undefined;
}

/** No definitive answer. Never authorize; answer 503 (429 when `throttled`) with `Retry-After`, never 401. */
export interface AfKeysUnavailableIntrospection {
  status: 'unavailable';
  /** Always false so callers that read only `active` still fail closed. */
  active: false;
  unavailable: AfKeysUnavailable;
  throttled?: true;
  stale?: undefined;
  inactiveReason?: undefined;
  // Absent answer fields stay readable (as undefined) so 0.2.x callers compile.
  killSwitch?: undefined;
  grants?: undefined;
  scopes?: undefined;
  subject?: undefined;
  role?: undefined;
  groups?: undefined;
  tenantId?: undefined;
  expiresAt?: undefined;
}

/**
 * Status-discriminated result returned by {@link createAfKeysClient}. Switch
 * on `status`; map with {@link afKeysIntrospectionFailure}.
 */
export type AfKeysIntrospectionResult =
  | AfKeysActiveIntrospection
  | AfKeysInactiveIntrospection
  | AfKeysUnavailableIntrospection;

export interface AfKeysIntrospectOptions {
  force?: boolean;
  now?: number;
  service?: string;
}

/**
 * Injectable introspector contract (accepts legacy implementations whose
 * results lack `status`). Prefer {@link AfKeysTriStateClient} when reading
 * results directly.
 */
export interface AfKeysClient {
  introspect(key: string, options?: AfKeysIntrospectOptions): Promise<AfKeysIntrospection>;
  introspectByKeyId?(keyId: string, options?: AfKeysIntrospectOptions): Promise<AfKeysIntrospection>;
}

/** The client returned by {@link createAfKeysClient}: results always carry `status`. */
export interface AfKeysTriStateClient extends AfKeysClient {
  introspect(key: string, options?: AfKeysIntrospectOptions): Promise<AfKeysIntrospectionResult>;
  introspectByKeyId(keyId: string, options?: AfKeysIntrospectOptions): Promise<AfKeysIntrospectionResult>;
}

export interface AfKeysClientOptions {
  /** Base URL of the af-keys service. */
  url: string;
  /**
   * Per-service introspection credential sent as a bearer token.
   * Required unless `serviceTokens` is provided.
   */
  introspectToken?: string;
  /**
   * Per-service introspection credentials keyed by service slug. When set,
   * requests for a given `service` authenticate with `serviceTokens[service]`
   * and never self-declare `service` in the JSON body.
   */
  serviceTokens?: Readonly<Record<string, string>>;
  service?: string;
  /**
   * Fresh cache TTL for active answers in milliseconds (default 30s). Values
   * above {@link MAX_INTROSPECTION_STALENESS_MS} (60s), including Infinity,
   * are reduced to it with one `warn` at construction; NaN or a non-number
   * uses the default with a `warn`; negative means no caching.
   */
  ttlMs?: number;
  /** Maximum number of cached introspections (LRU eviction; default 1000). */
  maxEntries?: number;
  /** TTL for cached inactive answers; 0 disables negative caching (default 0). */
  negativeTtlMs?: number;
  /**
   * Extra time past `ttlMs` during which the last definitive ACTIVE answer is
   * served (marked `stale: true`) while af-keys is unavailable or the client
   * throttle trips. Any definitive inactive or kill-switch answer evicts it at
   * once; `force: true` calls never get stale answers; a stale answer never
   * outlives the key's `expiresAt` (an unparseable `expiresAt` gets no stale
   * answer; see the `expires_at` wire contract). Default
   * {@link DEFAULT_INTROSPECTION_STALE_IF_ERROR_MS}; 0 disables; NaN or a
   * non-number becomes 0 with a `warn`; negative becomes 0. Clamped so
   * `ttlMs + staleIfErrorMs <= MAX_INTROSPECTION_STALENESS_MS` for every value.
   */
  staleIfErrorMs?: number;
  /** Per-key introspection requests per minute; <= 0 or Infinity disables (default 60). */
  introspectionRpm?: number;
  /** Per-request introspection timeout in milliseconds (default 5000, capped at 30000). */
  timeoutMs?: number;
  /** Retries after a retryable failure (timeout, network, 408, 429, 5xx); default 1, capped at 3. */
  maxRetries?: number;
  /** Jitter range `[min, max]` in milliseconds before a retry (default `[50, 250]`). */
  retryJitterMs?: readonly [number, number];
  /** Injectable fetch for tests. */
  fetch?: typeof fetch;
  /**
   * Time source in epoch ms (default `Date.now`). Read at call start and again
   * after the upstream call, so expiry passing mid-fetch is denied. A per-call
   * `now` pins one call's time instead.
   */
  clock?: () => number;
  /** Injectable delay for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable `[0, 1)` random source for retry jitter (tests). */
  random?: () => number;
  /**
   * Whether wildcard (`'*'`) entries in `serviceGrants` from af-keys are
   * accepted for any service. Defaults to `false`: wildcard grants are dropped
   * and logged via `warn`.
   */
  acceptWildcardGrants?: boolean;
  /**
   * Sink for operator-facing warnings: introspect token rejected (at most once
   * per minute per client instance) and a reduced `ttlMs` (once at
   * construction). Messages never contain token or key values. Defaults to
   * `console.error`.
   */
  warn?: (message: string) => void;
}

/**
 * Default stale-if-error grace (30s). With the 30s positive TTL a consumer
 * accepts a revoked key for at most 60s, the worst-case bound in the af-keys
 * revocation and cache contract.
 */
export const DEFAULT_INTROSPECTION_STALE_IF_ERROR_MS = 30_000;
/**
 * Absolute cap (60s) on how long an active answer is accepted after the start
 * of the introspection request that produced it: the worst-case revocation
 * latency in the af-keys revocation and cache contract. `ttlMs` is reduced to
 * it, and `staleIfErrorMs` is clamped so `ttlMs + staleIfErrorMs` never exceeds it.
 */
export const MAX_INTROSPECTION_STALENESS_MS = 60_000;
/** Retry-After (seconds) reported for unavailability without an upstream hint. */
export const DEFAULT_INTROSPECTION_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

const DEFAULT_CACHE_MAX_ENTRIES = 1000;
const DEFAULT_NEGATIVE_TTL_MS = 0;
const DEFAULT_INTROSPECTION_RPM = 60;
const DEFAULT_MAX_RETRIES = 1;
const MAX_RETRIES_CAP = 3;
const MAX_INTROSPECTION_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_JITTER_MS: readonly [number, number] = [50, 250];
const MAX_UPSTREAM_RETRY_AFTER_SECONDS = 60;

const INTROSPECT_AUTH_WARNING_INTERVAL_MS = 60_000;

/** @internal Cache entry of {@link createAfKeysClient}; exported for layer tests only. */
export interface CachedIntrospection {
  value: AfKeysActiveIntrospection | AfKeysInactiveIntrospection;
  /** Parsed key expiry (epoch ms), when af-keys sent a valid one. */
  keyExpiryMs?: number;
  /** af-keys sent an `expires_at` that is neither null nor ISO-8601: never serve stale. */
  expiryInvalid: boolean;
  /** End of the fresh window. */
  expiresAt: number;
  /** End of the stale-if-error window (>= expiresAt). */
  staleUntil: number;
}

/** Exact `Date.prototype.toISOString()` shape: `YYYY-MM-DDTHH:mm:ss.sssZ`. */
/** @internal Exported for the shape-guard test only; not re-exported from the package. */
export const TO_ISO_STRING_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

interface ParsedExpiry {
  keyExpiryMs?: number;
  expiryInvalid: boolean;
}

/**
 * Wire contract: af-keys sends `expires_at` exactly as `Date.prototype.toISOString()`
 * produces it (`YYYY-MM-DDTHH:mm:ss.sssZ`: uppercase `T` and `Z`, exactly three
 * fractional digits, no offset) or `null`, or omits it. `null`/absent means no
 * expiry. A string is valid only if it round-trips:
 * `new Date(Date.parse(raw)).toISOString() === raw`, which rejects impossible
 * dates such as `2030-02-30` or `24:00`. Anything else is invalid
 * (`invalid_expiry`).
 */
function parseExpiry(raw: unknown): ParsedExpiry {
  if (raw === undefined || raw === null) return { expiryInvalid: false };
  if (typeof raw !== 'string' || !TO_ISO_STRING_SHAPE.test(raw)) return { expiryInvalid: true };
  const ms = Date.parse(raw);
  // Round trip rejects calendar-impossible values that Date.parse normalizes.
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== raw) return { expiryInvalid: true };
  return { keyExpiryMs: ms, expiryInvalid: false };
}

/**
 * Denies an active answer whose expiry is invalid or at/before `nowMs`
 * (inclusive, like af-keys). Inactive answers pass through unchanged.
 */
function enforceExpiry(
  value: AfKeysActiveIntrospection | AfKeysInactiveIntrospection,
  expiry: ParsedExpiry,
  nowMs: number,
): AfKeysActiveIntrospection | AfKeysInactiveIntrospection {
  if (value.status !== 'active') return value;
  let reason: AfKeysInactiveReason | undefined;
  if (expiry.expiryInvalid) reason = 'invalid_expiry';
  else if (expiry.keyExpiryMs !== undefined && !(nowMs < expiry.keyExpiryMs)) reason = 'expired';
  if (!reason) return value;
  return {
    status: 'inactive',
    active: false,
    inactiveReason: reason,
    killSwitch: false,
    grants: [],
    scopes: [],
    subject: value.subject,
    tenantId: value.tenantId,
    expiresAt: value.expiresAt,
  };
}

/**
 * @internal Fresh and stale windows for a new cache entry, or `null` when it
 * must not be cached. TTL counts from the request start; an active entry never
 * outlives the key expiry, fresh or stale.
 */
export function cacheEntryWindow(input: {
  active: boolean;
  startMs: number;
  ttlMs: number;
  negativeTtlMs: number;
  staleIfErrorMs: number;
  keyExpiryMs?: number;
}): { expiresAt: number; staleUntil: number } | null {
  const entryTtl = input.active ? input.ttlMs : input.negativeTtlMs;
  if (!(entryTtl > 0)) return null;
  const keyLimit = input.active && input.keyExpiryMs !== undefined ? input.keyExpiryMs : Number.POSITIVE_INFINITY;
  const expiresAt = Math.min(input.startMs + entryTtl, keyLimit);
  const staleUntil = input.active ? Math.min(expiresAt + input.staleIfErrorMs, keyLimit) : expiresAt;
  return { expiresAt, staleUntil };
}

/**
 * @internal Answer for a fresh cache hit at `nowMs`, or `undefined` on a miss.
 * Re-enforces the key expiry on every hit (fails closed on NaN).
 */
export function freshCacheHit(
  entry: CachedIntrospection,
  nowMs: number,
): AfKeysActiveIntrospection | AfKeysInactiveIntrospection | undefined {
  if (!(nowMs < entry.expiresAt)) return undefined;
  return enforceExpiry(entry.value, entry, nowMs);
}

/**
 * @internal Bounded stale copy of an active entry at `nowMs`, or `undefined`.
 * Checks the stale window and the key expiry itself (fails closed on NaN).
 */
export function staleCacheAnswer(entry: CachedIntrospection, nowMs: number): AfKeysActiveIntrospection | undefined {
  if (entry.value.status !== 'active' || !(nowMs < entry.staleUntil)) return undefined;
  if (entry.expiryInvalid) return undefined;
  if (entry.keyExpiryMs !== undefined && !(nowMs < entry.keyExpiryMs)) return undefined;
  return { ...entry.value, stale: true };
}

const DENIAL_FLAGS = ['revoked', 'revocation', 'kill_switch', 'killSwitch', 'disabled'] as const;

/** True when any denial flag is present with a non-boolean value (absent and `false` are fine). */
function hasMalformedDenialFlag(record: Record<string, unknown>): boolean {
  return DENIAL_FLAGS.some((flag) => Object.hasOwn(record, flag) && typeof record[flag] !== 'boolean');
}

function normalizeIntrospection(
  raw: Record<string, unknown>,
  service: string | undefined,
  expiry: ParsedExpiry,
  acceptWildcardGrants = false,
  warn?: (message: string) => void,
): AfKeysActiveIntrospection | AfKeysInactiveIntrospection {
  const data = raw;
  const revoked = data.revoked === true || data.revocation === true;
  const killSwitch = data.kill_switch === true || data.killSwitch === true || data.disabled === true;
  const active = data.active === true && !revoked && !killSwitch;
  const serviceGrants = data.serviceGrants ?? data.service_grants
    ?? (typeof data.grants === 'object' && data.grants !== null && !Array.isArray(data.grants) ? data.grants : undefined);
  const scoped = serviceGrants !== undefined;
  let grants: string[];
  if (scoped) {
    if (service && typeof serviceGrants === 'object' && serviceGrants !== null) {
      const map = serviceGrants as Record<string, unknown>;
      const serviceRaw = Object.hasOwn(map, service) ? map[service] : [];
      const serviceList = Array.isArray(serviceRaw)
        ? serviceRaw.filter((item): item is string => typeof item === 'string')
        : [];
      const wildcardRaw = service !== '*' && Object.hasOwn(map, '*') ? map['*'] : undefined;
      const wildcardList = Array.isArray(wildcardRaw)
        ? wildcardRaw.filter((item): item is string => typeof item === 'string')
        : [];
      if (wildcardList.length > 0) {
        if (acceptWildcardGrants) {
          grants = [...new Set([...serviceList, ...wildcardList])];
        } else {
          warn?.(`[af-keys] dropped wildcard ('*') grants for service ${service} (acceptWildcardGrants is disabled)`);
          grants = serviceList;
        }
      } else {
        grants = serviceList;
      }
    } else {
      grants = [];
    }
  } else {
    const selected = data.grants ?? data.scopes;
    grants = Array.isArray(selected) ? selected.filter((item): item is string => typeof item === 'string') : [];
  }
  const rawKeyId = typeof data.key_id === 'string' ? data.key_id : typeof data.keyId === 'string' ? data.keyId : undefined;
  const keyId = rawKeyId && rawKeyId.trim().length > 0 ? rawKeyId.trim() : undefined;
  const fields = {
    grants,
    scopes: scoped ? grants : Array.isArray(data.scopes) ? data.scopes.filter((item): item is string => typeof item === 'string') : undefined,
    subject: typeof data.subject === 'string' ? data.subject : undefined,
    role: typeof data.role === 'string' ? data.role : undefined,
    groups: Array.isArray(data.groups) ? data.groups.filter((item): item is string => typeof item === 'string') : undefined,
    tenantId: normalizeTenantId(
      typeof data.tenant_id === 'string' ? data.tenant_id : typeof data.tenantId === 'string' ? data.tenantId : undefined,
    ),
    ...(keyId !== undefined ? { keyId } : {}),
    // Expose only a valid ISO-8601 expiry; invalid values are never surfaced.
    expiresAt: expiry.keyExpiryMs !== undefined && typeof data.expires_at === 'string' ? data.expires_at : undefined,
  };
  return active
    ? { status: 'active', active: true, killSwitch: false, ...fields }
    : { status: 'inactive', active: false, killSwitch, ...fields };
}

function unavailableResult(unavailable: AfKeysUnavailable, throttled = false): AfKeysUnavailableIntrospection {
  return throttled
    ? { status: 'unavailable', active: false, throttled: true, unavailable }
    : { status: 'unavailable', active: false, unavailable };
}

/** Parses a delta-seconds `Retry-After` header into `[1, 60]`, or undefined. */
function parseRetryAfter(header: string | null): number | undefined {
  if (!header || !/^\s*\d+\s*$/.test(header)) return undefined;
  const seconds = Number.parseInt(header, 10);
  return Math.min(MAX_UPSTREAM_RETRY_AFTER_SECONDS, Math.max(1, seconds));
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** What one upstream resolution hands to the caller and to single-flight joiners. */
interface SharedOutcome {
  result: AfKeysIntrospectionResult;
  expiry?: ParsedExpiry;
  unavailable?: AfKeysUnavailable;
}

type AttemptOutcome =
  | { kind: 'answer'; value: AfKeysActiveIntrospection | AfKeysInactiveIntrospection; expiry: ParsedExpiry }
  | { kind: 'unavailable'; unavailable: AfKeysUnavailable; retryable: boolean };

/**
 * Creates an `af_live_*` introspection client with a bounded short-TTL cache.
 *
 * Results are tri-state (`status`): a definitive `active` / `inactive` answer
 * from af-keys, or `unavailable` when af-keys gave none (timeout, transport
 * error, non-2xx, unparseable body, or the client throttle). `unavailable`
 * always has `active: false` (fail closed) and is never cached. Retryable
 * failures are retried `maxRetries` times after a jittered delay. Concurrent
 * misses for one key and service share a single upstream call.
 */
export function createAfKeysClient(options: AfKeysClientOptions): AfKeysTriStateClient {
  const fetchImpl = options.fetch ?? fetch;
  const clock = options.clock ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.error(message));
  /**
   * Reads a numeric option. `undefined` -> `fallback` silently; a non-number
   * or NaN -> `invalid` with a warning naming the option. NaN never reaches a
   * comparison below.
   */
  const numberOption = (name: string, value: unknown, fallback: number, invalid = fallback): number => {
    if (value === undefined) return fallback;
    if (typeof value === 'number' && !Number.isNaN(value)) return value;
    warn(`[af-keys] introspection option ${name} is not a number; using ${invalid}`);
    return invalid;
  };
  /** Like {@link numberOption} but also replaces non-finite or out-of-range values. */
  const finiteOption = (name: string, value: unknown, fallback: number, accept: (n: number) => boolean): number => {
    const read = numberOption(name, value, fallback);
    if (Number.isFinite(read) && accept(read)) return read;
    warn(`[af-keys] introspection option ${name} is out of range; using ${fallback}`);
    return fallback;
  };

  // Invalid ttlMs falls back to the 30s default; Infinity or > 60s is reduced to
  // the revocation bound; negative means no positive caching.
  const configuredTtl = Math.max(0, numberOption('ttlMs', options.ttlMs, DEFAULT_INTROSPECTION_TTL_MS));
  const ttl = Math.min(configuredTtl, MAX_INTROSPECTION_STALENESS_MS);
  if (configuredTtl > MAX_INTROSPECTION_STALENESS_MS) {
    warn(
      `[af-keys] introspection ttlMs ${configuredTtl} exceeds the revocation bound; `
        + `using ${MAX_INTROSPECTION_STALENESS_MS} (MAX_INTROSPECTION_STALENESS_MS)`,
    );
  }
  let timeoutMs = finiteOption('timeoutMs', options.timeoutMs, DEFAULT_INTROSPECTION_TIMEOUT_MS, (n) => n > 0);
  if (timeoutMs > MAX_INTROSPECTION_TIMEOUT_MS) {
    warn(`[af-keys] introspection option timeoutMs ${timeoutMs} is too large; using ${MAX_INTROSPECTION_TIMEOUT_MS}`);
    timeoutMs = MAX_INTROSPECTION_TIMEOUT_MS;
  }
  const maxEntries = Math.max(
    1,
    Math.trunc(finiteOption('maxEntries', options.maxEntries, DEFAULT_CACHE_MAX_ENTRIES, () => true)),
  );
  // Negative caching only ever extends a denial; bound it like positive caching.
  const negativeTtlMs = Math.min(
    Math.max(0, numberOption('negativeTtlMs', options.negativeTtlMs, DEFAULT_NEGATIVE_TTL_MS)),
    MAX_INTROSPECTION_STALENESS_MS,
  );
  // Invalid staleIfErrorMs falls back to 0 (no stale answers, fail closed).
  // Clamp against the clamped ttl so ttl + stale stays within the 60s bound.
  const staleIfErrorMs = Math.min(
    Math.max(0, numberOption('staleIfErrorMs', options.staleIfErrorMs, DEFAULT_INTROSPECTION_STALE_IF_ERROR_MS, 0)),
    Math.max(0, MAX_INTROSPECTION_STALENESS_MS - ttl),
  );
  // <= 0 or Infinity disables the throttle; NaN or non-number uses the default.
  const introspectionRpm = numberOption('introspectionRpm', options.introspectionRpm, DEFAULT_INTROSPECTION_RPM);
  const maxRetries = Math.min(
    MAX_RETRIES_CAP,
    Math.max(0, Math.trunc(finiteOption('maxRetries', options.maxRetries, DEFAULT_MAX_RETRIES, () => true))),
  );
  const jitterOption = options.retryJitterMs;
  let [jitterMin, jitterMax] = DEFAULT_RETRY_JITTER_MS;
  if (jitterOption !== undefined) {
    const [low, high] = Array.isArray(jitterOption) ? jitterOption : [];
    if (
      typeof low === 'number' && typeof high === 'number'
      && Number.isFinite(low) && Number.isFinite(high) && low >= 0 && high >= low
    ) {
      [jitterMin, jitterMax] = [low, high];
    } else {
      warn(`[af-keys] introspection option retryJitterMs is invalid; using [${jitterMin}, ${jitterMax}]`);
    }
  }
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;
  let lastAuthWarningAt = Number.NEGATIVE_INFINITY;
  const cache = new Map<string, CachedIntrospection>();
  const inflight = new Map<string, Promise<SharedOutcome>>();
  const throttle = new RateLimiter(60_000);
  const endpoint = options.url.replace(/\/+$/, '');

  const sweepExpired = (nowMs: number): void => {
    for (const [key, entry] of cache) {
      if (!(nowMs < entry.staleUntil)) cache.delete(key);
    }
  };

  const remember = (
    cacheKey: string,
    value: AfKeysActiveIntrospection | AfKeysInactiveIntrospection,
    expiry: ParsedExpiry,
    startMs: number,
    doneMs: number,
  ): void => {
    // Any definitive answer replaces the previous entry, so a revoked or
    // kill-switched key can never be resurrected from a stale positive entry.
    cache.delete(cacheKey);
    sweepExpired(doneMs);
    // TTL counts from the request start (conservative: the 60s bound holds from
    // when the answer was requested); skip entries already over when the fetch ends.
    const window = cacheEntryWindow({
      active: value.active,
      startMs,
      ttlMs: ttl,
      negativeTtlMs,
      staleIfErrorMs,
      keyExpiryMs: expiry.keyExpiryMs,
    });
    if (!window || !(doneMs < window.expiresAt)) return;
    cache.set(cacheKey, { value, ...window, ...expiry });
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  /** Last active answer still inside its stale window and before key expiry. */
  const staleActive = (cacheKey: string, nowMs: number): AfKeysActiveIntrospection | undefined => {
    const entry = cache.get(cacheKey);
    return entry ? staleCacheAnswer(entry, nowMs) : undefined;
  };

  const resolveIntrospectToken = (service: string | undefined): string | undefined => {
    if (service !== undefined && options.serviceTokens) {
      if (!Object.hasOwn(options.serviceTokens, service)) return undefined;
      const token = options.serviceTokens[service]?.trim();
      return token && token.length > 0 ? token : undefined;
    }
    const token = options.introspectToken?.trim();
    return token && token.length > 0 ? token : undefined;
  };

  const attempt = async (
    payload: { token: string } | { keyId: string },
    service: string | undefined,
  ): Promise<AttemptOutcome> => {
    const bearer = resolveIntrospectToken(service);
    if (!bearer) {
      return {
        kind: 'unavailable',
        retryable: false,
        unavailable: {
          reason: 'introspect_auth_failed',
          retryAfter: DEFAULT_INTROSPECTION_UNAVAILABLE_RETRY_AFTER_SECONDS,
        },
      };
    }
    let response: Response;
    try {
      response = await fetchImpl(`${endpoint}/api/keys/introspect`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return {
        kind: 'unavailable',
        retryable: true,
        unavailable: {
          reason: isTimeoutError(error) ? 'timeout' : 'network',
          retryAfter: DEFAULT_INTROSPECTION_UNAVAILABLE_RETRY_AFTER_SECONDS,
        },
      };
    }
    if (!response.ok) {
      // Release the body without waiting: cancel() can stay pending (e.g. on a
      // tee'd stream) and must never delay the auth decision.
      response.body?.cancel().catch(() => undefined);
      const throttledUpstream = response.status === 429;
      const authFailed = response.status === 401 || response.status === 403;
      return {
        kind: 'unavailable',
        retryable: isRetryableStatus(response.status),
        unavailable: {
          reason: authFailed ? 'introspect_auth_failed' : throttledUpstream ? 'upstream_throttled' : 'upstream_status',
          upstreamStatus: response.status,
          retryAfter: parseRetryAfter(response.headers.get('retry-after')) ?? DEFAULT_INTROSPECTION_UNAVAILABLE_RETRY_AFTER_SECONDS,
        },
      };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      return {
        kind: 'unavailable',
        retryable: isTimeoutError(error),
        unavailable: {
          reason: isTimeoutError(error) ? 'timeout' : 'invalid_response',
          retryAfter: DEFAULT_INTROSPECTION_UNAVAILABLE_RETRY_AFTER_SECONDS,
        },
      };
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return {
        kind: 'unavailable',
        retryable: false,
        unavailable: { reason: 'invalid_response', retryAfter: DEFAULT_INTROSPECTION_UNAVAILABLE_RETRY_AFTER_SECONDS },
      };
    }
    const record = body as Record<string, unknown>;
    // A definitive answer carries a boolean `active`; anything else is a malformed
    // upstream reply and must read as unavailable (503), never as a revoked key (401).
    // A denial flag that is present but not a boolean is equally malformed: honoring
    // it only when `=== true` would authenticate a revoked or kill-switched key.
    if (typeof record.active !== 'boolean' || hasMalformedDenialFlag(record)) {
      return {
        kind: 'unavailable',
        retryable: false,
        unavailable: { reason: 'invalid_response', retryAfter: DEFAULT_INTROSPECTION_UNAVAILABLE_RETRY_AFTER_SECONDS },
      };
    }
    const expiry = parseExpiry(record.expires_at);
    return {
      kind: 'answer',
      value: normalizeIntrospection(record, service, expiry, options.acceptWildcardGrants === true, warn),
      expiry,
    };
  };

  const resolve = async (
    payload: { token: string } | { keyId: string },
    service: string | undefined,
  ): Promise<AttemptOutcome> => {
    let outcome = await attempt(payload, service);
    for (let retry = 0; retry < maxRetries && outcome.kind === 'unavailable' && outcome.retryable; retry += 1) {
      const span = Math.max(0, jitterMax - jitterMin);
      await sleep(Math.round(jitterMin + random() * span));
      outcome = await attempt(payload, service);
    }
    return outcome;
  };

  /** Re-evaluates a single-flight result for a joining caller at `atMs`. */
  const settleShared = (shared: SharedOutcome, cacheKey: string, atMs: number): AfKeysIntrospectionResult => {
    const { result } = shared;
    if (result.status === 'active' && result.stale) {
      return staleActive(cacheKey, atMs) || unavailableResult(shared.unavailable ?? {
        reason: 'network',
        retryAfter: DEFAULT_INTROSPECTION_UNAVAILABLE_RETRY_AFTER_SECONDS,
      });
    }
    if (result.status === 'active' && shared.expiry) return enforceExpiry(result, shared.expiry, atMs);
    return result;
  };

  const runIntrospection = async (
    payload: { token: string } | { keyId: string },
    cacheKey: string,
    throttleKey: string,
    service: string | undefined,
    callOptions: AfKeysIntrospectOptions,
  ): Promise<AfKeysIntrospectionResult> => {
    // A finite per-call `now` pins this call's time; otherwise read the clock
    // again after every await so expiry is never judged with a stale reading.
    const fixedNow = typeof callOptions.now === 'number' && Number.isFinite(callOptions.now) ? callOptions.now : undefined;
    const readNow = (): number => {
      if (fixedNow !== undefined) return fixedNow;
      const value = clock();
      return Number.isFinite(value) ? value : Date.now();
    };
    const nowMs = readNow();
    const force = callOptions.force === true;
    sweepExpired(nowMs);
    if (!force) {
      const cached = cache.get(cacheKey);
      const hit = cached ? freshCacheHit(cached, nowMs) : undefined;
      if (cached && hit) {
        cache.delete(cacheKey);
        // Defensive: entries are capped at the key expiry, so a hit should
        // never be denied here; if it is, drop the entry.
        if (hit.status === cached.value.status) cache.set(cacheKey, cached);
        return hit;
      }
      // Share one upstream call between concurrent misses (not for forced
      // calls), but judge the shared answer with this caller's own time.
      const pending = inflight.get(cacheKey);
      if (pending) {
        const shared = await pending;
        return settleShared(shared, cacheKey, Math.max(nowMs, readNow()));
      }
    }
    const admission = throttle.check(throttleKey, introspectionRpm, nowMs);
    if (!admission.allowed) {
      return (!force && staleActive(cacheKey, nowMs))
        || unavailableResult({ reason: 'throttled', retryAfter: admission.info?.retryAfter ?? 1 }, true);
    }
    const run = (async (): Promise<SharedOutcome> => {
      const outcome = await resolve(payload, service);
      const doneMs = Math.max(nowMs, readNow());
      if (outcome.kind === 'answer') {
        const value = enforceExpiry(outcome.value, outcome.expiry, doneMs);
        remember(cacheKey, value, outcome.expiry, nowMs, doneMs);
        return { result: value, expiry: outcome.expiry };
      }
      if (outcome.unavailable.reason === 'introspect_auth_failed'
        && doneMs - lastAuthWarningAt >= INTROSPECT_AUTH_WARNING_INTERVAL_MS) {
        lastAuthWarningAt = doneMs;
        const statusNote = outcome.unavailable.upstreamStatus !== undefined
          ? `HTTP ${outcome.unavailable.upstreamStatus}`
          : 'missing credential';
        warn(
          `[af-keys] introspection endpoint rejected this service's credential (${statusNote}); `
            + 'every af_live_* request is answered 503 until AF_KEYS_INTROSPECT_TOKEN is fixed',
        );
      }
      // Fail closed: no definitive answer never authorizes, except a bounded
      // stale copy of a definitive active answer for non-forced calls.
      const stale = force ? undefined : staleActive(cacheKey, doneMs);
      return { result: stale || unavailableResult(outcome.unavailable), unavailable: outcome.unavailable };
    })();
    if (force) return (await run).result;
    inflight.set(cacheKey, run);
    try {
      return (await run).result;
    } finally {
      if (inflight.get(cacheKey) === run) inflight.delete(cacheKey);
    }
  };

  return {
    async introspect(key: string, callOptions: AfKeysIntrospectOptions = {}): Promise<AfKeysIntrospectionResult> {
      const service = callOptions.service ?? options.service;
      const tokenHash = hashApiKey(key);
      const cacheKey = JSON.stringify([tokenHash, service]);
      return runIntrospection({ token: key }, cacheKey, tokenHash, service, callOptions);
    },
    async introspectByKeyId(keyId: string, callOptions: AfKeysIntrospectOptions = {}): Promise<AfKeysIntrospectionResult> {
      const trimmed = typeof keyId === 'string' ? keyId.trim() : '';
      if (trimmed.length === 0) {
        return { status: 'inactive', active: false, grants: [] };
      }
      const service = callOptions.service ?? options.service;
      const cacheKey = JSON.stringify(['keyId', trimmed, service]);
      return runIntrospection({ keyId: trimmed }, cacheKey, `keyId:${trimmed}`, service, callOptions);
    },
  };
}

/** A service-layer denial derived from an introspection result. */
export interface AfKeysIntrospectionFailure {
  status: 401 | 403 | 429 | 503;
  code: 'revoked' | 'expired' | 'invalid_expiry' | 'kill_switch' | 'rate_limited' | 'introspection_unavailable';
  message: string;
  retryAfter?: number;
}

/**
 * Maps an introspection result to the HTTP denial a service should return, or
 * `null` when the key is definitively active. Use this instead of checking
 * `active` alone so an unavailable introspector yields 503 + Retry-After (429
 * when throttled) rather than 401, which signals a bad credential.
 * Fails closed: anything other than a definitive active answer is a denial.
 */
export function afKeysIntrospectionFailure(central: AfKeysIntrospection): AfKeysIntrospectionFailure | null {
  if (central.throttled === true) {
    return {
      status: 429,
      code: 'rate_limited',
      message: 'API key introspection rate limit exceeded',
      retryAfter: central.unavailable?.retryAfter ?? 1,
    };
  }
  if (central.status === 'unavailable') {
    return {
      status: 503,
      code: 'introspection_unavailable',
      message: 'API key introspection is temporarily unavailable; retry later',
      retryAfter: central.unavailable?.retryAfter ?? DEFAULT_INTROSPECTION_UNAVAILABLE_RETRY_AFTER_SECONDS,
    };
  }
  if (central.killSwitch) {
    return { status: 403, code: 'kill_switch', message: 'API key has been disabled centrally' };
  }
  if (central.active !== true || (central.status !== undefined && central.status !== 'active')) {
    if (central.inactiveReason === 'expired') return { status: 401, code: 'expired', message: 'API key has expired' };
    if (central.inactiveReason === 'invalid_expiry') {
      return { status: 401, code: 'invalid_expiry', message: 'API key expiry is invalid' };
    }
    return { status: 401, code: 'revoked', message: 'API key is invalid or revoked' };
  }
  return null;
}

const MAX_ENV_CLIENT_CACHE = 64;
const envAfKeysClients = new Map<string, AfKeysTriStateClient>();
const envClientFnIds = new WeakMap<object, number>();
let nextEnvClientFnId = 1;

function envClientConfigKey(config: AfKeysClientOptions): string {
  const entries = Object.keys(config)
    .sort()
    .flatMap((key): Array<[string, unknown]> => {
      const value = config[key as keyof AfKeysClientOptions];
      if (value === undefined) return [];
      if (key === 'serviceTokens' && typeof value === 'object' && value !== null) {
        return [[key, Object.entries(value as Record<string, string>).sort(([a], [b]) => a.localeCompare(b))]];
      }
      if (typeof value === 'function' || (typeof value === 'object' && value !== null && !Array.isArray(value))) {
        let id = envClientFnIds.get(value);
        if (id === undefined) {
          id = nextEnvClientFnId++;
          envClientFnIds.set(value, id);
        }
        return [[key, `ref:${id}`]];
      }
      return [[key, value]];
    });
  return createHash('sha256').update(JSON.stringify(entries), 'utf8').digest('hex');
}

/**
 * Reads `AF_KEYS_URL` + per-service `AF_KEYS_INTROSPECT_TOKEN` (or
 * `overrides.introspectToken` / `overrides.serviceTokens`), returning `null`
 * when unset. Returns one shared client instance per configuration.
 */
export function getEnvAfKeysClient(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<AfKeysClientOptions> = {},
): AfKeysTriStateClient | null {
  const url = getEnvOrFile('AF_KEYS_URL', env)?.trim();
  const introspectToken = getEnvOrFile('AF_KEYS_INTROSPECT_TOKEN', env)?.trim();
  if (!url || (!introspectToken && !overrides.introspectToken && !overrides.serviceTokens)) return null;
  const config: AfKeysClientOptions = {
    url,
    ...(introspectToken ? { introspectToken } : {}),
    ...overrides,
  };
  const key = envClientConfigKey(config);
  const existing = envAfKeysClients.get(key);
  if (existing) return existing;
  const client = createAfKeysClient(config);
  if (envAfKeysClients.size >= MAX_ENV_CLIENT_CACHE) {
    const oldest = envAfKeysClients.keys().next().value;
    if (oldest !== undefined) envAfKeysClients.delete(oldest);
  }
  envAfKeysClients.set(key, client);
  return client;
}

/** Normalized refusal reason returned on a failed {@link ApiKeyAuthResult}. */
export type ApiKeyRejectionReason =
  | 'introspection_throttled'
  | 'key_limit'
  | 'expired'
  | 'revoked'
  | 'owner_inactive'
  | 'insufficient_scope'
  | 'unknown'
  | 'unavailable';

export type ApiKeyAuthResult =
  | {
      ok: true;
      authMethod: 'api_key' | 'af_keys';
      keyId?: string;
      subject?: string;
      role?: string;
      groups?: string[];
      /** Tenant scope resolved from the key; defaults to `'default'`. */
      tenantId: string;
      grants: string[];
      scopes: string[];
      rateLimit?: RateLimitInfo;
    }
  | {
      ok: false;
      status: 401 | 403 | 429 | 503;
      code: string;
      reason: ApiKeyRejectionReason;
      message: string;
      retryAfter?: number;
    };

/** Request headers an API key may be presented in. Order sets precedence. */
export type ApiKeyHeader = 'bearer' | 'x-api-key';

export const DEFAULT_API_KEY_HEADERS: readonly ApiKeyHeader[] = ['bearer'];

/**
 * In-process lookup of an `af_live_*` key, for the service that owns the key
 * database and must not introspect itself over HTTP. Return `null` for an
 * unknown key. An active answer must carry only the grants and scopes that
 * apply to `options.service`; `expiresAt` uses the `toISOString()` shape.
 */
export type AfKeyResolver = (key: string, options: { service: string }) => Promise<AfKeysIntrospection | null>;

export interface ApiKeyAuthOptions {
  /** Service name; used to validate `<svc>_live_*` keys. */
  service: string;
  /**
   * Accepted prefixes for service-local keys. Defaults to `[`${service}_live_`]`
   * when omitted.
   */
  localKeyPrefixes?: readonly string[];
  /**
   * Hash functions tried in order when matching a local key against stored
   * `keyHash` values. Defaults to `[sha256]`.
   */
  hashers?: readonly ApiKeyHasher[];
  /** Accepted credential headers; defaults to `['bearer']`. */
  headers?: readonly ApiKeyHeader[];
  store?: ApiKeyStore;
  /** Central introspector for `af_live_*` keys. */
  afKeys?: AfKeysClient | null;
  /** Resolves `af_live_*` keys in-process; when set, `afKeys` is not called. */
  resolveAfKey?: AfKeyResolver;
  /** Rate limiter instance; defaults to a fresh per-authenticator limiter. */
  rateLimiter?: RateLimiter | AsyncRateLimiter;
  onStoreError?: OnStoreError;
  rateLimitWindowMs?: number;
  /**
   * How local-store grants combine with central af-keys grants for `af_live_*`
   * keys. `intersect` (default) keeps only grants present in both, so central
   * authority is a hard ceiling and a local row can never widen a central key.
   * `additive` trusts the local store to extend central grants.
   */
  grantMode?: 'additive' | 'intersect';
  /**
   * Optional required scopes; checked after key/revocation/expiry/owner-active/grant
   * resolution and before rate limiting or `touchLastUsed`.
   */
  requiredScopes?: readonly string[];
  /**
   * How `requiredScopes` are matched against the key's grants and scopes: a
   * matcher function, or options for `createScopeMatcher` (e.g. `aliases`).
   * Defaults to exact match plus `admin`/`*`. It does not change how
   * `grantMode` combines local and central grants.
   */
  scopeMatcher?: McpScopeMatcher | McpScopeMatcherOptions;
  /**
   * Optional hook to supply extra local grants for the resolved key. For `af_live_*`
   * keys, unioned with `localRecord?.grants` and combined with central grants/scopes
   * per `grantMode`. For local keys, unioned with `record.grants`.
   */
  extraLocalGrants?: (context: {
    token: string;
    central?: AfKeysActiveIntrospection;
    localRecord?: ApiKeyRecord;
  }) => Promise<readonly string[] | undefined> | readonly string[] | undefined;
  /**
   * Optional mapper called before returning an `{ ok: true }` result so callers
   * can transform key, actor, or role fields.
   */
  mapResult?: (
    result: Extract<ApiKeyAuthResult, { ok: true }>,
    context: { central?: AfKeysActiveIntrospection; localRecord?: ApiKeyRecord },
  ) => Promise<ApiKeyAuthResult> | ApiKeyAuthResult;
  onTouchError?: (error: unknown) => void;
  now?: () => number;
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? (match[1] as string) : null;
}

const SINGLE_TOKEN = /^\S+$/;

function apiKeyToken(request: Request): string | null {
  const header = request.headers.get('x-api-key')?.trim();
  if (!header || !SINGLE_TOKEN.test(header)) return null;
  return header;
}

/** Extracts the credential from the first accepted header that carries one. */
function requestApiKey(request: Request, headers: readonly ApiKeyHeader[]): string | null {
  for (const header of headers) {
    const token = header === 'bearer' ? bearerToken(request) : apiKeyToken(request);
    if (token) return token;
  }
  return null;
}

function isAfKey(key: string): boolean {
  return /^af_live_[A-Za-z0-9_-]+$/.test(key);
}

function isServiceKey(key: string, service: string, localKeyPrefixes?: readonly string[]): boolean {
  const prefixes = localKeyPrefixes ?? [`${service}_live_`];
  return prefixes.some((prefix) => prefix.length > 0 && key.startsWith(prefix));
}

function isRevoked(record: ApiKeyRecord): boolean {
  if (!record.revokedAt) return false;
  return record.revokedAt instanceof Date ? record.revokedAt.getTime() <= Date.now() : true;
}

function isExpired(record: ApiKeyRecord, nowMs: number): boolean {
  if (record.expiresAt === undefined || record.expiresAt === null) return false;
  const ms = record.expiresAt instanceof Date ? record.expiresAt.getTime() : Date.parse(record.expiresAt);
  return !Number.isFinite(ms) || ms <= nowMs;
}

function isOwnerInactive(record: ApiKeyRecord): boolean {
  return record.ownerActive === false;
}

function matchHashedRecord(
  records: readonly ApiKeyRecord[],
  token: string,
  hashers: readonly ApiKeyHasher[],
): ApiKeyRecord | undefined {
  for (const hasher of hashers) {
    const digest = hasher(token);
    const candidate = records.find((record) => timingSafeEqualString(record.keyHash, digest));
    if (candidate) return candidate;
  }
  return undefined;
}

async function findLocalRecord(
  store: ApiKeyStore,
  token: string,
  hashers: readonly ApiKeyHasher[],
): Promise<ApiKeyRecord | undefined> {
  if (store.findByHash) {
    for (const hasher of hashers) {
      const digest = hasher(token);
      const candidate = await store.findByHash(digest);
      if (candidate && timingSafeEqualString(candidate.keyHash, digest)) return candidate;
    }
    return undefined;
  }
  if (store.findByPrefix) {
    const primaryPrefix = keyPrefix(token);
    const records = (await store.findByPrefix(primaryPrefix)) ?? [];
    const matched = matchHashedRecord(records, token, hashers);
    if (matched) return matched;

    const legacyPrefix = token.slice(0, Math.min(DEFAULT_KEY_PREFIX_LENGTH, token.length));
    if (legacyPrefix !== primaryPrefix) {
      const legacyRecords = (await store.findByPrefix(legacyPrefix)) ?? [];
      return matchHashedRecord(legacyRecords, token, hashers);
    }
  }
  return undefined;
}

function mergeLocalGrants(
  base: readonly string[] | null | undefined,
  extra: readonly string[] | undefined,
): string[] {
  return [...new Set([...(base ?? []), ...(extra ?? [])])];
}

function checkRequiredScopes(
  requiredScopes: readonly string[] | undefined,
  grants: readonly string[],
  scopes: readonly string[],
  scopeMatcher: McpScopeMatcher,
): Extract<ApiKeyAuthResult, { ok: false }> | null {
  if (!requiredScopes || requiredScopes.length === 0) return null;
  const granted = [...new Set([...grants, ...scopes])];
  for (const scope of requiredScopes) {
    if (!scopeMatcher(granted, scope)) {
      return {
        ok: false,
        status: 403,
        code: 'insufficient_scope',
        reason: 'insufficient_scope',
        message: `API key lacks required scope: ${scope}`,
      };
    }
  }
  return null;
}

function combineGrants(
  central: string[] | undefined,
  local: string[] | null | undefined,
  mode: 'additive' | 'intersect',
): string[] {
  const centralGrants = central ?? [];
  if (mode === 'intersect') {
    if (!local || local.length === 0) return [...new Set(centralGrants)];
    return [
      ...new Set([
        ...centralGrants.filter((grant) => defaultScopeMatcher(local, grant)),
        ...local.filter((grant) => defaultScopeMatcher(centralGrants, grant)),
      ]),
    ];
  }
  return [...new Set([...centralGrants, ...(local ?? [])])];
}

let defaultRateLimiter: RateLimiter | undefined;

function resolveRateLimiter(limiter: RateLimiter | undefined): RateLimiter {
  if (limiter) return limiter;
  defaultRateLimiter ??= new RateLimiter();
  return defaultRateLimiter;
}

async function checkApiKeyLimit(
  options: ApiKeyAuthOptions,
  key: string,
  rpm: number | null | undefined,
): Promise<RateLimitDecision> {
  if (!rpm || rpm <= 0) return { allowed: true };
  const limiter = options.rateLimiter ?? resolveRateLimiter(undefined);
  try {
    return limiter instanceof RateLimiter
      ? limiter.check(key, rpm, options.now?.() ?? Date.now())
      : await limiter.check(key, {
        limit: rpm,
        windowMs: options.rateLimitWindowMs ?? 60_000,
        now: options.now?.(),
        onStoreError: options.onStoreError ?? 'open',
      });
  } catch {
    return { allowed: options.onStoreError !== 'closed' };
  }
}

function introspectionFailureReason(failure: AfKeysIntrospectionFailure): ApiKeyRejectionReason {
  switch (failure.code) {
    case 'rate_limited':
      return 'introspection_throttled';
    case 'introspection_unavailable':
      return 'unavailable';
    case 'expired':
    case 'invalid_expiry':
      return 'expired';
    case 'revoked':
    case 'kill_switch':
      return 'revoked';
  }
}

/**
 * Runs an {@link AfKeyResolver} and applies what the HTTP client would: a
 * throwing lookup is `unavailable` (never an invalid key) and a passed or
 * unreadable `expiresAt` denies.
 */
async function resolveInProcess(
  resolve: AfKeyResolver,
  key: string,
  service: string,
  nowMs: number,
): Promise<AfKeysIntrospection> {
  let answer: AfKeysIntrospection | null;
  try {
    answer = await resolve(key, { service });
  } catch {
    // The error is not logged: it may quote the key.
    console.warn('[api-keys] In-process af_live_* key resolver failed');
    return { status: 'unavailable', active: false };
  }
  if (!answer) return { active: false };
  if (answer.active !== true) return answer;
  const expiry = parseExpiry(answer.expiresAt);
  if (expiry.expiryInvalid) return { ...answer, active: false, status: 'inactive', inactiveReason: 'invalid_expiry' };
  if (expiry.keyExpiryMs !== undefined && !(nowMs < expiry.keyExpiryMs)) {
    return { ...answer, active: false, status: 'inactive', inactiveReason: 'expired' };
  }
  return answer;
}

/** Validates a bearer token against local keys and/or `af-keys` introspection. */
export async function authenticateApiKey(
  request: Request,
  options: ApiKeyAuthOptions,
): Promise<ApiKeyAuthResult> {
  const token = requestApiKey(request, options.headers ?? DEFAULT_API_KEY_HEADERS);
  if (!token) {
    const accepted = (options.headers ?? DEFAULT_API_KEY_HEADERS).includes('x-api-key')
      ? 'Authorization: Bearer or X-API-Key'
      : 'Authorization: Bearer';
    return { ok: false, status: 401, code: 'missing_token', reason: 'unknown', message: `Missing or malformed credential (send ${accepted})` };
  }

  const nowMs = options.now?.() ?? Date.now();
  const hashers = options.hashers ?? [sha256];
  const scopeMatcher = resolveScopeMatcher(options.scopeMatcher);

  if (isAfKey(token)) {
    const { resolveAfKey, afKeys } = options;
    if (!resolveAfKey && !afKeys) {
      return { ok: false, status: 401, code: 'central_keys_disabled', reason: 'unknown', message: 'af_live_* keys are not accepted by this service' };
    }
    const central = resolveAfKey
      ? await resolveInProcess(resolveAfKey, token, options.service, nowMs)
      : await afKeys!.introspect(token, { service: options.service });
    const failure = afKeysIntrospectionFailure(central);
    if (failure) {
      const reason = introspectionFailureReason(failure);
      return failure.retryAfter === undefined
        ? { ok: false, status: failure.status, code: failure.code, reason, message: failure.message }
        : { ok: false, status: failure.status, code: failure.code, reason, message: failure.message, retryAfter: failure.retryAfter };
    }
    let localRecord: ApiKeyRecord | undefined;
    if (options.store) {
      localRecord = await findLocalRecord(options.store, token, hashers);
      if (localRecord && isRevoked(localRecord)) {
        return { ok: false, status: 401, code: 'revoked', reason: 'revoked', message: 'API key is invalid or revoked' };
      }
      if (localRecord && isExpired(localRecord, nowMs)) {
        return { ok: false, status: 401, code: 'expired', reason: 'expired', message: 'API key has expired' };
      }
      if (localRecord && isOwnerInactive(localRecord)) {
        return { ok: false, status: 401, code: 'owner_inactive', reason: 'owner_inactive', message: 'API key owner is inactive' };
      }
    }
    const extraGrants = options.extraLocalGrants
      ? await options.extraLocalGrants({
          token,
          central: central as AfKeysActiveIntrospection,
          localRecord,
        })
      : undefined;
    const localGrants =
      localRecord?.grants || extraGrants
        ? mergeLocalGrants(localRecord?.grants, extraGrants)
        : undefined;
    const grantMode = options.grantMode ?? 'intersect';
    const grants = combineGrants(central.grants, localGrants, grantMode);
    const scopes = combineGrants(central.scopes, localGrants, grantMode);
    const scopeFailure = checkRequiredScopes(options.requiredScopes, grants, scopes, scopeMatcher);
    if (scopeFailure) return scopeFailure;
    const rate = await checkApiKeyLimit(options, localRecord?.id ?? hashApiKey(token), localRecord?.rateLimitRpm);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'rate_limited',
        reason: 'key_limit',
        message: 'API key rate limit exceeded',
        retryAfter: rate.info?.retryAfter,
      };
    }
    const result: Extract<ApiKeyAuthResult, { ok: true }> = {
      ok: true,
      authMethod: 'af_keys',
      keyId: central.keyId ?? localRecord?.id,
      subject: central.subject ?? localRecord?.subject ?? undefined,
      tenantId: normalizeTenantId(central.tenantId ?? localRecord?.tenantId),
      grants,
      scopes,
      rateLimit: rate.info,
    };
    if (central.role !== undefined) result.role = central.role;
    if (central.groups !== undefined) result.groups = [...central.groups];
    return options.mapResult
      ? await options.mapResult(result, { central: central as AfKeysActiveIntrospection, localRecord })
      : result;
  }

  if (!options.store) {
    return { ok: false, status: 401, code: 'no_store', reason: 'unknown', message: 'Service-local API keys are not configured' };
  }
  if (!isServiceKey(token, options.service, options.localKeyPrefixes)) {
    return { ok: false, status: 401, code: 'invalid_token', reason: 'unknown', message: 'API key is malformed or belongs to another service' };
  }

  const record = await findLocalRecord(options.store, token, hashers);
  if (!record) {
    return { ok: false, status: 401, code: 'invalid_token', reason: 'unknown', message: 'API key is invalid' };
  }
  if (isRevoked(record)) {
    return { ok: false, status: 401, code: 'revoked', reason: 'revoked', message: 'API key has been revoked' };
  }
  if (isExpired(record, nowMs)) {
    return { ok: false, status: 401, code: 'expired', reason: 'expired', message: 'API key has expired' };
  }
  if (isOwnerInactive(record)) {
    return { ok: false, status: 401, code: 'owner_inactive', reason: 'owner_inactive', message: 'API key owner is inactive' };
  }

  const extraGrants = options.extraLocalGrants
    ? await options.extraLocalGrants({ token, localRecord: record })
    : undefined;
  const grants = extraGrants
    ? mergeLocalGrants(record.grants, extraGrants)
    : [...(record.grants ?? [])];
  const scopes = [...grants];
  const scopeFailure = checkRequiredScopes(options.requiredScopes, grants, scopes, scopeMatcher);
  if (scopeFailure) return scopeFailure;

  const rate = await checkApiKeyLimit(options, record.id, record.rateLimitRpm);
  if (!rate.allowed) {
    return {
      ok: false,
      status: 429,
      code: 'rate_limited',
      reason: 'key_limit',
      message: 'API key rate limit exceeded',
      retryAfter: rate.info?.retryAfter,
    };
  }

  rememberKeyHolder(record);
  const onTouchError = (error: unknown): void => {
    try {
      const result = options.onTouchError
        ? options.onTouchError(error)
        : console.warn('[api-keys] Failed to update last-used timestamp');
      void Promise.resolve(result).catch(() => undefined);
    } catch {
      return;
    }
  };
  try {
    void Promise.resolve(options.store.touchLastUsed?.(record.id, new Date(options.now?.() ?? Date.now()))).catch(onTouchError);
  } catch (error) {
    onTouchError(error);
  }
  const result: Extract<ApiKeyAuthResult, { ok: true }> = {
    ok: true,
    authMethod: 'api_key',
    keyId: record.id,
    subject: record.subject ?? record.userId ?? undefined,
    tenantId: normalizeTenantId(record.tenantId),
    grants,
    scopes,
    rateLimit: rate.info,
  };
  return options.mapResult
    ? await options.mapResult(result, { localRecord: record })
    : result;
}

/** Builds response headers for an `ApiKeyAuthResult` (e.g. `Retry-After`). */
export function apiKeyAuthHeaders(result: ApiKeyAuthResult): Record<string, string> {
  if (result.ok) {
    const headers: Record<string, string> = {};
    if (result.rateLimit) {
      headers['x-ratelimit-limit'] = String(result.rateLimit.limit);
      headers['x-ratelimit-remaining'] = String(result.rateLimit.remaining);
      headers['x-ratelimit-reset'] = String(Math.ceil(result.rateLimit.resetAt / 1000));
    }
    return headers;
  }
  if ((result.status === 429 || result.status === 503) && result.retryAfter !== undefined) {
    return { 'retry-after': String(result.retryAfter) };
  }
  return {};
}

/**
 * Structural MCP authenticator rejection (see `McpAuthenticate` in
 * `@agent-fabric/core/mcp`). A 401 keeps the Bearer challenge; 403/429/503
 * are answered as-is with `Retry-After` when present.
 */
export interface ApiKeyMcpRejection {
  reject: { status: number; code?: string; message?: string; retryAfter?: number };
}

/**
 * Adapts an {@link ApiKeyAuthResult} to an MCP `authenticate` return value so
 * MCP routes answer 503/429 for an unavailable or throttled introspector
 * instead of a forced 401. Success maps `scopes` (not local additive grants).
 */
export function apiKeyAuthToMcp(
  result:
    | Extract<ApiKeyAuthResult, { ok: true }>
    | (Omit<Extract<ApiKeyAuthResult, { ok: false }>, 'reason'> & { reason?: ApiKeyRejectionReason }),
): { subject?: string; scopes: string[]; authMethod: string; tenantId: string; keyId?: string } | ApiKeyMcpRejection {
  if (result.ok) {
    return {
      subject: result.subject ?? result.keyId,
      scopes: [...result.scopes],
      authMethod: result.authMethod,
      tenantId: result.tenantId,
      ...(result.keyId !== undefined ? { keyId: result.keyId } : {}),
    };
  }
  const reject: ApiKeyMcpRejection['reject'] = { status: result.status, code: result.code, message: result.message };
  if (result.retryAfter !== undefined) reject.retryAfter = result.retryAfter;
  return { reject };
}

/** Options for {@link createAfKeysWebhookAllowedCheck}. */
export interface AfKeysWebhookAllowedCheckOptions {
  /** Target service name passed to `introspectByKeyId` (defaults to the client's configured `service`). */
  service?: string;
  /** Optional required scopes; every scope must be granted by the key. */
  requiredScopes?: readonly string[] | ((event: string) => readonly string[]);
}

/**
 * Builds an `eventOptions.webhooks.isStillAllowed` callback that rechecks
 * `af_live_*` subscriptions by `keyId` against `af-keys`.
 *
 * Fails closed (`false`) when `keyId` is missing, the key is inactive/revoked/
 * kill-switched, or the tenant/scopes no longer match. Throws when `af-keys`
 * is `unavailable` so webhook delivery aborts and retries later without
 * deleting the subscription.
 */
export function createAfKeysWebhookAllowedCheck(
  afKeys: AfKeysTriStateClient,
  options: AfKeysWebhookAllowedCheckOptions = {},
): (ctx: { tenantId: string; subject: string; keyId?: string; event: string }) => Promise<boolean> {
  return async (ctx) => {
    const keyId = typeof ctx.keyId === 'string' ? ctx.keyId.trim() : '';
    if (keyId.length === 0) return false;
    const result = await afKeys.introspectByKeyId(keyId, { service: options.service });
    if (result.status === 'unavailable') {
      throw new Error(`af-keys key recheck unavailable (${result.unavailable?.reason ?? 'unavailable'})`);
    }
    if (result.status !== 'active' || result.active !== true) {
      return false;
    }
    if (normalizeTenantId(result.tenantId) !== normalizeTenantId(ctx.tenantId)) {
      return false;
    }
    if (options.requiredScopes !== undefined) {
      const needed = typeof options.requiredScopes === 'function'
        ? options.requiredScopes(ctx.event)
        : options.requiredScopes;
      const granted = result.scopes ?? result.grants ?? [];
      for (const scope of needed) {
        if (!defaultScopeMatcher(granted, scope)) return false;
      }
    }
    return true;
  };
}

/** Minimal in-memory store for tests and single-tenant standalone installs. */
export function createInMemoryApiKeyStore(seed: ApiKeyRecord[] = []): ApiKeyStore & {
  add(record: ApiKeyRecord): void;
  findByPrefix(prefix: string): ApiKeyRecord[];
  findByHash(hash: string): ApiKeyRecord | null;
} {
  const byPrefix = new Map<string, ApiKeyRecord[]>();
  const byHash = new Map<string, ApiKeyRecord>();
  const store: ApiKeyStore & {
    add(record: ApiKeyRecord): void;
    findByPrefix(prefix: string): ApiKeyRecord[];
    findByHash(hash: string): ApiKeyRecord | null;
  } = {
    add(record) {
      const bucket = byPrefix.get(record.keyPrefix) ?? [];
      bucket.push(record);
      byPrefix.set(record.keyPrefix, bucket);
      byHash.set(record.keyHash, record);
    },
    findByPrefix(prefix) {
      return byPrefix.get(prefix) ?? [];
    },
    findByHash(hash) {
      return byHash.get(hash) ?? null;
    },
    touchLastUsed() {
      /* no-op */
    },
  };
  for (const record of seed) store.add(record);
  return store;
}