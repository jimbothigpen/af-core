import { cookies } from 'next/headers';
import { AuthGate, type ApiKeyScopeOption } from '@agent-fabric/core/ui';
import { SettingsPanel } from '@/components/settings-panel';
import {
  getCurrentPublicUser,
  getCurrentSessionAuthMethod,
  isLocalLoginEnabled,
  isTemplateOidcEnabled,
} from '@/lib/auth';
import { TEMPLATE_SCOPES } from '@/lib/capabilities';
import { config } from '@/lib/server';

const API_KEY_SCOPE_OPTIONS: ApiKeyScopeOption[] = TEMPLATE_SCOPES.map((scope) =>
  typeof scope === 'string'
    ? { id: scope, label: scope }
    : { id: scope.name, label: scope.name, description: scope.description },
);

export const dynamic = 'force-dynamic';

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
      />
    </AuthGate>
  );
}
