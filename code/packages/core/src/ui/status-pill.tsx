/**
 * Status pill for `@agent-fabric/core/ui` (docs/ARCHITECTURE.md §2.8).
 *
 * A small colour-coded label used across the suite for health/state badges.
 */

import type { ReactNode } from 'react';
import { cx } from './cx.js';
import type { StatusKind } from '../tailwind/tokens.js';

const TONE: Record<StatusKind, string> = {
  success: 'bg-af-status-success/15 text-af-status-success border-af-status-success/30',
  warning: 'bg-af-status-warning/15 text-af-status-warning border-af-status-warning/30',
  error: 'bg-af-status-error/15 text-af-status-error border-af-status-error/30',
  info: 'bg-af-status-info/15 text-af-status-info border-af-status-info/30',
};

export interface StatusPillProps {
  status: StatusKind;
  children: ReactNode;
  className?: string;
  /** Show a leading dot. Defaults to `true`. */
  dot?: boolean;
}

export function StatusPill({ status, children, className, dot = true }: StatusPillProps): ReactNode {
  return (
    <span
      data-status={status}
      className={cx(
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium',
        TONE[status],
        className,
      )}
    >
      {dot ? <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" /> : null}
      {children}
    </span>
  );
}
