import { handleAgentRequest } from '@/lib/assistant';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handleAgentRequest('agui', request);
}

export async function POST(request: Request): Promise<Response> {
  return handleAgentRequest('agui', request);
}
