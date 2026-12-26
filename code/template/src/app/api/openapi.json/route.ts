import { buildCoreRoutes, createOpenApiHandler } from '@agent-fabric/core/ops';
import { sessionCookieName } from '@agent-fabric/core/auth';
import { z } from 'zod';
import { config } from '@/lib/server';

export const dynamic = 'force-dynamic';

const publicUser = z.object({
  id: z.string(), username: z.string(), role: z.enum(['admin', 'user']),
  isActive: z.boolean(), tenantId: z.string(), email: z.string().nullable(),
  displayName: z.string().nullable(), readOnly: z.boolean().optional(),
});

const routes = buildCoreRoutes({
  service: config.service,
  include: { apiKeys: false, audit: false },
}).filter((route) => route.operationId !== 'getOAuthProtectedResourceMetadata').map((route) => {
  if (route.operationId === 'getSession') {
    return { ...route, responses: { 200: z.object({ authenticated: z.boolean(), user: publicUser.nullable() }) } };
  }
  if (route.operationId === 'loginLocal') {
    return { ...route, responses: { ...route.responses, 200: z.object({ user: publicUser }) } };
  }
  if (route.operationId === 'getAuthCapabilities') {
    return { ...route, responses: { 200: z.object({ oidcEnabled: z.boolean(), localEnabled: z.boolean() }) } };
  }
  if (route.operationId === 'changeOwnPassword') return { ...route, operationId: 'changeOwnLocalPassword' };
  return route;
});

const handler = createOpenApiHandler({
  service: config.service,
  version: config.version,
  description: 'Agent Fabric reference service API surface.',
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', description: 'Scoped service or af-keys Bearer token.' },
      cookieAuth: { type: 'apiKey', in: 'cookie', name: sessionCookieName(config.service), description: 'Opaque server-side session cookie.' },
    },
  },
  routes: [...routes, {
    method: 'GET', path: '/api/openapi.json', operationId: 'getOpenApi',
    summary: 'OpenAPI 3.1.0 specification', tags: ['Discovery'],
    responses: { 200: { description: 'OpenAPI 3.1.0 JSON document' } },
  }],
});

export function GET(): Response {
  return handler();
}
