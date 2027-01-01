import { z } from 'zod';
import { sessionCookieName } from '../auth/session.js';
import { WELL_KNOWN_PROTECTED_RESOURCE_PATH } from '../mcp/prm.js';
import type { OpenApiResponseSpec, OpenApiRoute } from './openapi.js';

/**
 * Built-in OpenAPI 3.1.0 route and error descriptors for `@agent-fabric/core`
 * endpoints (local users, sign-in, session, sign-out, OIDC, health, ready,
 * capabilities, and MCP).
 */

/** Common JSON error reply schema emitted by `apiError` / `publicError` and core route handlers. */
export const coreErrorSchema = z.object({
  error: z.string(),
  message: z.string().optional(),
  requestId: z.string().optional(),
});

export type CoreRouteGroup =
  | 'localUsers'
  | 'login'
  | 'session'
  | 'logout'
  | 'oidc'
  | 'apiKeys'
  | 'audit'
  | 'health'
  | 'ready'
  | 'capabilities'
  | 'mcp';

export interface CoreRouteOptions {
  /** Service slug used to derive the session cookie name via `sessionCookieName(service)`. */
  service?: string;
  /** Explicit session cookie name override (takes precedence over `service`). */
  cookieName?: string;
  /** Security scheme name for cookie auth in `components.securitySchemes` (default `'cookieAuth'`). */
  cookieSecuritySchemeName?: string;
  /** Security scheme name for bearer auth in `components.securitySchemes` (default `'bearerAuth'`). */
  bearerSecuritySchemeName?: string;
  /** Optional per-group inclusion toggles; all core route groups are included by default. */
  include?: Partial<Record<CoreRouteGroup, boolean>>;
  /** Base path for local-user routes (default `'/api/auth/local-users'`). */
  localUsersBasePath?: string;
  /** Base path for API key routes (default `'/api/keys'`). */
  apiKeysBasePath?: string;
  /** Path for `GET` audit log listing (default `'/api/audit'`). */
  auditPath?: string;
  /** Path for `POST` local login (default `'/api/auth/login'`). */
  loginPath?: string;
  /** Path for `GET` login capabilities (default `'/api/auth/capabilities'`). */
  loginCapabilitiesPath?: string;
  /** Path for `GET` session info (default `'/api/auth/session'`). */
  sessionPath?: string;
  /** Path for `POST` sign-out (default `'/api/auth/logout'`). */
  logoutPath?: string;
  /** OIDC route paths. */
  oidc?: {
    login?: string;
    callback?: string;
    logout?: string;
  };
  /** Path for `GET` liveness probe (default `'/api/health'`). */
  healthPath?: string;
  /** Path for `GET` readiness probe (default `'/api/ready'`). */
  readyPath?: string;
  /** Path for `GET` capabilities (default `'/api/capabilities'`). */
  capabilitiesPath?: string;
  /** Path for `POST` MCP Streamable HTTP endpoint (default `'/api/mcp'`). */
  mcpPath?: string;
  /** Path for `GET` RFC 9728 Protected Resource Metadata (default `'/.well-known/oauth-protected-resource'`). */
  mcpProtectedResourcePath?: string;
}

const publicLocalUserSchema = z.object({
  id: z.string(),
  username: z.string(),
  role: z.enum(['admin', 'user']),
  isActive: z.boolean(),
  tenantId: z.string(),
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  readOnly: z.boolean().optional(),
});

const sessionUserSchema = z.object({
  id: z.string(),
  label: z.string(),
  role: z.string(),
  authMethod: z.string(),
  tenantId: z.string(),
});

const userIdParamSchema = z.object({
  id: z.string().min(1).describe('Local user identifier'),
});

const apiKeyIdParamSchema = z.object({
  id: z.string().min(1).describe('API key identifier'),
});

const apiKeyItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string(),
  scopes: z.array(z.string()),
  userId: z.string().nullable(),
  rateLimitRpm: z.number().int().nullable(),
  expiresAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdAt: z.string(),
});

const auditItemSchema = z.object({
  id: z.string(),
  actor: z.string().nullable(),
  authMethod: z.string().nullable(),
  resourceType: z.string().nullable(),
  resourceId: z.string().nullable(),
  action: z.string(),
  summary: z.string().nullable(),
  detail: z.string().nullable(),
  tenantId: z.string(),
  createdAt: z.string(),
});

