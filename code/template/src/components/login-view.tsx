'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { LoginScreen } from '@agent-fabric/core/ui';

export interface LoginViewProps {
  service: string;
  localEnabled: boolean;
  oidcEnabled: boolean;
  initialError?: string;
}

export function LoginView({ service, localEnabled, oidcEnabled, initialError }: LoginViewProps) {
  const router = useRouter();
  const [error, setError] = useState<string | undefined>(initialError);
  const [busy, setBusy] = useState<boolean>(false);

  const handleLocalLogin = async (credentials: { username: string; password: string; returnTo?: string }): Promise<void> => {
    setError(undefined);
    setBusy(true);
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ username: credentials.username, password: credentials.password }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { message?: string; error?: string } | null;
        setError(body?.message || body?.error || `Sign-in failed (${response.status})`);
        return;
      }
      router.push(credentials.returnTo || '/settings');
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <LoginScreen
      service={service}
      oidcEnabled={oidcEnabled}
      onOidcLogin={oidcEnabled ? (returnTo) => {
        window.location.assign(new URL(`/api/auth/oidc/login?return_to=${encodeURIComponent(returnTo)}`, window.location.origin).href);
      } : undefined}
      localEnabled={localEnabled}
      onLocalLogin={localEnabled ? handleLocalLogin : undefined}
      error={error}
      busy={busy}
    />
  );
}
