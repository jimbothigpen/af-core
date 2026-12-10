/**
 * Local-login policy for `@agent-fabric/core/auth`.
 *
 * - `isLocalLoginEnabled` is the single server-side gate for the
 *   `LOCAL_LOGIN_ENABLED` contract (default `true`). Capability responses and
 *   the login route call it, so a future "hardened profile" (SSO-only, local
 *   break-glass off) is a pure config change.
 * - `throttleLocalLogin` is the brute-force guard shared by every local-login
 *   route. It is spoof-proof: the client address is taken from
 *   `X-Forwarded-For`/`X-Real-IP` only when `TRUST_PROXY` is set, otherwise the
 *   socket address (or `unknown`) is used, and it buckets per
 *   `<ip>:<username>` so one source cannot exhaust the shared scrypt budget.
 */

import { getEnvBool } from '../config/env.js';
import { RateLimiter, type RateLimitDecision } from './apiKeys.js';

/** Default local-login attempts per window. */
export const DEFAULT_LOCAL_LOGIN_RPM = 10;
/** Default local-login window in milliseconds. */
export const DEFAULT_LOCAL_LOGIN_WINDOW_MS = 60_000;
/** Bucket used when no client address is available (all callers share it). */
export const UNKNOWN_CLIENT = 'unknown';

/**
 * Runtime `LOCAL_LOGIN_ENABLED` flag (default `true`).
 *
 * When `false`, the login route must reject before the limiter and before any
 * credential or password-hashing work.
 */
export function isLocalLoginEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return getEnvBool('LOCAL_LOGIN_ENABLED', true, env);
}

export interface ClientIpOptions {
  /** Honour proxy headers (`TRUST_PROXY`). Defaults to reading `TRUST_PROXY` from `env`. */
  trustProxy?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Socket/peer address from the server runtime, when available. */
  socketAddress?: string | null;
}

/**
 * Resolves the client address for rate-limiting.
 *
 * With `TRUST_PROXY` off (the default) proxy headers are ignored entirely, so a
 * forged `X-Forwarded-For` cannot bypass the limiter. With it on, the rightmost
 * `X-Forwarded-For` hop is used (the address appended by the nearest trusted
 * proxy), then `X-Real-IP`, then the socket address.
 */
export function resolveClientIp(headers: Headers, options: ClientIpOptions = {}): string {
  const env = options.env ?? process.env;
  const trustProxy = options.trustProxy ?? getEnvBool('TRUST_PROXY', false, env);
  if (trustProxy) {
    const forwarded = headers.get('x-forwarded-for');
    if (forwarded) {
      const hops = forwarded
        .split(',')
        .map((hop) => hop.trim())
        .filter(Boolean);
      const rightmost = hops.at(-1);
      if (rightmost) return rightmost;
    }
    const realIp = headers.get('x-real-ip')?.trim();
    if (realIp) return realIp;
  }
  const socket = options.socketAddress?.trim();
  return socket || UNKNOWN_CLIENT;
}

export interface LocalLoginThrottleOptions extends ClientIpOptions {
  /** Attempts allowed per window; defaults to `LOCAL_LOGIN_RPM` env or 10. */
  rpm?: number;
  /** Window in milliseconds; defaults to `LOCAL_LOGIN_WINDOW_MS` env or 60s. */
  windowMs?: number;
  /** Submitted username; when present the bucket is `<ip>:<username>`. */
  username?: string | null;
  /** Shared limiter; defaults to a module-level limiter. */
  limiter?: RateLimiter;
  /** Clock injection for tests. */
  now?: number;
}

export interface LocalLoginThrottle {
  allowed: boolean;
  /** Client address used for the bucket. */
  ip: string;
  /** Rate-limit bucket key (`<ip>` or `<ip>:<username>`). */
  key: string;
  limit: number;
  /** Seconds until the window resets; present when `allowed` is false. */
  retryAfter?: number;
  decision: RateLimitDecision;
}

let defaultLoginLimiter: RateLimiter | undefined;

function resolveLimiter(limiter: RateLimiter | undefined, windowMs: number): RateLimiter {
  if (limiter) return limiter;
  defaultLoginLimiter ??= new RateLimiter(windowMs);
  return defaultLoginLimiter;
}

function normalizeBucketUsername(username: string | null | undefined): string {
  return (username ?? '').trim().toLowerCase();
}

/** Applies the shared local-login throttle to a request. */
export function throttleLocalLogin(req: Request, options: LocalLoginThrottleOptions = {}): LocalLoginThrottle {
  const env = options.env ?? process.env;
  const rpm = options.rpm ?? (Number.parseInt(env.LOCAL_LOGIN_RPM ?? '', 10) || DEFAULT_LOCAL_LOGIN_RPM);
  const windowMs =
    options.windowMs ?? (Number.parseInt(env.LOCAL_LOGIN_WINDOW_MS ?? '', 10) || DEFAULT_LOCAL_LOGIN_WINDOW_MS);
  const ip = resolveClientIp(req.headers, options);
  const username = normalizeBucketUsername(options.username);
  const key = username ? `${ip}:${username}` : ip;
  const decision = resolveLimiter(options.limiter, windowMs).check(key, rpm, options.now ?? Date.now());
  return {
    allowed: decision.allowed,
    ip,
    key,
    limit: rpm,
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

/** Clears throttle state (tests, or after an admin unlock). */
export function resetLocalLoginThrottle(key?: string): void {
  defaultLoginLimiter?.reset(key);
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