const readyCheckResultSchema = z.object({
  status: z.enum(['ok', 'error']),
  critical: z.boolean(),
  durationMs: z.number(),
  error: z.string().optional(),
});

const ERROR_DESCRIPTIONS: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
};

function errorResponses(...statuses: number[]): Record<number, OpenApiResponseSpec> {
  const out: Record<number, OpenApiResponseSpec> = {};
  for (const status of statuses) {
    out[status] = {
      description: ERROR_DESCRIPTIONS[status] ?? 'Error',
      schema: coreErrorSchema,
    };
  }
  return out;
}

function normalizePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed || trimmed === '/') return '/';
  return trimmed.replace(/\/+$/, '');
}

/** Resolves the session cookie name from `coreRouteOptions` (`cookieName`, else `sessionCookieName(service)`). */
export function resolveCoreSessionCookieName(options?: CoreRouteOptions): string {
  const explicit = options?.cookieName?.trim();
  if (explicit) return explicit;
  const service = options?.service?.trim();
  if (service) return sessionCookieName(service);
  return 'af_session';
}

/** Builds default `cookieAuth` and `bearerAuth` security schemes for `components.securitySchemes`. */
export function buildCoreSecuritySchemes(options?: CoreRouteOptions): Record<string, Record<string, unknown>> {
  const cookieScheme = options?.cookieSecuritySchemeName?.trim() || 'cookieAuth';
  const bearerScheme = options?.bearerSecuritySchemeName?.trim() || 'bearerAuth';
  const cookieName = resolveCoreSessionCookieName(options);

  return {
    [bearerScheme]: {
      type: 'http',
      scheme: 'bearer',
      description: 'Scoped service or af-keys Bearer token.',
    },
    [cookieScheme]: {
      type: 'apiKey',
      in: 'cookie',
      name: cookieName,
      description: `Signed v2 session cookie (${cookieName}).`,
    },
  };
}

