import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { localStateWarning } from '@agent-fabric/core/config';
import { pageMetadata } from '@agent-fabric/core/icons';
import { AuthGate, type ApiKeyScopeOption } from '@agent-fabric/core/ui';
import { SettingsPanel } from '@/components/settings-panel';
import {
  getCurrentPublicUser,
  getCurrentSessionAuthMethod,
  isLocalLoginEnabled,
  isTemplateOidcEnabled,
} from '@/lib/auth';
import { TEMPLATE_SCOPES } from '@/lib/capabilities';
import { hasAgentModel } from '@/lib/models';
import { config } from '@/lib/server';

const API_KEY_SCOPE_OPTIONS: ApiKeyScopeOption[] = TEMPLATE_SCOPES.map((scope) =>
  typeof scope === 'string'
    ? { id: scope, label: scope }
    : { id: scope.name, label: scope.name, description: scope.description },
);

export const dynamic = 'force-dynamic';
export const metadata: Metadata = pageMetadata('Settings');

export default async function SettingsPage() {
  const localEnabled = isLocalLoginEnabled();
  let user = null;
  let authMethod: string | null = null;
  try {
    const cookieStore = await cookies();
    user = await getCurrentPublicUser(cookieStore);
    authMethod = await getCurrentSessionAuthMethod(cookieStore);
  } catch {
    user = null;
    authMethod = null;
  }
  // Only admins see the model sections; an unreachable database is no reason to hide the page.
  const noModel = user?.role === 'admin' && !(await hasAgentModel().catch(() => true));
  const warning =
    config.dbBackend === 'sqlite'
      ? localStateWarning(process.env, { state: 'SQLite', instead: 'set DATABASE_URL to a PostgreSQL database' })
      : undefined;

  return (
    <AuthGate>
      <SettingsPanel
        service={config.service}
        version={config.version}
        localEnabled={localEnabled}
        oidcEnabled={isTemplateOidcEnabled()}
        user={user}
        authMethod={authMethod}
        scopes={API_KEY_SCOPE_OPTIONS}
        noModel={noModel}
        warning={warning}
      />
    </AuthGate>
  );
}
