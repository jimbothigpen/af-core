/**
 * Confirmation dialog for `@agent-fabric/core/ui` (docs/ARCHITECTURE.md §2.8).
 *
 * A controlled modal used before destructive actions (and by the Settings
 * `Config Assistant` before applying a diff). Renders nothing when `open` is
 * false. Pressing `Escape` or clicking the backdrop cancels.
 */

'use client';

import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { cx } from './cx.js';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  children?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Style the confirm button as destructive. Defaults to `false`. */
  destructive?: boolean;
  /** Disable the confirm button (e.g. while submitting). */
  busy?: boolean;
  onConfirm(): void;
  onCancel(): void;
}

export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  destructive = false,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps): ReactNode {
  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onCancel}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cx(
          'w-full max-w-md rounded-af border border-af-light-200 bg-af-light-primary p-5 text-af-dark-primary shadow-xl',
          'dark:border-af-dark-200 dark:bg-af-dark-secondary dark:text-af-light-primary',
        )}
        onClick={(event) => event.stopPropagation()}
      >
        <h2 className="text-base font-semibold text-af-dark-primary dark:text-af-light-primary">{title}</h2>
        {children ? (
          <div className="mt-2 text-sm text-af-dark-300 dark:text-af-light-300">{children}</div>
        ) : null}
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className={cx(
              'rounded-af border border-af-light-300 px-3 py-1.5 text-sm text-af-dark-primary',
              'hover:border-af-dark-300 dark:border-af-dark-300 dark:text-af-light-primary',
            )}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className={cx(
              'rounded-af px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60',
              destructive ? 'bg-af-status-error' : 'bg-af-accent-500 hover:bg-af-accent-600',
            )}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
