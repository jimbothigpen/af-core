import { handleInfraRequest } from '@/lib/infra';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handleInfraRequest(request);
}

export async function PATCH(request: Request): Promise<Response> {
  return handleInfraRequest(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleInfraRequest(request);
}
