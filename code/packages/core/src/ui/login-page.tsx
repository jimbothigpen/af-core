/**
 * Canonical sign-in page for `@agent-fabric/core/ui`: {@link LoginScreen} wired
 * to the core local-login and OIDC routes, so a service writes no login view.
 */

'use client';

import { useState } from 'react';
import type { ReactNode } from 'react';
import { safeReturnPath } from '../auth/returnPath.js';
import { LoginScreen, type LoginScreenProps } from './login-screen.js';

const FALLBACK_ERROR = 'Sign-in failed. Please try again.';
const UNAVAILABLE = 'The identity provider is currently unavailable. Please try again later.';

const ERROR_MESSAGES = new Map<string, string>([
  ['access_denied', 'Sign-in was cancelled or denied by the identity provider.'],
  ['group_not_allowed', 'Your account is not in an allowed group for this service.'],
  ['no_role', 'Your account does not have an assigned role for this service.'],
  ['invalid_state', 'Your sign-in session expired or was invalid. Please try again.'],
  ['provider_unavailable', UNAVAILABLE],
  ['oidc_provider_error', UNAVAILABLE],
  ['oidc_unavailable', UNAVAILABLE],
  ['service_unavailable', 'Sign-in service is temporarily unavailable. Please try again later.'],
]);

/** Message for the `?error=` code that the core OIDC routes send to the sign-in page. */
export function loginErrorMessage(code: string | string[] | null | undefined): string | undefined {
  const value = Array.isArray(code) ? code[0] : code;
  if (!value || value.trim() === '') return undefined;
  return ERROR_MESSAGES.get(value) ?? FALLBACK_ERROR;
}

export interface LoginPageProps
  extends Pick<LoginScreenProps, 'service' | 'oidcLabel' | 'returnTo' | 'footer' | 'className'> {
  localEnabled: boolean;
  oidcEnabled: boolean;
  /** `?error=` value from the page URL. */
  errorCode?: string | string[] | null;
  /** Local login route. Defaults to `/api/auth/login`. */
  loginUrl?: string;
  /** OIDC login route. Defaults to `/api/auth/oidc/login`. */
  oidcLoginUrl?: string;
  /** Navigation override; defaults to `window.location.assign`. */
  onNavigate?(url: string): void;
}

export function LoginPage({
  localEnabled,
  oidcEnabled,
  errorCode,
  loginUrl = '/api/auth/login',
  oidcLoginUrl = '/api/auth/oidc/login',
  onNavigate = (url) => window.location.assign(url),
  ...screen
}: LoginPageProps): ReactNode {
  const [error, setError] = useState(() => loginErrorMessage(errorCode));
  const [busy, setBusy] = useState(false);

  const localLogin = async (credentials: { username: string; password: string; returnTo: string }): Promise<void> => {
    setError(undefined);
    setBusy(true);
    try {
      const response = await fetch(loginUrl, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ username: credentials.username, password: credentials.password }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { message?: string; error?: string } | null;
        setError(body?.message || body?.error || `Sign-in failed (${response.status})`);
        return;
      }
      onNavigate(safeReturnPath(credentials.returnTo));
    } catch (err) {
      setError(err instanceof Error ? err.message : FALLBACK_ERROR);
    } finally {
      setBusy(false);
    }
  };

  return (
    <LoginScreen
      {...screen}
      localEnabled={localEnabled}
      oidcEnabled={oidcEnabled}
      onLocalLogin={localEnabled ? localLogin : undefined}
      onOidcLogin={
        oidcEnabled
          ? (returnTo) => onNavigate(`${oidcLoginUrl}?return_to=${encodeURIComponent(returnTo)}`)
          : undefined
      }
      error={error}
      busy={busy}
    />
  );
}
