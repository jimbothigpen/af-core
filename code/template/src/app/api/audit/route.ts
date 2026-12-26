import { handleAuditRequest } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handleAuditRequest(request);
}
