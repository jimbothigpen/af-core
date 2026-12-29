/**
 * Theme provider for `@agent-fabric/core/ui` (docs/ARCHITECTURE.md §2.8).
 *
 * SSR-safe: it never touches `window`/`document` during render. The resolved
 * theme is written to `<html data-theme="…">` and, when `darkMode: 'class'`,
 * also toggles the `dark` class so Tailwind's `dark:` variants work.
 */

'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { preferencesApi } from './preferencesApi.js';

export type ThemeMode = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export interface ThemeContextValue {
  /** The user's selection (`light`, `dark`, or `system`). */
  mode: ThemeMode;
  /** The concrete theme in effect after resolving `system`. */
  resolved: ResolvedTheme;
  setMode(mode: ThemeMode): void;
  toggle(): void;
  /** Applies a mode that is already saved in the user's preferences. */
  adoptMode(mode: ThemeMode): void;
}

/** For parts that also work outside a provider. */
export const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

const STORAGE_KEY = 'af-theme';

function systemTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function readStoredMode(fallback: ThemeMode): ThemeMode {
  if (typeof window === 'undefined') return fallback;
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return stored === 'light' || stored === 'dark' || stored === 'system' ? stored : fallback;
  } catch {
    return fallback;
  }
}

/** Blocked or full storage is no fault: the theme then lives in memory. */
function storeMode(mode: ThemeMode): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Nothing to do.
  }
}

/**
 * Asked before the preferences: signed out they answer 401, which the browser
 * logs as an error, while the session address answers 200.
 */
async function hasSession(): Promise<boolean> {
  try {
    const response = await fetch('/api/auth/session', {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { authenticated?: unknown; user?: unknown } | null;
    return body?.authenticated === true || (body?.authenticated !== false && Boolean(body?.user));
  } catch {
    return false;
  }
}

function applyTheme(resolved: ResolvedTheme, darkMode: 'class' | 'data-attribute'): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.theme = resolved;
  if (darkMode === 'class') root.classList.toggle('dark', resolved === 'dark');
}

export interface ThemeProviderProps {
  children: ReactNode;
  /** Initial mode before storage is read. Defaults to `system`. */
  defaultMode?: ThemeMode;
  /** How the theme is exposed to CSS. Defaults to `data-attribute`. */
  darkMode?: 'class' | 'data-attribute';
  /** Persist the selection to `localStorage`. Defaults to `true`. */
  persist?: boolean;
  /**
   * Address of the user's preferences (`/api/user/preferences`). The switch
   * saves there, and the stored theme wins over the one of this browser, which
   * only serves the first paint. Without a session, as `/api/auth/session`
   * reports it, they are neither read nor saved.
   */
  preferencesPath?: string;
}

export function ThemeProvider({
  children,
  defaultMode = 'system',
  darkMode = 'data-attribute',
  persist = true,
  preferencesPath,
}: ThemeProviderProps): ReactNode {
  const [mode, setModeState] = useState<ThemeMode>(defaultMode);
  const [resolved, setResolved] = useState<ResolvedTheme>(() =>
    defaultMode === 'system' ? 'light' : defaultMode,
  );

  const api = useMemo(() => (preferencesPath ? preferencesApi(preferencesPath) : null), [preferencesPath]);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // A choice made here is newer than an answer still on its way.
  const chosen = useRef(false);
  const writes = useRef<Promise<unknown>>(Promise.resolve());

  const adoptMode = useCallback(
    (next: ThemeMode) => {
      chosen.current = true;
      modeRef.current = next;
      setModeState(next);
      if (persist) storeMode(next);
    },
    [persist],
  );

  // Hydrate after mount (avoids SSR mismatch): the browser value first, then the saved one.
  useEffect(() => {
    let live = true;
    chosen.current = false;
    setModeState(persist ? readStoredMode(defaultMode) : defaultMode);
    const load = async (): Promise<void> => {
      if (!api || !(await hasSession()) || !live) return;
      const { theme } = await api.get();
      if (!live || chosen.current || !theme) return;
      setModeState(theme);
      if (persist) storeMode(theme);
    };
    // Unreachable: the browser value stays.
    load().catch(() => undefined);
    return () => {
      live = false;
    };
  }, [defaultMode, persist, api]);

  // Resolve and apply whenever the mode changes.
  useEffect(() => {
    const next: ResolvedTheme = mode === 'system' ? systemTheme() : mode;
    setResolved(next);
    applyTheme(next, darkMode);
  }, [mode, darkMode]);

  // Track OS changes while in `system` mode.
  useEffect(() => {
    if (mode !== 'system' || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (): void => {
      const next: ResolvedTheme = media.matches ? 'dark' : 'light';
      setResolved(next);
      applyTheme(next, darkMode);
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [mode, darkMode]);

  const setMode = useCallback(
    (next: ThemeMode) => {
      adoptMode(next);
      // One after the other, so the last choice is the one that stays.
      // Asked again each time: a sign-in need not reload the page.
      if (api) {
        writes.current = writes.current
          .then(async () => {
            if (await hasSession()) await api.update({ theme: next });
          })
          .catch(() => undefined);
      }
    },
    [adoptMode, api],
  );

  const toggle = useCallback(() => {
    const current = modeRef.current === 'system' ? systemTheme() : modeRef.current;
    setMode(current === 'dark' ? 'light' : 'dark');
  }, [setMode]);

  const value = useMemo<ThemeContextValue>(
    () => ({ mode, resolved, setMode, toggle, adoptMode }),
    [mode, resolved, setMode, toggle, adoptMode],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

/** Reads the current theme context. Throws outside a {@link ThemeProvider}. */
export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  if (!context) throw new Error('useTheme must be used within a <ThemeProvider>');
  return context;
}
