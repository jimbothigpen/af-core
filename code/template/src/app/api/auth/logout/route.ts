import { CsrfError, assertCsrf } from '@agent-fabric/core/auth';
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
      publicUrl: process.env.PUBLIC_URL ?? config.publicUrl,
      sessionCookieName: sessionCookieName(config.service),
      prefersBearer: false,
    });
  } catch (error) {
    if (error instanceof CsrfError) {
      return Response.json(
        { error: error.code, message: error.message },
        { status: 403, headers: { 'cache-control': 'no-store' } },
      );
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
