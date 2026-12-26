import { createLocalLoginHandler, resolveUnknownIpRpm } from '@agent-fabric/core/auth';
import {
  authenticateLocalUser,
  getLocalUserStore,
  getStoredSessionManager,
  isLocalLoginEnabled,
} from '@/lib/auth';
import { config, log } from '@/lib/server';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const;
const DEFAULT_TEMPLATE_UNKNOWN_IP_RPM = 20;

export async function POST(request: Request): Promise<Response> {
  if (!isLocalLoginEnabled()) {
    return Response.json(
      { error: 'local_login_disabled', message: 'Local login is disabled' },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  const handler = createLocalLoginHandler({
    sessions: await getStoredSessionManager(),
    publicUrl: process.env.PUBLIC_URL ?? config.publicUrl,
    throttle: {
      unknownIpRpm: resolveUnknownIpRpm(process.env, DEFAULT_TEMPLATE_UNKNOWN_IP_RPM),
    },
    verify: async ({ username, password, tenantId }) => {
      const store = await getLocalUserStore();
      return store ? authenticateLocalUser(store, { username, password, tenantId }, { tenantId }) : null;
    },
    onError: (error, context) => {
      log.warn('local login error', {
        step: context.step,
        errorClass: error instanceof Error ? error.constructor.name : typeof error,
      });
    },
  });
  return handler(request);
}

function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
    status: 405,
    headers: { allow: 'POST', 'content-type': 'application/json; charset=utf-8', ...NO_STORE_HEADERS },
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
