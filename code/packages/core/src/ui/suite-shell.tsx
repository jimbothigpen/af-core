/**
 * Locked data-only suite chrome for `@agent-fabric/core/ui`.
 *
 * Replaces `AppShell` free layout slots with a uniform brand block,
 * navigation rail, and fixed footer (user pill + role, settings trigger,
 * `ThemeToggleButton`, and sign-out action).
 */

'use client';

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { createIconSvg } from '../icons/icons.js';
import { MobileNav, type NavItem } from './app-shell.js';
import { cx } from './cx.js';
import { ThemeToggleButton } from './theme-toggle.js';

export interface SuiteServiceMeta {
  /** Service slug used to resolve the canonical suite icon. */
  slug: string;
  /** Display name shown in the brand block. */
  name: string;
  /** Semantic version shown next to the service name (`v{version}`). */
  version: string;
  /** Optional custom glyph overriding the canonical SVG badge. */
  icon?: string;
}

export interface SuiteUser {
  label: string;
  role?: string;
}

export interface SuiteShellProps {
  service: SuiteServiceMeta;
  nav: readonly NavItem[];
  activeId?: string;
  user: SuiteUser | null;
  /** Logout endpoint used by the default POST handler. Defaults to `/api/auth/logout`. */
  logoutUrl?: string;
  onLogout?(): void | Promise<void>;
  /** Called after the default `logoutUrl` POST succeeds (`res.ok`). Defaults to reloading the page. */
  onLogoutComplete?(): void | Promise<void>;
  onOpenSettings?(): void;
  settingsHref?: string;
  collapsed?: boolean;
  defaultCollapsed?: boolean;
  onToggleSidebar?(): void;
  children: ReactNode;
  className?: string;
}

export interface SuiteSessionState {
  user: SuiteUser | null;
  loading: boolean;
  error: string | null;
  refresh(): Promise<void>;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/** Normalizes common `/api/auth/session` response shapes into a {@link SuiteUser}. */
function parseSuiteUser(payload: unknown): SuiteUser | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (record.authenticated === false) return null;

  const candidate =
    'user' in record ? record.user : record;
  if (!candidate || typeof candidate !== 'object') return null;
  const userObj = candidate as Record<string, unknown>;

  const label =
    asNonEmptyString(userObj.label) ??
    asNonEmptyString(userObj.displayName) ??
    asNonEmptyString(userObj.name) ??
    asNonEmptyString(userObj.email) ??
    asNonEmptyString(userObj.username) ??
    asNonEmptyString(userObj.sub);
  if (!label) return null;

  const role =
    asNonEmptyString(userObj.role) ??
    (Array.isArray(userObj.roles) ? asNonEmptyString(userObj.roles[0]) : undefined);

  return role ? { label, role } : { label };
}

/**
 * Client-side session hydration hook for `@agent-fabric/core/ui`.
 *
 * Fetches the current user from `endpoint` (default `/api/auth/session`) with
 * `credentials: 'same-origin'` and returns `{ user, loading, error, refresh }`.
 */
export function useSuiteSession(endpoint = '/api/auth/session'): SuiteSessionState {
  const [user, setUser] = useState<SuiteUser | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(endpoint, {
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          signal,
        });
        if (signal?.aborted) return;
        if (res.status === 401 || res.status === 403) {
          setUser(null);
          setLoading(false);
          return;
        }
        if (!res.ok) {
          setUser(null);
          setError(`Session request failed (${res.status})`);
          setLoading(false);
          return;
        }
        const data: unknown = await res.json();
        if (signal?.aborted) return;
        setUser(parseSuiteUser(data));
        setLoading(false);
      } catch (err) {
        if (signal?.aborted) return;
        setUser(null);
        setError(err instanceof Error ? err.message : 'Session request failed');
        setLoading(false);
      }
    },
    [endpoint],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const refresh = useCallback(async (): Promise<void> => {
    await load();
  }, [load]);

  return { user, loading, error, refresh };
}

function userInitial(userLabel: string): string {
  return userLabel.trim().charAt(0).toUpperCase() || '?';
}

function formatVersion(version: string): string {
  const trimmed = version.trim();
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
}

