import { CsrfError, assertCsrf } from '@agent-fabric/core/auth';
import { BodyTooLargeError, InvalidJsonError, readJsonWithLimit } from '@agent-fabric/core/ops';
import {
  authenticateLocalUser,
  createLocalUserSession,
  getLocalUserStore,
  getSessionManager,
  isLocalLoginEnabled,
  localLoginThrottleResponse,
  throttleLocalLogin,
  toPublicLocalUser,
} from '@/lib/auth';
import { config } from '@/lib/server';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const;
const DEFAULT_TEMPLATE_UNKNOWN_IP_RPM = 20;

function resolveUnknownIpRpm(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LOCAL_LOGIN_UNKNOWN_IP_RPM;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return DEFAULT_TEMPLATE_UNKNOWN_IP_RPM;
}

function normalizeOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function buildLoginAllowedOrigins(request: Request, publicUrl: string): string[] {
  const origins = new Set<string>();
  const publicOrigin = normalizeOrigin(publicUrl);
  if (publicOrigin) origins.add(publicOrigin);

  let requestProtocol = 'http';
  try {
    const parsedUrl = new URL(request.url);
    origins.add(parsedUrl.origin);
    requestProtocol = parsedUrl.protocol.replace(/:$/, '') || 'http';
  } catch {
    /* ignore malformed request URL */
  }

  const forwardedProto = request.headers
    .get('x-forwarded-proto')
    ?.split(',')[0]
    ?.trim()
    .toLowerCase();
  const proto = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : requestProtocol;

  for (const rawHost of [request.headers.get('host'), request.headers.get('x-forwarded-host')]) {
    const host = rawHost?.split(',')[0]?.trim();
    if (!host) continue;
    const candidate = normalizeOrigin(`${proto}://${host}`);
    if (candidate) origins.add(candidate);
  }

  return [...origins];
}

function checkLoginCsrfAndMediaType(request: Request): Response | null {
  const publicUrl = process.env.PUBLIC_URL ?? config.publicUrl;
  const allowedOrigins = buildLoginAllowedOrigins(request, publicUrl);

  try {
    assertCsrf(request, {
      publicUrl,
      allowedOrigins,
      prefersBearer: false,
    });
  } catch (error) {
    if (error instanceof CsrfError) {
      return Response.json(
        { error: 'csrf_origin_mismatch', message: error.message },
        { status: 403, headers: NO_STORE_HEADERS },
      );
    }
    throw error;
  }

  // `assertCsrf` inspects Origin and Sec-Fetch-Site; also guard Referer when Origin is omitted.
  if (request.headers.get('origin') === null) {
    const referer = request.headers.get('referer');
    if (referer !== null) {
      const refererOrigin = normalizeOrigin(referer);
      if (!refererOrigin || !allowedOrigins.includes(refererOrigin)) {
        return Response.json(
          { error: 'csrf_origin_mismatch', message: 'Cross-site Referer rejected' },
          { status: 403, headers: NO_STORE_HEADERS },
        );
      }
    }
  }

  const contentType = request.headers.get('content-type') ?? '';
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (mediaType !== 'application/json') {
    return Response.json(
      { error: 'unsupported_media_type', message: 'Content-Type must be application/json' },
      { status: 415, headers: NO_STORE_HEADERS },
    );
  }

  return null;
}

export async function POST(request: Request): Promise<Response> {
  if (!isLocalLoginEnabled()) {
    return Response.json(
      { error: 'local_login_disabled', message: 'Local login is disabled' },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  const guardFailure = checkLoginCsrfAndMediaType(request);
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
    unknownIpRpm: resolveUnknownIpRpm(),
  });
  const throttled = localLoginThrottleResponse(throttle);
  if (throttled) return throttled;

  if (!password) {
    return Response.json(
      { error: 'missing_password', message: 'Password is required' },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const store = await getLocalUserStore();
  if (!store) {
    return Response.json(
      { error: 'invalid_credentials', message: 'Invalid username or password' },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const user = await authenticateLocalUser(store, { username, password, tenantId }, { tenantId });
  if (!user) {
    return Response.json(
      { error: 'invalid_credentials', message: 'Invalid username or password' },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const session = createLocalUserSession(getSessionManager(), user);
  return Response.json(
    { user: toPublicLocalUser(user) },
    {
      status: 200,
      headers: {
        ...NO_STORE_HEADERS,
        'set-cookie': session.setCookie,
      },
    },
  );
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
