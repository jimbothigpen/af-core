/**
 * Local-login policy for `@agent-fabric/core/auth`.
 *
 * - `isLocalLoginEnabled` is the single server-side gate for the
 *   `LOCAL_LOGIN_ENABLED` contract (default `true`). Capability responses and
 *   the login route call it, so a future "hardened profile" (SSO-only, local
 *   break-glass off) is a pure config change.
 * - `clientIp` resolves a *trusted* client address for rate-limiting and audit
 *   logs. Proxy headers are honoured only when `TRUST_PROXY` is an integer hop
 *   count >= 1; otherwise `X-Forwarded-For` and `X-Real-IP` are ignored
 *   entirely (both are client-forgeable in front of a plain Node/Next server).
 * - `throttleLocalLogin` is the brute-force guard shared by every local-login
 *   route: it always includes the username in the bucket, uses a per-username
 *   `u:<username>` fallback plus a process-wide `'__no_ip_global__'` ceiling
 *   when no trusted IP is available, and uses a per-IP `g:<ip>` ceiling when
 *   a trusted IP is available.
 *
 * The limiter is **per process**. A multi-replica deployment (N replicas) gets
 * up to N times the attempt budget; front it with a shared store when that
 * matters. The store is not pluggable yet — see `CHANGELOG.md`.
 */

import { createHash } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { createRateLimiter, type AsyncRateLimiter, type OnStoreError } from '../cache/rateLimit.js';
import { getEnvBool, getEnvInt, getEnvOrFile } from '../config/env.js';
import { RateLimiter, type RateLimitDecision } from './apiKeys.js';

/** Default local-login attempts per window. */
export const DEFAULT_LOCAL_LOGIN_RPM = 10;
/** Default local-login window in milliseconds. */
export const DEFAULT_LOCAL_LOGIN_WINDOW_MS = 60_000;
/** Default global failed-attempt ceiling per client address per window. */
export const DEFAULT_LOCAL_LOGIN_GLOBAL_RPM = 100;
/** Default process-wide ceiling across usernames when no trusted IP is available. */
export const DEFAULT_LOCAL_LOGIN_UNKNOWN_IP_RPM = DEFAULT_LOCAL_LOGIN_GLOBAL_RPM;
/** Shared bucket key for the process-wide no-IP login ceiling. */
export const NO_IP_GLOBAL_BUCKET_KEY = '__no_ip_global__';
/** Upper bound on the username segment of a throttle bucket key. */
export const MAX_BUCKET_USERNAME_CHARS = 64;

/**
 * Runtime `LOCAL_LOGIN_ENABLED` flag (default `true`).
 *
 * When `false`, the login route must reject before the limiter and before any
 * credential or password-hashing work.
 */
export function isLocalLoginEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return getEnvBool('LOCAL_LOGIN_ENABLED', true, env);
}

/** Accepts `Request` or `Headers`. */
export type ClientIpInput = Request | Headers;

function headerOf(input: ClientIpInput, name: string): string | null {
  return (input instanceof Headers ? input : input.headers).get(name);
}

export interface ClientIpOptions {
  /**
   * Trusted proxy hop count or comma-separated list of trusted proxy
   * addresses/CIDR networks. `N >= 1` uses the Nth `X-Forwarded-For` entry from
   * the right (behind Traefik, `N = 1`). `0`/unset ignores all proxy headers. A
   * list selects the first entry from the right not in the list. Defaults to
   * the `TRUST_PROXY` env var.
   */
  trustProxy?: number | boolean | string;
  env?: NodeJS.ProcessEnv;
  /**
   * Runtime-provided socket peer address, when the server can supply one. It is
   * never client-forgeable, so it is honoured independently of `TRUST_PROXY`.
   */
  socketAddress?: string | null;
}

type TrustProxyConfig =
  | { kind: 'hops'; hops: number }
  | { kind: 'list'; blockList: BlockList };

