import { createSessionInfoHandler } from '@agent-fabric/core/auth';
import { authenticateRequest } from '@/lib/auth';

export const dynamic = 'force-dynamic';

const handler = createSessionInfoHandler({
  authenticate: authenticateRequest,
});

export async function GET(request: Request): Promise<Response> {
  return handler(request);
}
