import { createReadyHandler } from '@agent-fabric/core/ops';
import { config, getDb } from '@/lib/server';

export const dynamic = 'force-dynamic';

const ready = createReadyHandler({
  service: config.service,
  checks: [
    {
      name: 'database',
      check: async () => {
        const client = await getDb();
        if (client.backend === 'postgres') {
          await client.pool.query('SELECT 1');
          return;
        }
        client.sqlite.prepare('SELECT 1').get();
      },
    },
  ],
});

export async function GET(): Promise<Response> {
  return ready();
}
