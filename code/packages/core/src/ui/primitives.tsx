/**
 * Content-area UI primitives for `@agent-fabric/core/ui`.
 *
 * All layout containers, headers, cards, tables, toolbars, empty states, and
 * form fields use `@agent-fabric/core` tokens exclusively (`bg-af-*`, `text-af-*`,
 * `border-af-*`, `rounded-af`).
 */

'use client';

import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { cx } from './cx.js';

export interface PageLayoutProps {
  children: ReactNode;
  /** Optional fixed-width (`w-96` on desktop) right-hand assistant panel. */
  assistantPanel?: ReactNode;
  assistantLabel?: string;
  className?: string;
}

export function PageLayout({
  children,
  assistantPanel,
  assistantLabel = 'Assistant',
  className,
}: PageLayoutProps): ReactNode {
  return (
    <div
      data-component="page-layout"
      className={cx(
        'mx-auto w-full max-w-7xl px-4 py-4 text-af-dark-primary dark:text-af-light-primary md:px-6 md:py-6',
        className,
      )}
    >
      {assistantPanel ? (
        <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
          <div className="min-w-0 flex-1 space-y-6">{children}</div>
          <aside
            aria-label={assistantLabel}
            className="w-full shrink-0 rounded-af border border-af-light-200 bg-af-light-secondary p-4 text-af-dark-primary dark:border-af-dark-200 dark:bg-af-dark-secondary dark:text-af-light-primary lg:w-96"
          >
            {assistantPanel}
          </aside>
        </div>
      ) : (
        <div className="space-y-6">{children}</div>
      )}
    </div>
  );
}

export interface PageHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

