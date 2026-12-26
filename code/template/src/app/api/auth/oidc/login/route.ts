import { getTemplateOidcHandlers, isTemplateOidcEnabled } from '@/lib/auth';
import { config, log } from '@/lib/server';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  if (!isTemplateOidcEnabled()) {
    return Response.json({ error: 'oidc_disabled' }, { status: 403, headers: { 'cache-control': 'no-store' } });
  }
  const publicUrl = (process.env.PUBLIC_URL ?? config.publicUrl).replace(/\/+$/, '');
  try {
    const res = await (await getTemplateOidcHandlers()).login(request);
    if (res.status === 502) {
      return Response.redirect(`${publicUrl}/login?error=provider_unavailable`, 302);
    }
    return res;
  } catch (error) {
    log.warn('oidc route error', {
      step: 'login',
      errorClass: error instanceof Error ? error.constructor.name : typeof error,
    });
    return Response.redirect(`${publicUrl}/login?error=service_unavailable`, 302);
  }
}
