import { handleSettingsRequest } from '@/lib/settings-routes';

export const dynamic = 'force-dynamic';

export async function PATCH(request: Request): Promise<Response> {
  return handleSettingsRequest('mcpServers', request);
}

export async function DELETE(request: Request): Promise<Response> {
  return handleSettingsRequest('mcpServers', request);
}
