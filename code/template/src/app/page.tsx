import { cookies } from 'next/headers';
import { StatusPill } from '@agent-fabric/core/ui';
import { getCurrentPublicUser } from '@/lib/auth';
import { config } from '@/lib/server';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  let user = null;
  try {
    const cookieStore = await cookies();
    user = await getCurrentPublicUser(cookieStore);
  } catch {
    user = null;
  }

  return (
    <main className="mx-auto max-w-2xl space-y-4">
      <h1 className="text-xl font-semibold">{config.service}</h1>
      <p className="text-sm opacity-80">
        Reference Agent Fabric service. Shared chrome, config, and health/MCP contracts come from
        <code className="mx-1 rounded bg-af-light-200 px-1 dark:bg-af-dark-200">@agent-fabric/core</code>.
      </p>
      {user ? (
        <dl className="grid grid-cols-2 gap-2 text-sm">
          <dt className="opacity-70">Version</dt>
          <dd>{config.version}</dd>
          <dt className="opacity-70">Database</dt>
          <dd>
            <StatusPill status="info">{config.dbBackend}</StatusPill>
          </dd>
          <dt className="opacity-70">Mode</dt>
          <dd>{config.isProduction ? 'production' : 'development'}</dd>
        </dl>
      ) : null}
    </main>
  );
}