export function PageHeader({ title, description, actions, className }: PageHeaderProps): ReactNode {
  return (
    <header
      data-component="page-header"
      className={cx(
        'flex flex-col gap-3 border-b border-af-light-200 pb-4 dark:border-af-dark-200 sm:flex-row sm:items-center sm:justify-between',
        className,
      )}
    >
      <div className="min-w-0">
        <h1 className="text-xl font-semibold text-af-dark-primary dark:text-af-light-primary">{title}</h1>
        {description ? (
          <p className="mt-1 text-sm text-af-dark-300 dark:text-af-light-300">{description}</p>
        ) : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

export interface SectionProps {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function Section({ title, description, actions, children, className }: SectionProps): ReactNode {
  const hasHeader = Boolean(title || description || actions);
  return (
    <section
      data-component="section"
      className={cx('space-y-3 text-af-dark-primary dark:text-af-light-primary', className)}
    >
      {hasHeader ? (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            {title ? (
              <h2 className="text-base font-semibold text-af-dark-primary dark:text-af-light-primary">{title}</h2>
            ) : null}
            {description ? (
              <p className="mt-0.5 text-sm text-af-dark-300 dark:text-af-light-300">{description}</p>
            ) : null}
          </div>
          {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export interface CardProps {
  title?: ReactNode;
  description?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function Card({ title, description, footer, children, className }: CardProps): ReactNode {
  const hasHeader = Boolean(title || description);
  return (
    <div
      data-component="card"
      className={cx(
        'rounded-af border border-af-light-200 bg-af-light-secondary text-af-dark-primary',
        'dark:border-af-dark-200 dark:bg-af-dark-secondary dark:text-af-light-primary',
        className,
      )}
    >
      {hasHeader ? (
        <div className="border-b border-af-light-200 px-4 py-3 dark:border-af-dark-200">
          {title ? (
            <h3 className="text-sm font-semibold text-af-dark-primary dark:text-af-light-primary">{title}</h3>
          ) : null}
          {description ? (
            <p className="mt-0.5 text-xs text-af-dark-300 dark:text-af-light-300">{description}</p>
          ) : null}
        </div>
      ) : null}
      <div className="p-4">{children}</div>
      {footer ? (
        <div className="border-t border-af-light-200 px-4 py-3 text-sm text-af-dark-300 dark:border-af-dark-200 dark:text-af-light-300">
          {footer}
        </div>
      ) : null}
    </div>
  );
}

export type DataTableSortDirection = 'asc' | 'desc';

export interface DataTableSort {
  key: string;
  direction: DataTableSortDirection;
}

export interface DataTableColumn<T = Record<string, unknown>> {
  key: string;
  header: ReactNode;
  sortable?: boolean;
  accessor?(row: T): string | number | boolean | null | undefined;
  render?(row: T, index: number): ReactNode;
  className?: string;
}

export interface DataTableProps<T = Record<string, unknown>> {
  columns: readonly DataTableColumn<T>[];
  rows: readonly T[];
  emptyMessage?: ReactNode;
  loading?: boolean;
  defaultSort?: DataTableSort;
  sort?: DataTableSort;
  onSortChange?(sort: DataTableSort): void;
  getRowKey?(row: T, index: number): string | number;
  className?: string;
}

function readCellValue<T>(row: T, column: DataTableColumn<T>): string | number | boolean | null | undefined {
  if (column.accessor) return column.accessor(row);
  if (row && typeof row === 'object' && column.key in row) {
    const val = (row as Record<string, unknown>)[column.key];
    if (
      typeof val === 'string' ||
      typeof val === 'number' ||
      typeof val === 'boolean' ||
      val === null ||
      val === undefined
    ) {
      return val;
    }
    return String(val);
  }
  return undefined;
}

function compareValues(
  a: string | number | boolean | null | undefined,
  b: string | number | boolean | null | undefined,
): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

export function DataTable<T = Record<string, unknown>>({
  columns,
  rows,
  emptyMessage = 'No data available.',
  loading = false,
  defaultSort,
  sort,
  onSortChange,
  getRowKey,
  className,
}: DataTableProps<T>): ReactNode {
  const [internalSort, setInternalSort] = useState<DataTableSort | undefined>(defaultSort);
  const activeSort = sort ?? internalSort;

  const toggleSort = (key: string): void => {
    const nextDirection: DataTableSortDirection =
      activeSort?.key === key && activeSort.direction === 'asc' ? 'desc' : 'asc';
    const next: DataTableSort = { key, direction: nextDirection };
    if (sort === undefined) setInternalSort(next);
    onSortChange?.(next);
  };

  const sortedRows = useMemo(() => {
    if (!activeSort) return rows;
    const col = columns.find((entry) => entry.key === activeSort.key);
    if (!col) return rows;
    const factor = activeSort.direction === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => compareValues(readCellValue(a, col), readCellValue(b, col)) * factor);
  }, [activeSort, columns, rows]);

  const colSpan = Math.max(columns.length, 1);

  return (
    <div
      data-component="data-table"
      className={cx(
        'overflow-x-auto rounded-af border border-af-light-200 bg-af-light-primary text-af-dark-primary',
        'dark:border-af-dark-200 dark:bg-af-dark-primary dark:text-af-light-primary',
        className,
      )}
    >
      <table className="w-full border-collapse text-left text-sm">
        <thead className="border-b border-af-light-200 bg-af-light-secondary dark:border-af-dark-200 dark:bg-af-dark-secondary">
          <tr>
            {columns.map((column) => {
              const sortedHere = activeSort?.key === column.key;
              const ariaSort = column.sortable
                ? sortedHere
                  ? activeSort.direction === 'asc'
                    ? 'ascending'
                    : 'descending'
                  : 'none'
                : undefined;
              return (
                <th
                  key={column.key}
                  scope="col"
                  aria-sort={ariaSort}
                  className={cx(
                    'px-3 py-2 text-xs font-semibold text-af-dark-300 dark:text-af-light-300',
                    column.className,
                  )}
                >
                  {column.sortable ? (
                    <button
                      type="button"
                      onClick={() => toggleSort(column.key)}
                      className="inline-flex items-center gap-1 rounded-af text-left font-semibold text-af-dark-primary hover:text-af-accent-600 dark:text-af-light-primary dark:hover:text-af-accent-500"
                    >
                      <span>{column.header}</span>
                      <span aria-hidden="true" className="text-[11px] text-af-dark-300 dark:text-af-light-300">
                        {sortedHere ? (activeSort.direction === 'asc' ? '↑' : '↓') : '↕'}
                      </span>
                    </button>
                  ) : (
                    column.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody className="divide-y divide-af-light-200 dark:divide-af-dark-200">
          {loading ? (
            <tr>
              <td
                colSpan={colSpan}
                role="status"
                aria-busy="true"
                className="px-3 py-6 text-center text-sm text-af-dark-300 dark:text-af-light-300"
              >
                Loading…
              </td>
            </tr>
          ) : sortedRows.length === 0 ? (
            <tr>
              <td
                colSpan={colSpan}
                className="px-3 py-6 text-center text-sm text-af-dark-300 dark:text-af-light-300"
              >
                {emptyMessage}
              </td>
            </tr>
          ) : (
            sortedRows.map((row, rowIndex) => (
              <tr
                key={getRowKey ? getRowKey(row, rowIndex) : rowIndex}
                className="hover:bg-af-light-secondary/60 dark:hover:bg-af-dark-secondary/60"
              >
                {columns.map((column) => (
                  <td key={column.key} className={cx('px-3 py-2', column.className)}>
                    {column.render ? column.render(row, rowIndex) : (readCellValue(row, column) ?? '—')}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}

export interface ToolbarProps {
  children?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

export function Toolbar({ children, actions, className }: ToolbarProps): ReactNode {
  return (
    <div
      data-component="toolbar"
      className={cx(
        'flex flex-wrap items-center justify-between gap-3 rounded-af border border-af-light-200 bg-af-light-secondary px-3 py-2 text-af-dark-primary',
        'dark:border-af-dark-200 dark:bg-af-dark-secondary dark:text-af-light-primary',
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-2">{children}</div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

export interface EmptyStateProps {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}

export function EmptyState({ icon, title, description, action, className }: EmptyStateProps): ReactNode {
  return (
    <div
      data-component="empty-state"
      className={cx(
        'flex flex-col items-center justify-center rounded-af border border-dashed border-af-light-300 bg-af-light-secondary/50 px-6 py-10 text-center',
        'text-af-dark-primary dark:border-af-dark-300 dark:bg-af-dark-secondary/50 dark:text-af-light-primary',
        className,
      )}
    >
      {icon ? (
        <div aria-hidden="true" className="mb-2 text-2xl text-af-dark-300 dark:text-af-light-300">
          {icon}
        </div>
      ) : null}
      <h3 className="text-sm font-semibold text-af-dark-primary dark:text-af-light-primary">{title}</h3>
      {description ? (
        <p className="mt-1 max-w-md text-sm text-af-dark-300 dark:text-af-light-300">{description}</p>
      ) : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

export interface FormFieldProps {
  label: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  error?: ReactNode;
  required?: boolean;
  children: ReactNode;
  className?: string;
}

export function FormField({
  label,
  htmlFor,
  hint,
  error,
  required = false,
  children,
  className,
}: FormFieldProps): ReactNode {
  return (
    <div data-component="form-field" className={cx('space-y-1.5', className)}>
      <label
        htmlFor={htmlFor}
        className="block text-sm font-medium text-af-dark-primary dark:text-af-light-primary"
      >
        {label}
        {required ? (
          <span aria-hidden="true" className="ml-0.5 text-af-status-error">
            *
          </span>
        ) : null}
      </label>
      {children}
      {error ? (
        <p role="alert" className="text-xs text-af-status-error">
          {error}
        </p>
      ) : hint ? (
        <p className="text-xs text-af-dark-300 dark:text-af-light-300">{hint}</p>
      ) : null}
    </div>
  );
}
