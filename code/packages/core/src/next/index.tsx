/**
 * `@agent-fabric/core/next` — Next.js App Router adapter for `@agent-fabric/core/ui`.
 */

'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation.js';
import { createIconSvg } from '../icons/icons.js';
import { getNavIconBody, type NavIconName } from '../icons/navIcons.js';
import {
  MobileNav,
  PageHeader,
  ThemeToggleButton,
  cx,
  userLabel,
  type NavItem,
  type SuiteUser,
  type UserLabelFields,
  type UserLabelInput,
} from '../ui/index.js';

export type ServiceShellNavBadgeTone = 'neutral' | 'active' | 'success' | 'warning' | 'error';

export interface ServiceShellNavBadge {
  tone: ServiceShellNavBadgeTone;
  label: string;
  count?: number;
}

export interface ServiceShellNavItem {
  /** Stable key (also used for the active check). */
  id: string;
  label: string;
  href: string;
  /** Canonical icon name from `@agent-fabric/core/icons` `navIcons`. */
  icon: NavIconName;
  badge?: ServiceShellNavBadge;
}

export interface ServiceShellLiveNav {
  url: string;
  intervalMs?: number;
}

export interface ServiceShellService {
  /** Service slug used to resolve the canonical suite icon and fallback name. */
  slug: string;
  /** Display name shown in the brand block. Defaults to `slug`. */
  name?: string;
  /** Semantic version shown next to the service name (`v{version}`). */
  /**
   * @deprecated Leave it out. In a server component core resolves the version, as `/api/health` does,
   * and replaces this; `af-verify` fails a service that passes it.
   */
  version?: string;
  /** Optional build identifier shown in the brand tooltip (never `unknown`). */
  build?: string;
  /** Optional commit identifier shown in the brand tooltip (never `unknown`). */
  commit?: string;
  /** Optional custom glyph overriding the canonical SVG badge. */
  icon?: string;
}

export interface ServiceShellUserFields extends UserLabelFields {
  role?: unknown;
  roles?: unknown;
}

export type ServiceShellSession =
  | (ServiceShellUserFields & {
      authenticated?: unknown;
      user?: ServiceShellUserFields | null;
    })
  | null
  | undefined;

export interface ServiceShellProps {
  service: ServiceShellService;
  nav: readonly ServiceShellNavItem[];
  session: ServiceShellSession;
  /** Logout endpoint. Defaults to `/api/auth/logout`. */
  logoutUrl?: string;
  /** Use full-width content frame for tables and boards. */
  wide?: boolean;
  /** Optional page title rendered in the canonical header position. */
  title?: ReactNode;
  /** Optional page description rendered below `title`. */
  description?: ReactNode;
  /** Optional page header actions rendered opposite `title`. */
  actions?: ReactNode;
  /** Optional live-nav polling config (plain data so a server component can pass it). */
  liveNav?: ServiceShellLiveNav;
  children: ReactNode;
}

const SIDEBAR_EXPANDED = 'w-[240px]';
const SIDEBAR_COLLAPSED = 'w-[72px]';
const COLLAPSE_STORAGE_KEY = 'af-suite-sidebar-collapsed';
const LOGOUT_REVOCATION_FAILED_MESSAGE =
  'Signed out in this browser. The server could not end the session; it stays valid until it expires.';
const LOGOUT_FAILED_MESSAGE = 'Sign-out failed, still signed in, try again.';

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asKnownString(value: unknown): string | undefined {
  const str = asNonEmptyString(value);
  if (!str || str.toLowerCase() === 'unknown') return undefined;
  return str;
}

function stripSubjectIds(fields: UserLabelFields): UserLabelFields {
  const { id: _id, userId: _userId, user_id: _user_id, sub: _sub, ...rest } = fields;
  return rest;
}

