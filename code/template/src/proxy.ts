import { NextResponse, type NextRequest } from 'next/server';
import { readCoreEnv } from '@agent-fabric/core/contract';
import { applySecurityHeaders, createUiGate } from '@agent-fabric/core/ops';

const uiGate = createUiGate();

/**
 * Next.js 16 Node-runtime request proxy:
 * - Enforces `UI_ENABLED=false` (`404 { error: 'ui_disabled' }` on UI routes,
 *   while keeping `/api/*` and `/.well-known/*` active).
 * - Applies suite baseline security headers on both UI pages and API routes.
 */
export function proxy(request: NextRequest | Request): Response {
  const blocked = uiGate(request);
  const response = blocked ?? NextResponse.next();
  return applySecurityHeaders(response, {
    publicUrl: readCoreEnv('PUBLIC_URL'),
    hsts: readCoreEnv('NODE_ENV') === 'production' ? true : undefined,
  });
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon\\.ico|icon\\.svg).*)'],
};
