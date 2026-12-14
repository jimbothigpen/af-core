/**
 * OAuth 2.1 Protected Resource Metadata (RFC 9728) helpers for `@agent-fabric/core/mcp`.
 *
 * Provides composable helpers to resolve the configured OAuth authorization
 * server, build RFC 9728 metadata documents, serve `GET /.well-known/oauth-protected-resource`,
 * and format `WWW-Authenticate: Bearer resource_metadata="..."` challenges.
 *
 * When no authorization server is configured, helpers behave as clean no-ops
 * (`null` metadata, `404` handler response, plain `Bearer` challenge).
 */

import { getEnvOrFile } from '../config/env.js';

export const WELL_KNOWN_PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource';

/** RFC 9728 OAuth 2.0/2.1 Protected Resource Metadata document. */
export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  bearer_methods_supported: string[];
  scopes_supported?: string[];
  resource_name?: string;
  resource_documentation?: string;
}

/** Configuration for resolving and building Protected Resource Metadata. */
export interface ProtectedResourceMetadataOptions {
  /** Canonical resource identifier URL; falls back to `PUBLIC_URL`, then `request.url` origin. */
  resource?: string;
  /** Explicit authorization server URL; falls back to `AF_OAUTH_AUTHORIZATION_SERVER`. */
  authorizationServer?: string;
  /** Explicit list of authorization server URLs (takes precedence when provided). */
  authorizationServers?: readonly string[];
  /** Optional `scopes_supported` list advertised in RFC 9728 metadata. */
  scopesSupported?: readonly string[];
  /** Optional `bearer_methods_supported` list (defaults to `['header']`). */
  bearerMethodsSupported?: readonly string[];
  /** Human-readable `resource_name` advertised in RFC 9728 metadata. */
  resourceName?: string;
  /** Documentation URL `resource_documentation` advertised in RFC 9728 metadata. */
  resourceDocumentation?: string;
  /** Explicit metadata URL override used by {@link resolveResourceMetadataUrl}. */
  resourceMetadataUrl?: string;
  /** Environment map used for env lookups; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Request used to infer resource origin when `resource` and `PUBLIC_URL` are unset. */
  request?: Request;
}

/** Options for {@link createProtectedResourceMetadataHandler}. */
export interface ProtectedResourceMetadataHandlerOptions extends ProtectedResourceMetadataOptions {
  /** `Cache-Control` response header value (defaults to `'no-store'`). */
  cacheControl?: string;
}

/** Options for {@link formatBearerWwwAuthenticate}. */
export interface BearerWwwAuthenticateOptions extends ProtectedResourceMetadataOptions {
  /** Optional RFC 6750 `scope` parameter. */
  scope?: string;
  /** Optional RFC 6750 `error` code (e.g. `invalid_token`, `insufficient_scope`). */
  error?: string;
  /** Optional RFC 6750 `error_description`. */
  errorDescription?: string;
}

/** Web Standard route handler for `GET /.well-known/oauth-protected-resource`. */
export type ProtectedResourceMetadataHandler = (request: Request) => Response;

function normalizeHttpUrl(
  raw: string,
  label: string,
  { stripTrailingSlash = true }: { stripTrailingSlash?: boolean } = {},
): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label}: must be an absolute http(s) URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${label}: protocol must be http or https`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${label}: must not contain credentials`);
  }
  if (parsed.hash) {
    throw new Error(`Invalid ${label}: must not contain a fragment`);
  }
  const normalized = parsed.toString();
  return stripTrailingSlash ? normalized.replace(/\/+$/, '') : normalized;
}

function resolveRequestOrigin(request: Request): string {
  let parsed: URL;
  try {
    parsed = new URL(request.url);
  } catch {
    throw new Error('Invalid request URL: cannot derive protected resource origin');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Invalid request URL: protocol must be http or https');
  }
  return parsed.origin;
}

