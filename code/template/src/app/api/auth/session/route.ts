import { getAuthenticatedPublicUser } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const user = await getAuthenticatedPublicUser(request);
  return Response.json(
    { authenticated: user !== null, user },
    { status: 200, headers: { 'cache-control': 'no-store' } },
  );
}
