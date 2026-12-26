import { PUBLIC_ERROR_SYMBOL } from './publicErrorMark.js';
import { getEnvBool } from '../config/env.js';
import { jsonResponse } from './response.js';

/**
 * Runtime `UI_ENABLED` gate helpers for `@agent-fabric/core/ops`.
 *
 * `af-*` services are API-first: disabling the web UI via `UI_ENABLED=false`
 * keeps `/api/health`, `/api/ready`, `/api/mcp`, `/api/openapi.json`,
 * `/api/capabilities`, and all `/api/*` routes active while returning `404` for
 * browser UI pages.
 */

const DEFAULT_DISABLED_BODY = Object.freeze({
  error: 'ui_disabled',
  message: 'Web UI is disabled (UI_ENABLED=false). Use the REST API or MCP endpoint.',
});

export interface UiGateOptions {
  /** Environment map to read `UI_ENABLED` from; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** HTTP status returned for blocked UI paths; defaults to `404`. */
  status?: number;
  /** JSON body returned for blocked UI paths. */
  body?: unknown;
  /** Additional non-API path prefixes or predicate to keep enabled when `UI_ENABLED=false`. */
  allowPaths?: readonly string[] | ((pathname: string) => boolean);
}

/** Thrown by {@link assertUiEnabled} when the web UI is disabled. */
export class UiDisabledError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status = 404 as const;
  readonly code = 'ui_disabled' as const;

  constructor(message = 'Web UI is disabled (UI_ENABLED=false). Use the REST API or MCP endpoint.') {
    super(message);
    this.name = 'UiDisabledError';
  }
}

function extractPathname(requestOrPath: Request | URL | string): string {
  if (requestOrPath instanceof URL) return requestOrPath.pathname;
  if (typeof requestOrPath === 'string') {
    return new URL(requestOrPath, 'http://localhost').pathname;
  }
  return new URL(requestOrPath.url, 'http://localhost').pathname;
}

function isAllowedPath(
  pathname: string,
  allowPaths?: readonly string[] | ((pathname: string) => boolean),
): boolean {
  if (!allowPaths) return false;
  if (typeof allowPaths === 'function') return Boolean(allowPaths(pathname));
  return allowPaths.some((allowed) => {
    if (allowed === '/') return pathname === '/';
    const normalized = allowed.startsWith('/') ? allowed : `/${allowed}`;
    const prefix = normalized.endsWith('/') ? normalized : `${normalized}/`;
    return pathname === normalized || pathname.startsWith(prefix);
  });
}

/** Returns `true` when the web UI is enabled (`UI_ENABLED`, default `true`). */
export function isUiEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return getEnvBool('UI_ENABLED', true, env);
}

/**
 * Returns `true` for `/api/*` and `/.well-known/*` system and API routes that
 * must stay active even when `UI_ENABLED=false` (including `/api/health`,
 * `/api/ready`, `/api/mcp`, `/api/openapi.json`, `/api/capabilities`, and
 * `/.well-known/oauth-protected-resource`).
 */
export function isApiOrSystemPath(pathname: string): boolean {
  const clean = pathname.split(/[?#]/, 1)[0] ?? '';
  return (
    clean === '/api' ||
    clean.startsWith('/api/') ||
    clean === '/.well-known' ||
    clean.startsWith('/.well-known/')
  );
}

/**
 * Throws {@link UiDisabledError} (`status = 404`) when `UI_ENABLED=false`,
 * unless `pathname` is an API/system path.
 */
export function assertUiEnabled(pathname?: string, env: NodeJS.ProcessEnv = process.env): void {
  if (pathname !== undefined && isApiOrSystemPath(extractPathname(pathname))) {
    return;
  }
  if (!isUiEnabled(env)) {
    throw new UiDisabledError();
  }
}

/**
 * Creates a request/path gate suitable for Next.js middleware or route guards.
 *
 * Returns `null` when `UI_ENABLED=true`, when the path is an API/system route,
 * or when `allowPaths` permits it; otherwise returns a `404` JSON `Response`.
 */
export function createUiGate(
  options: UiGateOptions = {},
): (requestOrPath: Request | URL | string) => Response | null {
  const status = options.status ?? 404;
  const body = options.body ?? DEFAULT_DISABLED_BODY;

  return function uiGate(requestOrPath: Request | URL | string): Response | null {
    if (isUiEnabled(options.env)) return null;
    const pathname = extractPathname(requestOrPath);
    if (isApiOrSystemPath(pathname)) return null;
    if (isAllowedPath(pathname, options.allowPaths)) return null;
    return jsonResponse(body, status);
  };
}
