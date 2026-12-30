/**
 * OAuth authorization consent screen for `@agent-fabric/core/ui`.
 *
 * Presentational only: the service validates the authorization request and
 * supplies the approve/deny handlers. No OAuth logic lives in the UI layer.
 */

'use client';

import type { ReactNode } from 'react';
import { cx } from './cx.js';
import { Button, Card, RequestState } from './primitives.js';
import { userLabel } from './user-label.js';
import type { UserLabelInput } from './user-label.js';

export interface OAuthConsentScope {
  /** Scope identifier as requested by the client. */
  name: string;
  /** Human-readable name. Defaults to `name`. */
  label?: string;
  /** What granting the scope allows. */
  description?: string;
}

export interface OAuthConsentViewProps {
  /** Name of the OAuth client requesting access. */
  clientName: string;
  scopes: readonly OAuthConsentScope[];
  /** The signed-in user who is granting access. */
  user: UserLabelInput;
  onApprove(): void | Promise<void>;
  onDeny(): void | Promise<void>;
  /** Error message to display. The actions stay available for a retry. */
  error?: string;
  /** The authorization request is still loading; hides scopes and actions. */
  loading?: boolean;
  /** A decision is being submitted; disables both actions. */
  busy?: boolean;
  className?: string;
}

export function OAuthConsentView({
  clientName,
  scopes,
  user,
  onApprove,
  onDeny,
  error,
  loading = false,
  busy = false,
  className,
}: OAuthConsentViewProps): ReactNode {
  const signedInAs = userLabel(user);

  return (
    <div
      data-component="oauth-consent"
      className={cx(
        'flex min-h-screen items-center justify-center bg-af-light-primary p-4 dark:bg-af-dark-primary',
        className,
      )}
    >
      <Card className="w-full max-w-md shadow-sm">
        {loading ? (
          <RequestState loading loadingLabel="Loading authorization request…">
            {null}
          </RequestState>
        ) : (
          <div aria-busy={busy || undefined} className="space-y-4">
            <div>
              <h1 className="text-lg font-semibold">Authorize {clientName}</h1>
              {signedInAs ? (
                <p className="mt-1 text-sm text-af-dark-300 dark:text-af-light-300">Signed in as {signedInAs}</p>
              ) : null}
            </div>

            {error ? (
              <p role="alert" className="rounded-af bg-af-status-error/15 px-3 py-2 text-sm text-af-status-error">
                {error}
              </p>
            ) : null}

            <div>
              <p className="text-sm">{clientName} is requesting these permissions:</p>
              <ul className="mt-2 divide-y divide-af-light-200 rounded-af border border-af-light-200 dark:divide-af-dark-200 dark:border-af-dark-200">
                {scopes.map((scope) => (
                  <li key={scope.name} className="px-3 py-2">
                    <span className="block text-sm font-medium">{scope.label ?? scope.name}</span>
                    {scope.description ? (
                      <span className="block text-xs text-af-dark-300 dark:text-af-light-300">{scope.description}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>

            <div className="flex justify-end gap-2">
              <Button variant="secondary" disabled={busy} onClick={() => void onDeny()}>
                Deny
              </Button>
              <Button disabled={busy} onClick={() => void onApprove()}>
                Approve
              </Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
