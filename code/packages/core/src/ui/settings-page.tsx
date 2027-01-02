/**
 * Shared `/settings` page component for `@agent-fabric/core/ui`.
 *
 * Reads and updates the active section via the `?section=<id>` query parameter
 * so it works in static-export apps (e.g. `af-schd`) as well as Next.js SSR.
 * On small screens the section list renders above the active section panel.
 */

'use client';

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { AgentsPanel, type AgentsPanelProps } from './agents-panel.js';
import { ApiKeysPanel, type ApiKeysPanelProps } from './api-keys-panel.js';
import { AuditPanel, type AuditListItem, type AuditPanelProps } from './audit-panel.js';
import { cx } from './cx.js';
import { GeneralSettingsPanel, type GeneralSettingsPanelProps } from './general-settings-panel.js';
import { InfrastructurePanel, type InfrastructurePanelProps } from './infrastructure-panel.js';
import { providersApi, modelRolesApi } from './modelApis.js';
import { PreferencesPanel, type PreferencesPanelProps } from './preferences-panel.js';
import { AuthenticationSection, type AuthenticationSectionProps } from './local-users-panel.js';
import { McpServersPanel, type McpServersPanelProps } from './mcp-servers-panel.js';
import { mcpServersApi } from './mcpServersApi.js';
import { ModelRolesPanel, type ModelRolesPanelProps } from './model-roles-panel.js';
import { Card, EmptyState, PageHeader, PageLayout } from './primitives.js';
import { ProvidersPanel, type ProvidersPanelProps } from './providers-panel.js';

export interface SettingsSectionContext {
  canEdit: boolean;
  lockedReason?: string;
}

export interface SettingsSection {
  id: string;
  title: string;
  render(context: SettingsSectionContext): ReactNode;
  canEdit?: boolean;
  lockedReason?: string;
}

/** A standard settings part, or a locked placeholder with the reason it is unavailable. */
export type StandardSettingsPart<P> = P | { unavailable: string };

/** An approved exception: the standard section is left out. */
export interface SettingsSectionException {
  exception: {
    /** Why this service has no such section. */
    reason: string;
    /** Who approved leaving it out, and when. */
    approvedBy: string;
  };
}

/** A standard settings part that can only be left out by naming an approved exception. */
export type RequiredSettingsPart<P> = StandardSettingsPart<P> | SettingsSectionException;

export interface StandardSettingsSectionsInput {
  /** Cannot be left out: it also says whether the user is an admin. */
  authentication: StandardSettingsPart<AuthenticationSectionProps>;
  /** The service's own settings; hidden when its schema has no keys. Admins only. */
  general: RequiredSettingsPart<GeneralSettingsPanelProps>;
  apiKeys: RequiredSettingsPart<ApiKeysPanelProps>;
  /** Admins only. */
  audit: RequiredSettingsPart<AuditPanelProps<AuditListItem>>;
  /** Admins only. */
  modelRoles: true | RequiredSettingsPart<ModelRolesPanelProps>;
  /** Admins only. */
  providers: true | RequiredSettingsPart<ProvidersPanelProps>;
  /** `true` uses the addresses of `createMcpServerRoutes`. */
  mcpServers: true | RequiredSettingsPart<McpServersPanelProps>;
  /** `true` uses `/api/infra-settings`. Admins only. */
  infrastructure: true | RequiredSettingsPart<InfrastructurePanelProps>;
  /** Built-in agents; `true` uses `/api/agents`. Admins only. */
  agents: true | RequiredSettingsPart<AgentsPanelProps>;
  /** The signed-in user's own preferences; `true` uses `/api/user/preferences`. */
  preferences: true | RequiredSettingsPart<PreferencesPanelProps>;
  /** Service-specific sections, rendered before the audit log. */
  own?: readonly SettingsSection[];
}

const STANDARD_PARTS = [
  'authentication',
  'general',
  'preferences',
  'apiKeys',
  'providers',
  'modelRoles',
  'agents',
  'mcpServers',
  'infrastructure',
  'audit',
] as const;

function isException(part: unknown): part is SettingsSectionException {
  return typeof part === 'object' && part !== null && 'exception' in part;
}

