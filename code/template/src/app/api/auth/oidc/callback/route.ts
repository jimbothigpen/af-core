import { getTemplateOidcHandlers, isTemplateOidcEnabled } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  if (!isTemplateOidcEnabled()) {
    return Response.json({ error: 'oidc_disabled' }, { status: 403, headers: { 'cache-control': 'no-store' } });
  }
  return (await getTemplateOidcHandlers()).callback(request);
}
