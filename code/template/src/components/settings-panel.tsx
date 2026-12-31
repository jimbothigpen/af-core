'use client';

import { useMemo } from 'react';
import type { PublicLocalUser } from '@agent-fabric/core/auth';
import {
  SettingsPage,
  auditApi,
  standardSettingsSections,
  userLabel,
  type ApiKeyScopeOption,
} from '@agent-fabric/core/ui';
import { settingsSchema } from '@/lib/settings';

export interface SettingsPanelProps {
  service: string;
  version: string;
  localEnabled: boolean;
  oidcEnabled: boolean;
  user: PublicLocalUser | null;
  authMethod?: string | null;
  scopes?: readonly ApiKeyScopeOption[];
  /** No model is chosen for the service's agent yet. */
  noModel?: boolean;
}

export function SettingsPanel({
  service,
  version,
  localEnabled,
  oidcEnabled,
  user,
  authMethod,
  scopes = [],
  noModel = false,
}: SettingsPanelProps) {
  const audit = useMemo(() => auditApi(), []);
  const label = userLabel(user);
  const sections = standardSettingsSections({
    general: { schema: settingsSchema },
    authentication: {
      localEnabled,
      oidcEnabled,
      isAdmin: user?.role === 'admin',
      authMethod: user?.readOnly ? 'oidc' : authMethod,
      currentUserId: user?.id,
      currentUserLabel: label ? `Signed in as ${label} (${user?.role})` : undefined,
    },
    apiKeys: { canManageAll: user?.role === 'admin', scopes },
    preferences: true,
    modelRoles: true,
    providers: true,
    agents: true,
    mcpServers: true,
    // Replace with `true` once the service serves `createInfraSettingsRoutes` at /api/infra-settings.
    infrastructure: { unavailable: 'Infrastructure settings are not set up for this service.' },
    audit: { api: audit },
  });

  return (
    <SettingsPage
      title="Settings"
      description={`Runtime configuration and account management for ${service} (v${version}).${
        noModel ? ' No model is set yet: add a provider under Providers, then choose it under Models.' : ''
      }`}
      sections={sections}
    />
  );
}