/** Builds OpenAPI 3.1.0 route descriptors for `@agent-fabric/core` endpoints. */
export function buildCoreRoutes(options: CoreRouteOptions = {}): OpenApiRoute[] {
  const include = options.include ?? {};
  const isEnabled = (group: CoreRouteGroup): boolean => include[group] !== false;

  const cookieScheme = options.cookieSecuritySchemeName?.trim() || 'cookieAuth';
  const bearerScheme = options.bearerSecuritySchemeName?.trim() || 'bearerAuth';
  const cookieSecurity = [{ [cookieScheme]: [] }];
  const bearerSecurity = [{ [bearerScheme]: [] }];

  const routes: OpenApiRoute[] = [];

  if (isEnabled('health')) {
    routes.push({
      method: 'GET',
      path: normalizePath(options.healthPath ?? '/api/health'),
      operationId: 'getHealth',
      summary: 'Liveness probe',
      tags: ['Operations'],
      responses: {
        200: {
          description: 'Service is alive',
          schema: z.object({
            status: z.literal('ok'),
            service: z.string(),
            version: z.string(),
            build: z.string(),
            commit: z.string(),
            coreVersion: z.string(),
            uptimeSeconds: z.number(),
            timestamp: z.string(),
          }),
        },
      },
    });
  }

  if (isEnabled('ready')) {
    const readyPayloadSchema = z.object({
      status: z.enum(['ready', 'degraded', 'not_ready']),
      service: z.string(),
      checks: z.record(z.string(), readyCheckResultSchema),
      timestamp: z.string(),
    });
    routes.push({
      method: 'GET',
      path: normalizePath(options.readyPath ?? '/api/ready'),
      operationId: 'getReady',
      summary: 'Readiness probe',
      tags: ['Operations'],
      responses: {
        200: { description: 'Service is ready or degraded', schema: readyPayloadSchema },
        503: { description: 'Service is not ready', schema: readyPayloadSchema },
      },
    });
  }

  if (isEnabled('capabilities')) {
    routes.push({
      method: 'GET',
      path: normalizePath(options.capabilitiesPath ?? '/api/capabilities'),
      operationId: 'getCapabilities',
      summary: 'Self-describing runtime flags, RBAC scopes, MCP tools, and config schema',
      tags: ['Discovery'],
      responses: {
        200: {
          description: 'Service capabilities',
          schema: z.object({
            service: z.string(),
            version: z.string(),
            runtimeFlags: z.record(z.string(), z.union([z.boolean(), z.string(), z.number()])),
            scopes: z.array(z.union([z.string(), z.object({ name: z.string(), description: z.string().optional() })])),
            mcpTools: z.array(z.record(z.string(), z.unknown())),
            events: z
              .array(
                z.object({
                  name: z.string(),
                  description: z.string().optional(),
                  scopes: z.array(z.string()).optional(),
                }),
              )
              .optional(),
            mcpProtocolVersions: z.array(z.string()).optional(),
            config: z.object({
              schema: z.record(z.string(), z.unknown()),
              uiHints: z.record(z.string(), z.record(z.string(), z.unknown())),
            }),
          }),
        },
      },
    });
  }

  if (isEnabled('mcp')) {
    routes.push(
      {
        method: 'POST',
        path: normalizePath(options.mcpPath ?? '/api/mcp'),
        operationId: 'invokeMcp',
        summary: 'Streamable HTTP MCP JSON-RPC endpoint',
        tags: ['MCP'],
        security: bearerSecurity,
        requestBody: {
          description: 'JSON-RPC 2.0 MCP request envelope',
          schema: z.object({
            jsonrpc: z.literal('2.0'),
            id: z.union([z.string(), z.number()]).optional(),
            method: z.string(),
            params: z.record(z.string(), z.unknown()).optional(),
          }),
        },
        responses: {
          200: { description: 'MCP JSON-RPC response' },
          ...errorResponses(400, 401, 403, 404, 405, 413, 429, 503),
        },
      },
      {
        method: 'GET',
        path: normalizePath(options.mcpProtectedResourcePath ?? WELL_KNOWN_PROTECTED_RESOURCE_PATH),
        operationId: 'getOAuthProtectedResourceMetadata',
        summary: 'RFC 9728 OAuth 2.1 Protected Resource Metadata',
        tags: ['MCP'],
        responses: {
          200: {
            description: 'Protected resource metadata document',
            schema: z.object({
              resource: z.string(),
              authorization_servers: z.array(z.string()),
              bearer_methods_supported: z.array(z.string()),
              scopes_supported: z.array(z.string()).optional(),
              resource_name: z.string().optional(),
              resource_documentation: z.string().optional(),
            }),
          },
          ...errorResponses(404, 405),
        },
      },
    );
  }

  if (isEnabled('login')) {
    routes.push(
      {
        method: 'GET',
        path: normalizePath(options.loginCapabilitiesPath ?? '/api/auth/capabilities'),
        operationId: 'getAuthCapabilities',
        summary: 'Runtime login capabilities (local, oidc, bootstrap)',
        tags: ['Auth'],
        responses: {
          200: {
            description: 'Login capabilities',
            schema: z.object({
              local: z.boolean(),
              oidc: z.boolean(),
              bootstrap: z.boolean(),
            }),
          },
          ...errorResponses(405, 503),
        },
      },
      {
        method: 'POST',
        path: normalizePath(options.loginPath ?? '/api/auth/login'),
        operationId: 'loginLocal',
        summary: 'Authenticate with local username and password and mint a session cookie',
        tags: ['Auth'],
        requestBody: z.object({
          username: z.string().min(1),
          password: z.string().min(1),
          tenantId: z.string().optional(),
        }),
        responses: {
          200: {
            description: 'Authenticated session',
            schema: z.object({
              authenticated: z.literal(true),
              user: sessionUserSchema,
            }),
          },
          ...errorResponses(400, 401, 403, 405, 413, 415, 429, 503),
        },
      },
    );
  }

  if (isEnabled('session')) {
    routes.push({
      method: 'GET',
      path: normalizePath(options.sessionPath ?? '/api/auth/session'),
      operationId: 'getSession',
      summary: 'Current authenticated session user, or null when unauthenticated',
      tags: ['Auth'],
      responses: {
        200: {
          description: 'Current session status',
          schema: z.object({
            authenticated: z.boolean(),
            user: sessionUserSchema.nullable(),
          }),
        },
        ...errorResponses(405, 503),
      },
    });
  }

  if (isEnabled('logout')) {
    routes.push({
      method: 'POST',
      path: normalizePath(options.logoutPath ?? '/api/auth/logout'),
      operationId: 'logout',
      summary: 'Revoke the active session and clear the session cookie',
      tags: ['Auth'],
      security: cookieSecurity,
      responses: {
        204: { description: 'Session cleared' },
        ...errorResponses(405, 503),
      },
    });
  }

  if (isEnabled('oidc')) {
    routes.push(
      {
        method: 'GET',
        path: normalizePath(options.oidc?.login ?? '/api/auth/oidc/login'),
        operationId: 'oidcLogin',
        summary: 'Initiate OIDC authorization code flow with PKCE',
        tags: ['OIDC'],
        query: z.object({
          return_to: z.string().optional().describe('Post-login redirect path'),
          returnTo: z.string().optional().describe('Post-login redirect path (legacy alias)'),
        }),
        responses: {
          302: { description: 'Redirect to OIDC authorization endpoint' },
          ...errorResponses(405, 502),
        },
      },
      {
        method: 'GET',
        path: normalizePath(options.oidc?.callback ?? '/api/auth/oidc/callback'),
        operationId: 'oidcCallback',
        summary: 'Handle OIDC authorization callback and mint a session cookie',
        tags: ['OIDC'],
        query: z.object({
          state: z.string().optional(),
          code: z.string().optional(),
          error: z.string().optional(),
          error_description: z.string().optional(),
        }),
        responses: {
          302: { description: 'Redirect to application return path' },
          ...errorResponses(400, 401, 403, 405, 502, 503),
        },
      },
      {
        method: 'POST',
        path: normalizePath(options.oidc?.logout ?? '/api/auth/oidc/logout'),
        operationId: 'oidcLogout',
        summary: 'Clear OIDC session and transaction cookies',
        tags: ['OIDC'],
        security: cookieSecurity,
        responses: {
          204: { description: 'Session cleared' },
          303: { description: 'Redirect after sign-out' },
          ...errorResponses(405, 503),
        },
      },
    );
  }

  if (isEnabled('apiKeys')) {
    const base = normalizePath(options.apiKeysBasePath ?? '/api/keys');
    routes.push(
      {
        method: 'GET',
        path: base,
        operationId: 'listApiKeys',
        summary: 'List tenant-scoped API keys',
        tags: ['API Keys'],
        security: cookieSecurity,
        query: z.object({
          limit: z.number().int().min(1).max(200).optional(),
          cursor: z.string().optional(),
          q: z.string().optional(),
          include: z.enum(['inactive']).optional(),
        }),
        responses: {
          200: {
            description: 'API keys',
            schema: z.object({ items: z.array(apiKeyItemSchema), nextCursor: z.string().nullable() }),
          },
          ...errorResponses(401, 403, 429, 503),
        },
      },
      {
        method: 'POST',
        path: base,
        operationId: 'createApiKey',
        summary: 'Create a tenant-scoped API key',
        tags: ['API Keys'],
        security: cookieSecurity,
        requestBody: z.object({
          name: z.string().min(1).max(200),
          scopes: z.array(z.string()),
          expiresInDays: z.number().positive().max(36_500).nullable().optional(),
          expiresAt: z.string().nullable().optional(),
          rateLimitRpm: z.number().int().positive().nullable().optional(),
        }),
        responses: {
          201: {
            description: 'Created API key (plaintext key returned once)',
            schema: apiKeyItemSchema.extend({ key: z.string() }),
          },
          ...errorResponses(400, 401, 403, 413, 415, 429, 503),
        },
      },
      {
        method: 'DELETE',
        path: `${base}/{id}`,
        operationId: 'revokeApiKey',
        summary: 'Revoke an API key, or permanently delete an already revoked key',
        tags: ['API Keys'],
        security: cookieSecurity,
        params: apiKeyIdParamSchema,
        query: z.object({ permanent: z.literal('true').optional().describe('Delete an already revoked key for good; requires store.delete, otherwise 404. Active keys return 409.') }),
        responses: {
          200: {
            description: 'Revoked API key, or permanently deleted key',
            schema: z.union([apiKeyItemSchema, z.object({ id: z.string(), deleted: z.literal(true) })]),
          },
          ...errorResponses(401, 403, 404, 405, 409, 429, 503),
        },
      },
    );
  }

  if (isEnabled('audit')) {
    routes.push({
      method: 'GET',
      path: normalizePath(options.auditPath ?? '/api/audit'),
      operationId: 'listAudit',
      summary: 'List tenant-scoped audit log entries',
      tags: ['Audit'],
      security: cookieSecurity,
      query: z.object({
        limit: z.number().int().positive().max(200).optional(),
        cursor: z.string().optional(),
        actor: z.string().optional(),
        action: z.string().optional(),
        from: z.string().optional(),
        to: z.string().optional(),
      }),
      responses: {
        200: {
          description: 'Audit log page',
          schema: z.object({
            items: z.array(auditItemSchema),
            nextCursor: z.string().nullable(),
          }),
        },
        ...errorResponses(400, 401, 403, 429, 503),
      },
    });
  }

  if (isEnabled('localUsers')) {
    const base = normalizePath(options.localUsersBasePath ?? '/api/auth/local-users');
    routes.push(
      {
        method: 'GET',
        path: base,
        operationId: 'listLocalUsers',
        summary: 'List tenant-scoped local users (admin only)',
        tags: ['Local Users'],
        security: cookieSecurity,
        responses: {
          200: {
            description: 'Local users',
            schema: z.object({ users: z.array(publicLocalUserSchema) }),
          },
          ...errorResponses(401, 403, 429, 501, 503),
        },
      },
      {
        method: 'POST',
        path: base,
        operationId: 'createLocalUser',
        summary: 'Create a tenant-scoped local user (admin only)',
        tags: ['Local Users'],
        security: cookieSecurity,
        requestBody: z.object({
          username: z.string().min(1).max(128),
          password: z.string().min(8).max(1024),
          role: z.enum(['admin', 'user']).optional(),
          email: z.string().nullable().optional(),
          displayName: z.string().nullable().optional(),
          isActive: z.boolean().optional(),
        }),
        responses: {
          201: {
            description: 'Created local user',
            schema: z.object({ user: publicLocalUserSchema }),
          },
          ...errorResponses(400, 401, 403, 409, 413, 429, 503),
        },
      },
      {
        method: 'POST',
        path: `${base}/password`,
        operationId: 'changeOwnPassword',
        summary: 'Authenticated local user changes their own password',
        tags: ['Local Users'],
        security: cookieSecurity,
        requestBody: z.object({
          currentPassword: z.string().min(1),
          newPassword: z.string().min(8).max(1024),
        }),
        responses: {
          200: {
            description: 'Password updated',
            schema: z.object({ ok: z.literal(true) }),
          },
          ...errorResponses(400, 401, 403, 413, 429, 501, 503),
        },
      },
      {
        method: 'PATCH',
        path: `${base}/{id}`,
        operationId: 'updateLocalUser',
        summary: 'Update a local user role, metadata, or active status (admin only)',
        tags: ['Local Users'],
        security: cookieSecurity,
        params: userIdParamSchema,
        requestBody: z.object({
          role: z.enum(['admin', 'user']).optional(),
          email: z.string().nullable().optional(),
          displayName: z.string().nullable().optional(),
          isActive: z.boolean().optional(),
        }),
        responses: {
          200: {
            description: 'Updated local user',
            schema: z.object({ user: publicLocalUserSchema }),
          },
          ...errorResponses(400, 401, 403, 404, 413, 429, 501, 503),
        },
      },
      {
        method: 'POST',
        path: `${base}/{id}/reset-password`,
        operationId: 'resetLocalUserPassword',
        summary: 'Reset a local user password (admin only)',
        tags: ['Local Users'],
        security: cookieSecurity,
        params: userIdParamSchema,
        requestBody: z.object({
          newPassword: z.string().min(8).max(1024),
        }),
        responses: {
          200: {
            description: 'Password reset',
            schema: z.object({ ok: z.literal(true), user: publicLocalUserSchema }),
          },
          ...errorResponses(400, 401, 403, 404, 413, 429, 501, 503),
        },
      },
    );
  }

  return routes;
}

/** Default OpenAPI 3.1.0 route descriptors for `@agent-fabric/core` endpoints. */
export const coreRoutes: readonly OpenApiRoute[] = buildCoreRoutes();
