import { createSessionInfoHandler } from '@agent-fabric/core/auth';
import { authenticateRequest, getStoredSessionManager } from '@/lib/auth';

export const dynamic = 'force-dynamic';

const handler = createSessionInfoHandler({
  authenticate: async (request) => {
    const actor = await authenticateRequest(request);
    if (!actor) return null;
    const payload = await (await getStoredSessionManager()).get(request);
    const data = payload?.data;
    return {
      ...actor,
      ...(typeof data?.name === 'string' ? { name: data.name } : {}),
      ...(typeof data?.email === 'string' ? { email: data.email } : {}),
    };
  },
});

export async function GET(request: Request): Promise<Response> {
  return handler(request);
}
