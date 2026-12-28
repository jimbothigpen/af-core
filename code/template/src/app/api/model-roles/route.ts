import { handleModelRequest } from '@/lib/models';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handleModelRequest('modelRoles', request);
}

export async function PUT(request: Request): Promise<Response> {
  return handleModelRequest('modelRoles', request);
}
