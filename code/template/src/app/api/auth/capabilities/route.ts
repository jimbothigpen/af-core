import { getTemplateLoginCapabilities } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export function GET(): Response {
  return Response.json(getTemplateLoginCapabilities(), {
    status: 200,
    headers: { 'cache-control': 'no-store' },
  });
}
