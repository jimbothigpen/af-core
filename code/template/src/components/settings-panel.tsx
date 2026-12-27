'use client';

import { useMemo } from 'react';
import type { PublicLocalUser } from '@agent-fabric/core/auth';
import {
  SettingsPage,
  auditApi,
  standardSettingsSections,
  userLabel,
  type ApiKeyScopeOption,
  type ConfigAssistantConfig,
} from '@agent-fabric/core/ui';

export interface SettingsPanelProps {
  service: string;
  version: string;
  localEnabled: boolean;
  oidcEnabled: boolean;
  user: PublicLocalUser | null;
  authMethod?: string | null;
  scopes?: readonly ApiKeyScopeOption[];
}

export function SettingsPanel({
  service,
  version,
  localEnabled,
  oidcEnabled,
  user,
  authMethod,
  scopes = [],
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
  const label = userLabel(user);
  const sections = standardSettingsSections({
    authentication: {
      localEnabled,
      oidcEnabled,
      isAdmin: user?.role === 'admin',
      authMethod: user?.readOnly ? 'oidc' : authMethod,
      currentUserId: user?.id,
      currentUserLabel: label ? `Signed in as ${label} (${user?.role})` : undefined,
    },
    apiKeys: { canManageAll: user?.role === 'admin', scopes },
    modelRoles: { unavailable: 'Model roles are not configured for this service.' },
    providers: { unavailable: 'Providers are not configured for this service.' },
    mcpServers: { unavailable: 'MCP servers are not configured for this service.' },
    audit: { api: audit },
    assistant: { config: assistantConfig, service },
  });

  return (
    <SettingsPage
      title="Settings"
      description={`Runtime configuration and account management for ${service} (v${version}).`}
      sections={sections}
    />
  );
}