function parseTrustProxyString(raw: string): TrustProxyConfig {
  const trimmed = raw.trim();
  if (trimmed === '') return { kind: 'hops', hops: 0 };
  if (/^\d+$/.test(trimmed)) {
    const hops = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(hops)) {
      throw new Error(`Invalid TRUST_PROXY entry: "${trimmed}"`);
    }
    return { kind: 'hops', hops };
  }

  const blockList = new BlockList();
  for (const part of trimmed.split(',')) {
    const entry = part.trim();
    if (entry === '') {
      throw new Error(`Invalid TRUST_PROXY entry: "${entry}"`);
    }
    const slashIdx = entry.indexOf('/');
    if (slashIdx !== -1) {
      if (entry.indexOf('/', slashIdx + 1) !== -1) {
        throw new Error(`Invalid TRUST_PROXY entry: "${entry}"`);
      }
      const addr = entry.slice(0, slashIdx).trim();
      const prefixStr = entry.slice(slashIdx + 1).trim();
      const family = isIP(addr);
      if (family === 0 || !/^\d+$/.test(prefixStr)) {
        throw new Error(`Invalid TRUST_PROXY entry: "${entry}"`);
      }
      const prefix = Number.parseInt(prefixStr, 10);
      const maxPrefix = family === 4 ? 32 : 128;
      if (prefix < 0 || prefix > maxPrefix) {
        throw new Error(`Invalid TRUST_PROXY entry: "${entry}"`);
      }
      blockList.addSubnet(addr, prefix, family === 4 ? 'ipv4' : 'ipv6');
    } else {
      const family = isIP(entry);
      if (family === 0) {
        throw new Error(`Invalid TRUST_PROXY entry: "${entry}"`);
      }
      blockList.addAddress(entry, family === 4 ? 'ipv4' : 'ipv6');
    }
  }
  return { kind: 'list', blockList };
}

function resolveTrustProxy(value: number | boolean | string | undefined, env: NodeJS.ProcessEnv): TrustProxyConfig {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return { kind: 'hops', hops: Math.max(0, Math.trunc(value)) };
  }
  if (value === true) return { kind: 'hops', hops: 1 };
  if (value === false) return { kind: 'hops', hops: 0 };
  if (typeof value === 'string') return parseTrustProxyString(value);
  const raw = getEnvOrFile('TRUST_PROXY', env);
  if (raw === undefined) return { kind: 'hops', hops: 0 };
  return parseTrustProxyString(raw);
}

export function assertTrustProxy(env: NodeJS.ProcessEnv = process.env): void {
  resolveTrustProxy(undefined, env);
}

function normalizeIpEntry(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    const host = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest !== '' && !/^:\d+$/.test(rest)) return null;
    return isIP(host) !== 0 ? host : null;
  }
  if (isIP(trimmed) !== 0) return trimmed;
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx > 0 && /^\d+$/.test(trimmed.slice(colonIdx + 1))) {
    const host = trimmed.slice(0, colonIdx);
    if (isIP(host) === 4) return host;
  }
  return null;
}

function isTrustedAddress(blockList: BlockList, candidate: string): boolean {
  const family = isIP(candidate);
  if (family === 0) return false;
  if (blockList.check(candidate, family === 4 ? 'ipv4' : 'ipv6')) return true;
  if (family === 6 && candidate.toLowerCase().startsWith('::ffff:')) {
    const v4 = candidate.slice(7);
    if (isIP(v4) === 4) {
      return blockList.check(v4, 'ipv4');
    }
  }
  return false;
}

/**
 * Resolves a trusted client address, or `null` when the request carries none.
 *
 * With `TRUST_PROXY` unset/`0`, proxy headers are ignored, so a forged
 * `X-Forwarded-For`/`X-Real-IP` cannot influence the result. With `N >= 1`, the
 * Nth `X-Forwarded-For` entry from the right is used; with a comma list of
 * addresses/CIDRs, the first entry from the right not in the list is used.
 * `X-Real-IP` is never used (a bare proxy may pass a client-supplied value through).
 */
export function clientIp(input: ClientIpInput, options: ClientIpOptions = {}): string | null {
  const env = options.env ?? process.env;
  const trustProxy = resolveTrustProxy(options.trustProxy, env);
  const socket = options.socketAddress ? normalizeIpEntry(options.socketAddress) : null;

  if (trustProxy.kind === 'hops') {
    if (trustProxy.hops >= 1) {
      const forwarded = headerOf(input, 'x-forwarded-for');
      if (forwarded) {
        const entries = forwarded
          .split(',')
          .map((entry) => entry.trim())
          .filter(Boolean);
        const selected = entries[entries.length - trustProxy.hops];
        if (selected) {
          const normalized = normalizeIpEntry(selected);
          if (normalized) return normalized;
        }
      }
    }
    return socket;
  }

  if (socket && !isTrustedAddress(trustProxy.blockList, socket)) {
    return socket;
  }
  const forwarded = headerOf(input, 'x-forwarded-for');
  if (forwarded) {
    const entries = forwarded
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const normalized = normalizeIpEntry(entries[i]!);
      if (!normalized) return socket;
      if (!isTrustedAddress(trustProxy.blockList, normalized)) {
        return normalized;
      }
    }
  }
  return socket;
}

