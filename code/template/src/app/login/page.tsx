import { LoginPage } from '@agent-fabric/core/ui';
import { isLocalLoginEnabled, isTemplateOidcEnabled } from '@/lib/auth';
import { config } from '@/lib/server';

export const dynamic = 'force-dynamic';

export default async function Page({
  searchParams,
}: {
  searchParams?: Promise<{ error?: string | string[] }>;
}) {
  const resolved = searchParams ? await searchParams : undefined;
  return (
    <LoginPage
      service={config.service}
      localEnabled={isLocalLoginEnabled()}
      oidcEnabled={isTemplateOidcEnabled()}
      errorCode={resolved?.error}
    />
  );
}
