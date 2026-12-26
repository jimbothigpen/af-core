/**
 * Confirmation dialog for `@agent-fabric/core/ui` (docs/ARCHITECTURE.md §2.8).
 *
 * A controlled modal used before destructive actions (and by the Settings
 * `Config Assistant` before applying a diff). Renders nothing when `open` is
 * false. Pressing `Escape` or clicking the backdrop cancels.
 */

'use client';

import type { ReactNode } from 'react';
import { Dialog } from './dialog.js';
import { Button } from './primitives.js';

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
  return (
    <Dialog open={open} onClose={onCancel} title={title}>
      {children ? (
        <div className="mt-2 text-sm text-af-dark-300 dark:text-af-light-300">{children}</div>
      ) : null}
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="secondary" onClick={onCancel}>
          {cancelLabel}
        </Button>
        <Button
          variant={destructive ? 'danger' : 'primary'}
          busy={busy}
          onClick={onConfirm}
        >
          {confirmLabel}
        </Button>
      </div>
    </Dialog>
  );
}
