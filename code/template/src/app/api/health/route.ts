import { createHealthHandler } from '@agent-fabric/core/ops';
import { config } from '@/lib/server';

const health = createHealthHandler({ service: config.service, version: config.version });

export const dynamic = 'force-dynamic';

export function GET(): Response {
  return health();
}
