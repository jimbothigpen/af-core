/**
 * Cross-Site Request Forgery protection for `@agent-fabric/core/auth`.
 *
 * `assertCsrf` is a guard for cookie-authenticated mutation requests. It
 * validates the `Origin` and `Sec-Fetch-Site` headers. Session cookies take
 * precedence over API credentials by default. Services authenticating Bearer
 * credentials before cookies can explicitly opt into `prefersBearer: true`.
 */

import { getEnvOrFile } from '../config/env.js';
import { apiError } from '../ops/errors.js';
import { PUBLIC_ERROR_SYMBOL } from '../ops/publicErrorMark.js';
import { getCookie } from './util.js';

export interface CsrfConfig {
  /** Origin(s) the request must come from, e.g. `https://af-rsch.example`. */
  allowedOrigins?: string[];
  /** Public base URL; its origin is always allowed. */
  publicUrl?: string;
  /** Session cookie name to look for when deciding whether CSRF applies. */
  sessionCookieName?: string;
  /**
   * When `true`, a Bearer header bypasses CSRF even with a session cookie.
   * Defaults to `false`; enable only when authentication prefers Bearer
   * credentials over cookies.
   */
  prefersBearer?: boolean;
  /** API key headers bypassing CSRF without cookies; defaults to `['x-api-key']`. */
  apiKeyHeaders?: string[];
  /**
   * When `true`, `Sec-Fetch-Site: same-site` without an `Origin` header is
   * allowed. Defaults to `false` so sister subdomains cannot write without an
   * explicitly allowed `Origin`.
   */
  allowSameSite?: boolean;
}

export class CsrfError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status = 403 as const;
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

