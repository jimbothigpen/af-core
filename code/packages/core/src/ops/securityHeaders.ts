/**
 * Browser security headers for `@agent-fabric/core/ops`.
 *
 * Provides a shared baseline Content-Security-Policy and hardening headers for
 * Next.js middleware and Web Standard `Response` handlers.
 */

const DEFAULT_HSTS_MAX_AGE_SECONDS = 31_536_000;

/**
 * Default browser security headers applied to `af-*` web responses.
 *
 * Note on `'unsafe-inline'`: `script-src` and `style-src` include
 * `'unsafe-inline'` by default so Next.js App Router hydration scripts and
 * runtime inline styles work without requiring per-request nonce plumbing in
 * every service. Callers that inject per-request CSP nonces can tighten the
 * policy by passing `scriptSrc` / `styleSrc` (for example `["'self'", `'nonce-${nonce}'`]`
 * or `'strict-dynamic'`) or a full `csp` override to {@link buildSecurityHeaders}
 * or {@link applySecurityHeaders}.
 */
export const DEFAULT_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Content-Security-Policy':
    "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; img-src 'self' data: blob:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
});

export type SecurityHeadersPathOverride = Omit<
  SecurityHeadersOptions,
  'pathname' | 'pathOverrides'
>;

export interface SecurityHeadersOptions {
  /** Full `Content-Security-Policy` override; replaces all directive options when set, or pass `null` to omit the header. */
  csp?: string | null;
  /** Override for the CSP `frame-ancestors` directive; defaults to `'none'`. */
  frameAncestors?: string;
  formAction?: readonly string[];
  publicUrl?: string;
  /** Override for CSP `script-src` sources; defaults to `["'self'", "'unsafe-inline'"]`. */
  scriptSrc?: readonly string[];
  /** Override for CSP `style-src` sources; defaults to `["'self'", "'unsafe-inline'"]`. */
  styleSrc?: readonly string[];
  /** Optional CSP `connect-src` sources; omitted unless specified. */
  connectSrc?: readonly string[];
  /** Override for CSP `img-src` sources; defaults to `["'self'", 'data:', 'blob:']`. */
  imgSrc?: readonly string[];
  /** Override for `Referrer-Policy`; defaults to `'no-referrer'`, or pass `null` to omit the header. */
  referrerPolicy?: string | null;
  /**
   * Enable `Strict-Transport-Security`. Pass `true` for `max-age=31536000; includeSubDomains`
   * (or {@link hstsMaxAgeSeconds}), or pass a custom header value string.
   */
  hsts?: boolean | string;
  /** Max-age in seconds when `hsts` is enabled; defaults to `31536000` (1 year). */
  hstsMaxAgeSeconds?: number;
  /** Request pathname (or URL) used to match {@link pathOverrides}. */
  pathname?: string;
  /** Per-path header overrides keyed by exact pathname (e.g. `'/oauth/authorize'`) or `'/*'` prefix (e.g. `'/oauth/*'`). */
  pathOverrides?: Readonly<Record<string, SecurityHeadersPathOverride>>;
}

function normalizePathname(rawPath: string): string {
  let path = rawPath;
  if (path.startsWith('http://') || path.startsWith('https://')) {
    try {
      path = new URL(path).pathname;
    } catch {
      // keep rawPath if URL parsing fails
    }
  }
  const queryIdx = path.indexOf('?');
  if (queryIdx !== -1) path = path.slice(0, queryIdx);
  const hashIdx = path.indexOf('#');
  if (hashIdx !== -1) path = path.slice(0, hashIdx);
  if (path.length > 1 && path.endsWith('/')) {
    path = path.slice(0, -1);
  }
  return path;
}

