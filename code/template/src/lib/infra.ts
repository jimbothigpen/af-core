/**
 * `/api/infra-settings`: health, connection tests and the saved Redis settings.
 * Saved values are kept encrypted in the database; the database itself is set
 * by the environment only.
 */

import { resolveRedisConfig, type RedisConnectionConfig } from '@agent-fabric/core/cache';
import { createDbInfraStore, createInfraSettingsRoutes, type InfraConfig } from '@agent-fabric/core/config';
import { createDbAuditStore } from '@agent-fabric/core/db';
import { adminCsrf, authorizeActor, lazy, logRouteError, unavailable } from './admin';
import { config, getDb, migrate } from './server';

/** Every field that can be saved has a value here; unset ones are empty. */
function fromEnvironment(env: NodeJS.ProcessEnv): InfraConfig {
  const redis = resolveRedisConfig(env);
  return {
    dbBackend: config.dbBackend,
    postgres: { backend: config.dbBackend, ...(config.databaseUrl ? { url: config.databaseUrl } : {}) },
    redis: {
      backend: redis.backend,
      url: redis.url ?? '',
      password: redis.password ?? '',
      db: redis.db ?? 0,
      tls: redis.tls ?? false,
      sentinelHosts: redis.sentinelHosts ?? '',
      sentinelMaster: redis.sentinelMaster ?? '',
      sentinelPassword: redis.sentinelPassword ?? '',
    },
  };
}

const infraStore = (env: NodeJS.ProcessEnv) =>
  createDbInfraStore({ database: getDb, environment: () => fromEnvironment(env), env });

/** Saved as '', these mean "no password"; every other empty field follows the environment. */
const REDIS_PASSWORDS = ['password', 'sentinelPassword'];

/** The Redis connection to start with: the environment with the saved values over it. */
export async function savedRedisConfig(env: NodeJS.ProcessEnv = process.env): Promise<RedisConnectionConfig> {
  await migrate();
  const { redis = {} } = await infraStore(env).saved();
  // `undefined` overrides the environment's password, which must not reach a saved address.
  const set = Object.fromEntries(
    Object.entries(redis).flatMap(([key, value]) => {
      if (value !== '') return [[key, value]];
      return REDIS_PASSWORDS.includes(key) ? [[key, undefined]] : [];
    }),
  );
  return { ...resolveRedisConfig(env), ...set } as RedisConnectionConfig;
}

const getRoutes = lazy(async (env) => {
  await migrate();
  return createInfraSettingsRoutes({
    authorize: (request) => authorizeActor(request, env),
    store: infraStore(env),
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
