/**
 * Toast notifications for `@agent-fabric/core/ui` (docs/ARCHITECTURE.md §2.8).
 *
 * `toast()` writes to a module-level store that the one `<Toaster />` in
 * `ServiceDocument` reads, so callers need no provider or hook.
 */

'use client';

import { useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { cx } from './cx.js';

export type ToastVariant = 'success' | 'error' | 'info';

export interface ToastOptions {
  /** Defaults to `info`. */
  variant?: ToastVariant;
  /** Milliseconds on screen; `0` keeps the toast until dismissed. Defaults to 4000. */
  duration?: number;
  /** A toast with the same id is replaced instead of stacked. */
  id?: string;
}

export interface ToastItem {
  id: string;
  message: ReactNode;
  variant: ToastVariant;
  duration: number;
}

const DEFAULT_DURATION = 4000;
const EMPTY: readonly ToastItem[] = [];

let items = EMPTY;
let nextId = 0;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();

function publish(next: readonly ToastItem[]): void {
  items = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function stopTimer(id: string): void {
  clearTimeout(timers.get(id));
  timers.delete(id);
}

/** Removes one toast, or every toast when no id is given. */
export function dismissToast(id?: string): void {
  if (id === undefined) {
    for (const key of [...timers.keys()]) stopTimer(key);
    publish(EMPTY);
    return;
  }
  stopTimer(id);
  publish(items.filter((item) => item.id !== id));
}

function show(message: ReactNode, options: ToastOptions = {}): string {
  const { variant = 'info', duration = DEFAULT_DURATION, id = `af-toast-${++nextId}` } = options;
  // On the server the store would be shared by every request.
  if (typeof window === 'undefined') return id;

  stopTimer(id);
  const item: ToastItem = { id, message, variant, duration };
  publish(items.some((entry) => entry.id === id)
    ? items.map((entry) => (entry.id === id ? item : entry))
    : [...items, item]);
  if (duration > 0) timers.set(id, setTimeout(() => dismissToast(id), duration));
  return id;
}

type VariantOptions = Omit<ToastOptions, 'variant'>;

/** Shows a notification and returns its id for `dismissToast`. */
export const toast = Object.assign(show, {
  success: (message: ReactNode, options?: VariantOptions): string => show(message, { ...options, variant: 'success' }),
  error: (message: ReactNode, options?: VariantOptions): string => show(message, { ...options, variant: 'error' }),
  info: (message: ReactNode, options?: VariantOptions): string => show(message, { ...options, variant: 'info' }),
});

const TONE: Record<ToastVariant, string> = {
  success: 'border-l-af-status-success',
  error: 'border-l-af-status-error',
  info: 'border-l-af-status-info',
};

/** The notification region; `ServiceDocument` already mounts it. */
export function Toaster(): ReactNode {
  const toasts = useSyncExternalStore(subscribe, () => items, () => EMPTY);
  // The live region stays mounted while empty, or screen readers miss the first toast.
  return (
    <div
      role="status"
      aria-live="polite"
      data-component="toaster"
      className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2"
    >
      {toasts.map((item) => (
        <div
          key={item.id}
          data-toast=""
          data-variant={item.variant}
          className={cx(
            'pointer-events-auto flex items-start gap-3 rounded-af border border-l-4 px-4 py-3 text-sm shadow-lg',
            'border-af-light-200 bg-af-light-secondary text-af-dark-primary',
            'dark:border-af-dark-200 dark:bg-af-dark-secondary dark:text-af-light-primary',
            TONE[item.variant],
          )}
        >
          <div data-toast-message="" className="min-w-0 flex-1 break-words">
            {item.message}
          </div>
          <button
            type="button"
            aria-label="Dismiss notification"
            className="shrink-0 text-af-dark-300 hover:text-af-dark-primary dark:text-af-light-300 dark:hover:text-af-light-primary"
            onClick={() => dismissToast(item.id)}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
      ))}
    </div>
  );
}
