import { handleModelRequest } from '@/lib/models';

export const dynamic = 'force-dynamic';

export async function PATCH(request: Request): Promise<Response> {
  return handleModelRequest('providers', request);
}

export async function DELETE(request: Request): Promise<Response> {
  return handleModelRequest('providers', request);
}
