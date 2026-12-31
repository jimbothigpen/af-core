/**
 * `/api/infra-settings`: health and connection tests of the database and Redis.
 * The template takes its infrastructure from the environment, so its store has
 * no `save`: the settings can be read and tested, not changed.
 */

import { isRedisConfigured, resolveRedisConfig } from '@agent-fabric/core/cache';
import { createInfraSettingsRoutes, type InfraConfig } from '@agent-fabric/core/config';
import { createDbAuditStore } from '@agent-fabric/core/db';
import { adminCsrf, authorizeActor, lazy, logRouteError, unavailable } from './admin';
import { config, getDb, migrate } from './server';

/** The connections in use; the routes mask what is secret. */
function currentConfig(env: NodeJS.ProcessEnv): InfraConfig {
  return {
    dbBackend: config.dbBackend,
    postgres: { backend: config.dbBackend, ...(config.databaseUrl ? { url: config.databaseUrl } : {}) },
    ...(isRedisConfigured(env) ? { redis: { ...resolveRedisConfig(env) } } : {}),
  };
}

const getRoutes = lazy(async (env) => {
  await migrate();
  return createInfraSettingsRoutes({
    authorize: (request) => authorizeActor(request, env),
    store: { environment: () => currentConfig(env) },
    database: getDb,
    audit: createDbAuditStore(await getDb()),
    env,
    csrf: adminCsrf(env),
    onError: logRouteError('infrastructure settings'),
  });
});

export async function handleInfraRequest(request: Request, env: NodeJS.ProcessEnv = process.env): Promise<Response> {
  let routes;
  try {
    routes = await getRoutes(env);
  } catch (error) {
    return unavailable('Infrastructure settings', error);
  }
  return routes(request);
}
