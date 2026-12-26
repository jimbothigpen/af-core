import { createLoginCapabilitiesHandler } from '@agent-fabric/core/auth';
import { isTemplateOidcEnabled } from '@/lib/auth';

export const dynamic = 'force-dynamic';

const handler = createLoginCapabilitiesHandler({
  oidc: () => isTemplateOidcEnabled(),
});

export async function GET(request: Request): Promise<Response> {
  return handler(request);
}
