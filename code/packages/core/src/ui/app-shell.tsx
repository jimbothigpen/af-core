/**
 * Application shell + collapsible sidebar for `@agent-fabric/core/ui`
 * (docs/ARCHITECTURE.md §2.8).
 *
 * Desktop: a `240px` sidebar that collapses to `72px`. Mobile: the sidebar is
 * hidden and a bottom navigation bar is shown instead. The shell is a layout
 * primitive — navigation state is owned by the caller.
 */

'use client';

import type { ReactNode } from 'react';
import { cx } from './cx.js';

export interface NavItem {
  /** Stable key (also used for the active check). */
  id: string;
  label: string;
  href?: string;
  /** A short glyph (emoji or single character) shown when collapsed. */
  icon?: ReactNode;
  onSelect?(): void;
}

export interface SidebarProps {
  items: readonly NavItem[];
  /** Active item id. */
  activeId?: string;
  collapsed?: boolean;
  onToggle?(): void;
  /** Rendered at the bottom (e.g. user badge / settings trigger). */
  footer?: ReactNode;
  /** Header content (e.g. product name/logo). */
  header?: ReactNode;
  className?: string;
}

const SIDEBAR_EXPANDED = 'w-[240px]';
const SIDEBAR_COLLAPSED = 'w-[72px]';

export function Sidebar({
  items,
  activeId,
  collapsed = false,
  onToggle,
  footer,
  header,
  className,
}: SidebarProps): ReactNode {
  return (
    <aside
      data-collapsed={collapsed}
      className={cx(
        'hidden h-full shrink-0 flex-col border-r border-af-light-200 bg-af-light-secondary text-af-dark-primary transition-[width] duration-200 md:flex',
        'dark:border-af-dark-200 dark:bg-af-dark-secondary dark:text-af-light-primary',
        collapsed ? SIDEBAR_COLLAPSED : SIDEBAR_EXPANDED,
        className,
      )}
    >
      <div className="flex h-14 items-center justify-between px-3">
        {!collapsed && header ? <div className="truncate text-sm font-semibold">{header}</div> : null}
        {onToggle ? (
          <button
            type="button"
            onClick={onToggle}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="rounded-af p-1.5 text-af-dark-300 hover:bg-af-light-200 dark:text-af-light-300 dark:hover:bg-af-dark-200"
          >
            {collapsed ? '»' : '«'}
          </button>
        ) : null}
      </div>
      <nav className="flex-1 space-y-1 overflow-y-auto px-2 py-2">
        {items.map((item) => {
          const active = item.id === activeId;
          const content = (
            <>
              {item.icon ? <span className="w-5 shrink-0 text-center">{item.icon}</span> : null}
              {!collapsed ? <span className="truncate">{item.label}</span> : null}
            </>
          );
          const classes = cx(
            'flex items-center gap-2.5 rounded-af px-2.5 py-2 text-sm transition-colors',
            active
              ? 'bg-af-accent-500/15 text-af-accent-600 dark:text-af-accent-500'
              : 'text-af-dark-300 hover:bg-af-light-200 dark:text-af-light-300 dark:hover:bg-af-dark-200',
            collapsed ? 'justify-center' : '',
          );
          return item.href ? (
            <a
              key={item.id}
              href={item.href}
              aria-current={active ? 'page' : undefined}
              className={classes}
              title={collapsed ? item.label : undefined}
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
              title={collapsed ? item.label : undefined}
            >
              {content}
            </button>
          );
        })}
      </nav>
      {footer ? <div className="border-t border-af-light-200 p-2 dark:border-af-dark-200">{footer}</div> : null}
    </aside>
  );
}

export interface MobileNavProps {
  items: readonly NavItem[];
  activeId?: string;
  className?: string;
}