function resolveServiceUser(session: ServiceShellSession): SuiteUser | null {
  if (!session || typeof session !== 'object') return null;
  if (session.authenticated === false) return null;

  const candidate = 'user' in session ? session.user : session;
  if (!candidate || typeof candidate !== 'object') return null;

  const sanitizedSession: UserLabelInput =
    'user' in session
      ? { ...session, user: stripSubjectIds(candidate) }
      : stripSubjectIds(candidate);

  const readableLabel = userLabel(sanitizedSession);
  const isAuthenticated = session.authenticated === true || userLabel(session) !== null;
  if (!readableLabel && !isAuthenticated) return null;

  const label = readableLabel ?? 'Signed in';
  const userObj = candidate as Record<string, unknown>;
  const role =
    asNonEmptyString(userObj.role) ??
    (Array.isArray(userObj.roles) ? asNonEmptyString(userObj.roles[0]) : undefined);

  return role ? { label, role } : { label };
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

function isSettingsNavItem(item: ServiceShellNavItem): boolean {
  return item.id.trim().toLowerCase() === 'settings' || normalizePath(item.href) === '/settings';
}

function isAssistantNavItem(item: ServiceShellNavItem): boolean {
  return (
    item.id.trim().toLowerCase() === 'assistant' ||
    item.label.trim().toLowerCase() === 'assistant'
  );
}

const ASSISTANT_NAV_ITEM: ServiceShellNavItem = {
  id: 'assistant',
  label: 'Assistant',
  href: '/assistant',
  icon: 'assistant',
};

/**
 * Assistant last, Settings not in the list. Every signed-in person gets the
 * Assistant entry without the service declaring it.
 */
function orderServiceNav(nav: readonly ServiceShellNavItem[], signedIn: boolean): ServiceShellNavItem[] {
  const primary: ServiceShellNavItem[] = [];
  const assistant: ServiceShellNavItem[] = [];
  for (const item of nav) {
    if (isSettingsNavItem(item)) continue;
    if (isAssistantNavItem(item)) {
      assistant.push(item);
    } else {
      primary.push(item);
    }
  }
  if (signedIn && assistant.length === 0) assistant.push(ASSISTANT_NAV_ITEM);
  return [...primary, ...assistant];
}

function resolveActiveNavId(
  nav: readonly ServiceShellNavItem[],
  currentPath: string,
): string | undefined {
  const target = normalizePath(currentPath);
  let bestId: string | undefined;
  let bestLength = -1;

  for (const item of nav) {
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

function formatBrandTooltip(build?: string, commit?: string): string | undefined {
  const parts: string[] = [];
  if (build) parts.push(`Build ${build}`);
  if (commit) parts.push(`Commit ${commit}`);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/** Holds the choice when the browser refuses storage. */
let collapsedFallback = false;
const collapsedListeners = new Set<() => void>();

function readStoredCollapsed(): boolean {
  try {
    return window.localStorage.getItem(COLLAPSE_STORAGE_KEY) === 'true';
  } catch {
    return collapsedFallback;
  }
}

function writeStoredCollapsed(collapsed: boolean): void {
  collapsedFallback = collapsed;
  try {
    window.localStorage.setItem(COLLAPSE_STORAGE_KEY, String(collapsed));
  } catch {
    /* ignore storage errors in restricted environments */
  }
  for (const notify of collapsedListeners) notify();
}

function subscribeCollapsed(notify: () => void): () => void {
  collapsedListeners.add(notify);
  window.addEventListener('storage', notify);
  return () => {
    collapsedListeners.delete(notify);
    window.removeEventListener('storage', notify);
  };
}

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

const BADGE_TONE_DOT_CLASSES: Record<ServiceShellNavBadgeTone, string> = {
  neutral: 'bg-af-dark-300 dark:bg-af-light-300',
  active: 'bg-af-accent-500',
  success: 'bg-af-status-success',
  warning: 'bg-af-status-warning',
  error: 'bg-af-status-error',
};

const VALID_BADGE_TONES = new Set<string>(['neutral', 'active', 'success', 'warning', 'error']);

function resolveSameOriginUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith('//') || typeof window === 'undefined') return null;
  try {
    const parsed = new URL(trimmed, window.location.origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin === window.location.origin ? trimmed : null;
  } catch {
    return null;
  }
}

function isAllowedLiveHref(href: unknown): href is string {
  if (typeof href !== 'string') return false;
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#')) return true;
  if (trimmed.startsWith('//')) return false;
  if (typeof window === 'undefined') return trimmed.startsWith('/');
  try {
    const parsed = new URL(trimmed, window.location.origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.origin !== window.location.origin) return false;
    return trimmed.startsWith('/') || trimmed.startsWith(window.location.origin);
  } catch {
    return false;
  }
}

function parseLiveBadge(raw: unknown): ServiceShellNavBadge | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.tone !== 'string' || !VALID_BADGE_TONES.has(candidate.tone)) {
    return undefined;
  }
  const label = asNonEmptyString(candidate.label);
  if (!label) return undefined;
  const badge: ServiceShellNavBadge = {
    tone: candidate.tone as ServiceShellNavBadgeTone,
    label,
  };
  if (typeof candidate.count === 'number' && Number.isFinite(candidate.count)) {
    badge.count = candidate.count;
  }
  return badge;
}

function parseLiveNavResponse(body: unknown): ServiceShellNavItem[] | null {
  if (!body || typeof body !== 'object') return null;
  const rawItems = (body as { items?: unknown }).items;
  if (!Array.isArray(rawItems)) return null;

  const valid: ServiceShellNavItem[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as Record<string, unknown>;
    const id = asNonEmptyString(candidate.id);
    const label = asNonEmptyString(candidate.label);
    const icon = asNonEmptyString(candidate.icon);
    if (!id || !label || !icon || !isAllowedLiveHref(candidate.href)) continue;

    const badge = parseLiveBadge(candidate.badge);
    valid.push({
      id,
      label,
      href: candidate.href.trim(),
      icon: icon as NavIconName,
      ...(badge ? { badge } : {}),
    });
  }
  return valid;
}

function mergeServiceNav(
  baseNav: readonly ServiceShellNavItem[],
  liveItems: readonly ServiceShellNavItem[] | null,
): readonly ServiceShellNavItem[] {
  if (!liveItems || liveItems.length === 0) return baseNav;
  const liveById = new Map<string, ServiceShellNavItem>();
  for (const item of liveItems) {
    liveById.set(item.id, item);
  }
  const baseIds = new Set<string>();
  const merged: ServiceShellNavItem[] = [];
  for (const item of baseNav) {
    baseIds.add(item.id);
    merged.push(liveById.get(item.id) ?? item);
  }
  const seenExtra = new Set<string>();
  for (const item of liveItems) {
    if (!baseIds.has(item.id) && !seenExtra.has(item.id)) {
      seenExtra.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

function isDocumentHidden(): boolean {
  if (typeof document === 'undefined') return false;
  return document.hidden === true || document.visibilityState === 'hidden';
}

function NavBadge({
  badge,
  compact,
}: {
  badge: ServiceShellNavBadge;
  compact: boolean;
}): ReactNode {
  const count =
    typeof badge.count === 'number' && Number.isFinite(badge.count) && badge.count > 0
      ? badge.count
      : undefined;

  return (
    <span
      aria-label={badge.label}
      data-badge-tone={badge.tone}
      className={cx(
        'inline-flex shrink-0 items-center gap-1 rounded-full',
        compact
          ? 'absolute -right-1.5 -top-1 bg-af-light-secondary px-1 py-0.5 text-[10px] font-semibold leading-none text-af-dark-primary dark:bg-af-dark-secondary dark:text-af-light-primary'
          : 'ml-auto text-xs font-medium text-af-dark-300 dark:text-af-light-300',
      )}
    >
      <span
        aria-hidden="true"
        className={cx('h-2 w-2 shrink-0 rounded-full', BADGE_TONE_DOT_CLASSES[badge.tone])}
      />
      {count !== undefined ? <span aria-hidden="true">{count}</span> : null}
    </span>
  );
}

function NavIcon({ name }: { name: string }): ReactNode {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={18}
      height={18}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
      dangerouslySetInnerHTML={{ __html: getNavIconBody(name) }}
    />
  );
}

function BrandBadge({
  service,
  showText,
}: {
  service: ServiceShellService;
  showText: boolean;
}): ReactNode {
  const displayName = asNonEmptyString(service.name) ?? service.slug;
  const knownVersion = asKnownString(service.version);
  const versionLabel = knownVersion ? formatVersion(knownVersion) : undefined;
  const tooltip = formatBrandTooltip(asKnownString(service.build), asKnownString(service.commit));
  const iconDataUri = `data:image/svg+xml;utf8,${encodeURIComponent(createIconSvg(service.slug, { size: 28 }))}`;

  return (
    <div
      className="flex min-w-0 items-center gap-2.5"
      data-suite-brand={service.slug}
      title={tooltip}
    >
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
            {displayName}
          </span>
          {versionLabel ? (
            <span className="shrink-0 text-xs text-af-dark-300 dark:text-af-light-300">
              {versionLabel}
            </span>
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

/**
 * Locked Next.js App Router shell for every Agent Fabric service.
 *
 * Enforces canonical 18px `navIcons`, Assistant-last ordering (excluding Settings),
 * browser-persisted sidebar collapse, tooltip-only build/commit metadata, and a
 * uniform content frame (`wide: true` for tables/boards).
 */
export function ServiceShell({
  service,
  nav,
  session,
  logoutUrl = '/api/auth/logout',
  wide = false,
  title,
  description,
  actions,
  liveNav,
  children,
}: ServiceShellProps): ReactNode {
  const pathname = usePathname() ?? '/';
  const user = resolveServiceUser(session);
  // The server cannot know the stored choice: it renders open, and the first client render must equal it.
  const isCollapsed = useSyncExternalStore(subscribeCollapsed, readStoredCollapsed, () => false);
  // Slide only after a click: a stored choice must not slide in on every page load.
  const [slides, setSlides] = useState<boolean>(false);
  const [loggingOut, setLoggingOut] = useState<boolean>(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState<boolean>(false);
  const [liveItems, setLiveItems] = useState<ServiceShellNavItem[] | null>(null);

  const signedIn = user !== null;
  const liveUrl = liveNav?.url;
  const liveIntervalMs = liveNav?.intervalMs;

  useEffect(() => {
    if (!signedIn || !liveUrl) {
      setLiveItems(null);
      return;
    }
    const requestUrl = resolveSameOriginUrl(liveUrl);
    if (!requestUrl) {
      setLiveItems(null);
      return;
    }

    const effectiveInterval = Math.max(
      1000,
      typeof liveIntervalMs === 'number' && Number.isFinite(liveIntervalMs) ? liveIntervalMs : 5000,
    );

    let cancelled = false;
    let inFlight = false;
    let activeController: AbortController | null = null;

    const poll = async (): Promise<void> => {
      if (cancelled || inFlight || isDocumentHidden()) return;
      inFlight = true;
      const controller = new AbortController();
      activeController = controller;
      try {
        const res = await fetch(requestUrl, {
          method: 'GET',
          credentials: 'same-origin',
          signal: controller.signal,
        });
        if (!res.ok || cancelled) return;
        const body: unknown = await res.json();
        if (cancelled) return;
        const parsed = parseLiveNavResponse(body);
        if (parsed !== null) {
          setLiveItems(parsed);
        }
      } catch {
        /* keep last good entries on network, abort, or JSON parse failure */
      } finally {
        if (activeController === controller) {
          activeController = null;
        }
        inFlight = false;
      }
    };

    void poll();
    const timerId = window.setInterval(() => {
      void poll();
    }, effectiveInterval);

    return () => {
      cancelled = true;
      window.clearInterval(timerId);
      activeController?.abort();
    };
  }, [signedIn, liveUrl, liveIntervalMs]);

  const effectiveNav = mergeServiceNav(nav, signedIn ? liveItems : null);
  const orderedNav = orderServiceNav(effectiveNav, signedIn);
  const resolvedActiveId = resolveActiveNavId(orderedNav, pathname);
  const normalizedPath = normalizePath(pathname);
  const isSettingsActive =
    normalizedPath === '/settings' || normalizedPath.startsWith('/settings/');

  const handleToggle = (): void => {
    setSlides(true);
    writeStoredCollapsed(!isCollapsed);
  };

  const handleLogout = async (): Promise<void> => {
    if (loggingOut) return;
    setLoggingOut(true);
    setLogoutError(null);
    try {
      const res = await fetch(logoutUrl, {
        method: 'POST',
        credentials: 'same-origin',
      });
      if (res.ok) {
        setMobileMenuOpen(false);
        if (typeof window !== 'undefined') {
          try {
            window.location.reload();
          } catch {
            /* JSDOM navigation methods may be unimplemented */
          }
        }
      } else {
        setLogoutError(await resolveLogoutErrorMessage(res));
      }
    } catch {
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

  const mobileNavItems: NavItem[] = orderedNav.map((item) => ({
    id: item.id,
    label: item.label,
    href: item.href,
    icon: item.badge ? (
      <span className="relative inline-flex items-center">
        <NavIcon name={item.icon} />
        <NavBadge badge={item.badge} compact />
      </span>
    ) : (
      <NavIcon name={item.icon} />
    ),
  }));

  return (
    <div
      data-component="suite-shell"
      className="flex h-screen w-full bg-af-light-primary text-af-dark-primary dark:bg-af-dark-primary dark:text-af-light-primary"
    >
      <aside
        data-collapsed={isCollapsed}
        className={cx(
          'hidden h-full shrink-0 flex-col border-r border-af-light-200 bg-af-light-secondary text-af-dark-primary md:flex',
          slides ? 'transition-[width] duration-200' : '',
          'dark:border-af-dark-200 dark:bg-af-dark-secondary dark:text-af-light-primary',
          isCollapsed ? SIDEBAR_COLLAPSED : SIDEBAR_EXPANDED,
        )}
      >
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

        <nav aria-label="Primary navigation" className="flex-1 space-y-1 overflow-y-auto px-2 py-2">
          {orderedNav.map((item) => {
            const active = item.id === resolvedActiveId;
            const itemTitle = item.badge
              ? `${item.label} — ${item.badge.label}`
              : isCollapsed
                ? item.label
                : undefined;
            return (
              <a
                key={item.id}
                href={item.href}
                aria-current={active ? 'page' : undefined}
                aria-label={isCollapsed ? item.label : undefined}
                title={itemTitle}
                className={cx(
                  'flex items-center gap-2.5 rounded-af px-2.5 py-2 text-sm transition-colors',
                  active
                    ? 'bg-af-accent-500/15 text-af-accent-600 dark:text-af-accent-500'
                    : 'text-af-dark-300 hover:bg-af-light-200 dark:text-af-light-300 dark:hover:bg-af-dark-200',
                  isCollapsed ? 'justify-center' : '',
                  isCollapsed && item.badge ? 'relative' : '',
                )}
              >
                <NavIcon name={item.icon} />
                {!isCollapsed ? <span className="truncate">{item.label}</span> : null}
                {item.badge ? <NavBadge badge={item.badge} compact={isCollapsed} /> : null}
              </a>
            );
          })}
        </nav>

        <div
          data-suite-footer="true"
          className="space-y-1.5 border-t border-af-light-200 p-2 dark:border-af-dark-200"
        >
          {user !== null ? <UserBadge user={user} collapsed={isCollapsed} /> : null}

          <a
            href="/settings"
            aria-label="Settings"
            aria-current={isSettingsActive ? 'page' : undefined}
            title={isCollapsed ? 'Settings' : undefined}
            className={settingsControlClass}
          >
            <NavIcon name="settings" />
            {!isCollapsed ? <span className="truncate">Settings</span> : null}
          </a>

          <div
            className={cx(
              'flex items-center px-1',
              isCollapsed ? 'justify-center' : 'justify-between',
            )}
          >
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
                <NavIcon name="logout" />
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
          <BrandBadge service={service} showText />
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
            <a
              href="/settings"
              onClick={() => setMobileMenuOpen(false)}
              aria-label="Settings"
              aria-current={isSettingsActive ? 'page' : undefined}
              className={mobileSettingsControlClass}
            >
              <NavIcon name="settings" />
              <span className="truncate">Settings</span>
            </a>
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
                  <NavIcon name="logout" />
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
        <main className="flex-1 overflow-y-auto p-4 pb-20 md:p-6 md:pb-6">
          <div
            data-service-frame="true"
            data-wide={wide ? 'true' : 'false'}
            className={cx(
              'mx-auto w-full space-y-6 text-af-dark-primary dark:text-af-light-primary',
              wide ? 'max-w-none' : 'max-w-7xl',
            )}
          >
            {title !== undefined ? (
              <PageHeader title={title} description={description} actions={actions} />
            ) : null}
            {children}
          </div>
        </main>
      </div>

      <MobileNav items={mobileNavItems} activeId={resolvedActiveId} />
    </div>
  );
}
