/**
 * `@agent-fabric/core/next` — Next.js App Router adapter for `@agent-fabric/core/ui`.
 */

'use client';

import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation.js';
import {
  SuiteShell,
  userLabel,
  type NavItem,
  type SuiteHealthData,
  type SuiteUser,
  type UserLabelFields,
  type UserLabelInput,
} from '../ui/index.js';

export interface ServiceShellService {
  /** Service slug used to resolve the canonical suite icon and fallback name. */
  slug: string;
  /** Display name shown in the brand block. Defaults to `slug`. */
  name?: string;
  /** Semantic version shown next to the service name (`v{version}`). */
  version?: string;
  /** Optional build identifier shown next to the version. */
  build?: string;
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
  nav: readonly NavItem[];
  session: ServiceShellSession;
  /** Logout endpoint used by `SuiteShell`. Defaults to `/api/auth/logout`. */
  logoutUrl?: string;
  /** Pre-loaded health data; skips fetching `/api/health` when provided. */
  health?: SuiteHealthData | null;
  children: ReactNode;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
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

/**
 * Next.js App Router wrapper around {@link SuiteShell}.
 *
 * Binds `currentPath` to `usePathname()`, `settingsHref` to `'/settings'`, and
 * resolves `session` via `userLabel(session)` without ever exposing a raw subject id.
 */
export function ServiceShell({
  service,
  nav,
  session,
  logoutUrl,
  health,
  children,
}: ServiceShellProps): ReactNode {
  const pathname = usePathname();
  const user = resolveServiceUser(session);

  return (
    <SuiteShell
      service={{
        ...service,
        name: service.name ?? service.slug,
      }}
      nav={nav}
      currentPath={pathname ?? '/'}
      settingsHref="/settings"
      user={user}
      logoutUrl={logoutUrl}
      health={health}
    >
      {children}
    </SuiteShell>
  );
}
