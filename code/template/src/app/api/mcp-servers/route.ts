import { handleSettingsRequest } from '@/lib/settings-routes';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handleSettingsRequest('mcpServers', request);
}

export async function POST(request: Request): Promise<Response> {
  return handleSettingsRequest('mcpServers', request);
}
