import type { Metadata } from 'next';
import { pageMetadata } from '@agent-fabric/core/icons';
import { LoginView } from '@/components/login-view';
import { isLocalLoginEnabled, isTemplateOidcEnabled } from '@/lib/auth';
import { config } from '@/lib/server';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = pageMetadata('Sign In');

const OIDC_ERROR_MESSAGES: Record<string, string> = {
  access_denied: 'Sign-in was cancelled or denied by the identity provider.',
  group_not_allowed: 'Your account is not in an allowed group for this service.',
  no_role: 'Your account does not have an assigned role for this service.',
  invalid_state: 'Your sign-in session expired or was invalid. Please try again.',
  provider_unavailable: 'The identity provider is currently unavailable. Please try again later.',
  service_unavailable: 'Sign-in service is temporarily unavailable. Please try again later.',
};

function resolveLoginError(code: string | string[] | undefined): string | undefined {
  const value = Array.isArray(code) ? code[0] : code;
  if (!value || value.trim() === '') return undefined;
  return OIDC_ERROR_MESSAGES[value] ?? 'Sign-in failed. Please try again.';
}

export default async function LoginPage({
  searchParams,
}: {
  searchParams?: Promise<{ error?: string | string[] }>;
}) {
  const resolved = searchParams ? await searchParams : undefined;
  return (
    <LoginView
      service={config.service}
      localEnabled={isLocalLoginEnabled()}
      oidcEnabled={isTemplateOidcEnabled()}
      initialError={resolveLoginError(resolved?.error)}
    />
  );
}
