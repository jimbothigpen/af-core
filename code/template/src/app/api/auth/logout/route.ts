import { CsrfError, assertCsrf } from '@agent-fabric/core/auth';
import { createLogoutHandler, sessionCookieName } from '@/lib/auth';
import { config } from '@/lib/server';

export const dynamic = 'force-dynamic';

const logoutHandler = createLogoutHandler({
  service: config.service,
  publicUrl: config.publicUrl,
});

export function POST(request: Request): Response {
  try {
    assertCsrf(request, {
      publicUrl: config.publicUrl,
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
  return logoutHandler(request);
}

export function GET(request: Request): Response {
  return logoutHandler(request);
}

export function DELETE(request: Request): Response {
  return logoutHandler(request);
}

export function PUT(request: Request): Response {
  return logoutHandler(request);
}

export function PATCH(request: Request): Response {
  return logoutHandler(request);
}
