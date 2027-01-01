import { isDeepStrictEqual } from 'node:util';
import { createLocalLoginHandler, throttleLocalLoginAsync } from '@agent-fabric/core/auth';
import {
  createRateLimiter,
  createRedisClient,
  resolveRedisConfig,
  type AsyncRateLimiter,
  type OnStoreError,
  type RedisConnectionConfig,
} from '@agent-fabric/core/cache';
import { errorCodes, readCoreEnv } from '@agent-fabric/core/contract';
import { apiError } from '@agent-fabric/core/ops';
import {
  authenticateLocalUser,
  getLocalUserStore,
  getStoredSessionManager,
  isLocalLoginEnabled,
} from '@/lib/auth';
import { recordAudit } from '@/lib/audit';
import { savedRedisConfig } from '@/lib/infra';
import { config, log } from '@/lib/server';

export const dynamic = 'force-dynamic';

interface LoginLimiter {
  limiter?: AsyncRateLimiter;
  onStoreError: OnStoreError;
  /** Closes what was opened for one request only. */
  close?: () => void;
}

let loginLimiter: Promise<LoginLimiter> | undefined;

function buildLimiter(redis: RedisConnectionConfig) {
  const client = createRedisClient(redis, { log: (message) => log.warn(message) });
  const limiter = createRateLimiter({
    client,
    keyPrefix: 'af:template:login:rl:',
    log: (message) => log.warn(message),
  });
  return { client, limiter };
}

async function createSavedLimiter(): Promise<LoginLimiter> {
  const redis = await savedRedisConfig();
  // Without an address the client would connect to localhost.
  if (redis.backend === 'standalone' && !redis.url && !redis.host) throw new Error('Redis URL is missing');
  const { limiter } = buildLimiter(redis);
  // A saved address nobody answers must not deny every login: count in this process instead.
  const fromEnvironment = isDeepStrictEqual(redis, resolveRedisConfig(process.env));
  return { limiter, onStoreError: fromEnvironment ? 'closed' : 'local' };
}

/** For one request. No limiter means the process-wide memory limiter of core, which keeps its counts. */
function environmentLimiter(): LoginLimiter {
  const redis = resolveRedisConfig(process.env);
  if (redis.backend === 'memory') return { onStoreError: 'closed' };
  const { client, limiter } = buildLimiter(redis);
  return { limiter, onStoreError: 'closed', close: () => client?.disconnect() };
}

/** Only a limiter built from the saved settings is kept; after a failure the next request reads them again. */
async function getLoginLimiter(): Promise<LoginLimiter> {
  const pending = (loginLimiter ??= createSavedLimiter());
  try {
    return await pending;
  } catch (error) {
    if (loginLimiter === pending) loginLimiter = undefined;
    // Unusable saved settings must not lock the admin out of correcting them.
    log.warn('saved Redis settings cannot be used; using the environment', {
      errorClass: error instanceof Error ? error.name : typeof error,
    });
    return environmentLimiter();
  }
}

export async function POST(request: Request): Promise<Response> {
  if (!isLocalLoginEnabled()) {
    return apiError(403, 'local_login_disabled', 'Local login is disabled');
  }

  let signedIn: Parameters<typeof recordAudit>[0] | undefined;
  const handler = createLocalLoginHandler({
    sessions: await getStoredSessionManager(),
    publicUrl: readCoreEnv('PUBLIC_URL') ?? config.publicUrl,
    throttle: async (req, username) => {
      const { limiter, onStoreError, close } = await getLoginLimiter();
      try {
        return await throttleLocalLoginAsync(req, { username, limiter, onStoreError });
      } finally {
        close?.();
      }
    },
    verify: async ({ username, password, tenantId }) => {
      const store = await getLocalUserStore();
      const user = store ? await authenticateLocalUser(store, { username, password, tenantId }, { tenantId }) : null;
      if (user) {
        signedIn = {
          actor: user.id,
          authMethod: 'local',
          tenantId: user.tenantId,
          resourceType: 'session',
          resourceId: user.id,
          action: 'session.login',
          summary: `Signed in ${user.username}`,
        };
      }
      return user;
    },
    onError: (error, context) => {
      log.warn('local login error', {
        step: context.step,
        errorClass: error instanceof Error ? error.name : typeof error,
      });
    },
  });
  const response = await handler(request);
  if (signedIn && response.status < 400) await recordAudit(signedIn);
  return response;
}

function methodNotAllowed(): Response {
  return apiError(errorCodes.method_not_allowed.status, 'method_not_allowed', 'Method not allowed', {
    headers: { allow: 'POST' },
  });
}

export function GET(): Response {
  return methodNotAllowed();
}

export function PUT(): Response {
  return methodNotAllowed();
}

export function PATCH(): Response {
  return methodNotAllowed();
}

export function DELETE(): Response {
  return methodNotAllowed();
}
