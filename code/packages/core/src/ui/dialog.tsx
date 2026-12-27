/**
 * Accessible modal dialog primitives on the native `<dialog>` element for
 * `@agent-fabric/core/ui` (docs/ARCHITECTURE.md §2.8).
 *
 * Implements keyboard focus management (focus in, Tab/Shift+Tab focus trap,
 * Escape to close, focus return on close) and marks background siblings
 * inactive (`inert` + `aria-hidden`) in both browser and jsdom environments.
 */

'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { MouseEvent, ReactNode, RefObject, SyntheticEvent } from 'react';
import { cx } from './cx.js';
import { Button } from './primitives.js';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) =>
      !el.hasAttribute('disabled') &&
      !el.hasAttribute('hidden') &&
      el.getAttribute('aria-hidden') !== 'true' &&
      el.tabIndex >= 0,
  );
}

interface DeactivatedEntry {
  count: number;
  prevAriaHidden: string | null;
  hadInert: boolean;
}

const openDialogStack: HTMLDialogElement[] = [];
const deactivatedElements = new Map<HTMLElement, DeactivatedEntry>();

function isTopmostDialog(dialog: HTMLDialogElement): boolean {
  return openDialogStack[openDialogStack.length - 1] === dialog;
}

function deactivateBackground(dialog: HTMLElement): () => void {
  const touched: HTMLElement[] = [];
  let current: HTMLElement | null = dialog;

  while (current && current !== document.body && current.parentElement) {
    const parent: HTMLElement | null = current.parentElement;
    if (!parent) break;
    for (const sibling of Array.from(parent.children)) {
      if (sibling === current || !(sibling instanceof HTMLElement)) continue;
      const existing = deactivatedElements.get(sibling);
      if (existing) {
        existing.count += 1;
      } else {
        deactivatedElements.set(sibling, {
          count: 1,
          prevAriaHidden: sibling.getAttribute('aria-hidden'),
          hadInert: sibling.hasAttribute('inert'),
        });
        sibling.setAttribute('aria-hidden', 'true');
        sibling.setAttribute('inert', '');
      }
      touched.push(sibling);
    }
    current = parent;
  }

  return () => {
    for (let i = touched.length - 1; i >= 0; i--) {
      const el = touched[i]!;
      const entry = deactivatedElements.get(el);
      if (!entry) continue;
      entry.count -= 1;
      if (entry.count <= 0) {
        deactivatedElements.delete(el);
        if (entry.prevAriaHidden === null) el.removeAttribute('aria-hidden');
        else el.setAttribute('aria-hidden', entry.prevAriaHidden);
        if (!entry.hadInert) el.removeAttribute('inert');
      }
    }
  };
}

export interface DialogProps {
  open: boolean;
  onClose(): void;
  title?: string;
  /** Accessible label when `title` is not provided. */
  ariaLabel?: string;
  children?: ReactNode;
  className?: string;
  /** Close when pressing Escape. Defaults to `true`. */
  closeOnEscape?: boolean;
  /** Close when clicking the backdrop outside the dialog panel. Defaults to `true`. */
  closeOnBackdropClick?: boolean;
  /** Optional element to receive focus when the dialog opens. */
  initialFocusRef?: RefObject<HTMLElement | null>;
}

/**
 * Controlled modal dialog built on the native `<dialog>` element.
 */
export function Dialog({
  open,
  onClose,
  title,
  ariaLabel,
  children,
  className,
  closeOnEscape = true,
  closeOnBackdropClick = true,
  initialFocusRef,
}: DialogProps): ReactNode {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const initialFocusRefHolder = useRef(initialFocusRef);
  initialFocusRefHolder.current = initialFocusRef;

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    try {
      if (typeof dialog.showModal === 'function') {
        const isModal = typeof dialog.matches === 'function' && dialog.matches(':modal');
        if (!isModal) {
          dialog.removeAttribute('open');
          dialog.showModal();
        }
      } else {
        dialog.setAttribute('open', '');
      }
    } catch {
      dialog.setAttribute('open', '');
    }

    openDialogStack.push(dialog);
    const restoreBackground = deactivateBackground(dialog);

    const initialTarget =
      initialFocusRefHolder.current?.current ?? getFocusableElements(dialog)[0] ?? dialog;
    initialTarget.focus();

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (!isTopmostDialog(dialog)) return;

      if (event.key === 'Escape') {
        if (closeOnEscape) {
          event.preventDefault();
          event.stopPropagation();
          onCloseRef.current();
        }
        return;
      }

      if (event.key !== 'Tab') return;

      const focusable = getFocusableElements(dialog);
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }

      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      const inside = active instanceof Node && dialog.contains(active);

      if (event.shiftKey) {
        if (!inside || active === first || active === dialog) {
          event.preventDefault();
          last.focus();
        }
      } else if (!inside || active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    const handleFocusIn = (event: FocusEvent): void => {
      if (!isTopmostDialog(dialog)) return;
      if (event.target instanceof Node && !dialog.contains(event.target)) {
        const target = getFocusableElements(dialog)[0] ?? dialog;
        target.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('focusin', handleFocusIn, true);

    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('focusin', handleFocusIn, true);
      const stackIndex = openDialogStack.lastIndexOf(dialog);
      if (stackIndex !== -1) openDialogStack.splice(stackIndex, 1);
      restoreBackground();
      try {
        if (typeof dialog.close === 'function' && dialog.open) {
          dialog.close();
        }
      } catch {
        // Ignore close errors during teardown.
      }
      if (openDialogStack.length === 0) {
        if (
          previousFocus &&
          previousFocus.isConnected &&
          typeof previousFocus.focus === 'function'
        ) {
          previousFocus.focus();
        }
      } else {
        const topDialog = openDialogStack[openDialogStack.length - 1]!;
        if (
          previousFocus &&
          previousFocus.isConnected &&
          topDialog.contains(previousFocus) &&
          typeof previousFocus.focus === 'function'
        ) {
          previousFocus.focus();
        } else if (!(document.activeElement instanceof Node && topDialog.contains(document.activeElement))) {
          (getFocusableElements(topDialog)[0] ?? topDialog).focus();
        }
      }
    };
  }, [open, closeOnEscape]);

  if (!open) return null;

  const handleNativeCancel = (event: SyntheticEvent<HTMLDialogElement>): void => {
    event.preventDefault();
    const dialog = dialogRef.current;
    if (closeOnEscape && dialog && isTopmostDialog(dialog)) onCloseRef.current();
  };

  const handleBackdropClick = (event: MouseEvent<HTMLDialogElement>): void => {
    const dialog = dialogRef.current;
    if (closeOnBackdropClick && dialog && event.target === dialog && isTopmostDialog(dialog)) {
      onCloseRef.current();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      open
      role="dialog"
      aria-modal="true"
      aria-labelledby={title ? titleId : undefined}
      aria-label={title ? undefined : ariaLabel}
      tabIndex={-1}
      data-component="dialog"
      onCancel={handleNativeCancel}
      onClick={handleBackdropClick}
      className={cx(
        'fixed inset-0 z-50 m-0 flex h-full max-h-none w-full max-w-none items-center justify-center',
        'bg-black/50 p-4 text-af-dark-primary dark:text-af-light-primary',
      )}
    >
      <div
        className={cx(
          'w-full max-w-md rounded-af border border-af-light-200 bg-af-light-primary p-5 text-af-dark-primary shadow-xl',
          'dark:border-af-dark-200 dark:bg-af-dark-secondary dark:text-af-light-primary',
          className,
        )}
      >
        {title ? (
          <h2
            id={titleId}
            className="text-base font-semibold text-af-dark-primary dark:text-af-light-primary"
          >
            {title}
          </h2>
        ) : null}
        {children}
      </div>
    </dialog>
  );
}

