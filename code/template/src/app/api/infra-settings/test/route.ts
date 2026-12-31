import { handleInfraRequest } from '@/lib/infra';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return handleInfraRequest(request);
}
