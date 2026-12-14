import { createOpenApiHandler } from '@agent-fabric/core/ops';
import { sessionCookieName } from '@agent-fabric/core/auth';
import { z } from 'zod';
import { config } from '@/lib/server';

export const dynamic = 'force-dynamic';

const errorSchema = z.object({
  error: z.string(),
  message: z.string().optional(),
});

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

const userIdParamSchema = z.object({
  id: z.string().min(1).describe('Local user identifier'),
});

const handler = createOpenApiHandler({
  service: config.service,
  version: config.version,
  description: 'Agent Fabric reference service API surface.',
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        description: 'Scoped service or af-keys Bearer token.',
      },
      cookieAuth: {
        type: 'apiKey',
        in: 'cookie',
        name: sessionCookieName(config.service),
        description: 'Signed v2 session cookie minted by POST /api/auth/login.',
      },
    },
  },
  routes: [
    {
      method: 'GET',
      path: '/api/health',
      operationId: 'getHealth',
      summary: 'Liveness probe',
      tags: ['Operations'],
      responses: {
        200: z.object({
          status: z.literal('ok'),
          service: z.string(),
          version: z.string().optional(),
        }),
      },
    },
    {
      method: 'GET',
      path: '/api/ready',
      operationId: 'getReady',
      summary: 'Readiness probe covering database connectivity and session secret configuration',
      tags: ['Operations'],
      responses: {
        200: z.object({
          status: z.literal('ready'),
          service: z.string(),
        }),
        503: z.object({
          status: z.literal('not_ready'),
          service: z.string(),
        }),
      },
    },
    {
      method: 'GET',
      path: '/api/capabilities',
      operationId: 'getCapabilities',
      summary: 'Self-describing runtime flags, RBAC scopes, MCP tools, and config schema with uiHints',
      tags: ['Discovery'],
      responses: {
        200: z.object({
          service: z.string(),
          version: z.string(),
          runtimeFlags: z.record(z.string(), z.unknown()),
          scopes: z.array(z.unknown()),
          mcpTools: z.array(z.unknown()),
          config: z.object({
            schema: z.record(z.string(), z.unknown()),
            uiHints: z.record(z.string(), z.unknown()),
          }),
        }),
      },
    },
    {
      method: 'GET',
      path: '/api/openapi.json',
      operationId: 'getOpenApi',
      summary: 'OpenAPI 3.1.0 specification',
      tags: ['Discovery'],
      responses: {
        200: { description: 'OpenAPI 3.1.0 JSON document' },
      },
    },
    {
      method: 'POST',
      path: '/api/mcp',
      operationId: 'invokeMcp',
      summary: 'Streamable HTTP MCP JSON-RPC endpoint',
      tags: ['MCP'],
      security: [{ bearerAuth: [] }],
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
        401: errorSchema,
        405: errorSchema,
        413: errorSchema,
      },
    },
    {
      method: 'GET',
      path: '/api/auth/capabilities',
      operationId: 'getAuthCapabilities',
      summary: 'Runtime login capabilities (localEnabled and oidcEnabled)',
      tags: ['Auth'],
      responses: {
        200: z.object({
          oidcEnabled: z.boolean(),
          localEnabled: z.boolean(),
        }),
      },
    },
    {
      method: 'GET',
      path: '/api/auth/session',
      operationId: 'getSession',
      summary: 'Current authenticated session user, or null when unauthenticated',
      tags: ['Auth'],
      responses: {
        200: z.object({
          authenticated: z.boolean(),
          user: publicLocalUserSchema.nullable(),
        }),
      },
    },
    {
      method: 'POST',
      path: '/api/auth/login',
      operationId: 'loginLocal',
      summary: 'Authenticate with local username and password and mint a session cookie',
      tags: ['Auth'],
      requestBody: z.object({
        username: z.string().min(1),
        password: z.string().min(1),
        tenantId: z.string().optional(),
      }),
      responses: {
        200: z.object({ user: publicLocalUserSchema }),
        400: errorSchema,
        401: errorSchema,
        403: errorSchema,
        413: errorSchema,
        415: { description: 'Unsupported Media Type', schema: errorSchema },
        429: errorSchema,
      },
    },
    {
      method: 'POST',
      path: '/api/auth/logout',
      operationId: 'logout',
      summary: 'Revoke the active local session and clear the session cookie',
      tags: ['Auth'],
      responses: {
        204: { description: 'Session cleared' },
        403: errorSchema,
      },
    },
    {
      method: 'GET',
      path: '/api/auth/local-users',
      operationId: 'listLocalUsers',
      summary: 'List tenant-scoped local users (admin only)',
      tags: ['Local Users'],
      security: [{ cookieAuth: [] }],
      responses: {
        200: z.object({ users: z.array(publicLocalUserSchema) }),
        401: errorSchema,
        403: errorSchema,
        429: errorSchema,
      },
    },
    {
      method: 'POST',
      path: '/api/auth/local-users',
      operationId: 'createLocalUser',
      summary: 'Create a tenant-scoped local user (admin only)',
      tags: ['Local Users'],
      security: [{ cookieAuth: [] }],
      requestBody: z.object({
        username: z.string().min(1).max(128),
        password: z.string().min(8).max(1024),
        role: z.enum(['admin', 'user']).optional(),
        email: z.string().nullable().optional(),
        displayName: z.string().nullable().optional(),
        isActive: z.boolean().optional(),
      }),
      responses: {
        201: z.object({ user: publicLocalUserSchema }),
        400: errorSchema,
        401: errorSchema,
        403: errorSchema,
        409: errorSchema,
        413: errorSchema,
        429: errorSchema,
      },
    },
    {
      method: 'PATCH',
      path: '/api/auth/local-users/{id}',
      operationId: 'updateLocalUser',
      summary: 'Update a local user role, metadata, or active status (admin only)',
      tags: ['Local Users'],
      security: [{ cookieAuth: [] }],
      params: userIdParamSchema,
      requestBody: z.object({
        role: z.enum(['admin', 'user']).optional(),
        email: z.string().nullable().optional(),
        displayName: z.string().nullable().optional(),
        isActive: z.boolean().optional(),
      }),
      responses: {
        200: z.object({ user: publicLocalUserSchema }),
        400: errorSchema,
        401: errorSchema,
        403: errorSchema,
        404: errorSchema,
        413: errorSchema,
        429: errorSchema,
      },
    },
    {
      method: 'POST',
      path: '/api/auth/local-users/{id}/reset-password',
      operationId: 'resetLocalUserPassword',
      summary: 'Reset a local user password and revoke existing sessions (admin only)',
      tags: ['Local Users'],
      security: [{ cookieAuth: [] }],
      params: userIdParamSchema,
      requestBody: z.object({
        newPassword: z.string().min(8).max(1024),
      }),
      responses: {
        200: z.object({ ok: z.literal(true), user: publicLocalUserSchema }),
        400: errorSchema,
        401: errorSchema,
        403: errorSchema,
        404: errorSchema,
        413: errorSchema,
        429: errorSchema,
      },
    },
    {
      method: 'POST',
      path: '/api/auth/local-users/password',
      operationId: 'changeOwnLocalPassword',
      summary: 'Change the authenticated local user password and revoke prior sessions',
      tags: ['Local Users'],
      security: [{ cookieAuth: [] }],
      requestBody: z.object({
        currentPassword: z.string().min(1),
        newPassword: z.string().min(8).max(1024),
      }),
      responses: {
        200: z.object({ ok: z.literal(true) }),
        400: errorSchema,
        401: errorSchema,
        403: errorSchema,
        413: errorSchema,
        429: errorSchema,
      },
    },
  ],
});

export function GET(): Response {
  return handler();
}