/** Bottom navigation bar shown below the `md` breakpoint. */
export function MobileNav({ items, activeId, className }: MobileNavProps): ReactNode {
  return (
    <nav
      className={cx(
        'fixed inset-x-0 bottom-0 z-40 flex border-t border-af-light-200 bg-af-light-primary text-af-dark-primary md:hidden',
        'dark:border-af-dark-200 dark:bg-af-dark-primary dark:text-af-light-primary',
        className,
      )}
    >
      {items.map((item) => {
        const active = item.id === activeId;
        const classes = cx(
          'flex flex-1 flex-col items-center gap-0.5 py-2 text-[11px]',
          active ? 'text-af-accent-600 dark:text-af-accent-500' : 'text-af-dark-300 dark:text-af-light-300',
        );
        return item.href ? (
          <a key={item.id} href={item.href} aria-current={active ? 'page' : undefined} className={classes}>
            {item.icon ? <span className="text-base">{item.icon}</span> : null}
            <span className="truncate">{item.label}</span>
          </a>
        ) : (
          <button key={item.id} type="button" onClick={item.onSelect} className={classes}>
            {item.icon ? <span className="text-base">{item.icon}</span> : null}
            <span className="truncate">{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
}

export interface AppShellProps {
  items: readonly NavItem[];
  activeId?: string;
  collapsed?: boolean;
  onToggleSidebar?(): void;
  /** @deprecated Use {@link SuiteShell} instead of `AppShell` layout slots. */
  header?: ReactNode;
  /** @deprecated Use {@link SuiteShell} instead of `AppShell` layout slots. */
  sidebarHeader?: ReactNode;
  /** @deprecated Use {@link SuiteShell} instead of `AppShell` layout slots. */
  sidebarFooter?: ReactNode;
  /** Signed-in user label rendered as a built-in footer pill. */
  userLabel?: string;
  /** Called when the built-in sign-out control is used. */
  onLogout?(): void;
  /** Label for the sign-out control. Defaults to `Sign out`. */
  logoutLabel?: string;
  /** Called when the built-in settings control is used. */
  onOpenSettings?(): void;
  /** @deprecated Use {@link SuiteShell} instead of `AppShell` layout slots. */
  topbar?: ReactNode;
  children: ReactNode;
  className?: string;
}

let warnedDeprecatedSlots = false;

function warnDeprecatedAppShellSlots(): void {
  if (warnedDeprecatedSlots) return;
  warnedDeprecatedSlots = true;
  console.warn(
    '[af-core/ui] AppShell layout slots (header, sidebarHeader, sidebarFooter, topbar) are deprecated; migrate to SuiteShell.',
  );
}

interface FooterActionsProps {
  userLabel?: string;
  onLogout?(): void;
  logoutLabel: string;
  onOpenSettings?(): void;
  collapsed: boolean;
}

function userInitial(userLabel: string): string {
  return userLabel.trim().charAt(0).toUpperCase() || '?';
}

function FooterActions({
  userLabel,
  onLogout,
  logoutLabel,
  onOpenSettings,
  collapsed,
}: FooterActionsProps): ReactNode {
  const control =
    'flex w-full items-center gap-2.5 rounded-af px-2.5 py-2 text-sm text-af-dark-300 hover:bg-af-light-200 dark:text-af-light-300 dark:hover:bg-af-dark-200';
  return (
    <div className="space-y-1">
      {userLabel ? (
        <div
          className={cx('flex items-center gap-2 rounded-af px-2 py-1.5 text-sm', collapsed ? 'justify-center' : '')}
          title={collapsed ? userLabel : undefined}
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-af-accent-500/15 text-xs font-medium text-af-accent-600 dark:text-af-accent-500">
            {userInitial(userLabel)}
          </span>
          {!collapsed ? <span className="truncate">{userLabel}</span> : null}
        </div>
      ) : null}
      {onOpenSettings ? (
        <button
          type="button"
          onClick={onOpenSettings}
          aria-label="Settings"
          title={collapsed ? 'Settings' : undefined}
          className={cx(control, collapsed ? 'justify-center' : '')}
        >
          <span aria-hidden="true" className="w-5 shrink-0 text-center">
            ⚙
          </span>
          {!collapsed ? <span className="truncate">Settings</span> : null}
        </button>
      ) : null}
      {onLogout ? (
        <button
          type="button"
          onClick={onLogout}
          aria-label={logoutLabel}
          title={collapsed ? logoutLabel : undefined}
          className={cx(control, collapsed ? 'justify-center' : '')}
        >
          <span aria-hidden="true" className="w-5 shrink-0 text-center">
            ⎋
          </span>
          {!collapsed ? <span className="truncate">{logoutLabel}</span> : null}
        </button>
      ) : null}
    </div>
  );
}

/** Full application chrome: sidebar (desktop) + bottom nav (mobile) + content. */
export function AppShell({
  items,
  activeId,
  collapsed = false,
  onToggleSidebar,
  header,
  sidebarHeader,
  sidebarFooter,
  userLabel,
  onLogout,
  logoutLabel = 'Sign out',
  onOpenSettings,
  topbar,
  children,
  className,
}: AppShellProps): ReactNode {
  if (
    header !== undefined ||
    sidebarHeader !== undefined ||
    sidebarFooter !== undefined ||
    topbar !== undefined
  ) {
    warnDeprecatedAppShellSlots();
  }
  const hasFooterActions = Boolean(userLabel || onLogout || onOpenSettings);
  const footer =
    hasFooterActions || sidebarFooter ? (
      <div className="space-y-1">
        {hasFooterActions ? (
          <FooterActions
            userLabel={userLabel}
            onLogout={onLogout}
            logoutLabel={logoutLabel}
            onOpenSettings={onOpenSettings}
            collapsed={collapsed}
          />
        ) : null}
        {sidebarFooter ? (
          <div
            className={
              hasFooterActions
                ? 'border-t border-af-light-200 pt-2 dark:border-af-dark-200'
                : undefined
            }
          >
            {sidebarFooter}
          </div>
        ) : null}
      </div>
    ) : undefined;

  return (
    <div className={cx('flex h-screen w-full bg-af-light-primary text-af-dark-primary dark:bg-af-dark-primary dark:text-af-light-primary', className)}>
      <Sidebar
        items={items}
        activeId={activeId}
        collapsed={collapsed}
        onToggle={onToggleSidebar}
        header={sidebarHeader}
        footer={footer}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 items-center justify-between border-b border-af-light-200 px-4 text-af-dark-primary dark:border-af-dark-200 dark:text-af-light-primary">
          <div className="truncate text-sm font-semibold">{header}</div>
          <div className="flex items-center gap-2">{topbar}</div>
        </header>
        <main className="flex-1 overflow-y-auto p-4 pb-20 md:pb-4">{children}</main>
      </div>
      <MobileNav items={items} activeId={activeId} />
    </div>
  );
}
