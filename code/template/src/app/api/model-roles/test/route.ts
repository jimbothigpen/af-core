import { handleModelRequest } from '@/lib/models';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return handleModelRequest('modelRoles', request);
}
