/**
 * Theme provider for `@agent-fabric/core/ui` (docs/ARCHITECTURE.md §2.8).
 *
 * SSR-safe: it never touches `window`/`document` during render. The resolved
 * theme is written to `<html data-theme="…">` and, when `darkMode: 'class'`,
 * also toggles the `dark` class so Tailwind's `dark:` variants work.
 */

'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

export type ThemeMode = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export interface ThemeContextValue {
  /** The user's selection (`light`, `dark`, or `system`). */
  mode: ThemeMode;
  /** The concrete theme in effect after resolving `system`. */
  resolved: ResolvedTheme;
  setMode(mode: ThemeMode): void;
  toggle(): void;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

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
}

export function ThemeProvider({
  children,
  defaultMode = 'system',
  darkMode = 'data-attribute',
  persist = true,
}: ThemeProviderProps): ReactNode {
  const [mode, setModeState] = useState<ThemeMode>(defaultMode);
  const [resolved, setResolved] = useState<ResolvedTheme>(() =>
    defaultMode === 'system' ? 'light' : defaultMode,
  );

  // Hydrate the stored preference after mount (avoids SSR mismatch).
  useEffect(() => {
    const stored = persist ? readStoredMode(defaultMode) : defaultMode;
    setModeState(stored);
  }, [defaultMode, persist]);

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
      setModeState(next);
      if (persist) storeMode(next);
    },
    [persist],
  );

  const toggle = useCallback(() => {
    setModeState((current) => {
      const currentResolved: ResolvedTheme = current === 'system' ? systemTheme() : current;
      const next: ThemeMode = currentResolved === 'dark' ? 'light' : 'dark';
      if (persist) storeMode(next);
      return next;
    });
  }, [persist]);

  const value = useMemo<ThemeContextValue>(
    () => ({ mode, resolved, setMode, toggle }),
    [mode, resolved, setMode, toggle],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

/** Reads the current theme context. Throws outside a {@link ThemeProvider}. */
export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  if (!context) throw new Error('useTheme must be used within a <ThemeProvider>');
  return context;
}