/**
 * Resolves the trusted client address from `request`, optional `peerAddress`,
 * and `env` using `TRUST_PROXY` (hop count or comma-separated IP/CIDR list).
 */
export function resolveClientAddress(
  request: ClientIpInput,
  peerAddress?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return clientIp(request, { socketAddress: peerAddress, env });
}

/** Backwards-compatible alias for {@link clientIp} (0.1.9 pre-audit name). */
export const resolveClientIp = clientIp;

export interface LocalLoginThrottleOptions extends ClientIpOptions {
  /** Attempts allowed per window; defaults to `LOCAL_LOGIN_RPM` env or 10. */
  rpm?: number;
  /** Global failed-attempt ceiling per client address across usernames; defaults to `LOCAL_LOGIN_GLOBAL_RPM` env or 100. */
  globalRpm?: number;
  /**
   * Process-wide ceiling across usernames when no trusted IP is available (`ip === null`);
   * defaults to `LOCAL_LOGIN_UNKNOWN_IP_RPM`, `LOCAL_LOGIN_GLOBAL_RPM`, or 100. `<= 0` disables it.
   */
  unknownIpRpm?: number;
  /** Window in milliseconds; defaults to `LOCAL_LOGIN_WINDOW_MS` env or 60s. */
  windowMs?: number;
  /** Submitted username; required for a login attempt (see `reason`). */
  username?: string | null;
  /** Shared limiter; defaults to a module-level limiter keyed by window. */
  limiter?: RateLimiter;
  /** Clock injection for tests. */
  now?: number;
}

export interface LocalLoginThrottle {
  allowed: boolean;
  /** Trusted client address, or `null` when none could be resolved. */
  ip: string | null;
  /** Rate-limit bucket key (`<ip>:<username>`, `u:<username>`, or `g:<ip>`). */
  key: string;
  limit: number;
  /** Global ceiling per client address; present when the global check applies. */
  globalLimit?: number;
  /** Seconds until the window resets; present when `allowed` is false. */
  retryAfter?: number;
  /** `missing_username` when the caller must reject `400` before throttling. */
  reason?: 'missing_username';
  decision?: RateLimitDecision;
}

const defaultLimiters = new Map<number, RateLimiter>();

function resolveLimiter(limiter: RateLimiter | undefined, windowMs: number): RateLimiter {
  if (limiter) return limiter;
  let existing = defaultLimiters.get(windowMs);
  if (!existing) {
    existing = new RateLimiter(windowMs);
    defaultLimiters.set(windowMs, existing);
  }
  return existing;
}

/** Normalizes and bounds the username used in the bucket key. */
function bucketUsername(username: string | null | undefined): string {
  return String(username ?? '')
    .trim()
    .toLowerCase()
    .slice(0, MAX_BUCKET_USERNAME_CHARS);
}

/**
 * Applies the shared local-login throttle to a request.
 *
 * The bucket always contains the username. When no trusted IP is available the
 * per-username bucket is `u:<username>` and a process-wide `'__no_ip_global__'`
 * ceiling caps username-spray attempts before any password-hashing work runs.
 * When a trusted IP is available, a second `g:<ip>` check caps total attempts
 * across all usernames for that address per window.
 */
