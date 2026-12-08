/**
 * Split workspace layout for `@agent-fabric/core/ui` (docs/ARCHITECTURE.md §2.8).
 *
 * A chat pane + a domain canvas intended to be rendered as the children of
 * {@link AppShell}. Desktop shows two columns; mobile stacks the chat above the
 * canvas. Keeping the shell separate avoids nesting a second sidebar when a
 * service (e.g. `af-template`) already owns the root layout.
 */

'use client';

import type { ReactNode } from 'react';
import { cx } from './cx.js';

export interface SplitWorkspaceProps {
  /** Streaming chat pane (typically {@link AssistantChat}). */
  chat: ReactNode;
  /** Domain-specific canvas (tables, forms, generated widgets, …). */
  canvas: ReactNode;
  /** Chat column basis on desktop. Defaults to `380px`. */
  chatWidth?: string;
  chatLabel?: string;
  canvasLabel?: string;
  className?: string;
}

export function SplitWorkspace({
  chat,
  canvas,
  chatWidth = '380px',
  chatLabel = 'Assistant',
  canvasLabel = 'Workspace',
  className,
}: SplitWorkspaceProps): ReactNode {
  return (
    <div
      className={cx('flex h-full min-h-0 flex-col gap-3 text-af-dark-primary dark:text-af-light-primary lg:flex-row', className)}
      data-component="split-workspace"
    >
      <section
        aria-label={chatLabel}
        className="flex min-h-[320px] shrink-0 flex-col lg:min-h-0"
        style={{ flexBasis: chatWidth }}
      >
        {chat}
      </section>
      <section
        aria-label={canvasLabel}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto rounded-af border border-af-light-200 p-3 text-af-dark-primary dark:border-af-dark-200 dark:text-af-light-primary"
      >
        {canvas}
      </section>
    </div>
  );
}