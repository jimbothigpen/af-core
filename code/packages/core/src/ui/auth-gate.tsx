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
  oidcEnabled: boolean;
  localEnabled: boolean;
}

export interface SessionContextValue {
  user: SuiteUser | null;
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
  /** Optional navigation callback (defaults to `window.location.assign`). */
  onRedirect?(url: string): void;
  /** Protected content rendered when authenticated. */
  children: ReactNode;
}

type GateStatus = 'loading' | 'authenticated' | 'unauthenticated' | 'error';

const SessionContext = createContext<SessionContextValue | null>(null);

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function parseSessionUser(payload: unknown): SuiteUser | null {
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

function parseCapabilities(payload: unknown): AuthCapabilities | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.oidcEnabled !== 'boolean' || typeof record.localEnabled !== 'boolean') {
    return null;
  }
  return {
    oidcEnabled: record.oidcEnabled,
    localEnabled: record.localEnabled,
  };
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
  onRedirect,
  children,
}: AuthGateProps): ReactNode {
  const [status, setStatus] = useState<GateStatus>('loading');
  const [user, setUser] = useState<SuiteUser | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<AuthCapabilities | null>(null);
  const requestIdRef = useRef(0);

  const redirectToLogin = useCallback((): void => {
    const target = buildLoginRedirectUrl(loginPath);
    if (onRedirect) {
      onRedirect(target);
      return;
    }
    if (typeof window !== 'undefined') {
      window.location.assign(target);
    }
  }, [loginPath, onRedirect]);

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      const requestId = ++requestIdRef.current;
      setStatus('loading');
      setError(null);

      try {
        const [sessionRes, caps] = await Promise.all([
          fetch(sessionUrl, {
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
            signal,
          }),
          fetchCapabilities(capabilitiesUrl, signal),
        ]);

        if (signal?.aborted || requestId !== requestIdRef.current) return;

        if (caps !== null) {
          setCapabilities(caps);
        }

        if (sessionRes.status === 401 || sessionRes.status === 403) {
          setUser(null);
          setStatus('unauthenticated');
          redirectToLogin();
          return;
        }

        if (!sessionRes.ok) {
          setUser(null);
          setError(`Session request failed (${sessionRes.status})`);
          setStatus('error');
          return;
        }

        const data: unknown = await sessionRes.json();
        if (signal?.aborted || requestId !== requestIdRef.current) return;

        const parsedUser = parseSessionUser(data);
        if (!parsedUser) {
          setUser(null);
          setStatus('unauthenticated');
          redirectToLogin();
          return;
        }

        setUser(parsedUser);
        setStatus('authenticated');
      } catch (err) {
        if (signal?.aborted || requestId !== requestIdRef.current) return;
        setUser(null);
        setError(err instanceof Error ? err.message : 'Unable to verify session');
        setStatus('error');
      }
    },
    [capabilitiesUrl, redirectToLogin, sessionUrl],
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
      loading: status === 'loading',
      error,
      capabilities,
      refresh,
    }),
    [capabilities, error, refresh, status, user],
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
