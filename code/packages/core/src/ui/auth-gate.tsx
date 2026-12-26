/**
 * Client-side authentication gate and session context for `@agent-fabric/core/ui`.
 *
 * Services wrap protected pages in `<AuthGate>` instead of implementing their
 * own session-checking wrapper:
 * - While loading: renders a neutral loading state (never flashes sign-in or children).
 * - When not signed in: redirects to `loginPath?return_to=<path and query>`.
 * - On network/server error: renders an error message with a Retry button (never redirects).
 * - When signed in: provides `{ user, loading, error, capabilities, refresh }` via `useSession()`.
 */

'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { RequestState } from './primitives.js';
import type { SuiteUser } from './suite-shell.js';
import { userLabel, type UserLabelInput } from './user-label.js';

export interface AuthCapabilities {
  local: boolean;
  oidc: boolean;
  bootstrap?: boolean;
  oidcEnabled: boolean;
  localEnabled: boolean;
}

export interface AuthSessionUser extends SuiteUser {
  id?: string;
  tenantId?: string;
  authMethod?: string;
}

export interface SessionContextValue {
  user: AuthSessionUser | null;
  loading: boolean;
  error: string | null;
  capabilities: AuthCapabilities | null;
  refresh(): Promise<void>;
}

export interface AuthGateProps {
  /** Session endpoint. Defaults to `'/api/auth/session'`. */
  sessionUrl?: string;
  /** Auth capabilities endpoint. Defaults to `'/api/auth/capabilities'`. */
  capabilitiesUrl?: string;
  /** Login route path for unauthenticated redirects. Defaults to `'/login'`. */
  loginPath?: string;
  /** Timeout in milliseconds for the session request. Defaults to `10_000`. */
  sessionTimeoutMs?: number;
  /** Optional navigation callback (defaults to `window.location.assign`). */
  onRedirect?(url: string): void;
  /** Protected content rendered when authenticated. */
  children: ReactNode;
}

type GateStatus = 'loading' | 'authenticated' | 'unauthenticated' | 'error';

const DEFAULT_SESSION_TIMEOUT_MS = 10_000;
const SessionContext = createContext<SessionContextValue | null>(null);

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function parseSessionUser(payload: unknown): AuthSessionUser | null {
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
  const id = asNonEmptyString(userObj.id) ?? asNonEmptyString(userObj.subject);
  const tenantId = asNonEmptyString(userObj.tenantId);
  const authMethod = asNonEmptyString(userObj.authMethod);

  return {
    label,
    ...(role ? { role } : {}),
    ...(id ? { id } : {}),
    ...(tenantId ? { tenantId } : {}),
    ...(authMethod ? { authMethod } : {}),
  };
}

function parseCapabilities(payload: unknown): AuthCapabilities | null {
  if (!payload || typeof payload !== 'object') return null;
  const {
    local: localRaw,
    localEnabled,
    oidc: oidcRaw,
    oidcEnabled,
    bootstrap: bootstrapRaw,
  } = payload as Record<string, unknown>;
  const local =
    typeof localRaw === 'boolean'
      ? localRaw
      : typeof localEnabled === 'boolean'
        ? localEnabled
        : undefined;
  const oidc =
    typeof oidcRaw === 'boolean'
      ? oidcRaw
      : typeof oidcEnabled === 'boolean'
        ? oidcEnabled
        : undefined;
  if (local === undefined || oidc === undefined) {
    return null;
  }
  const bootstrap = typeof bootstrapRaw === 'boolean' ? bootstrapRaw : undefined;
  return {
    local,
    oidc,
    ...(bootstrap !== undefined ? { bootstrap } : {}),
    localEnabled: local,
    oidcEnabled: oidc,
  };
}

function normalizePathname(path: string): string {
  const withoutQuery = path.split('?')[0]?.split('#')[0] ?? path;
  return withoutQuery.replace(/\/+$/, '') || '/';
}

function buildLoginRedirectUrl(loginPath: string): string {
  const current =
    typeof window !== 'undefined'
      ? `${window.location.pathname}${window.location.search}`
      : '/';
  const separator = loginPath.includes('?') ? '&' : '?';
  return `${loginPath}${separator}return_to=${encodeURIComponent(current)}`;
}

