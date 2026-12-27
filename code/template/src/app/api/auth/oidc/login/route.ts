import { getTemplateOidcHandlers, isTemplateOidcEnabled } from '@/lib/auth';
import { config, log } from '@/lib/server';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  if (!isTemplateOidcEnabled()) {
    return Response.json({ error: 'oidc_disabled' }, { status: 403, headers: { 'cache-control': 'no-store' } });
  }
  const publicUrlRaw = process.env.PUBLIC_URL?.trim() || config.publicUrl;
  if (!publicUrlRaw) {
    return Response.json(
      { error: 'service_unavailable', message: 'PUBLIC_URL is required for OIDC redirects' },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    );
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
