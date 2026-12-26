import { cookies } from 'next/headers';
import { AuthGate } from '@agent-fabric/core/ui';
import { SettingsPanel } from '@/components/settings-panel';
import {
  getCurrentPublicUser,
  getCurrentSessionAuthMethod,
  isLocalLoginEnabled,
  isTemplateOidcEnabled,
} from '@/lib/auth';
import { config } from '@/lib/server';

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
      />
    </AuthGate>
  );
}
