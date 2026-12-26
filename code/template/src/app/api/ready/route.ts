import { createReadyHandler } from '@agent-fabric/core/ops';
import { resolveSessionSecret } from '@/lib/auth';
import { migrationState } from '@/lib/boot';
import { config, getDb } from '@/lib/server';

export const dynamic = 'force-dynamic';

const ready = createReadyHandler({
  service: config.service,
  checks: [
    {
      name: 'migrations',
      check: () => {
        const state = migrationState();
        if (state !== 'done') {
          throw new Error(`migrations ${state}`);
        }
      },
    },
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
    {
      name: 'session_secret',
      check: () => {
        resolveSessionSecret();
      },
    },
  ],
});

export async function GET(): Promise<Response> {
  return ready();
}