async function fetchCapabilities(
  capabilitiesUrl: string,
  signal?: AbortSignal,
): Promise<AuthCapabilities | null> {
  if (!capabilitiesUrl) return null;
  try {
    const res = await fetch(capabilitiesUrl, {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
      signal,
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    return parseCapabilities(data);
  } catch {
    return null;
  }
}

/**
 * Page-level authentication gate for `@agent-fabric/core/ui`.
 */
export function AuthGate({
  sessionUrl = '/api/auth/session',
  capabilitiesUrl = '/api/auth/capabilities',
  loginPath = '/login',
  sessionTimeoutMs = DEFAULT_SESSION_TIMEOUT_MS,
  onRedirect,
  children,
}: AuthGateProps): ReactNode {
  const [status, setStatus] = useState<GateStatus>('loading');
  const [user, setUser] = useState<AuthSessionUser | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [capabilities, setCapabilities] = useState<AuthCapabilities | null>(null);
  const requestIdRef = useRef(0);
  const hasAuthenticatedRef = useRef(false);
  const onRedirectRef = useRef(onRedirect);
  onRedirectRef.current = onRedirect;

  const redirectToLogin = useCallback((): void => {
    if (
      typeof window !== 'undefined' &&
      normalizePathname(window.location.pathname) === normalizePathname(loginPath)
    ) {
      return;
    }
    const target = buildLoginRedirectUrl(loginPath);
    if (onRedirectRef.current) {
      onRedirectRef.current(target);
      return;
    }
    if (typeof window !== 'undefined') {
      window.location.assign(target);
    }
  }, [loginPath]);

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      const requestId = ++requestIdRef.current;
      const isRefresh = hasAuthenticatedRef.current;
      if (isRefresh) {
        setRefreshing(true);
      } else {
        setStatus('loading');
      }
      setError(null);

      if (capabilitiesUrl) {
        void fetchCapabilities(capabilitiesUrl, signal).then((caps) => {
          if (!signal?.aborted && requestId === requestIdRef.current && caps !== null) {
            setCapabilities(caps);
          }
        });
      }

      const timeoutController = new AbortController();
      const onParentAbort = (): void => timeoutController.abort();
      signal?.addEventListener('abort', onParentAbort, { once: true });
      const timer = setTimeout(() => timeoutController.abort(), sessionTimeoutMs);

      try {
        const sessionRes = await fetch(sessionUrl, {
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          signal: timeoutController.signal,
        });

        if (signal?.aborted || requestId !== requestIdRef.current) return;

        if (sessionRes.status === 401 || sessionRes.status === 403) {
          hasAuthenticatedRef.current = false;
          setUser(null);
          setStatus('unauthenticated');
          redirectToLogin();
          return;
        }

        if (!sessionRes.ok) {
          const msg = `Session request failed (${sessionRes.status})`;
          setError(msg);
          if (!isRefresh) {
            setUser(null);
            setStatus('error');
          }
          return;
        }

        const data: unknown = await sessionRes.json();
        if (signal?.aborted || requestId !== requestIdRef.current) return;

        const parsedUser = parseSessionUser(data);
        if (!parsedUser) {
          hasAuthenticatedRef.current = false;
          setUser(null);
          setStatus('unauthenticated');
          redirectToLogin();
          return;
        }

        hasAuthenticatedRef.current = true;
        setUser(parsedUser);
        setStatus('authenticated');
      } catch (err) {
        if (signal?.aborted || requestId !== requestIdRef.current) return;
        const msg =
          timeoutController.signal.aborted && !signal?.aborted
            ? 'Session request timed out'
            : err instanceof Error
              ? err.message
              : 'Unable to verify session';
        setError(msg);
        if (!isRefresh) {
          setUser(null);
          setStatus('error');
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onParentAbort);
        if (!signal?.aborted && requestId === requestIdRef.current) {
          setRefreshing(false);
        }
      }
    },
    [capabilitiesUrl, redirectToLogin, sessionTimeoutMs, sessionUrl],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const refresh = useCallback(async (): Promise<void> => {
    await load();
  }, [load]);

  const contextValue = useMemo<SessionContextValue>(
    () => ({
      user,
      loading: status === 'loading' || refreshing,
      error,
      capabilities,
      refresh,
    }),
    [capabilities, error, refresh, refreshing, status, user],
  );

  if (status === 'error') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-af-light-primary p-4 dark:bg-af-dark-primary">
        <div className="w-full max-w-md">
          <RequestState
            state="error"
            errorTitle="Unable to verify session"
            error={error}
            onRetry={() => void refresh()}
          />
        </div>
      </div>
    );
  }

  if (status !== 'authenticated' || !user) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-af-light-primary p-4 dark:bg-af-dark-primary">
        <RequestState state="loading" loadingLabel="Checking session…" />
      </div>
    );
  }

  return <SessionContext.Provider value={contextValue}>{children}</SessionContext.Provider>;
}

/**
 * Reads the current authenticated session from `<AuthGate>`.
 * Throws if called outside an `<AuthGate>`.
 */
export function useSession(): SessionContextValue {
  const context = useContext(SessionContext);
  if (!context) {
    throw new Error('useSession must be used within an <AuthGate>');
  }
  return context;
}
