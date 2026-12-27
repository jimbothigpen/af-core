/**
 * Login screen for `@agent-fabric/core/ui` (docs/ARCHITECTURE.md §2.8).
 *
 * Presentational only: the service supplies the submit handlers (local admin
 * credentials and/or an OIDC redirect). No auth logic lives in the UI layer.
 *
 * When OIDC is enabled the SSO button is the primary action and the local admin
 * form sits behind a collapsed `Local admin sign in` disclosure; a truthy
 * `error` (or the user clicking the disclosure) expands it. Without OIDC the
 * local form renders expanded.
 */

'use client';

import { useState } from 'react';
import type { FormEvent,ReactNode } from 'react';
import { safeReturnPath } from '../auth/returnPath.js';
import { cx } from './cx.js';

export interface LoginScreenProps {
  /** Service name shown in the heading. */
  service: string;
  /** Called with local credentials and sanitized `returnTo` when the form is submitted. */
  onLocalLogin?(credentials: { username: string; password: string; returnTo: string }): void|Promise<void>;
  /** Called with sanitized `returnTo` when the user chooses the OIDC/SSO button. */
  onOidcLogin?(returnTo: string): void;
  /** Whether to render the OIDC button. Defaults to `false`. */
  oidcEnabled?: boolean;
  localEnabled?: boolean;
  /** Label for the OIDC button. Defaults to `Sign in with SSO`. */
  oidcLabel?: string;
  /** Optional explicit return path (sanitized via `safeReturnPath`). Defaults to `return_to` query param. */
  returnTo?: string;
  /** Error message to display (e.g. invalid credentials). Also expands the local form. */
  error?: string;
  /** Disable inputs while submitting. */
  busy?: boolean;
  /** Extra content below the form (e.g. a footer). */
  footer?: ReactNode;
  className?: string;
}

const INPUT_CLASS=
  'w-full rounded-af border border-af-light-300 bg-af-light-primary px-3 py-2 text-sm text-af-dark-primary dark:border-af-dark-300 dark:bg-af-dark-primary dark:text-af-light-primary';

const LOCAL_FORM_ID='af-local-signin-form';

function readSafeReturnTo(explicit?: string): string {
  if(explicit!==undefined) return safeReturnPath(explicit);
  if(typeof window==='undefined') return '/';
  const param=new URLSearchParams(window.location.search).get('return_to');
  return safeReturnPath(param);
}

export function LoginScreen({
  service,
  onLocalLogin,
  onOidcLogin,
  oidcEnabled=false,
  localEnabled=Boolean(onLocalLogin),
  oidcLabel='Sign in with SSO',
  returnTo,
  error,
  busy=false,
  footer,
  className,
}: LoginScreenProps): ReactNode {
  const [username,setUsername]=useState('');
  const [password,setPassword]=useState('');
  const [localOpen,setLocalOpen]=useState(false);

  const oidcActive=Boolean(oidcEnabled&&onOidcLogin);
  const localActive=Boolean(localEnabled&&onLocalLogin);
  const showLocal=localActive&&(!oidcActive||localOpen||Boolean(error));
  const description=oidcActive
    ? localActive? 'Sign in with SSO or use a local admin account.':'Sign in with SSO to continue.'
    :localActive? 'Sign in with your local admin account.':'Sign-in is not configured.';

  const submit=(event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void onLocalLogin?.({ username,password,returnTo: readSafeReturnTo(returnTo) });
  };

  const localForm=(
    <form id={LOCAL_FORM_ID} className="mt-3 space-y-3" onSubmit={submit}>
      <label className="block text-sm">
        <span className="mb-1 block text-af-dark-300 dark:text-af-light-300">Username</span>
        <input
          type="text"
          autoComplete="username"
          value={username}
          disabled={busy}
          onChange={(event) => setUsername(event.target.value)}
          className={INPUT_CLASS}
        />
      </label>
      <label className="block text-sm">
        <span className="mb-1 block text-af-dark-300 dark:text-af-light-300">Password</span>
        <input
          type="password"
          autoComplete="current-password"
          value={password}
          disabled={busy}
          onChange={(event) => setPassword(event.target.value)}
          className={INPUT_CLASS}
        />
      </label>
      <button
        type="submit"
        disabled={busy}
        className="w-full rounded-af bg-af-accent-filled px-3 py-2 text-sm font-medium text-white hover:bg-af-accent-filled disabled:opacity-60"
      >
        Sign in
      </button>
    </form>
  );

  return (
    <div
      className={cx(
        'flex min-h-screen items-center justify-center bg-af-light-primary p-4 dark:bg-af-dark-primary',
        className,
      )}
    >
      <div className="w-full max-w-sm rounded-af border border-af-light-200 bg-af-light-secondary p-6 shadow-sm dark:border-af-dark-200 dark:bg-af-dark-secondary">
        <h1 className="text-lg font-semibold text-af-dark-primary dark:text-af-light-primary">{service}</h1>
        <p className="mt-1 text-sm text-af-dark-300 dark:text-af-light-300">{description}</p>

        {error? (
          <p role="alert" className="mt-3 rounded-af bg-af-status-error/15 px-3 py-2 text-sm text-af-status-error">
            {error}
          </p>
        ):null}

        {oidcActive? (
          <button
            type="button"
            onClick={() => onOidcLogin?.(readSafeReturnTo(returnTo))}
            disabled={busy}
            className="mt-4 w-full rounded-af bg-af-accent-filled px-3 py-2 text-sm font-medium text-white hover:bg-af-accent-filled disabled:opacity-60"
          >
            {oidcLabel}
          </button>
        ):null}

        {localActive&&oidcActive? (
          <div className="mt-3">
            <button
              type="button"
              disabled={busy}
              aria-expanded={showLocal}
              aria-controls={LOCAL_FORM_ID}
              onClick={() => setLocalOpen((open) => !open)}
              className={cx(
                'w-full rounded-af border border-af-light-300 bg-af-light-primary px-3 py-2 text-sm font-medium text-af-dark-primary',
                'hover:border-af-accent-500 hover:bg-af-light-secondary disabled:opacity-60',
                'dark:border-af-dark-300 dark:bg-af-dark-primary dark:text-af-light-primary dark:hover:bg-af-dark-secondary',
              )}
            >
              Local admin sign in
            </button>
            {showLocal? localForm:null}
          </div>
        ):null}

        {localActive&&!oidcActive? <div className="mt-4">{localForm}</div>:null}

        {footer? <div className="mt-4 text-xs text-af-dark-300 dark:text-af-light-300">{footer}</div>:null}
      </div>
    </div>
  );
}
