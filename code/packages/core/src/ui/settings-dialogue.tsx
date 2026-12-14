/**
 * Settings dialog for `@agent-fabric/core/ui` (docs/ARCHITECTURE.md §2.8).
 *
 * A tabbed modal. Built-in tabs are `appearance`, `apiKeys`, `auditLog`,
 * `models`, and `configAssistant`; services supply their own content and may
 * append pluggable service tabs. The `configAssistant` tab is expected to host
 * the `@agent-fabric/core/agent` + `ConfigManager` natural-language flow (diff preview +
 * `ConfirmDialog`), which the service wires up.
 */

'use client';

import { useState } from 'react';
import type { ReactNode } from 'react';
import { ConfigAssistantPanel, type ConfigAssistantConfig } from './config-assistant-panel.js';
import { cx } from './cx.js';
import { ThemeToggleButton } from './theme-toggle.js';

export interface SettingsTab {
  id: string;
  label: string;
  content: ReactNode;
}

/** Built-in tab ids, in display order. */
export const BUILT_IN_SETTINGS_TAB_IDS = ['appearance', 'apiKeys', 'auditLog', 'models', 'configAssistant'] as const;

/** In-memory config used by the default (unwired) Config Assistant tab. */
function defaultAssistantConfig(): ConfigAssistantConfig {
  return {
    toPublicEntries: () => [],
    set: () => undefined,
    delete: () => undefined,
  };
}

/** Default (placeholder) built-in tabs; services should override content. */
export function defaultSettingsTabs(): SettingsTab[] {
  return [
    {
      id: 'appearance',
      label: 'Appearance',
      content: (
        <div className="flex items-center gap-3">
          <span className="text-sm">Theme</span>
          <ThemeToggleButton />
        </div>
      ),
    },
    {
      id: 'apiKeys',
      label: 'API Keys',
      content: <p className="text-sm text-af-dark-300 dark:text-af-light-300">Manage service API keys.</p>,
    },
    {
      id: 'auditLog',
      label: 'Audit Log',
      content: <p className="text-sm text-af-dark-300 dark:text-af-light-300">Recent audit events.</p>,
    },
    {
      id: 'models',
      label: 'Models & Providers',
      content: <p className="text-sm text-af-dark-300 dark:text-af-light-300">Role-scoped model configuration.</p>,
    },
    {
      id: 'configAssistant',
      label: 'Config Assistant',
      content: <ConfigAssistantPanel config={defaultAssistantConfig()} />,
    },
  ];
}

export interface SettingsDialogueProps {
  open: boolean;
  onClose(): void;
  /** Full tab set. Defaults to {@link defaultSettingsTabs}. */
  tabs?: readonly SettingsTab[];
  /** Initially selected tab id. Defaults to the first tab. */
  defaultTabId?: string;
  title?: string;
  className?: string;
  /**
   * Content for the built-in `configAssistant` tab. Services pass a
   * {@link ConfigAssistantPanel} wired to their `ConfigManager` + agent runner.
   */
  configAssistant?: ReactNode;
  /**
   * Optional content for the `localUsers` tab (e.g. `<LocalUsersPanel />`).
   * Omit or pass `undefined`/`null`/`false` in OIDC-only deployments.
   */
  localUsers?: ReactNode;
}

export function SettingsDialogue({
  open,
  onClose,
  tabs,
  defaultTabId,
  title = 'Settings',
  className,
  configAssistant,
  localUsers,
}: SettingsDialogueProps): ReactNode {
  const baseTabs = tabs ?? defaultSettingsTabs();
  const withAssistant =
    configAssistant === undefined
      ? baseTabs
      : baseTabs.map((tab) => (tab.id === 'configAssistant' ? { ...tab, content: configAssistant } : tab));
  const hasLocalUsers = localUsers !== undefined && localUsers !== null && localUsers !== false;
  const allTabs = !hasLocalUsers
    ? withAssistant
    : withAssistant.some((tab) => tab.id === 'localUsers')
      ? withAssistant.map((tab) => (tab.id === 'localUsers' ? { ...tab, content: localUsers } : tab))
      : [...withAssistant, { id: 'localUsers', label: 'Local Users', content: localUsers }];
  const [activeId, setActiveId] = useState<string>(defaultTabId ?? allTabs[0]?.id ?? '');
  const active = allTabs.find((tab) => tab.id === activeId) ?? allTabs[0];

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cx(
          'flex h-[80vh] w-full max-w-3xl overflow-hidden rounded-af border border-af-light-200 bg-af-light-primary text-af-dark-primary shadow-xl',
          'dark:border-af-dark-200 dark:bg-af-dark-secondary dark:text-af-light-primary',
          className,
        )}
        onClick={(event) => event.stopPropagation()}
      >
        <nav className="w-48 shrink-0 space-y-1 overflow-y-auto border-r border-af-light-200 p-2 dark:border-af-dark-200">
          {allTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveId(tab.id)}
              aria-current={tab.id === active?.id ? 'page' : undefined}
              className={cx(
                'w-full rounded-af px-3 py-2 text-left text-sm',
                tab.id === active?.id
                  ? 'bg-af-accent-500/15 text-af-accent-600 dark:text-af-accent-500'
                  : 'text-af-dark-300 hover:bg-af-light-200 dark:text-af-light-300 dark:hover:bg-af-dark-200',
              )}
            >
              {tab.label}
            </button>
          ))}
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-af-light-200 px-4 py-3 dark:border-af-dark-200">
            <h2 className="text-sm font-semibold text-af-dark-primary dark:text-af-light-primary">{title}</h2>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close settings"
              className="rounded-af px-2 py-1 text-af-dark-300 hover:bg-af-light-200 dark:text-af-light-300 dark:hover:bg-af-dark-200"
            >
              ✕
            </button>
          </div>
          <div className="flex-1 overflow-y-auto p-4">{active?.content}</div>
        </div>
      </div>
    </div>
  );
}