function resolvePathOverride(
  pathname: string | undefined,
  pathOverrides: Readonly<Record<string, SecurityHeadersPathOverride>> | undefined,
): SecurityHeadersPathOverride | undefined {
  if (!pathname || !pathOverrides) return undefined;
  const normalized = normalizePathname(pathname);

  let bestWildcardLength = -1;
  let bestWildcardOverride: SecurityHeadersPathOverride | undefined;

  for (const [pattern, override] of Object.entries(pathOverrides)) {
    if (pattern.endsWith('/*')) {
      const prefix = normalizePathname(pattern.slice(0, -1));
      const matches =
        prefix === '/'
          ? normalized.startsWith('/')
          : normalized === prefix || normalized.startsWith(`${prefix}/`);
      if (matches && prefix.length > bestWildcardLength) {
        bestWildcardLength = prefix.length;
        bestWildcardOverride = override;
      }
    } else if (normalizePathname(pattern) === normalized) {
      return override;
    }
  }

  return bestWildcardOverride;
}

function joinSources(sources: readonly string[] | undefined, fallback: string): string {
  return sources && sources.length > 0 ? sources.join(' ') : fallback;
}

function buildCsp(options: SecurityHeadersOptions): string {
  if (typeof options.csp === 'string') return options.csp;
  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    `form-action ${joinSources(options.formAction, "'self'")}`,
    `frame-ancestors ${options.frameAncestors ?? "'none'"}`,
    "object-src 'none'",
    `img-src ${joinSources(options.imgSrc, "'self' data: blob:")}`,
    "font-src 'self' data:",
    `style-src ${joinSources(options.styleSrc, "'self' 'unsafe-inline'")}`,
    `script-src ${joinSources(options.scriptSrc, "'self' 'unsafe-inline'")}`,
  ];
  if (options.connectSrc && options.connectSrc.length > 0) {
    directives.push(`connect-src ${options.connectSrc.join(' ')}`);
  }
  return directives.join('; ');
}

/** Builds a fresh security header map from {@link DEFAULT_SECURITY_HEADERS} and options. */
export function buildSecurityHeaders(options: SecurityHeadersOptions = {}): Record<string, string> {
  const override = resolvePathOverride(options.pathname, options.pathOverrides);
  const effective: SecurityHeadersOptions = override ? { ...options, ...override } : options;

  const headers: Record<string, string> = {
    'X-Frame-Options': DEFAULT_SECURITY_HEADERS['X-Frame-Options']!,
    'X-Content-Type-Options': DEFAULT_SECURITY_HEADERS['X-Content-Type-Options']!,
  };

  if (effective.csp !== null) {
    headers['Content-Security-Policy'] = buildCsp(effective);
  }

  if (effective.referrerPolicy !== null) {
    headers['Referrer-Policy'] =
      effective.referrerPolicy !== undefined && effective.referrerPolicy.trim() !== ''
        ? effective.referrerPolicy
        : DEFAULT_SECURITY_HEADERS['Referrer-Policy']!;
  }

  if (typeof effective.hsts === 'string') {
    if (effective.hsts.trim() !== '') {
      headers['Strict-Transport-Security'] = effective.hsts;
    }
  } else if (
    effective.hsts === true ||
    (effective.hsts !== false &&
      (effective.hstsMaxAgeSeconds !== undefined || effective.publicUrl?.startsWith('https://')))
  ) {
    const maxAge = Math.max(0, Math.floor(effective.hstsMaxAgeSeconds ?? DEFAULT_HSTS_MAX_AGE_SECONDS));
    headers['Strict-Transport-Security'] = `max-age=${maxAge}; includeSubDomains`;
  }

  return headers;
}

/**
 * Applies security headers to a Web Standard `Response`.
 *
 * Mutates `response.headers` in place when mutable, and falls back to cloning
 * the `Response` with a mutable `Headers` instance when `response.headers` is
 * immutable (such as `Response.redirect(...)` or `fetch()` responses).
 */
export function applySecurityHeaders<T extends Response>(
  response: T,
  options?: SecurityHeadersOptions,
): Response {
  const securityHeaders = buildSecurityHeaders(options);
  try {
    for (const [key, value] of Object.entries(securityHeaders)) {
      response.headers.set(key, value);
    }
    return response;
  } catch {
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(securityHeaders)) {
      headers.set(key, value);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}