function BrandBadge({ service, showText }: { service: SuiteServiceMeta; showText: boolean }): ReactNode {
  const versionLabel = formatVersion(service.version);
  const iconDataUri = `data:image/svg+xml;utf8,${encodeURIComponent(createIconSvg(service.slug, { size: 28 }))}`;

  return (
    <div className="flex min-w-0 items-center gap-2.5" data-suite-brand={service.slug}>
      {service.icon ? (
        <span
          aria-hidden="true"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-af border border-af-light-200 bg-af-light-primary text-sm text-af-dark-primary dark:border-af-dark-200 dark:bg-af-dark-primary dark:text-af-light-primary"
        >
          {service.icon}
        </span>
      ) : (
        <img
          src={iconDataUri}
          alt=""
          aria-hidden="true"
          width={28}
          height={28}
          className="h-7 w-7 shrink-0 rounded-af"
        />
      )}
      {showText ? (
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="truncate text-sm font-semibold text-af-dark-primary dark:text-af-light-primary">
            {service.name}
          </span>
          <span className="shrink-0 text-xs text-af-dark-300 dark:text-af-light-300">{versionLabel}</span>
        </div>
      ) : null}
    </div>
  );
}

const SIDEBAR_EXPANDED = 'w-[240px]';
const SIDEBAR_COLLAPSED = 'w-[72px]';