export interface SecretOnceDialogProps {
  open: boolean;
  /** Newly generated secret/key to display once. Removed from the DOM when closed. */
  secret: string | null | undefined;
  title?: string;
  description?: ReactNode;
  copyLabel?: string;
  copiedLabel?: string;
  confirmLabel?: string;
  /** Optional copy callback; defaults to `navigator.clipboard.writeText`. */
  onCopy?: (secret: string) => void | Promise<void>;
  /** Called when the user confirms or dismisses the dialog. */
  onConfirm(): void;
}

function selectElementText(el: HTMLElement | null): void {
  if (!el || typeof window === 'undefined' || typeof document === 'undefined') return;
  const selection = window.getSelection?.();
  if (!selection || typeof document.createRange !== 'function') return;
  const range = document.createRange();
  range.selectNodeContents(el);
  selection.removeAllRanges();
  selection.addRange(range);
}

/**
 * Displays a newly created secret or API key once with a copy button and a
 * confirm button. Unmounts its content when closed so the secret is gone from
 * the DOM.
 */
export function SecretOnceDialog({
  open,
  secret,
  title = 'Save your new key',
  description = 'Copy this key now. You will not be able to view it again after closing.',
  copyLabel = 'Copy key',
  copiedLabel = 'Copied',
  confirmLabel = 'Done',
  onCopy,
  onConfirm,
}: SecretOnceDialogProps): ReactNode {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const secretRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open) {
      setCopied(false);
      setCopyFailed(false);
    }
  }, [open]);

  const handleClose = useCallback((): void => {
    setCopied(false);
    setCopyFailed(false);
    onConfirm();
  }, [onConfirm]);

  const handleCopy = async (): Promise<void> => {
    if (!secret) return;
    try {
      if (onCopy) {
        await onCopy(secret);
      } else if (
        typeof navigator !== 'undefined' &&
        typeof navigator.clipboard?.writeText === 'function'
      ) {
        await navigator.clipboard.writeText(secret);
      } else {
        setCopied(false);
        setCopyFailed(true);
        selectElementText(secretRef.current);
        return;
      }
      setCopyFailed(false);
      setCopied(true);
    } catch {
      // Clipboard access may be unavailable; keep the dialog open so the user can copy manually.
      setCopied(false);
      setCopyFailed(true);
      selectElementText(secretRef.current);
    }
  };

  const isVisible = Boolean(open && secret);

  return (
    <Dialog
      open={isVisible}
      onClose={handleClose}
      title={title}
      closeOnBackdropClick={false}
    >
      {description ? (
        <p className="mt-2 text-sm text-af-dark-300 dark:text-af-light-300">{description}</p>
      ) : null}
      <div
        className={cx(
          'mt-3 rounded-af border border-af-light-300 bg-af-light-secondary px-3 py-2',
          'dark:border-af-dark-300 dark:bg-af-dark-primary',
        )}
      >
        <code
          ref={secretRef}
          data-secret-once="true"
          className="block select-all break-all font-mono text-xs text-af-dark-primary dark:text-af-light-primary"
        >
          {secret}
        </code>
      </div>
      {copyFailed ? (
        <p role="alert" className="mt-2 text-xs text-af-status-error">
          Clipboard is unavailable. Please copy the key above manually.
        </p>
      ) : null}
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="secondary" onClick={handleCopy}>
          {copied ? copiedLabel : copyLabel}
        </Button>
        <Button variant="primary" onClick={handleClose}>
          {confirmLabel}
        </Button>
      </div>
    </Dialog>
  );
}