export function throttleLocalLogin(req: Request, options: LocalLoginThrottleOptions = {}): LocalLoginThrottle {
  const env = options.env ?? process.env;
  const rpm = options.rpm ?? (Number.parseInt(env.LOCAL_LOGIN_RPM ?? '', 10) || DEFAULT_LOCAL_LOGIN_RPM);
  const envGlobalRpm =
    env.LOCAL_LOGIN_GLOBAL_RPM !== undefined ? Number.parseInt(env.LOCAL_LOGIN_GLOBAL_RPM, 10) : Number.NaN;
  const globalRpm =
    options.globalRpm ?? (Number.isFinite(envGlobalRpm) ? envGlobalRpm : DEFAULT_LOCAL_LOGIN_GLOBAL_RPM);
  const windowMs =
    options.windowMs ?? (Number.parseInt(env.LOCAL_LOGIN_WINDOW_MS ?? '', 10) || DEFAULT_LOCAL_LOGIN_WINDOW_MS);
  const ip = clientIp(req, options);
  warnMissingAddress(ip);
  const username = bucketUsername(options.username);
  const limit = rpm;

  if (!username) {
    return { allowed: true, ip, key: '', limit, reason: 'missing_username' };
  }

  const nowMs = options.now ?? Date.now();
  const limiter = resolveLimiter(options.limiter, windowMs);
  const key = ip ? `${ip}:${username}` : `u:${username}`;
  const decision = limiter.check(key, rpm, nowMs);
  let throttle: LocalLoginThrottle = {
    allowed: decision.allowed,
    ip,
    key,
    limit,
    ...(decision.allowed ? {} : { retryAfter: Math.max(1, decision.info?.retryAfter ?? Math.ceil(windowMs / 1000)) }),
    decision,
  };
  const globalCeilingKey = `g:${ip}`;
  const globalCeilingLimit = ip ? globalRpm : 0;
  if (globalCeilingLimit > 0) {
    if (!decision.allowed) {
      throttle = { ...throttle, globalLimit: globalCeilingLimit };
    } else {
      const globalResult = limiter.check(globalCeilingKey, globalCeilingLimit, nowMs);
      if (!globalResult.allowed) {
        throttle = {
          ...throttle,
          allowed: false,
          retryAfter: Math.max(1, globalResult.info?.retryAfter ?? Math.ceil(windowMs / 1000)),
          globalLimit: globalCeilingLimit,
          decision: globalResult,
        };
      } else {
        throttle = { ...throttle, globalLimit: globalCeilingLimit };
      }
    }
  }
  return throttle;
}

export interface AsyncLocalLoginThrottleOptions extends Omit<LocalLoginThrottleOptions, 'limiter'> {
  limiter?: AsyncRateLimiter;
  onStoreError?: OnStoreError;
  /** Optional per-username limit across all client addresses; unset or `<= 0` disables it. */
  accountRpm?: number;
}

const defaultAsyncLimiter = createRateLimiter();
let warnedMissingAddress = false;

function warnMissingAddress(ip: string | null): void {
  if (ip || warnedMissingAddress) return;
  warnedMissingAddress = true;
  console.warn('[local-login] No trusted client address; only per-user login limits apply');
}

export async function throttleLocalLoginAsync(
  req: Request,
  options: AsyncLocalLoginThrottleOptions = {},
): Promise<LocalLoginThrottle> {
  const env = options.env ?? process.env;
  const rpm = options.rpm ?? (Number.parseInt(env.LOCAL_LOGIN_RPM ?? '', 10) || DEFAULT_LOCAL_LOGIN_RPM);
  const windowMs = options.windowMs ?? (Number.parseInt(env.LOCAL_LOGIN_WINDOW_MS ?? '', 10) || DEFAULT_LOCAL_LOGIN_WINDOW_MS);
  const globalRpm = options.globalRpm ?? getEnvInt('LOCAL_LOGIN_GLOBAL_RPM', DEFAULT_LOCAL_LOGIN_GLOBAL_RPM, env);
  const ip = clientIp(req, options);
  warnMissingAddress(ip);
  const username = bucketUsername(options.username);
  if (!username) return { allowed: true, ip, key: '', limit: rpm, reason: 'missing_username' };
  const key = ip ? `${ip}:${username}` : `u:${username}`;
  const check = async (bucket: string, limit: number): Promise<RateLimitDecision> => {
    if (!limit || limit <= 0 || windowMs <= 0) return { allowed: true };
    try {
      return await (options.limiter ?? defaultAsyncLimiter).check(bucket, {
        limit,
        windowMs,
        now: options.now,
        onStoreError: options.onStoreError ?? 'closed',
      });
    } catch {
      return { allowed: options.onStoreError === 'open' };
    }
  };
  let decision = await check(key, rpm);
  if (decision.allowed && ip && globalRpm > 0) {
    const globalDecision = await check(`g:${ip}`, globalRpm);
    if (!globalDecision.allowed) decision = globalDecision;
  }
  const accountRpm = options.accountRpm;
  if (decision.allowed && accountRpm !== undefined && accountRpm > 0) {
    const accountDecision = await check(`a:${username}`, accountRpm);
    if (!accountDecision.allowed) decision = accountDecision;
  }
  return {
    allowed: decision.allowed,
    ip,
    key,
    limit: rpm,
    ...(ip && globalRpm > 0 ? { globalLimit: globalRpm } : {}),
    ...(decision.allowed ? {} : { retryAfter: Math.max(1, decision.info?.retryAfter ?? Math.ceil(windowMs / 1000)) }),
    decision,
  };
}

