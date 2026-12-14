import { getLoginCapabilities } from '@/lib/auth';
import { config } from '@/lib/server';

export const dynamic = 'force-dynamic';

export function GET(): Response {
  return Response.json(getLoginCapabilities(config.oidc.enabled), {
    status: 200,
    headers: { 'cache-control': 'no-store' },
  });
}
