'use client';

import type { PublicLocalUser } from '@agent-fabric/core/auth';
import { Card, LocalUsersPanel, PageHeader, PageLayout, Section, StatusPill } from '@agent-fabric/core/ui';

export interface SettingsPanelProps {
  service: string;
  version: string;
  localEnabled: boolean;
  oidcEnabled: boolean;
  user: PublicLocalUser | null;
}

export function SettingsPanel({
  service,
  version,
  localEnabled,
  oidcEnabled,
  user,
}: SettingsPanelProps) {
  return (
    <PageLayout>
      <PageHeader
        title="Settings"
        description={`Runtime configuration and local account management for ${service} (v${version}).`}
      />

      <Section title="Authentication" description="Active sign-in methods for this service.">
        <Card>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <StatusPill status={localEnabled ? 'success' : 'warning'}>
              {localEnabled ? 'Local login enabled' : 'Local login disabled'}
            </StatusPill>
            <StatusPill status={oidcEnabled ? 'success' : 'info'}>
              {oidcEnabled ? 'OIDC enabled' : 'OIDC disabled'}
            </StatusPill>
            {user ? (
              <span className="text-af-dark-300 dark:text-af-light-300">
                Signed in as <span className="font-medium text-af-dark-primary dark:text-af-light-primary">{user.username}</span> ({user.role})
              </span>
            ) : localEnabled ? (
              <a
                href="/login"
                className="rounded-af bg-af-accent-500 px-3 py-1.5 text-xs font-medium text-af-light-primary hover:bg-af-accent-600"
              >
                Sign in
              </a>
            ) : null}
          </div>
        </Card>
      </Section>

      {localEnabled && !user ? (
        <Card
          title="Local Users"
          description="Sign in with a local administrator account to manage users or update your password."
        >
          <a
            href="/login"
            className="inline-block rounded-af border border-af-light-300 px-3 py-1.5 text-xs font-medium text-af-dark-primary hover:border-af-accent-500 dark:border-af-dark-300 dark:text-af-light-primary"
          >
            Go to sign in
          </a>
        </Card>
      ) : (
        <LocalUsersPanel
          localEnabled={localEnabled}
          isAdmin={user?.role === 'admin'}
          currentUserId={user?.id}
          canChangeOwnPassword={Boolean(user)}
        />
      )}
    </PageLayout>
  );
}
