import { checkLoginCsrfAndMediaType, createLocalLoginHandler, resolveUnknownIpRpm } from '@agent-fabric/core/auth';
import { BodyTooLargeError, InvalidJsonError, readJsonWithLimit } from '@agent-fabric/core/ops';
import {
  authenticateLocalUser,
  getLocalUserStore,
  getStoredSessionManager,
  isLocalLoginEnabled,
  localLoginThrottleResponse,
  throttleLocalLogin,
  toPublicLocalUser,
} from '@/lib/auth';
import { config } from '@/lib/server';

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

  const guardFailure = checkLoginCsrfAndMediaType(request, {
    publicUrl: process.env.PUBLIC_URL ?? config.publicUrl,
  });
  if (guardFailure) return guardFailure;

  let body: { username?: unknown; password?: unknown; tenantId?: unknown };
  try {
    const parsed = await readJsonWithLimit<unknown>(request);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return Response.json(
        { error: 'invalid_json', message: 'Request body must be a JSON object' },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
    body = parsed as { username?: unknown; password?: unknown; tenantId?: unknown };
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return Response.json({ error: error.code, message: error.message }, { status: 413, headers: NO_STORE_HEADERS });
    }
    if (error instanceof InvalidJsonError) {
      return Response.json({ error: error.code, message: error.message }, { status: 400, headers: NO_STORE_HEADERS });
    }
    throw error;
  }

  const username = typeof body.username === 'string' ? body.username : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const tenantId = typeof body.tenantId === 'string' && body.tenantId.trim() !== '' ? body.tenantId : undefined;

  const throttle = throttleLocalLogin(request, {
    username,
    unknownIpRpm: resolveUnknownIpRpm(process.env, DEFAULT_TEMPLATE_UNKNOWN_IP_RPM),
  });
  const throttled = localLoginThrottleResponse(throttle);
  if (throttled) return throttled;

  if (!password) {
    return Response.json(
      { error: 'missing_password', message: 'Password is required' },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const handler = createLocalLoginHandler({
    sessions: await getStoredSessionManager(),
    publicUrl: process.env.PUBLIC_URL ?? config.publicUrl,
    throttle: () => null,
    verify: async ({ username, password, tenantId }) => {
      const store = await getLocalUserStore();
      return store ? authenticateLocalUser(store, { username, password, tenantId }, { tenantId }) : null;
    },
    mapResponse: (_payload, { user }) => ({ user: toPublicLocalUser(user) }),
  });
  return handler(new Request(request.url, {
    method: 'POST', headers: request.headers, body: JSON.stringify({ username, password, tenantId }),
  }));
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
