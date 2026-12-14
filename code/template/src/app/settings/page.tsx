import { cookies } from 'next/headers';
import { SettingsPanel } from '@/components/settings-panel';
import { getCurrentPublicUser, isLocalLoginEnabled, isTemplateOidcEnabled } from '@/lib/auth';
import { config } from '@/lib/server';

export const dynamic = 'force-dynamic';

export default async function SettingsPage() {
  const localEnabled = isLocalLoginEnabled();
  let user = null;
  try {
    const cookieStore = await cookies();
    user = await getCurrentPublicUser(cookieStore);
  } catch {
    user = null;
  }

  return (
    <SettingsPanel
      service={config.service}
      version={config.version}
      localEnabled={localEnabled}
      oidcEnabled={isTemplateOidcEnabled()}
      user={user}
    />
  );
}