function isNonBlank(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Throws for input that would drop a standard section without saying so. */
function assertStandardParts(input: StandardSettingsSectionsInput): void {
  for (const name of STANDARD_PARTS) {
    const part: unknown = input[name];
    if (!part) {
      throw new Error(
        `standardSettingsSections: "${name}" is missing. Pass its props (or true where accepted), ` +
          '{ unavailable: reason }, or { exception: { reason, approvedBy } } for an approved exception.',
      );
    }
    if (!isException(part)) continue;
    if (name === 'authentication') {
      throw new Error('standardSettingsSections: "authentication" cannot be left out.');
    }
    const exception = part.exception as Partial<SettingsSectionException['exception']> | null | undefined;
    if (!isNonBlank(exception?.reason) || !isNonBlank(exception?.approvedBy)) {
      throw new Error(`standardSettingsSections: "${name}" exception needs a non-empty reason and approvedBy.`);
    }
  }
}

function unavailableReason(part: unknown): string | undefined {
  if (typeof part !== 'object' || part === null) return undefined;
  const value = (part as { unavailable?: unknown }).unavailable;
  return typeof value === 'string' ? value : undefined;
}

function standardSection<P extends object>(
  id: string,
  title: string,
  part: RequiredSettingsPart<P> | undefined,
  render: (props: P) => ReactNode,
): SettingsSection | null {
  if (!part || isException(part)) return null;
  const reason = unavailableReason(part);
  if (reason !== undefined) {
    return { id, title, canEdit: false, lockedReason: reason, render: () => null };
  }
  return { id, title, render: () => render(part as P) };
}

/**
 * Builds the fixed suite settings sections in suite order. Every standard part
 * is required: a part passed as `{ unavailable: reason }` is rendered locked
 * with that reason, and only `{ exception: { reason, approvedBy } }` leaves a
 * section out. Throws when a part is missing. Admin-only sections are left out
 * unless `authentication.isAdmin` is true.
 */
export function standardSettingsSections(input: StandardSettingsSectionsInput): SettingsSection[] {
  assertStandardParts(input);
  const {
    authentication,
    general,
    apiKeys,
    audit,
    modelRoles,
    providers,
    mcpServers,
    infrastructure,
    preferences,
    agents,
    own = [],
  } = input;
  const isAdmin =
    unavailableReason(authentication) === undefined &&
    (authentication as AuthenticationSectionProps).isAdmin === true;

  const hasGeneral =
    isAdmin &&
    !isException(general) &&
    (unavailableReason(general) !== undefined || (general as GeneralSettingsPanelProps).schema.keys.length > 0);

  const sections: (SettingsSection | null)[] = [
    standardSection<GeneralSettingsPanelProps>('general', 'General', hasGeneral ? general : undefined, (props) => (
      <GeneralSettingsPanel {...props} />
    )),
    standardSection<AuthenticationSectionProps>('auth', 'Sign-in', authentication, (props) => (
      <AuthenticationSection {...props} />
    )),
    standardSection<PreferencesPanelProps>('preferences', 'Preferences', preferences === true ? {} : preferences, (props) => (
      <PreferencesPanel {...props} />
    )),
    standardSection<ApiKeysPanelProps>('api-keys', 'API keys', apiKeys, (props) => (
      <ApiKeysPanel {...props} />
    )),
  ];

  if (isAdmin) {
    sections.push(
      standardSection<ProvidersPanelProps>('providers', 'Providers', providers === true ? { api: providersApi() } : providers, (props) => (
        <ProvidersPanel {...props} />
      )),
      standardSection<ModelRolesPanelProps>('models', 'Models', modelRoles === true ? { api: modelRolesApi(), providersApi: providersApi() } : modelRoles, (props) => (
        <ModelRolesPanel {...props} />
      )),
      standardSection<AgentsPanelProps>('agents', 'Agents', agents === true ? {} : agents, (props) => (
        <AgentsPanel {...props} />
      )),
    );
  }

  sections.push(
    standardSection<McpServersPanelProps>('mcp-servers', 'MCP servers', mcpServers === true ? { api: mcpServersApi(), isAdmin } : mcpServers, (props) => (
      <McpServersPanel {...props} />
    )),
  );

  if (isAdmin) {
    sections.push(
      standardSection<InfrastructurePanelProps>('infrastructure', 'Infrastructure', infrastructure === true ? {} : infrastructure, (props) => (
        <InfrastructurePanel {...props} />
      )),
    );
  }

  sections.push(...own);

  if (isAdmin) {
    sections.push(
      standardSection<AuditPanelProps<AuditListItem>>('audit', 'Audit log', audit, (props) => (
        <AuditPanel {...props} />
      )),
    );
  }

  return sections.filter((section): section is SettingsSection => section !== null);
}

export interface SettingsPageProps {
  sections: readonly SettingsSection[];
  title?: ReactNode;
  description?: ReactNode;
  /** A warning shown above the sections, for example local state in production. */
  warning?: ReactNode;
  queryParam?: string;
  emptyTitle?: ReactNode;
  emptyDescription?: ReactNode;
  className?: string;
}

function readSectionIdFromLocation(sections: readonly SettingsSection[], queryParam: string): string {
  const fallback = sections[0]?.id ?? '';
  if (typeof window === 'undefined') return fallback;
  const requested = new URLSearchParams(window.location.search).get(queryParam);
  if (!requested) return fallback;
  return sections.some((section) => section.id === requested) ? requested : fallback;
}

/**
 * Unified `/settings` page with query-driven section routing (`?section=id`),
 * responsive top-to-side navigation, and read-only enforcement for locked sections.
 */
export function SettingsPage({
  sections,
  title = 'Settings',
  description,
  warning,
  queryParam = 'section',
  emptyTitle = 'No settings available',
  emptyDescription,
  className,
}: SettingsPageProps): ReactNode {
  const [activeId, setActiveId] = useState<string>(() => sections[0]?.id ?? '');

  useEffect(() => {
    if (typeof window === 'undefined') return;
    setActiveId(readSectionIdFromLocation(sections, queryParam));
    const handlePopState = (): void => {
      setActiveId(readSectionIdFromLocation(sections, queryParam));
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [sections, queryParam]);

  const activeSection = sections.find((section) => section.id === activeId) ?? sections[0];

  const selectSection = (id: string): void => {
    setActiveId(id);
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    url.searchParams.set(queryParam, id);
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    window.history.pushState({ [queryParam]: id }, '', nextUrl);
  };

  return (
    <PageLayout className={className}>
      <div data-component="settings-page" className="space-y-6">
        <PageHeader title={title} description={description} />

        {warning ? (
          <p data-component="settings-warning" role="alert" className="rounded-af bg-af-status-warning/15 px-3 py-2 text-sm text-af-status-warning">
            {warning}
          </p>
        ) : null}

        {!activeSection ? (
          <EmptyState title={emptyTitle} description={emptyDescription} />
        ) : (
          <div data-layout="settings-layout" className="flex flex-col gap-6 md:flex-row md:items-start">
            <nav
              aria-label="Settings sections"
              className="flex w-full shrink-0 flex-row flex-wrap gap-1 border-b border-af-light-200 pb-3 dark:border-af-dark-200 md:w-56 md:flex-col md:border-b-0 md:border-r md:pb-0 md:pr-4"
            >
              {sections.map((section) => {
                const isActive = section.id === activeSection.id;
                const isLocked = section.canEdit === false;
                return (
                  <button
                    key={section.id}
                    type="button"
                    onClick={() => selectSection(section.id)}
                    aria-current={isActive ? 'page' : undefined}
                    className={cx(
                      'flex items-center justify-between gap-2 rounded-af px-3 py-2 text-left text-sm transition-colors',
                      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent-500',
                      isActive
                        ? 'bg-af-accent-500/15 font-medium text-af-accent-600 dark:text-af-accent-500'
                        : 'text-af-dark-300 hover:bg-af-light-200 hover:text-af-dark-primary dark:text-af-light-300 dark:hover:bg-af-dark-200 dark:hover:text-af-light-primary',
                    )}
                  >
                    <span className="truncate">{section.title}</span>
                    {isLocked ? (
                      <span
                        aria-label="Read-only"
                        className="shrink-0 text-xs text-af-dark-300 dark:text-af-light-300"
                      >
                        Locked
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </nav>

            <div data-section-panel="true" className="min-w-0 flex-1">
              <Card title={activeSection.title}>
                {activeSection.canEdit === false ? (
                  <div
                    role="status"
                    data-locked="true"
                    className="mb-4 rounded-af border border-af-light-300 bg-af-light-primary px-3 py-2 text-sm text-af-dark-300 dark:border-af-dark-300 dark:bg-af-dark-primary dark:text-af-light-300"
                  >
                    {activeSection.lockedReason ?? 'This section is read-only.'}
                  </div>
                ) : null}
                <fieldset disabled={activeSection.canEdit === false} className="m-0 w-full min-w-0 border-0 p-0">
                  {activeSection.render({
                    canEdit: activeSection.canEdit ?? true,
                    lockedReason: activeSection.lockedReason,
                  })}
                </fieldset>
              </Card>
            </div>
          </div>
        )}
      </div>
    </PageLayout>
  );
}