/** `429` response headers for a denied throttle decision (always sets `Retry-After`). */
export function localLoginThrottleHeaders(throttle: LocalLoginThrottle): Record<string, string> {
  const headers: Record<string, string> = { 'cache-control': 'no-store' };
  if (!throttle.allowed) {
    headers['retry-after'] = String(throttle.retryAfter ?? 60);
    headers['x-ratelimit-limit'] = String(throttle.limit);
    headers['x-ratelimit-remaining'] = '0';
  }
  return headers;
}

/**
 * Maps a throttle decision to a `Response`, or `null` when the request may
 * proceed: `400` for a missing username (reject before the limiter) and `429`
 * with an explicit `Retry-After` for a denied attempt.
 */
export function localLoginThrottleResponse(throttle: LocalLoginThrottle): Response | null {
  if (throttle.reason === 'missing_username') {
    return Response.json(
      { error: 'missing_username' },
      { status: 400, headers: { 'cache-control': 'no-store' } },
    );
  }
  if (throttle.allowed) return null;
  return Response.json(
    { error: 'rate_limited' },
    { status: 429, headers: localLoginThrottleHeaders(throttle) },
  );
}

/** Clears throttle state (tests, or after an admin unlock). */
export function resetLocalLoginThrottle(key?: string): void {
  for (const limiter of defaultLimiters.values()) limiter.reset(key);
}

/**
 * Resolves `LOCAL_LOGIN_UNKNOWN_IP_RPM` from `env`, falling back to `fallback`
 * (defaults to {@link DEFAULT_LOCAL_LOGIN_UNKNOWN_IP_RPM}).
 */
export function resolveUnknownIpRpm(
  env: NodeJS.ProcessEnv = process.env,
  fallback: number = DEFAULT_LOCAL_LOGIN_UNKNOWN_IP_RPM,
): number {
  const raw = env.LOCAL_LOGIN_UNKNOWN_IP_RPM;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

export interface LocalLoginThrottlerOptions extends Omit<LocalLoginThrottleOptions, 'username'> {
  /** Fallback for `LOCAL_LOGIN_UNKNOWN_IP_RPM` when neither `unknownIpRpm` nor the env var is set. */
  defaultUnknownIpRpm?: number;
}

export interface LocalLoginThrottler {
  check(
    request: Request,
    username: string | null | undefined,
    overrides?: LocalLoginThrottleOptions,
  ): LocalLoginThrottle;
  guard(
    request: Request,
    username: string | null | undefined,
    overrides?: LocalLoginThrottleOptions,
  ): Response | null;
}

/**
 * Creates a reusable per-account + per-IP/unknown-IP login throttler bound to
 * default options (e.g. a service-specific `defaultUnknownIpRpm`).
 */
export function createLocalLoginThrottler(defaults: LocalLoginThrottlerOptions = {}): LocalLoginThrottler {
  const { defaultUnknownIpRpm, ...baseOptions } = defaults;
  const check: LocalLoginThrottler['check'] = (request, username, overrides = {}) => {
    const env = overrides.env ?? baseOptions.env ?? process.env;
    const unknownIpRpm =
      overrides.unknownIpRpm ??
      baseOptions.unknownIpRpm ??
      resolveUnknownIpRpm(env, defaultUnknownIpRpm);
    return throttleLocalLogin(request, {
      ...baseOptions,
      ...overrides,
      env,
      username,
      unknownIpRpm,
    });
  };
  return {
    check,
    guard(request, username, overrides = {}) {
      return localLoginThrottleResponse(check(request, username, overrides));
    },
  };
}

/** Stable, non-reversible bucket id for logging an address without leaking it raw. */
export function clientIpHash(ip: string | null): string | null {
  if (!ip) return null;
  return createHash('sha256').update(ip, 'utf8').digest('hex').slice(0, 16);
}

export interface LoginCapabilities {
  oidcEnabled: boolean;
  localEnabled: boolean;
}

/**
 * Shared `GET /api/auth/capabilities` body.
 *
 * `localEnabled` is the runtime `LOCAL_LOGIN_ENABLED` flag (default `true`); it
 * never depends on build-time env. Callers must not cache the response.
 */
export function getLoginCapabilities(oidcEnabled: boolean, env: NodeJS.ProcessEnv = process.env): LoginCapabilities {
  return { oidcEnabled, localEnabled: isLocalLoginEnabled(env) };
}
