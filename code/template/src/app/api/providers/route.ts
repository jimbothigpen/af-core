import { handleModelRequest } from '@/lib/models';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handleModelRequest('providers', request);
}

export async function POST(request: Request): Promise<Response> {
  return handleModelRequest('providers', request);
}
