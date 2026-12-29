/** `/api/settings` and `/api/mcp-servers`. */

import { createSettingsRoutes } from '@agent-fabric/core/config';
import { createDbAuditStore } from '@agent-fabric/core/db';
import { createMcpServerRegistry, createMcpServerRoutes } from '@agent-fabric/core/mcp';
import { adminCsrf, authorizeActor, getSettingsManager, lazy, logRouteError, unavailable } from './admin';
import { config, getDb, migrate } from './server';
import { settingsSchema } from './settings';

const getRoutes = lazy(async (env) => {
  await migrate();
  const db = await getDb();
  const manager = await getSettingsManager(env);
  const audit = createDbAuditStore(db);
  const csrf = adminCsrf(env);
  const authorize = (request: Request) => authorizeActor(request, env);
  const service = config.service.replace(/^af-/, '');
  return {
    manager,
    settings: createSettingsRoutes({
      schema: settingsSchema,
      manager,
      service,
      authorize,
      audit,
      env,
      csrf,
      onError: logRouteError('settings'),
    }),
    mcpServers: createMcpServerRoutes({
      store: createMcpServerRegistry(db, { env }),
      service,
      authorize,
      audit,
      csrf,
      onError: logRouteError('mcp servers'),
    }),
  };
});

export async function handleSettingsRequest(
  area: 'settings' | 'mcpServers',
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  let routes;
  try {
    routes = await getRoutes(env);
    await routes.manager.load();
  } catch (error) {
    return unavailable('Settings', error);
  }
  return routes[area](request);
}
