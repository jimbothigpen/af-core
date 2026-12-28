import { handleAssistantRequest } from '@/lib/assistant';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return handleAssistantRequest('assistant', request);
}
