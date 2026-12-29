import { checkCsrf } from '@agent-fabric/core/auth';
import { readCoreEnv } from '@agent-fabric/core/contract';
import { authenticateRequest, createLogoutHandler, handleLogoutRequest, sessionCookieName } from '@/lib/auth';
import { recordAudit } from '@/lib/audit';
import { config } from '@/lib/server';

export const dynamic = 'force-dynamic';

const methodNotAllowedHandler = createLogoutHandler({
  service: config.service,
  publicUrl: config.publicUrl,
});

export async function POST(request: Request): Promise<Response> {
  const refused = checkCsrf(request, {
    publicUrl: readCoreEnv('PUBLIC_URL') ?? config.publicUrl,
    sessionCookieName: sessionCookieName(config.service),
    prefersBearer: false,
  });
  if (refused) return refused;
  // Read who is signed in before the session is revoked.
  const actor = await authenticateRequest(request).catch(() => null);
  const response = await handleLogoutRequest(request);
  if (actor?.subject && response.status < 400) {
    await recordAudit({
      actor: actor.subject,
      authMethod: actor.authMethod ?? null,
      tenantId: actor.tenantId,
      resourceType: 'session',
      resourceId: actor.subject,
      action: 'session.logout',
      summary: 'Signed out',
    });
  }
  return response;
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