function isSameOrigin(
  request: Request,
  allowed: Set<string>,
  allowSameSite = false,
): { allowed: boolean; reason?: string } {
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
    if (secFetchSite === 'same-origin' || secFetchSite === 'none' || (allowSameSite && secFetchSite === 'same-site')) {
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

/** {@link assertCsrf} for route handlers: the 403 `Response`, or `null` when allowed. */
export function checkCsrf(request: Request, config: CsrfConfig = {}): Response | null {
  try {
    assertCsrf(request, config);
    return null;
  } catch (error) {
    if (error instanceof CsrfError) return apiError(error.status, error.code, error.message);
    throw error;
  }
}

/**
 * Asserts that a cookie-authenticated mutation is not cross-site.
 *
 * - Bearer and configured API key headers bypass CSRF without a session cookie.
 * - `prefersBearer: true` explicitly permits Bearer to bypass with a cookie.
 * - Safe methods (GET/HEAD/OPTIONS/TRACE) are allowed.
 * - Otherwise `Origin` must be in the allowlist, or (when `Origin` is absent)
 *   `Sec-Fetch-Site` must be `same-origin` or `none` (or `same-site` when
 *   `allowSameSite: true`).
 *
 * Bypasses check header presence, not credential validity; authentication must
 * still validate credentials. Configure `sessionCookieName` for precise cookie
 * detection; otherwise any nonempty Cookie header prevents credential bypass.
 *
 * Throws `CsrfError` when the request is rejected.
 */
export function assertCsrf(request: Request, config: CsrfConfig = {}): void {
  const bearer = isBearerAuthenticated(request);
  const hasCookie = config.sessionCookieName
    ? hasSessionCookie(request, config.sessionCookieName)
    : Boolean(request.headers.get('cookie'));
  if (config.prefersBearer === true && bearer) return;
  if (!hasCookie && (bearer || (config.apiKeyHeaders ?? ['x-api-key']).some((header) => request.headers.has(header)))) return;

  // Safe methods never mutate state.
  if (SAFE_METHODS.has(request.method)) return;

  // Only cookie-authenticated mutations need the origin check. When a session
  // cookie name is configured, a request without it is not cookie-authenticated.
  if (config.sessionCookieName && !hasSessionCookie(request, config.sessionCookieName)) return;

  const allowed = buildAllowedOrigins(request, config);
  const result = isSameOrigin(request, allowed, config.allowSameSite === true);
  if (!result.allowed) {
    throw new CsrfError('csrf_rejected', result.reason ?? 'Cross-site request rejected');
  }
}

export interface LoginCsrfGuardOptions {
  /** Public base URL; defaults to `process.env.PUBLIC_URL`. */
  publicUrl?: string | null;
  /** Additional allowed origins merged into the computed allowlist. */
  allowedOrigins?: string[];
  /** Extra headers merged into error responses (`cache-control: no-store` is always set). */
  headers?: Record<string, string>;
}

/**
 * Builds the allowed origin list for a browser login POST from `publicUrl`,
 * `request.url`, `Host`, and `X-Forwarded-Host` / `X-Forwarded-Proto`.
 */
export function buildLoginAllowedOrigins(
  request: Request,
  publicUrl?: string | null,
  extraAllowedOrigins?: string[],
): string[] {
  const origins = new Set<string>();
  const publicOrigin = normalizeOrigin(publicUrl ?? null);
  if (publicOrigin) origins.add(publicOrigin);

  for (const origin of extraAllowedOrigins ?? []) {
    const normalized = normalizeOrigin(origin);
    if (normalized) origins.add(normalized);
  }

  let requestProtocol = 'http';
  try {
    const parsedUrl = new URL(request.url);
    origins.add(parsedUrl.origin);
    requestProtocol = parsedUrl.protocol.replace(/:$/, '') || 'http';
  } catch {
    /* ignore malformed request URL */
  }

  const forwardedProto = request.headers
    .get('x-forwarded-proto')
    ?.split(',')[0]
    ?.trim()
    .toLowerCase();
  const proto = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : requestProtocol;

  for (const rawHost of [request.headers.get('host'), request.headers.get('x-forwarded-host')]) {
    const host = rawHost?.split(',')[0]?.trim();
    if (!host) continue;
    const candidate = normalizeOrigin(`${proto}://${host}`);
    if (candidate) origins.add(candidate);
  }

  return [...origins];
}

/**
 * Shared login-route guard: enforces same-origin CSRF (`Origin`, `Sec-Fetch-Site`,
 * and `Referer` when `Origin` is omitted, with `prefersBearer: false`) and
 * `Content-Type: application/json` (415) before body parsing or throttling.
 *
 * Returns a `Response` on rejection or `null` when the request may proceed.
 */
export function checkLoginCsrfAndMediaType(
  request: Request,
  options: LoginCsrfGuardOptions = {},
): Response | null {
  const publicUrl = options.publicUrl ?? getEnvOrFile('PUBLIC_URL');
  const allowedOrigins = buildLoginAllowedOrigins(request, publicUrl, options.allowedOrigins);
  const headers: Record<string, string> = { 'cache-control': 'no-store', ...options.headers };

  try {
    assertCsrf(request, {
      publicUrl: publicUrl ?? undefined,
      allowedOrigins,
      prefersBearer: false,
    });
  } catch (error) {
    if (error instanceof CsrfError) {
      return Response.json(
        { error: 'csrf_origin_mismatch', message: error.message },
        { status: 403, headers },
      );
    }
    throw error;
  }

  // `assertCsrf` inspects Origin and Sec-Fetch-Site; also guard Referer when Origin is omitted.
  if (request.headers.get('origin') === null) {
    const referer = request.headers.get('referer');
    if (referer !== null) {
      const refererOrigin = normalizeOrigin(referer);
      if (!refererOrigin || !allowedOrigins.includes(refererOrigin)) {
        return Response.json(
          { error: 'csrf_origin_mismatch', message: 'Cross-site Referer rejected' },
          { status: 403, headers },
        );
      }
    }
  }

  const contentType = request.headers.get('content-type') ?? '';
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (mediaType !== 'application/json') {
    return Response.json(
      { error: 'unsupported_media_type', message: 'Content-Type must be application/json' },
      { status: 415, headers },
    );
  }

  return null;
}

/** Alias for {@link checkLoginCsrfAndMediaType}. */
export const guardLoginRequest = checkLoginCsrfAndMediaType;
