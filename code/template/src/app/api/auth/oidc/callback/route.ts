import { errorCodes, readCoreEnv } from '@agent-fabric/core/contract';
import { apiError } from '@agent-fabric/core/ops';
import { getTemplateOidcHandlers, isTemplateOidcEnabled } from '@/lib/auth';
import { config, log } from '@/lib/server';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  if (!isTemplateOidcEnabled()) {
    return apiError(403, 'oidc_disabled', 'OIDC is disabled');
  }
  const publicUrlRaw = readCoreEnv('PUBLIC_URL')?.trim() || config.publicUrl;
  if (!publicUrlRaw) {
    return apiError(errorCodes.service_unavailable.status, 'service_unavailable', 'PUBLIC_URL is required for OIDC redirects');
  }
  const publicUrl = publicUrlRaw.replace(/\/+$/, '');
  try {
    return await (await getTemplateOidcHandlers()).callback(request);
  } catch (error) {
    log.warn('oidc route error', {
      step: 'callback',
      errorClass: error instanceof Error ? error.name : typeof error,
    });
    return Response.redirect(`${publicUrl}/login?error=service_unavailable`, 302);
  }
}
