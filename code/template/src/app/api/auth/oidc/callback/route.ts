import { getTemplateOidcHandlers, isTemplateOidcEnabled } from '@/lib/auth';
import { config, log } from '@/lib/server';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  if (!isTemplateOidcEnabled()) {
    return Response.json({ error: 'oidc_disabled' }, { status: 403, headers: { 'cache-control': 'no-store' } });
  }
  const publicUrl = (process.env.PUBLIC_URL ?? config.publicUrl).replace(/\/+$/, '');
  try {
    return await (await getTemplateOidcHandlers()).callback(request);
  } catch (error) {
    log.warn('oidc route error', {
      step: 'callback',
      errorClass: error instanceof Error ? error.constructor.name : typeof error,
    });
    return Response.redirect(`${publicUrl}/login?error=service_unavailable`, 302);
  }
}
