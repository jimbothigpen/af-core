'use client';

import { useMemo } from 'react';
import type { PublicLocalUser } from '@agent-fabric/core/auth';
import {
  ApiKeysPanel,
  AuditPanel,
  AuthenticationSection,
  ConfigAssistantPanel,
  SettingsPage,
  auditApi,
  type ConfigAssistantConfig,
  type SettingsSection,
} from '@agent-fabric/core/ui';

export interface SettingsPanelProps {
  service: string;
  version: string;
  localEnabled: boolean;
  oidcEnabled: boolean;
  user: PublicLocalUser | null;
}

/**
 * Composes core settings sections (sign-in, API keys, audit log, assistant)
 * inside the shared `SettingsPage` with direct `?section=<id>` links.
 */
export function SettingsPanel({
  service,
  version,
  localEnabled,
  oidcEnabled,
  user,
}: SettingsPanelProps) {
  const audit = useMemo(() => auditApi(), []);
  const assistantConfig = useMemo<ConfigAssistantConfig>(
    () => ({
      toPublicEntries: () => [
        { key: 'service', value: service, isSecret: false },
        { key: 'version', value: version, isSecret: false },
        { key: 'localLoginEnabled', value: String(localEnabled), isSecret: false },
        { key: 'oidcEnabled', value: String(oidcEnabled), isSecret: false },
      ],
      isLocked: true,
    }),
    [service, version, localEnabled, oidcEnabled],
  );

  const isAdmin = user?.role === 'admin';
  const currentUserLabel = user
    ? `Signed in as ${user.username} (${user.role})`
    : undefined;

  const sections = useMemo<SettingsSection[]>(
    () => [
      {
        id: 'auth',
        title: 'Sign-in',
        render: () => (
          <AuthenticationSection
            localEnabled={localEnabled}
            oidcEnabled={oidcEnabled}
            isAdmin={isAdmin}
            currentUserId={user?.id}
            currentUserLabel={currentUserLabel}
          />
        ),
      },
      {
        id: 'api-keys',
        title: 'API Keys',
        render: () => <ApiKeysPanel canManageAll={isAdmin} />,
      },
      {
        id: 'audit',
        title: 'Audit Log',
        render: () => <AuditPanel api={audit} />,
      },
      {
        id: 'assistant',
        title: 'Assistant',
        render: () => <ConfigAssistantPanel config={assistantConfig} service={service} />,
      },
    ],
    [localEnabled, oidcEnabled, isAdmin, user?.id, currentUserLabel, audit, assistantConfig, service],
  );

  return (
    <SettingsPage
      title="Settings"
      description={`Runtime configuration and account management for ${service} (v${version}).`}
      sections={sections}
    />
  );
}
