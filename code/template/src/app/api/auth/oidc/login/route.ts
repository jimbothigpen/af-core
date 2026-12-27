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
    const res = await (await getTemplateOidcHandlers()).login(request);
    if (res.status === 502) {
      return Response.redirect(`${publicUrl}/login?error=provider_unavailable`, 302);
    }
    return res;
  } catch (error) {
    log.warn('oidc route error', {
      step: 'login',
      errorClass: error instanceof Error ? error.name : typeof error,
    });
    return Response.redirect(`${publicUrl}/login?error=service_unavailable`, 302);
  }
}
