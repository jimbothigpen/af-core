import { createLocalLoginHandler, throttleLocalLoginAsync } from '@agent-fabric/core/auth';
import { createRateLimiter, createRedisClientFromEnv, type AsyncRateLimiter } from '@agent-fabric/core/cache';
import { errorCodes, readCoreEnv } from '@agent-fabric/core/contract';
import { apiError } from '@agent-fabric/core/ops';
import {
  authenticateLocalUser,
  getLocalUserStore,
  getStoredSessionManager,
  isLocalLoginEnabled,
} from '@/lib/auth';
import { recordAudit } from '@/lib/audit';
import { config, log } from '@/lib/server';

export const dynamic = 'force-dynamic';

let loginLimiter: AsyncRateLimiter | undefined;

function getLoginLimiter(): AsyncRateLimiter {
  if (!loginLimiter) {
    const client = createRedisClientFromEnv(process.env, {
      log: (message) => log.warn(message),
    });
    loginLimiter = createRateLimiter({
      client,
      keyPrefix: 'af:template:login:rl:',
      log: (message) => log.warn(message),
    });
  }
  return loginLimiter;
}

export async function POST(request: Request): Promise<Response> {
  if (!isLocalLoginEnabled()) {
    return apiError(403, 'local_login_disabled', 'Local login is disabled');
  }

  let signedIn: Parameters<typeof recordAudit>[0] | undefined;
  const handler = createLocalLoginHandler({
    sessions: await getStoredSessionManager(),
    publicUrl: readCoreEnv('PUBLIC_URL') ?? config.publicUrl,
    throttle: (req, username) =>
      throttleLocalLoginAsync(req, {
        username,
        limiter: getLoginLimiter(),
      }),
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
