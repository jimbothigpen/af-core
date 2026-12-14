import { buildTemplateCapabilitiesHandler } from '@/lib/capabilities';

export const dynamic = 'force-dynamic';

const handler = buildTemplateCapabilitiesHandler();

export function GET(): Response {
  return handler();
}
