import { handleSettingsRequest } from '@/lib/settings-routes';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handleSettingsRequest('settings', request);
}

export async function PATCH(request: Request): Promise<Response> {
  return handleSettingsRequest('settings', request);
}
