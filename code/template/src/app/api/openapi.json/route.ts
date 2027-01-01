import {
  buildAgentDefinitionOpenApiRoutes,
  buildAssistantOpenApiRoutes,
  buildDataAgentOpenApiRoutes,
} from '@agent-fabric/core/agent';
import { buildSettingsOpenApiRoutes } from '@agent-fabric/core/config';
import { buildMcpServerOpenApiRoutes } from '@agent-fabric/core/mcp';
import { buildCoreRoutes, createOpenApiHandler } from '@agent-fabric/core/ops';
import { buildModelRoleOpenApiRoutes, buildProviderOpenApiRoutes } from '@agent-fabric/models';
import { buildPreferencesOpenApiRoutes, sessionCookieName } from '@agent-fabric/core/auth';
import { config } from '@/lib/server';

export const dynamic = 'force-dynamic';

const routes = buildCoreRoutes({
  service: config.service,
  include: { apiKeys: true, audit: true },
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
  routes: [
    ...routes,
    ...buildPreferencesOpenApiRoutes(),
    ...buildAssistantOpenApiRoutes(),
    ...buildAgentDefinitionOpenApiRoutes(),
    // The Assistant's chat is listed above; these confirm or reject a pending delete.
    ...buildDataAgentOpenApiRoutes({ basePath: '/api/assistant' }).filter((route) => route.path.includes('/actions/')),
    // Written out, so af-verify reads the path as a declaration and not as a call.
    {
      method: 'GET',
      path: '/api/v1/models',
      operationId: 'listModels',
      summary: 'List the Assistant as a model',
      tags: ['Agents'],
      responses: { 200: { description: 'OK' } },
    },
    ...(
      [
        ['POST', '/api/v1/chat/completions', 'createChatCompletion', 'Ask the Assistant (OpenAI-compatible)'],
        ['GET', '/api/ag-ui', 'getAgUiCapabilities', 'AG-UI capabilities'],
        ['POST', '/api/ag-ui', 'runAgUi', 'Run the Assistant over AG-UI'],
        ['POST', '/api/a2a', 'callA2a', 'A2A JSON-RPC endpoint'],
        ['GET', '/.well-known/agent-card.json', 'getAgentCard', 'A2A agent card'],
      ] as const
    ).map(([method, path, operationId, summary]) => ({
      method,
      path,
      operationId,
      summary,
      tags: ['Agents'],
      responses: { 200: { description: 'OK' } },
    })),
    ...buildProviderOpenApiRoutes(),
    ...buildModelRoleOpenApiRoutes(),
    ...buildSettingsOpenApiRoutes(),
    ...buildMcpServerOpenApiRoutes(),
    ...(
      [
        ['GET', '/api/infra-settings', 'getInfraSettings', 'Infrastructure settings and health (admin)'],
        ['PATCH', '/api/infra-settings', 'updateInfraSettings', 'Change saved infrastructure settings (admin)'],
        ['POST', '/api/infra-settings', 'replaceInfraSettings', 'Change saved infrastructure settings (admin)'],
        ['POST', '/api/infra-settings/test', 'testInfraConnection', 'Test a connection'],
      ] as const
    ).map(([method, path, operationId, summary]) => ({
      method,
      path,
      operationId,
      summary,
      tags: ['Settings'],
      responses: { 200: { description: 'OK' }, 401: { description: 'Unauthorized' }, 403: { description: 'Forbidden' } },
    })),
    {
      method: 'GET',
      path: '/api/openapi.json',
      operationId: 'getOpenApi',
      summary: 'OpenAPI 3.1.0 specification',
      tags: ['Discovery'],
      responses: { 200: { description: 'OpenAPI 3.1.0 JSON document' } },
    },
  ],
});

export function GET(): Response {
  return handler();
}