/** Locked application chrome shared across every Agent Fabric service. */
export function SuiteShell({
  service,
  nav,
  activeId,
  user,
  logoutUrl = '/api/auth/logout',
  onLogout,
  onLogoutComplete,
  onOpenSettings,
  settingsHref,
  collapsed,
  defaultCollapsed = false,
  onToggleSidebar,
  children,
  className,
}: SuiteShellProps): ReactNode {
  const [internalCollapsed, setInternalCollapsed] = useState<boolean>(defaultCollapsed);
  const [loggingOut, setLoggingOut] = useState<boolean>(false);

  const isCollapsed = collapsed ?? internalCollapsed;

  const handleToggle = (): void => {
    onToggleSidebar?.();
    if (collapsed === undefined) {
      setInternalCollapsed((prev) => !prev);
    }
  };

  const handleLogout = async (): Promise<void> => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      if (onLogout) {
        await onLogout();
      } else {
        const res = await fetch(logoutUrl, {
          method: 'POST',
          credentials: 'same-origin',
        });
        if (res.ok) {
          if (onLogoutComplete) {
            await onLogoutComplete();
          } else if (typeof window !== 'undefined') {
            try {
              window.location.reload();
            } catch {
              /* JSDOM navigation methods may be unimplemented */
            }
          }
        }
      }
    } finally {
      setLoggingOut(false);
    }
  };

  const footerControlClass = cx(
    'flex w-full items-center gap-2.5 rounded-af px-2.5 py-2 text-sm text-af-dark-300 transition-colors',
    'hover:bg-af-light-200 dark:text-af-light-300 dark:hover:bg-af-dark-200',
    isCollapsed ? 'justify-center' : '',
  );

  return (
    <div
      data-component="suite-shell"
      className={cx(
        'flex h-screen w-full bg-af-light-primary text-af-dark-primary dark:bg-af-dark-primary dark:text-af-light-primary',
        className,
      )}
    >
      <aside
        data-collapsed={isCollapsed}
        className={cx(
          'hidden h-full shrink-0 flex-col border-r border-af-light-200 bg-af-light-secondary text-af-dark-primary transition-[width] duration-200 md:flex',
          'dark:border-af-dark-200 dark:bg-af-dark-secondary dark:text-af-light-primary',
          isCollapsed ? SIDEBAR_COLLAPSED : SIDEBAR_EXPANDED,
        )}
      >
        {/* 1. Brand block + collapse toggle */}
        <div
          className={cx(
            'flex h-14 items-center border-b border-af-light-200 px-3 dark:border-af-dark-200',
            isCollapsed ? 'justify-center gap-1' : 'justify-between gap-2',
          )}
        >
          <BrandBadge service={service} showText={!isCollapsed} />
          <button
            type="button"
            onClick={handleToggle}
            aria-label={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="shrink-0 rounded-af p-1.5 text-af-dark-300 hover:bg-af-light-200 dark:text-af-light-300 dark:hover:bg-af-dark-200"
          >
            {isCollapsed ? '»' : '«'}
          </button>
        </div>

        {/* 2. Nav items */}
        <nav aria-label="Primary navigation" className="flex-1 space-y-1 overflow-y-auto px-2 py-2">
          {nav.map((item) => {
            const active = item.id === activeId;
            const content = (
              <>
                {item.icon ? <span className="w-5 shrink-0 text-center">{item.icon}</span> : null}
                {!isCollapsed ? <span className="truncate">{item.label}</span> : null}
              </>
            );
            const classes = cx(
              'flex items-center gap-2.5 rounded-af px-2.5 py-2 text-sm transition-colors',
              active
                ? 'bg-af-accent-500/15 text-af-accent-600 dark:text-af-accent-500'
                : 'text-af-dark-300 hover:bg-af-light-200 dark:text-af-light-300 dark:hover:bg-af-dark-200',
              isCollapsed ? 'justify-center' : '',
            );
            return item.href ? (
              <a
                key={item.id}
                href={item.href}
                aria-current={active ? 'page' : undefined}
                className={classes}
                title={isCollapsed ? item.label : undefined}
              >
                {content}
              </a>
            ) : (
              <button
                key={item.id}
                type="button"
                onClick={item.onSelect}
                aria-current={active ? 'page' : undefined}
                className={cx(classes, 'w-full text-left')}
                title={isCollapsed ? item.label : undefined}
              >
                {content}
              </button>
            );
          })}
        </nav>

        {/* 3. Fixed footer: user pill + role, Settings, ThemeToggleButton, Sign out */}
        <div
          data-suite-footer="true"
          className="space-y-1.5 border-t border-af-light-200 p-2 dark:border-af-dark-200"
        >
          {user !== null ? (
            <div
              data-suite-user="true"
              className={cx(
                'flex items-center gap-2 rounded-af px-2 py-1.5 text-sm text-af-dark-primary dark:text-af-light-primary',
                isCollapsed ? 'justify-center' : '',
              )}
              title={isCollapsed ? (user.role ? `${user.label} (${user.role})` : user.label) : undefined}
            >
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-af-accent-500/15 text-xs font-medium text-af-accent-600 dark:text-af-accent-500">
                {userInitial(user.label)}
              </span>
              {!isCollapsed ? (
                <div className="flex min-w-0 flex-1 items-center justify-between gap-1.5">
                  <span className="truncate font-medium">{user.label}</span>
                  {user.role ? (
                    <span className="shrink-0 rounded-full border border-af-light-200 bg-af-light-primary px-2 py-0.5 text-[11px] font-medium text-af-dark-300 dark:border-af-dark-200 dark:bg-af-dark-primary dark:text-af-light-300">
                      {user.role}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {onOpenSettings ? (
            <button
              type="button"
              onClick={onOpenSettings}
              aria-label="Settings"
              title={isCollapsed ? 'Settings' : undefined}
              className={footerControlClass}
            >
              <span aria-hidden="true" className="w-5 shrink-0 text-center">
                ⚙
              </span>
              {!isCollapsed ? <span className="truncate">Settings</span> : null}
            </button>
          ) : settingsHref ? (
            <a
              href={settingsHref}
              aria-label="Settings"
              title={isCollapsed ? 'Settings' : undefined}
              className={footerControlClass}
            >
              <span aria-hidden="true" className="w-5 shrink-0 text-center">
                ⚙
              </span>
              {!isCollapsed ? <span className="truncate">Settings</span> : null}
            </a>
          ) : null}

          <div className={cx('flex items-center px-1', isCollapsed ? 'justify-center' : 'justify-between')}>
            {!isCollapsed ? (
              <span className="text-xs text-af-dark-300 dark:text-af-light-300">Theme</span>
            ) : null}
            <ThemeToggleButton />
          </div>

          {user !== null ? (
            <button
              type="button"
              onClick={() => {
                void handleLogout();
              }}
              disabled={loggingOut}
              aria-label="Sign out"
              title={isCollapsed ? 'Sign out' : undefined}
              className={cx(footerControlClass, 'disabled:opacity-60')}
            >
              <span aria-hidden="true" className="w-5 shrink-0 text-center">
                ⎋
              </span>
              {!isCollapsed ? <span className="truncate">Sign out</span> : null}
            </button>
          ) : null}
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 items-center justify-between border-b border-af-light-200 bg-af-light-secondary px-4 text-af-dark-primary dark:border-af-dark-200 dark:bg-af-dark-secondary dark:text-af-light-primary md:hidden">
          <BrandBadge service={service} showText />
        </header>
        <main className="flex-1 overflow-y-auto p-4 pb-20 md:p-6 md:pb-6">{children}</main>
      </div>

      <MobileNav items={nav} activeId={activeId} />
    </div>
  );
}
