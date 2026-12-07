/**
 * Theme toggle button for `@agent-fabric/core/ui` (docs/ARCHITECTURE.md §2.8).
 *
 * Cycles light → dark → system. Must be rendered inside a {@link ThemeProvider}.
 */

'use client';

import type { ReactNode } from 'react';
import { cx } from './cx.js';
import { useTheme } from './theme-provider.js';

export interface ThemeToggleButtonProps {
  className?: string;
  /** Accessible label. Defaults to `Toggle theme`. */
  label?: string;
}

export function ThemeToggleButton({ className, label = 'Toggle theme' }: ThemeToggleButtonProps): ReactNode {
  const { mode, toggle } = useTheme();
  const glyph = mode === 'dark' ? '☾' : mode === 'light' ? '☀' : '◐';
  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={label}
      title={`${label} (${mode})`}
      data-mode={mode}
      className={cx(
        'inline-flex h-9 w-9 items-center justify-center rounded-af border border-af-light-200 text-base',
        'bg-af-light-secondary text-af-dark-primary transition-colors hover:border-af-accent-500',
        'dark:border-af-dark-200 dark:bg-af-dark-secondary dark:text-af-light-primary',
        className,
      )}
    >
      <span aria-hidden="true">{glyph}</span>
    </button>
  );
}
