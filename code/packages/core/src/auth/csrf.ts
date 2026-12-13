/**
 * Cross-Site Request Forgery protection for `@agent-fabric/core/auth`.
 *
 * `assertCsrf` is a guard for cookie-authenticated mutation requests. It
 * validates the `Origin` and `Sec-Fetch-Site` headers and is bypassed for
 * requests authenticated with a Bearer API key (which does not rely on
 * ambient cookies).
 *
 * Precedence contract: the bypass is presence-only. Browsers cannot add an
 * `Authorization: Bearer …` header to a cross-site request without a CORS
 * preflight, so a stray Bearer header on a cookie-authenticated request is
 * low risk *if* the service authenticates the bearer before the cookie.
 * Services that authenticate the cookie first must set `prefersBearer: false`
 * so a stray or spoofed Bearer header does not silence CSRF for a
 * cookie-authenticated mutation.
 */

import { getCookie } from './util.js';

export interface CsrfConfig {
  /** Origin(s) the request must come from, e.g. `https://af-rsch.example`. */
  allowedOrigins?: string[];
  /** Public base URL; its origin is always allowed. */
  publicUrl?: string;
  /** Session cookie name to look for when deciding whether CSRF applies. */
  sessionCookieName?: string;
  /**
   * When `true` (default) and a Bearer header is present, CSRF is bypassed —
   * correct when the service authenticates the bearer before the cookie. Set
   * `false` when the service authenticates the cookie first, so a stray or
   * spoofed Bearer header does not silence CSRF for a cookie-authenticated
   * mutation.
   */
  prefersBearer?: boolean;
}

export class CsrfError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CsrfError';
    this.code = code;
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE']);

function normalizeOrigin(value: string | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * True when the `Origin` header is present but unusable (`Origin: null`, or a
 * malformed value). Such requests are always rejected: `new URL('null')` fails
 * and must not be treated as an absent Origin (which falls through to the
 * `Sec-Fetch-Site` heuristic).
 */
function isUnusableOrigin(value: string | null): boolean {
  return value !== null && normalizeOrigin(value) === null;
}

/** True when the request is authenticated by a Bearer API key rather than a cookie. */
export function isBearerAuthenticated(request: Request): boolean {
  return /^Bearer\s+/i.test(request.headers.get('authorization') ?? '');
}

/** True when the request carries the session cookie. */
export function hasSessionCookie(request: Request, sessionCookieName: string): boolean {
  return getCookie(request, sessionCookieName) !== undefined;
}

function isSameOrigin(request: Request, allowed: Set<string>): { allowed: boolean; reason?: string } {
  const rawOrigin = request.headers.get('origin');
  if (isUnusableOrigin(rawOrigin)) {
    // `Origin: null` (sandboxed iframe, file://, some extensions) or a
    // malformed Origin must never fall through as "no Origin".
    return { allowed: false, reason: `Origin ${rawOrigin ?? 'null'} is not allowed` };
  }

  const origin = normalizeOrigin(rawOrigin);
  if (origin) {
    return allowed.has(origin) ? { allowed: true } : { allowed: false, reason: `Origin ${origin} is not allowed` };
  }

  // No Origin header (e.g. same-origin GET or non-browser client): rely on
  // Sec-Fetch-Site when present.
  const secFetchSite = request.headers.get('sec-fetch-site');
  if (secFetchSite) {
    if (secFetchSite === 'same-origin' || secFetchSite === 'same-site' || secFetchSite === 'none') {
      return { allowed: true };
    }
    return { allowed: false, reason: `Sec-Fetch-Site ${secFetchSite} is not allowed` };
  }

  // No Origin and no Sec-Fetch-Site: allow (browser sends Origin on
  // cross-origin POSTs; non-browser clients use Bearer auth which is bypassed).
  return { allowed: true };
}

function buildAllowedOrigins(request: Request, config: CsrfConfig): Set<string> {
  const origins = new Set<string>();
  const publicOrigin = normalizeOrigin(config.publicUrl ?? null);
  if (publicOrigin) origins.add(publicOrigin);
  for (const origin of config.allowedOrigins ?? []) {
    const normalized = normalizeOrigin(origin);
    if (normalized) origins.add(normalized);
  }
  // The request's own origin (from its URL) is always trusted for same-origin requests.
  try {
    origins.add(new URL(request.url).origin);
  } catch {
    /* ignore malformed request URL */
  }
  const host = request.headers.get('host');
  if (host) {
    try {
      const proto = request.headers.get('x-forwarded-proto') ?? 'http';
      origins.add(new URL(`${proto}://${host}`).origin);
    } catch {
      /* ignore malformed host */
    }
  }
  return origins;
}

/**
 * Asserts that a cookie-authenticated mutation is not cross-site.
 *
 * - Bearer-authenticated requests are bypassed when `prefersBearer` is true
 *   (the default) and a Bearer header is present.
 * - Safe methods (GET/HEAD/OPTIONS/TRACE) without a session cookie are allowed.
 * - Otherwise `Origin` and `Sec-Fetch-Site` must agree the request is
 *   same-origin/same-site.
 *
 * Precedence contract: if your service authenticates by cookie first, set
 * `prefersBearer: false` so CSRF is not bypassed by a Bearer header; if you
 * authenticate the bearer first, the default is correct.
 *
 * Throws `CsrfError` when the request is rejected.
 */
export function assertCsrf(request: Request, config: CsrfConfig = {}): void {
  // Bearer API keys are not sent ambiently, so CSRF does not apply — when the
  // service authenticates the bearer before the cookie (the default).
  if ((config.prefersBearer ?? true) && isBearerAuthenticated(request)) return;

  // Safe methods never mutate state.
  if (SAFE_METHODS.has(request.method)) return;

  // Only cookie-authenticated mutations need the origin check. When a session
  // cookie name is configured, a request without it is not cookie-authenticated.
  if (config.sessionCookieName && !hasSessionCookie(request, config.sessionCookieName)) return;

  const allowed = buildAllowedOrigins(request, config);
  const result = isSameOrigin(request, allowed);
  if (!result.allowed) {
    throw new CsrfError('csrf_rejected', result.reason ?? 'Cross-site request rejected');
  }
}
