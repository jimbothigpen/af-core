/**
 * What the admin addresses share: who may call them, the CSRF rule for cookie
 * requests, the error log, and the saved settings.
 */

import { ConfigManager, createDbConfigStore } from '@agent-fabric/core/config';
import {
  apiKeyAuthHeaders,
  authenticateApiKey,
  createActor,
  getEnvAfKeysClient,
  sessionCookieName,
  type Actor,
} from '@agent-fabric/core/auth';
import { rightsContract } from '@agent-fabric/core/contract';
import { createScopeMatcher } from '@agent-fabric/core/mcp';
import { apiError } from '@agent-fabric/core/ops';
import { authenticateRequest, getApiKeyStore } from './auth';
import { config, getDb, log, migrate } from './server';
import { settingsSchema } from './settings';

const coversRight = createScopeMatcher({ service: 'template' });
const ADMIN_RIGHT = `template:${rightsContract.adminVerb}`;

/**
 * A signed-in user, or an API key holder. A key counts as admin only when it
 * covers `template:admin`.
 */
export async function authorizeActor(request: Request, env: NodeJS.ProcessEnv): Promise<Actor | Response | null> {
  if (!request.headers.has('authorization') && !request.headers.has('x-api-key')) {
    return authenticateRequest(request, env);
  }
  const result = await authenticateApiKey(request, {
    service: config.service,
    store: await getApiKeyStore(),
    afKeys: getEnvAfKeysClient(env),
  });
  if (!result.ok) {
    return apiError(result.status, result.code, result.message, { headers: apiKeyAuthHeaders(result) });
  }
  return createActor({
    subject: result.keyId,
    tenantId: result.tenantId,
    authMethod: result.authMethod,
    roles: coversRight(result.scopes, ADMIN_RIGHT) ? ['admin'] : [],
    scopes: result.scopes,
  });
}

export function adminCsrf(env: NodeJS.ProcessEnv) {
  return {
    publicUrl: env.PUBLIC_URL ?? config.publicUrl,
    sessionCookieName: sessionCookieName(config.service),
    prefersBearer: false,
  };
}

export function logRouteError(area: string) {
  return (error: unknown, context: { step?: string }): void => {
    log.warn(`${area} route error`, {
      step: context.step,
      errorClass: error instanceof Error ? error.name : typeof error,
    });
  };
}

/** Builds route handlers once per process; a failed start is tried again. */
export function lazy<T>(create: (env: NodeJS.ProcessEnv) => Promise<T>): (env: NodeJS.ProcessEnv) => Promise<T> {
  let value: Promise<T> | undefined;
  return (env) => {
    value ??= create(env).catch((error) => {
      value = undefined;
      throw error;
    });
    return value;
  };
}

export function unavailable(area: string, error: unknown): Response {
  log.warn(`${area} service unavailable`, { errorClass: error instanceof Error ? error.name : typeof error });
  return apiError(503, 'service_unavailable', `${area} service unavailable`);
}

/** The saved settings. Call `load()` to see what other processes have saved. */
export const getSettingsManager = lazy(async (env) => {
  await migrate();
  return new ConfigManager({ store: createDbConfigStore(await getDb()), schema: settingsSchema, env });
});
