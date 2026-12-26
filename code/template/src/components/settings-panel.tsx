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
  type ApiKeyScopeOption,
  type ConfigAssistantConfig,
  type SettingsSection,
} from '@agent-fabric/core/ui';
import { TEMPLATE_SCOPES } from '@/lib/capabilities';

export interface SettingsPanelProps {
  service: string;
  version: string;
  localEnabled: boolean;
  oidcEnabled: boolean;
  user: PublicLocalUser | null;
  authMethod?: string | null;
}

const API_KEY_SCOPE_OPTIONS: ApiKeyScopeOption[] = TEMPLATE_SCOPES.map((scope) =>
  typeof scope === 'string'
    ? { id: scope, label: scope }
    : { id: scope.name, label: scope.name, description: scope.description },
);

/**
 * Composes core settings sections (sign-in, API keys, admin-only audit log, assistant)
 * inside the shared `SettingsPage` with direct `?section=<id>` links.
 */
export function SettingsPanel({
  service,
  version,
  localEnabled,
  oidcEnabled,
  user,
  authMethod,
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
  const isOidcUser = authMethod === 'oidc' || Boolean(user?.readOnly);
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
            authMethod={isOidcUser ? 'oidc' : authMethod}
            currentUserId={user?.id}
            currentUserLabel={currentUserLabel}
          />
        ),
      },
      {
        id: 'api-keys',
        title: 'API Keys',
        render: () => <ApiKeysPanel canManageAll={isAdmin} scopes={API_KEY_SCOPE_OPTIONS} />,
      },
      ...(isAdmin
        ? [
            {
              id: 'audit',
              title: 'Audit Log',
              render: () => <AuditPanel api={audit} />,
            },
          ]
        : []),
      {
        id: 'assistant',
        title: 'Assistant',
        render: () => <ConfigAssistantPanel config={assistantConfig} service={service} />,
      },
    ],
    [localEnabled, oidcEnabled, isAdmin, isOidcUser, user?.id, currentUserLabel, audit, assistantConfig, service],
  );

  return (
    <SettingsPage
      title="Settings"
      description={`Runtime configuration and account management for ${service} (v${version}).`}
      sections={sections}
    />
  );
}
