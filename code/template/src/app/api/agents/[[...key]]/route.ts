import { handleAssistantRequest } from '@/lib/assistant';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handleAssistantRequest('agents', request);
}

export async function PATCH(request: Request): Promise<Response> {
  return handleAssistantRequest('agents', request);
}
