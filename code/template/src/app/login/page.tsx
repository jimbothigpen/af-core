import { LoginView } from '@/components/login-view';
import { isLocalLoginEnabled, isTemplateOidcEnabled } from '@/lib/auth';
import { config } from '@/lib/server';

export const dynamic = 'force-dynamic';

export default function LoginPage() {
  return (
    <LoginView
      service={config.service}
      localEnabled={isLocalLoginEnabled()}
      oidcEnabled={isTemplateOidcEnabled()}
    />
  );
}
