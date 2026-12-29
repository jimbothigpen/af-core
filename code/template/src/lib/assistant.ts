/**
 * The built-in settings agent: the addresses behind the Assistant page and
 * Settings > Agents. It works with the model of the role `agent`.
 */

import {
  SETTINGS_AGENT_DEFINITION,
  createAgentDefinitionRoutes,
  createAssistantRoutes,
} from '@agent-fabric/core/agent';
import { createDbAuditStore } from '@agent-fabric/core/db';
import { adminCsrf, authorizeActor, getSettingsManager, lazy, logRouteError, unavailable } from './admin';
import { loadModels, resolveChatRole } from './models';
import { config, getDb, migrate } from './server';
import { settingsSchema } from './settings';

const getRoutes = lazy(async (env) => {
  await migrate();
  const db = await getDb();
  const manager = await getSettingsManager(env);
  const authorize = (request: Request) => authorizeActor(request, env);
  const audit = createDbAuditStore(db);
  const csrf = adminCsrf(env);
  const onError = logRouteError('assistant');
  const service = config.service.replace(/^af-/, '');
  return {
    manager,
    agents: createAgentDefinitionRoutes({
      agents: [SETTINGS_AGENT_DEFINITION],
      settings: manager,
      service,
      authorize,
      audit,
      csrf,
      onError,
    }),
    assistant: async (request: Request) => {
      const models = await loadModels(env);
      return createAssistantRoutes({
        db,
        schema: settingsSchema,
        manager,
        modelRoles: { resolveRole: (role: string) => resolveChatRole(models, role, env) },
        env,
        service,
        authorize,
        audit,
        csrf,
        onError,
      })(request);
    },
  };
});

export async function handleAssistantRequest(
  area: 'assistant' | 'agents',
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  try {
    const routes = await getRoutes(env);
    await routes.manager.load();
    return await routes[area](request);
  } catch (error) {
    return unavailable('Assistant', error);
  }
}