function formatQuotedParam(key: string, value: string): string {
  const sanitized = value.replace(/[\r\n]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');
  const escaped = sanitized.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `${key}="${escaped}"`;
}

/**
 * Validates explicit static URL fields in {@link ProtectedResourceMetadataOptions}
 * so misconfigured handlers fail fast at construction time.
 */
export function validateProtectedResourceMetadataOptions(options?: ProtectedResourceMetadataOptions): void {
  if (!options) return;
  if (options.authorizationServer?.trim()) {
    normalizeHttpUrl(options.authorizationServer, 'OAuth authorization server URL');
  }
  if (options.authorizationServers !== undefined) {
    for (const entry of options.authorizationServers) {
      if (typeof entry !== 'string' || !entry.trim()) {
        throw new Error('Invalid OAuth authorization server URL: entries must be non-empty http(s) URLs');
      }
      normalizeHttpUrl(entry, 'OAuth authorization server URL');
    }
  }
  if (options.resource?.trim()) {
    normalizeHttpUrl(options.resource, 'protected resource URL');
  }
  if (options.resourceDocumentation?.trim()) {
    normalizeHttpUrl(options.resourceDocumentation, 'resource documentation URL', { stripTrailingSlash: false });
  }
  if (options.resourceMetadataUrl?.trim()) {
    normalizeHttpUrl(options.resourceMetadataUrl, 'resource metadata URL', { stripTrailingSlash: false });
  }
}

/**
 * Resolves the OAuth 2.1 authorization server URL from `explicitUrl`, else
 * `AF_OAUTH_AUTHORIZATION_SERVER`.
 *
 * Normalizes trailing slashes and returns `null` when unconfigured. Fails
 * closed (throws) on malformed or non-`http(s)` URLs.
 */
export function resolveOAuthAuthorizationServer(
  env: NodeJS.ProcessEnv = process.env,
  explicitUrl?: string,
): string | null {
  const raw = explicitUrl?.trim()
    || getEnvOrFile('AF_OAUTH_AUTHORIZATION_SERVER', env)?.trim();
  if (!raw) return null;
  return normalizeHttpUrl(raw, 'OAuth authorization server URL');
}

function resolveAuthorizationServers(options?: ProtectedResourceMetadataOptions): string[] {
  if (options?.authorizationServers !== undefined) {
    const seen = new Set<string>();
    const servers: string[] = [];
    if (options.authorizationServer?.trim()) {
      const single = normalizeHttpUrl(options.authorizationServer, 'OAuth authorization server URL');
      seen.add(single);
      servers.push(single);
    }
    for (const entry of options.authorizationServers) {
      if (typeof entry !== 'string' || !entry.trim()) {
        throw new Error('Invalid OAuth authorization server URL: entries must be non-empty http(s) URLs');
      }
      const normalized = normalizeHttpUrl(entry, 'OAuth authorization server URL');
      if (!seen.has(normalized)) {
        seen.add(normalized);
        servers.push(normalized);
      }
    }
    return servers;
  }

  const single = resolveOAuthAuthorizationServer(options?.env, options?.authorizationServer);
  return single ? [single] : [];
}

function resolveResourceUrl(options?: ProtectedResourceMetadataOptions, request?: Request): string | null {
  const env = options?.env ?? process.env;
  const raw = options?.resource?.trim() || getEnvOrFile('PUBLIC_URL', env)?.trim();
  if (raw) {
    return normalizeHttpUrl(raw, 'protected resource URL');
  }
  const targetRequest = request ?? options?.request;
  if (targetRequest) {
    return resolveRequestOrigin(targetRequest);
  }
  return null;
}

/**
 * Builds an RFC 9728 Protected Resource Metadata document, or returns `null`
 * when no authorization server is configured.
 */
export function buildProtectedResourceMetadata(
  options: ProtectedResourceMetadataOptions = {},
): ProtectedResourceMetadata | null {
  const authorizationServers = resolveAuthorizationServers(options);
  if (authorizationServers.length === 0) return null;

  const resource = resolveResourceUrl(options);
  if (!resource) {
    throw new Error(
      'Cannot build Protected Resource Metadata without a resource URL (provide resource, PUBLIC_URL, or request)',
    );
  }

  const bearerMethods = options.bearerMethodsSupported?.length
    ? [...options.bearerMethodsSupported]
    : ['header'];

  const metadata: ProtectedResourceMetadata = {
    resource,
    authorization_servers: authorizationServers,
    bearer_methods_supported: bearerMethods,
  };

  if (options.scopesSupported?.length) {
    metadata.scopes_supported = [...options.scopesSupported];
  }
  const resourceName = options.resourceName?.trim();
  if (resourceName) {
    metadata.resource_name = resourceName;
  }
  const resourceDocumentation = options.resourceDocumentation?.trim();
  if (resourceDocumentation) {
    metadata.resource_documentation = normalizeHttpUrl(resourceDocumentation, 'resource documentation URL', {
      stripTrailingSlash: false,
    });
  }

  return metadata;
}

/**
 * Resolves the `resource_metadata` URL for `WWW-Authenticate` challenges.
 *
 * Returns `options.resourceMetadataUrl` when supplied, else
 * `${origin}/.well-known/oauth-protected-resource${path}` (per RFC 9728 §3.1,
 * inserting `/.well-known/oauth-protected-resource` before any non-empty
 * resource path) when an authorization server is configured and a resource
 * (`resource`, `PUBLIC_URL`, or `request` origin) is available, else `null`.
 */
export function resolveResourceMetadataUrl(
  options?: ProtectedResourceMetadataOptions,
  request?: Request,
): string | null {
  if (options?.resourceMetadataUrl?.trim()) {
    return normalizeHttpUrl(options.resourceMetadataUrl, 'resource metadata URL', {
      stripTrailingSlash: false,
    });
  }
  const authorizationServers = resolveAuthorizationServers(options);
  if (authorizationServers.length === 0) return null;

  const resource = resolveResourceUrl(options, request);
  if (!resource) return null;

  const parsed = new URL(resource);
  const resourcePath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${WELL_KNOWN_PROTECTED_RESOURCE_PATH}${resourcePath}`;
}

/**
 * Formats an RFC 6750 / RFC 9728 `WWW-Authenticate` header value.
 *
 * Returns `'Bearer resource_metadata="<url>"'` (plus optional escaped `scope`,
 * `error`, `error_description`) when metadata or challenge parameters are
 * configured, or plain `'Bearer'` when unconfigured.
 */
export function formatBearerWwwAuthenticate(
  options?: BearerWwwAuthenticateOptions,
  request?: Request,
): string {
  const params: string[] = [];
  const metadataUrl = resolveResourceMetadataUrl(options, request);
  if (metadataUrl) {
    params.push(formatQuotedParam('resource_metadata', metadataUrl));
  }
  const scope = options?.scope?.trim();
  if (scope) {
    params.push(formatQuotedParam('scope', scope));
  }
  const error = options?.error?.trim();
  if (error) {
    params.push(formatQuotedParam('error', error));
  }
  const errorDescription = options?.errorDescription?.trim();
  if (errorDescription) {
    params.push(formatQuotedParam('error_description', errorDescription));
  }
  return params.length === 0 ? 'Bearer' : `Bearer ${params.join(', ')}`;
}

/**
 * Creates a Web Standard `GET`/`HEAD` route handler for
 * `/.well-known/oauth-protected-resource`.
 *
 * Returns `200` with RFC 9728 JSON when configured, `404` JSON when no
 * authorization server is configured, and `405` (`Allow: GET, HEAD`) for
 * other HTTP methods.
 */
export function createProtectedResourceMetadataHandler(
  options: ProtectedResourceMetadataHandlerOptions = {},
): ProtectedResourceMetadataHandler {
  validateProtectedResourceMetadataOptions(options);
  const cacheControl = options.cacheControl ?? 'no-store';

  return function protectedResourceMetadataHandler(request: Request): Response {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(
        JSON.stringify({
          error: 'method_not_allowed',
          message: 'Only GET and HEAD are supported on the protected resource metadata endpoint.',
        }),
        {
          status: 405,
          headers: {
            allow: 'GET, HEAD',
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          },
        },
      );
    }

    const metadata = buildProtectedResourceMetadata({ ...options, request });
    if (!metadata) {
      return new Response(
        request.method === 'HEAD'
          ? null
          : JSON.stringify({
              error: 'not_configured',
              message: 'OAuth protected resource metadata is not configured.',
            }),
        {
          status: 404,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': cacheControl,
          },
        },
      );
    }

    return new Response(request.method === 'HEAD' ? null : JSON.stringify(metadata), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': cacheControl,
      },
    });
  };
}
