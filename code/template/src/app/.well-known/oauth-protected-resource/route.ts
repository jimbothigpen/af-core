import { createProtectedResourceMetadataHandler } from '@agent-fabric/core/mcp';
import { config } from '@/lib/server';

export const dynamic = 'force-dynamic';

const handler = createProtectedResourceMetadataHandler({
  resourceName: config.service,
  scopesSupported: ['template:capabilities:read', 'template:mcp:run'],
});

export function GET(request: Request): Response {
  return handler(request);
}

export function HEAD(request: Request): Response {
  return handler(request);
}
