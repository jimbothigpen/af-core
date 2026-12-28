import { handlePreferencesRequest } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handlePreferencesRequest(request);
}

export async function PATCH(request: Request): Promise<Response> {
  return handlePreferencesRequest(request);
}
