import { CsrfError, assertCsrf } from '@agent-fabric/core/auth';
import { readCoreEnv } from '@agent-fabric/core/contract';
import { apiError } from '@agent-fabric/core/ops';
import { createLogoutHandler, handleLogoutRequest, sessionCookieName } from '@/lib/auth';
import { config } from '@/lib/server';

export const dynamic = 'force-dynamic';

const methodNotAllowedHandler = createLogoutHandler({
  service: config.service,
  publicUrl: config.publicUrl,
});

export async function POST(request: Request): Promise<Response> {
  try {
    assertCsrf(request, {
      publicUrl: readCoreEnv('PUBLIC_URL') ?? config.publicUrl,
      sessionCookieName: sessionCookieName(config.service),
      prefersBearer: false,
    });
  } catch (error) {
    if (error instanceof CsrfError) {
      return apiError(403, error.code, error.message);
    }
    throw error;
  }
  return handleLogoutRequest(request);
}

export function GET(request: Request): Response {
  return methodNotAllowedHandler(request);
}

export function DELETE(request: Request): Response {
  return methodNotAllowedHandler(request);
}

export function PUT(request: Request): Response {
  return methodNotAllowedHandler(request);
}

export function PATCH(request: Request): Response {
  return methodNotAllowedHandler(request);
}
