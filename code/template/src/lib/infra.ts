/**
 * `/api/infra-settings`: health and connection tests of the database and Redis.
 * The template takes its infrastructure from the environment, so the settings
 * are locked: they can be read and tested, not changed.
 */

import { createRedisClientFromEnv } from '@agent-fabric/core/cache';
import { createInfraSettingsRoutes, getEnvOrFile, type InfraTarget, type InfraTestResult } from '@agent-fabric/core/config';
import { createDbAuditStore } from '@agent-fabric/core/db';
import { adminCsrf, authorizeActor, lazy, logRouteError, unavailable } from './admin';
import { config, getDb, migrate } from './server';

const TIMEOUT_MS = 3_000;

async function pingDatabase(): Promise<void> {
  const client = await getDb();
  if (client.backend === 'postgres') await client.pool.query('SELECT 1');
  else client.sqlite.prepare('SELECT 1').get();
}

async function pingRedis(env: NodeJS.ProcessEnv): Promise<void> {
  const redis = createRedisClientFromEnv(env);
  if (!redis) throw new Error('Redis is not configured');
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      redis.ping(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Redis did not answer')), TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    redis.disconnect();
  }
}

async function check(ping: () => Promise<void>): Promise<{ ok: boolean; message?: string }> {
  try {
    await ping();
    return { ok: true };
  } catch {
    // The driver's message can carry the connection address.
    return { ok: false, message: 'Connection failed' };
  }
}

/** The addresses in use; the routes mask what carries a password. */
function currentConfig(env: NodeJS.ProcessEnv): Record<string, Record<string, string>> {
  const redisUrl = getEnvOrFile('REDIS_URL', env);
  return {
    database: { backend: config.dbBackend, ...(config.databaseUrl ? { url: config.databaseUrl } : {}) },
    redis: redisUrl ? { url: redisUrl } : {},
  };
}

async function testTarget(env: NodeJS.ProcessEnv, target: InfraTarget, sent?: Record<string, unknown>): Promise<InfraTestResult> {
  if (target === 's3') return { ok: false, error: 'This service uses no object storage' };
  const current = currentConfig(env)[target === 'postgres' ? 'database' : 'redis']!;
  const edited = Object.entries(sent ?? {}).some(([name, value]) => value !== '********' && value !== current[name]);
  if (edited) return { ok: false, error: 'Only the configured connection can be tested' };
  if (target === 'postgres' && config.dbBackend !== 'postgres') return { ok: false, error: 'PostgreSQL is not configured' };
  return check(target === 'postgres' ? pingDatabase : () => pingRedis(env));
}

const getRoutes = lazy(async (env) => {
  await migrate();
  return createInfraSettingsRoutes({
    authorize: (request) => authorizeActor(request, env),
    getConfig: () => currentConfig(env),
    saveConfig: () => {
      throw new Error('infrastructure settings come from the environment');
    },
    healthCheck: async () => ({
      database: await check(pingDatabase),
      redis: currentConfig(env).redis!.url ? await check(() => pingRedis(env)) : { message: 'Not configured' },
      storage: { message: 'Not used' },
    }),
    testTarget: (target, sent) => testTarget(env, target, sent),
    audit: createDbAuditStore(await getDb()),
    env: { ...env, INFRA_CONFIG_LOCKED: 'true' },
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
