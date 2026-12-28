/**
 * The built-in settings agent: the addresses behind the Assistant page and
 * Settings > Agents. A service adds its own settings to the schema.
 */

import {
  SETTINGS_AGENT_DEFINITION,
  createAgentDefinitionRoutes,
  createAssistantRoutes,
} from '@agent-fabric/core/agent';
import { OpenAiChatModel, createOpenAiClient, defineModelRoles } from '@agent-fabric/core/ai';
import {
  apiKeyAuthHeaders,
  authenticateApiKey,
  createActor,
  sessionCookieName,
  type Actor,
} from '@agent-fabric/core/auth';
import { ConfigManager, createDbConfigStore, defineSettings } from '@agent-fabric/core/config';
import { createDbAuditStore } from '@agent-fabric/core/db';
import { createScopeMatcher } from '@agent-fabric/core/mcp';
import { apiError } from '@agent-fabric/core/ops';
import { authenticateRequest, getApiKeyStore } from './auth';
import { config, getDb, log, migrate } from './server';

const settingsSchema = defineSettings({
  'agent.decisions.retentionDays': {
    type: 'int',
    default: 90,
    description: 'Days to keep the recorded decisions of the assistant.',
  },
});

const coversRight = createScopeMatcher({ service: 'template' });

async function authorize(request: Request, env: NodeJS.ProcessEnv): Promise<Actor | Response | null> {
  if (!request.headers.has('authorization') && !request.headers.has('x-api-key')) {
    return authenticateRequest(request, env);
  }
  const result = await authenticateApiKey(request, { service: config.service, store: await getApiKeyStore() });
  if (!result.ok) {
    return apiError(result.status, result.code, result.message, { headers: apiKeyAuthHeaders(result) });
  }
  return createActor({
    subject: result.keyId,
    tenantId: result.tenantId,
    authMethod: result.authMethod,
    roles: coversRight(result.scopes, 'template:admin') ? ['admin'] : [],
  });
}

async function createHandlers(env: NodeJS.ProcessEnv) {
  await migrate();
  const db = await getDb();
  const manager = new ConfigManager({ store: createDbConfigStore(db), schema: settingsSchema, env });
  const roles = defineModelRoles(config.service, { env });
  const modelRoles = {
    resolveRole: (role: string) =>
      roles.resolveRole(role as 'agent', {
        createModel: (target) => new OpenAiChatModel(createOpenAiClient({ env }), target.modelKey),
      }),
  };
  const csrf = {
    publicUrl: env.PUBLIC_URL ?? config.publicUrl,
    sessionCookieName: sessionCookieName(config.service),
    prefersBearer: false,
  };
  const audit = createDbAuditStore(db);
  const onError = (error: unknown, context: { step: string }): void => {
    log.warn('assistant route error', {
      step: context.step,
      errorClass: error instanceof Error ? error.name : typeof error,
    });
  };
  return {
    assistant: createAssistantRoutes({
      db,
      schema: settingsSchema,
      manager,
      modelRoles,
      env,
      authorize: (request) => authorize(request, env),
      audit,
      csrf,
      onError,
    }),
    agents: createAgentDefinitionRoutes({
      agents: [SETTINGS_AGENT_DEFINITION],
      settings: manager,
      authorize: (request) => authorize(request, env),
      audit,
      csrf,
      onError,
    }),
  };
}

let handlers: ReturnType<typeof createHandlers> | undefined;

export async function handleAssistantRequest(
  area: 'assistant' | 'agents',
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  let routes;
  try {
    handlers ??= createHandlers(env);
    routes = await handlers;
  } catch (error) {
    handlers = undefined;
    log.warn('assistant service unavailable', {
      errorClass: error instanceof Error ? error.name : typeof error,
    });
    return apiError(503, 'service_unavailable', 'Assistant service unavailable');
  }
  return routes[area](request);
}
