import { handleApiKeysRequest } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handleApiKeysRequest(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleApiKeysRequest(request);
}
