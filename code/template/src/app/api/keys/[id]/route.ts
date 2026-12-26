import { handleApiKeysRequest } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function DELETE(request: Request): Promise<Response> {
  return handleApiKeysRequest(request);
}
