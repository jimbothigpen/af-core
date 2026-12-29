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
import { userLabel, type UserLabelInput } from './user-label.js';

export interface SuiteServiceMeta {
  /** Service slug used to resolve the canonical suite icon. */
  slug: string;
  /** Display name shown in the brand block. */
  name: string;
  /** Semantic version shown next to the service name (`v{version}`). */
  version?: string;
  /** Optional build identifier shown next to the version. */
  build?: string;
  /** Optional custom glyph overriding the canonical SVG badge. */
  icon?: string;
}

export interface SuiteHealthData {
  version?: string;
  build?: string;
}

export interface SuiteUser {
  label: string;
  role?: string;
}

export interface SuiteShellProps {
  service: SuiteServiceMeta;
  nav: readonly NavItem[];
  activeId?: string;
  /** Current path used for longest-prefix matching when `activeId` is omitted. */
  currentPath?: string;
  user: SuiteUser | null;
  /** Logout endpoint used by the default POST handler. Defaults to `/api/auth/logout`. */
  logoutUrl?: string;
  onLogout?(): void | Promise<void>;
  /** Called after the default `logoutUrl` POST succeeds (`res.ok`). Defaults to reloading the page. */
  onLogoutComplete?(): void | Promise<void>;
  onOpenSettings?(): void;
  /** Settings route owned by SuiteShell. Defaults to `/settings`; pass `null` to omit. */
  settingsHref?: string | null;
  /** Health endpoint polled for `version` and `build`. Defaults to `/api/health`; pass `null` to disable. */
  healthUrl?: string | null;
  /** Pre-loaded health data; skips fetching `healthUrl` when provided. */
  health?: SuiteHealthData | null;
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

/** The provider sign-out address in a `200 { redirectTo }` logout answer. */
async function readRedirectTo(res: Response): Promise<string | undefined> {
  if (res.status !== 200) return undefined;
  const body = (await res.json().catch(() => null)) as { redirectTo?: unknown } | null;
  const url = body?.redirectTo;
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/** Normalizes common `/api/auth/session` response shapes into a {@link SuiteUser}. */
function parseSuiteUser(payload: unknown): SuiteUser | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (record.authenticated === false) return null;

  const label = userLabel(record as UserLabelInput);
  if (!label) return null;

  const candidate = 'user' in record ? record.user : record;
  const userObj = candidate && typeof candidate === 'object' ? (candidate as Record<string, unknown>) : {};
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

function userInitial(label: string): string {
  return label.trim().charAt(0).toUpperCase() || '?';
}

function formatVersion(version: string): string {
  const trimmed = version.trim();
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
}

function normalizePath(path: string): string {
  const withoutQuery = path.split(/[?#]/, 1)[0] ?? path;
  if (withoutQuery.length > 1 && withoutQuery.endsWith('/')) {
    return withoutQuery.slice(0, -1);
  }
  return withoutQuery || '/';
}

function isSettingsNavItem(item: NavItem, settingsHref: string | null): boolean {
  if (item.id.toLowerCase() === 'settings') return true;
  if (!item.href) return false;
  const normalized = normalizePath(item.href);
  if (normalized === '/settings') return true;
  return settingsHref !== null && normalized === normalizePath(settingsHref);
}

function resolveActiveNavId(
  nav: readonly NavItem[],
  activeId: string | undefined,
  currentPath: string | undefined,
): string | undefined {
  if (activeId !== undefined) return activeId;
  if (!currentPath) return undefined;

  const target = normalizePath(currentPath);
  let bestId: string | undefined;
  let bestLength = -1;

  for (const item of nav) {
    if (!item.href) continue;
    const candidate = normalizePath(item.href);
    const matches =
      candidate === '/'
        ? target === '/'
        : target === candidate || target.startsWith(`${candidate}/`);
    if (matches && candidate.length > bestLength) {
      bestLength = candidate.length;
      bestId = item.id;
    }
  }
  return bestId;
}

function parseHealthData(payload: unknown): SuiteHealthData | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  const version = asNonEmptyString(record.version);
  const build = asNonEmptyString(record.build);
  if (!version && !build) return null;
  return { version, build };
}

function BrandBadge({
  service,
  health,
  showText,
}: {
  service: SuiteServiceMeta;
  health: SuiteHealthData | null;
  showText: boolean;
}): ReactNode {
  const rawVersion = health?.version ?? asNonEmptyString(service.version);
  const versionLabel = rawVersion ? formatVersion(rawVersion) : undefined;
  const buildLabel = health?.build ?? asNonEmptyString(service.build);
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
          {versionLabel ? (
            <span className="shrink-0 text-xs text-af-dark-300 dark:text-af-light-300">{versionLabel}</span>
          ) : null}
          {buildLabel ? (
            <span className="shrink-0 text-xs text-af-dark-300 dark:text-af-light-300">{buildLabel}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function UserBadge({ user, collapsed }: { user: SuiteUser; collapsed: boolean }): ReactNode {
  return (
    <div
      data-suite-user="true"
      className={cx(
        'flex items-center gap-2 rounded-af px-2 py-1.5 text-sm text-af-dark-primary dark:text-af-light-primary',
        collapsed ? 'justify-center' : '',
      )}
      title={collapsed ? (user.role ? `${user.label} (${user.role})` : user.label) : undefined}
    >
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-af-accent-500/15 text-xs font-medium text-af-accent-600 dark:text-af-accent-500">
        {userInitial(user.label)}
      </span>
      {!collapsed ? (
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
  );
}

function SettingsControl({
  onOpenSettings,
  settingsHref,
  collapsed,
  active,
  className,
  onNavigate,
}: {
  onOpenSettings?(): void;
  settingsHref: string | null;
  collapsed: boolean;
  active?: boolean;
  className: string;
  onNavigate?(): void;
}): ReactNode {
  if (onOpenSettings) {
    return (
      <button
        type="button"
        onClick={() => {
          onNavigate?.();
          onOpenSettings();
        }}
        aria-label="Settings"
        title={collapsed ? 'Settings' : undefined}
        className={className}
      >
        <span aria-hidden="true" className="w-5 shrink-0 text-center">
          ⚙
        </span>
        {!collapsed ? <span className="truncate">Settings</span> : null}
      </button>
    );
  }
  if (settingsHref) {
    return (
      <a
        href={settingsHref}
        onClick={onNavigate}
        aria-label="Settings"
        aria-current={active ? 'page' : undefined}
        title={collapsed ? 'Settings' : undefined}
        className={className}
      >
        <span aria-hidden="true" className="w-5 shrink-0 text-center">
          ⚙
        </span>
        {!collapsed ? <span className="truncate">Settings</span> : null}
      </a>
    );
  }
  return null;
}

const SIDEBAR_EXPANDED = 'w-[240px]';
const SIDEBAR_COLLAPSED = 'w-[72px]';
const LOGOUT_REVOCATION_FAILED_MESSAGE =
  'Signed out in this browser. The server could not end the session; it stays valid until it expires.';
const LOGOUT_FAILED_MESSAGE = 'Sign-out failed, still signed in, try again.';

async function resolveLogoutErrorMessage(res: Response): Promise<string> {
  if (res.status === 503) {
    try {
      const body: unknown = await res.json();
      if (
        body &&
        typeof body === 'object' &&
        (body as Record<string, unknown>).error === 'session_revocation_failed'
      ) {
        return LOGOUT_REVOCATION_FAILED_MESSAGE;
      }
    } catch {
      /* non-JSON or unreadable error body falls back to generic message */
    }
  }
  return LOGOUT_FAILED_MESSAGE;
}

/** Locked application chrome shared across every Agent Fabric service. */
export function SuiteShell({
  service,
  nav,
  activeId,
  currentPath,
  user,
  logoutUrl = '/api/auth/logout',
  onLogout,
  onLogoutComplete,
  onOpenSettings,
  settingsHref = '/settings',
  healthUrl = '/api/health',
  health,
  collapsed,
  defaultCollapsed = false,
  onToggleSidebar,
  children,
  className,
}: SuiteShellProps): ReactNode {
  const [internalCollapsed, setInternalCollapsed] = useState<boolean>(defaultCollapsed);
  const [loggingOut, setLoggingOut] = useState<boolean>(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState<boolean>(false);
  const [fetchedHealth, setFetchedHealth] = useState<SuiteHealthData | null>(null);
  const [clientPath, setClientPath] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (currentPath !== undefined || activeId !== undefined || typeof window === 'undefined') {
      return;
    }
    setClientPath(window.location.pathname);
  }, [currentPath, activeId]);

  const effectivePath = currentPath ?? clientPath;
  const isCollapsed = collapsed ?? internalCollapsed;
  const resolvedSettingsHref = settingsHref ?? null;
  const filteredNav = nav.filter((item) => !isSettingsNavItem(item, resolvedSettingsHref));
  const resolvedActiveId = resolveActiveNavId(filteredNav, activeId, effectivePath);
  const normalizedEffectivePath = effectivePath ? normalizePath(effectivePath) : undefined;
  const normalizedSettingsHref = resolvedSettingsHref ? normalizePath(resolvedSettingsHref) : undefined;
  const isSettingsActive =
    activeId === 'settings' ||
    (normalizedEffectivePath !== undefined &&
      normalizedSettingsHref !== undefined &&
      (normalizedEffectivePath === normalizedSettingsHref ||
        normalizedEffectivePath.startsWith(`${normalizedSettingsHref}/`)));
  const effectiveHealth = health !== undefined ? health : fetchedHealth;

  useEffect(() => {
    if (health !== undefined || !healthUrl) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(healthUrl, {
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          signal: controller.signal,
        });
        if (controller.signal.aborted || !res.ok) return;
        const data: unknown = await res.json();
        if (controller.signal.aborted) return;
        const parsed = parseHealthData(data);
        if (parsed) setFetchedHealth(parsed);
      } catch {
        /* ignore health fetch errors; fall back to service metadata */
      }
    })();
    return () => controller.abort();
  }, [health, healthUrl]);

  const handleToggle = (): void => {
    onToggleSidebar?.();
    if (collapsed === undefined) {
      setInternalCollapsed((prev) => !prev);
    }
  };

  const handleLogout = async (): Promise<void> => {
    if (loggingOut) return;
    setLoggingOut(true);
    setLogoutError(null);
    let signedOut = false;
    try {
      if (onLogout) {
        await onLogout();
        setMobileMenuOpen(false);
      } else {
        const res = await fetch(logoutUrl, {
          method: 'POST',
          credentials: 'same-origin',
        });
        if (res.ok) {
          signedOut = true;
          setMobileMenuOpen(false);
          const providerUrl = await readRedirectTo(res);
          if (onLogoutComplete) {
            await onLogoutComplete();
          }
          if (providerUrl) {
            window.location.assign(providerUrl);
          } else if (onLogoutComplete) {
            return;
          } else if (typeof window !== 'undefined') {
            try {
              window.location.reload();
            } catch {
              /* JSDOM navigation methods may be unimplemented */
            }
          }
        } else {
          setLogoutError(await resolveLogoutErrorMessage(res));
        }
      }
    } catch (error) {
      if (signedOut) throw error; // a fault of onLogoutComplete, not of the sign-out
      setLogoutError(LOGOUT_FAILED_MESSAGE);
    } finally {
      setLoggingOut(false);
    }
  };

  const footerControlClass = cx(
    'flex w-full items-center gap-2.5 rounded-af px-2.5 py-2 text-sm text-af-dark-300 transition-colors',
    'hover:bg-af-light-200 dark:text-af-light-300 dark:hover:bg-af-dark-200',
    isCollapsed ? 'justify-center' : '',
  );
  const settingsActiveClass = 'bg-af-accent-500/15 text-af-accent-600 dark:text-af-accent-500';
  const settingsInactiveClass =
    'text-af-dark-300 hover:bg-af-light-200 dark:text-af-light-300 dark:hover:bg-af-dark-200';
  const settingsControlClass = cx(
    'flex w-full items-center gap-2.5 rounded-af px-2.5 py-2 text-sm transition-colors',
    isSettingsActive ? settingsActiveClass : settingsInactiveClass,
    isCollapsed ? 'justify-center' : '',
  );
  const mobileControlClass =
    'flex w-full items-center gap-2.5 rounded-af px-2.5 py-2 text-sm text-af-dark-300 transition-colors hover:bg-af-light-200 dark:text-af-light-300 dark:hover:bg-af-dark-200';
  const mobileSettingsControlClass = cx(
    'flex w-full items-center gap-2.5 rounded-af px-2.5 py-2 text-sm transition-colors',
    isSettingsActive ? settingsActiveClass : settingsInactiveClass,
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
          <BrandBadge service={service} health={effectiveHealth} showText={!isCollapsed} />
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
          {filteredNav.map((item) => {
            const active = item.id === resolvedActiveId;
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
          {user !== null ? <UserBadge user={user} collapsed={isCollapsed} /> : null}

          <SettingsControl
            onOpenSettings={onOpenSettings}
            settingsHref={resolvedSettingsHref}
            collapsed={isCollapsed}
            active={isSettingsActive}
            className={settingsControlClass}
          />

          <div className={cx('flex items-center px-1', isCollapsed ? 'justify-center' : 'justify-between')}>
            {!isCollapsed ? (
              <span className="text-xs text-af-dark-300 dark:text-af-light-300">Theme</span>
            ) : null}
            <ThemeToggleButton />
          </div>

          {user !== null ? (
            <div>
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
              {logoutError ? (
                <p
                  role="alert"
                  className="mt-1 rounded-af bg-af-status-error/15 px-2.5 py-1.5 text-xs text-af-status-error"
                >
                  {logoutError}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 items-center justify-between border-b border-af-light-200 bg-af-light-secondary px-4 text-af-dark-primary dark:border-af-dark-200 dark:bg-af-dark-secondary dark:text-af-light-primary md:hidden">
          <BrandBadge service={service} health={effectiveHealth} showText />
          <button
            type="button"
            onClick={() => setMobileMenuOpen((prev) => !prev)}
            aria-label="Account menu"
            aria-expanded={mobileMenuOpen}
            className="rounded-af p-1.5 text-af-dark-300 hover:bg-af-light-200 dark:text-af-light-300 dark:hover:bg-af-dark-200"
          >
            ☰
          </button>
        </header>
        {mobileMenuOpen ? (
          <div
            data-suite-mobile-menu="true"
            className="space-y-1.5 border-b border-af-light-200 bg-af-light-secondary px-4 py-3 dark:border-af-dark-200 dark:bg-af-dark-secondary md:hidden"
          >
            {user !== null ? <UserBadge user={user} collapsed={false} /> : null}
            <SettingsControl
              onOpenSettings={onOpenSettings}
              settingsHref={resolvedSettingsHref}
              collapsed={false}
              active={isSettingsActive}
              className={mobileSettingsControlClass}
              onNavigate={() => setMobileMenuOpen(false)}
            />
            <div className="flex items-center justify-between px-2.5 py-1">
              <span className="text-sm text-af-dark-300 dark:text-af-light-300">Theme</span>
              <ThemeToggleButton />
            </div>
            {user !== null ? (
              <div>
                <button
                  type="button"
                  onClick={() => {
                    void handleLogout();
                  }}
                  disabled={loggingOut}
                  aria-label="Sign out"
                  className={cx(mobileControlClass, 'disabled:opacity-60')}
                >
                  <span aria-hidden="true" className="w-5 shrink-0 text-center">
                    ⎋
                  </span>
                  <span className="truncate">Sign out</span>
                </button>
                {logoutError ? (
                  <p
                    role="alert"
                    className="mt-1 rounded-af bg-af-status-error/15 px-2.5 py-1.5 text-xs text-af-status-error"
                  >
                    {logoutError}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
        <main className="flex-1 overflow-y-auto p-4 pb-20 md:p-6 md:pb-6">{children}</main>
      </div>

      <MobileNav items={filteredNav} activeId={resolvedActiveId} />
    </div>
  );
}
