/**
 * Content-area UI primitives for `@agent-fabric/core/ui`.
 *
 * All layout containers, headers, cards, tables, toolbars, empty states, and
 * form fields use `@agent-fabric/core` tokens exclusively (`bg-af-*`, `text-af-*`,
 * `border-af-*`, `rounded-af`).
 */

'use client';

import { cloneElement, isValidElement, useId, useMemo, useRef, useState } from 'react';
import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  KeyboardEvent,
  ReactNode,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from 'react';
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
        'mx-auto w-full max-w-7xl text-af-dark-primary dark:text-af-light-primary',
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

interface FormFieldChildProps {
  id?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean | 'true' | 'false' | 'grammar' | 'spelling';
}

function isDirectFormControl(type: unknown): boolean {
  return (
    type === 'input' ||
    type === 'select' ||
    type === 'textarea' ||
    type === Input ||
    type === Select ||
    type === Textarea
  );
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
  const childElement = isValidElement<FormFieldChildProps>(children) ? children : null;
  const childProps = childElement?.props;
  const { fieldId, errorId, hintId, describedBy } = useFieldMeta(
    htmlFor ?? childProps?.id,
    error,
    hint,
    childProps?.['aria-describedby'],
  );
  const shouldEnhanceChild =
    childElement !== null &&
    (htmlFor === undefined || childProps?.id !== undefined || isDirectFormControl(childElement.type));
  const enhancedChild = shouldEnhanceChild
    ? cloneElement(childElement, {
        id: childProps?.id ?? fieldId,
        'aria-describedby': describedBy,
        'aria-invalid': error ? true : childProps?.['aria-invalid'],
      })
    : children;

  return (
    <div data-component="form-field" className={cx('space-y-1.5', className)}>
      <label
        htmlFor={fieldId}
        className="block text-sm font-medium text-af-dark-primary dark:text-af-light-primary"
      >
        {label}
        {required ? (
          <span aria-hidden="true" className="ml-0.5 text-af-status-error">
            *
          </span>
        ) : null}
      </label>
      {enhancedChild}
      {error ? (
        <p id={errorId} role="alert" className="text-xs text-af-status-error">
          {error}
        </p>
      ) : hint ? (
        <p id={hintId} className="text-xs text-af-dark-300 dark:text-af-light-300">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export type ButtonVariant = 'primary' | 'secondary' | 'danger';
export type ButtonSize = 'sm' | 'md';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Disables interaction and shows a loading spinner. */
  busy?: boolean;
}

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-af-accent-filled text-white hover:brightness-90',
  secondary:
    'border border-af-light-300 bg-af-light-primary text-af-dark-primary hover:border-af-accent-500 dark:border-af-dark-300 dark:bg-af-dark-primary dark:text-af-light-primary',
  danger: 'bg-af-status-danger text-white hover:brightness-90',
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
  sm: 'px-2.5 py-1 text-xs',
  md: 'px-3 py-1.5 text-sm',
};

/** Native button with `primary`, `secondary`, and `danger` variants plus `busy` state. */
export function Button({
  variant = 'primary',
  size = 'md',
  busy = false,
  disabled = false,
  type = 'button',
  children,
  className,
  ...rest
}: ButtonProps): ReactNode {
  return (
    <button
      {...rest}
      type={type}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      data-component="button"
      data-variant={variant}
      className={cx(
        'inline-flex items-center justify-center gap-2 rounded-af font-medium transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent-500',
        'disabled:cursor-not-allowed disabled:opacity-60',
        BUTTON_VARIANTS[variant],
        BUTTON_SIZES[size],
        className,
      )}
    >
      {busy ? (
        <span
          aria-hidden="true"
          data-spinner="true"
          className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent"
        />
      ) : null}
      {children}
    </button>
  );
}

interface FieldMeta {
  fieldId: string;
  errorId: string | undefined;
  hintId: string | undefined;
  describedBy: string | undefined;
}

function useFieldMeta(id?: string, error?: ReactNode, hint?: ReactNode, ariaDescribedBy?: string): FieldMeta {
  const generatedId = useId();
  const fieldId = id ?? generatedId;
  const errorId = error ? `${fieldId}-error` : undefined;
  const hintId = !error && hint ? `${fieldId}-hint` : undefined;
  const describedBy = cx(ariaDescribedBy, errorId, hintId) || undefined;
  return { fieldId, errorId, hintId, describedBy };
}

function fieldControlClass(hasError: boolean, className?: string): string {
  return cx(
    'w-full rounded-af border bg-af-light-primary px-3 py-1.5 text-sm text-af-dark-primary',
    'placeholder:text-af-dark-300 dark:bg-af-dark-primary dark:text-af-light-primary dark:placeholder:text-af-light-300',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent-500',
    'disabled:cursor-not-allowed disabled:opacity-60',
    hasError ? 'border-af-status-error' : 'border-af-light-300 dark:border-af-dark-300',
    className,
  );
}

function FieldChrome({
  label,
  fieldId,
  required,
  error,
  errorId,
  hint,
  hintId,
  className,
  children,
}: {
  label?: ReactNode;
  fieldId: string;
  required?: boolean;
  error?: ReactNode;
  errorId?: string;
  hint?: ReactNode;
  hintId?: string;
  className?: string;
  children: ReactNode;
}): ReactNode {
  return (
    <div className={cx('space-y-1.5', className)}>
      {label ? (
        <label
          htmlFor={fieldId}
          className="block text-sm font-medium text-af-dark-primary dark:text-af-light-primary"
        >
          {label}
          {required ? (
            <span aria-hidden="true" className="ml-0.5 text-af-status-error">
              *
            </span>
          ) : null}
        </label>
      ) : null}
      {children}
      {error ? (
        <p id={errorId} role="alert" className="text-xs text-af-status-error">
          {error}
        </p>
      ) : hint ? (
        <p id={hintId} className="text-xs text-af-dark-300 dark:text-af-light-300">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  wrapperClassName?: string;
}

/** Native text input with linked label, hint, and announced error text. */
export function Input({
  label,
  hint,
  error,
  required = false,
  id,
  className,
  wrapperClassName,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  ...rest
}: InputProps): ReactNode {
  const { fieldId, errorId, hintId, describedBy } = useFieldMeta(id, error, hint, ariaDescribedBy);

  return (
    <FieldChrome
      label={label}
      fieldId={fieldId}
      required={required}
      error={error}
      errorId={errorId}
      hint={hint}
      hintId={hintId}
      className={wrapperClassName}
    >
      <input
        {...rest}
        id={fieldId}
        required={required}
        aria-invalid={error ? true : ariaInvalid}
        aria-describedby={describedBy}
        data-component="input"
        className={fieldControlClass(Boolean(error), className)}
      />
    </FieldChrome>
  );
}

export interface SelectOption {
  value: string;
  label: ReactNode;
  disabled?: boolean;
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  options?: readonly SelectOption[];
  wrapperClassName?: string;
}

/** Native select control with linked label, hint, and announced error text. */
export function Select({
  label,
  hint,
  error,
  options,
  children,
  required = false,
  id,
  className,
  wrapperClassName,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  ...rest
}: SelectProps): ReactNode {
  const { fieldId, errorId, hintId, describedBy } = useFieldMeta(id, error, hint, ariaDescribedBy);

  return (
    <FieldChrome
      label={label}
      fieldId={fieldId}
      required={required}
      error={error}
      errorId={errorId}
      hint={hint}
      hintId={hintId}
      className={wrapperClassName}
    >
      <select
        {...rest}
        id={fieldId}
        required={required}
        aria-invalid={error ? true : ariaInvalid}
        aria-describedby={describedBy}
        data-component="select"
        className={fieldControlClass(Boolean(error), className)}
      >
        {options
          ? options.map((opt) => (
              <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                {opt.label}
              </option>
            ))
          : children}
      </select>
    </FieldChrome>
  );
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  wrapperClassName?: string;
}

/** Native textarea with linked label, hint, and announced error text. */
export function Textarea({
  label,
  hint,
  error,
  required = false,
  id,
  className,
  wrapperClassName,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  ...rest
}: TextareaProps): ReactNode {
  const { fieldId, errorId, hintId, describedBy } = useFieldMeta(id, error, hint, ariaDescribedBy);

  return (
    <FieldChrome
      label={label}
      fieldId={fieldId}
      required={required}
      error={error}
      errorId={errorId}
      hint={hint}
      hintId={hintId}
      className={wrapperClassName}
    >
      <textarea
        {...rest}
        id={fieldId}
        required={required}
        aria-invalid={error ? true : ariaInvalid}
        aria-describedby={describedBy}
        data-component="textarea"
        className={fieldControlClass(Boolean(error), className)}
      />
    </FieldChrome>
  );
}

export interface SwitchProps {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?(checked: boolean): void;
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  disabled?: boolean;
  required?: boolean;
  id?: string;
  name?: string;
  className?: string;
  'aria-label'?: string;
}

/** Accessible toggle switch built on a native `<button role="switch">` with linked label and error text. */
export function Switch({
  checked,
  defaultChecked = false,
  onCheckedChange,
  label,
  hint,
  error,
  disabled = false,
  required = false,
  id,
  name,
  className,
  'aria-label': ariaLabel,
}: SwitchProps): ReactNode {
  const [internalChecked, setInternalChecked] = useState<boolean>(defaultChecked);
  const isChecked = checked ?? internalChecked;
  const { fieldId, errorId, hintId, describedBy } = useFieldMeta(id, error, hint);

  const toggle = (): void => {
    if (disabled) return;
    const next = !isChecked;
    if (checked === undefined) setInternalChecked(next);
    onCheckedChange?.(next);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      toggle();
    }
  };

  return (
    <div className={cx('space-y-1', className)}>
      <div className="flex items-center gap-2.5">
        <button
          id={fieldId}
          name={name}
          type="button"
          role="switch"
          aria-checked={isChecked}
          aria-required={required || undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          aria-label={ariaLabel}
          disabled={disabled}
          onClick={toggle}
          onKeyDown={handleKeyDown}
          data-component="switch"
          data-state={isChecked ? 'checked' : 'unchecked'}
          className={cx(
            'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent-500',
            'disabled:cursor-not-allowed disabled:opacity-60',
            isChecked
              ? 'border-af-accent-500 bg-af-accent-500'
              : 'border-af-light-300 bg-af-light-200 dark:border-af-dark-300 dark:bg-af-dark-200',
          )}
        >
          <span
            aria-hidden="true"
            className={cx(
              'inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform',
              isChecked ? 'translate-x-4' : 'translate-x-0.5',
            )}
          />
        </button>
        {label ? (
          <label
            htmlFor={fieldId}
            className={cx(
              'text-sm font-medium text-af-dark-primary dark:text-af-light-primary',
              disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
            )}
          >
            {label}
            {required ? (
              <span aria-hidden="true" className="ml-0.5 text-af-status-error">
                *
              </span>
            ) : null}
          </label>
        ) : null}
      </div>
      {error ? (
        <p id={errorId} role="alert" className="text-xs text-af-status-error">
          {error}
        </p>
      ) : hint ? (
        <p id={hintId} className="text-xs text-af-dark-300 dark:text-af-light-300">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export interface TabItem {
  id: string;
  label: ReactNode;
  content: ReactNode;
  disabled?: boolean;
}

export interface TabsProps {
  tabs: readonly TabItem[];
  activeId?: string;
  defaultTabId?: string;
  onTabChange?(id: string): void;
  label?: string;
  className?: string;
}

/** Keyboard-navigable WAI-ARIA tablist and tabpanel primitive. */
export function Tabs({
  tabs,
  activeId,
  defaultTabId,
  onTabChange,
  label = 'Tabs',
  className,
}: TabsProps): ReactNode {
  const baseId = useId();
  const firstEnabled = tabs.find((tab) => !tab.disabled)?.id ?? tabs[0]?.id ?? '';
  const [internalId, setInternalId] = useState<string>(defaultTabId ?? firstEnabled);
  const currentId = activeId ?? internalId;
  const activeTab = tabs.find((tab) => tab.id === currentId) ?? tabs[0];
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const selectTab = (id: string): void => {
    if (activeId === undefined) setInternalId(id);
    onTabChange?.(id);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number): void => {
    const enabledIndices = tabs
      .map((tab, idx) => (tab.disabled ? -1 : idx))
      .filter((idx) => idx !== -1);
    if (enabledIndices.length === 0) return;

    const pos = enabledIndices.indexOf(currentIndex);
    let targetIndex: number | undefined;

    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      targetIndex = enabledIndices[(pos + 1) % enabledIndices.length];
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      targetIndex = enabledIndices[(pos - 1 + enabledIndices.length) % enabledIndices.length];
    } else if (event.key === 'Home') {
      targetIndex = enabledIndices[0];
    } else if (event.key === 'End') {
      targetIndex = enabledIndices[enabledIndices.length - 1];
    }

    if (targetIndex === undefined) return;
    event.preventDefault();
    const nextTab = tabs[targetIndex];
    if (!nextTab) return;
    selectTab(nextTab.id);
    tabRefs.current[nextTab.id]?.focus();
  };

  return (
    <div data-component="tabs" className={cx('space-y-3', className)}>
      <div
        role="tablist"
        aria-label={label}
        className="flex flex-wrap gap-1 border-b border-af-light-200 dark:border-af-dark-200"
      >
        {tabs.map((tab, index) => {
          const isActive = tab.id === activeTab?.id;
          return (
            <button
              key={tab.id}
              ref={(el) => {
                tabRefs.current[tab.id] = el;
              }}
              type="button"
              role="tab"
              id={`${baseId}-tab-${tab.id}`}
              aria-selected={isActive}
              aria-controls={`${baseId}-panel-${tab.id}`}
              tabIndex={isActive ? 0 : -1}
              disabled={tab.disabled}
              onClick={() => selectTab(tab.id)}
              onKeyDown={(event) => handleKeyDown(event, index)}
              className={cx(
                '-mb-px border-b-2 px-3 py-2 text-sm transition-colors',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent-500',
                'disabled:cursor-not-allowed disabled:opacity-50',
                isActive
                  ? 'border-af-accent-500 font-medium text-af-accent-600 dark:text-af-accent-500'
                  : 'border-transparent text-af-dark-300 hover:text-af-dark-primary dark:text-af-light-300 dark:hover:text-af-light-primary',
              )}
            >
              {tab.label}
            </button>
          );
        })}
      </div>
      {activeTab ? (
        <div
          role="tabpanel"
          id={`${baseId}-panel-${activeTab.id}`}
          aria-labelledby={`${baseId}-tab-${activeTab.id}`}
          tabIndex={0}
          className="text-af-dark-primary dark:text-af-light-primary focus-visible:outline-none"
        >
          {activeTab.content}
        </div>
      ) : null}
    </div>
  );
}

export type RequestStateKind = 'loading' | 'empty' | 'error' | 'no-access' | 'ready';

export interface RequestStateProps {
  /** Explicit state override. When omitted, derived from `error`, `noAccess`, `loading`, and `empty`. */
  state?: RequestStateKind;
  loading?: boolean;
  empty?: boolean;
  error?: ReactNode | Error | null | false;
  noAccess?: boolean;
  onRetry?(): void;
  retryLabel?: string;
  loadingLabel?: ReactNode;
  emptyTitle?: ReactNode;
  emptyDescription?: ReactNode;
  emptyAction?: ReactNode;
  errorTitle?: ReactNode;
  noAccessTitle?: ReactNode;
  noAccessDescription?: ReactNode;
  children?: ReactNode;
  className?: string;
}

/** Unified async state container covering `loading`, `empty`, `error` (with retry), and `no-access`. */
export function RequestState({
  state,
  loading = false,
  empty = false,
  error,
  noAccess = false,
  onRetry,
  retryLabel = 'Retry',
  loadingLabel = 'Loading…',
  emptyTitle = 'Nothing here yet',
  emptyDescription,
  emptyAction,
  errorTitle = 'Something went wrong',
  noAccessTitle = 'Access denied',
  noAccessDescription = 'You do not have permission to view this content.',
  children,
  className,
}: RequestStateProps): ReactNode {
  const hasError = state === 'error' || (state === undefined && Boolean(error));
  if (hasError) {
    const errorMessage = error instanceof Error ? error.message : error || null;
    return (
      <div
        data-component="request-state"
        data-state="error"
        role="alert"
        className={cx(
          'flex flex-col items-center justify-center rounded-af border border-af-status-error/30 bg-af-status-error/10 px-6 py-8 text-center',
          'text-af-dark-primary dark:text-af-light-primary',
          className,
        )}
      >
        <h3 className="text-sm font-semibold text-af-status-error">{errorTitle}</h3>
        {errorMessage ? (
          <p className="mt-1 max-w-md text-sm text-af-dark-300 dark:text-af-light-300">{errorMessage}</p>
        ) : null}
        {onRetry ? (
          <div className="mt-4">
            <Button variant="secondary" onClick={onRetry}>
              {retryLabel}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  const isNoAccess = state === 'no-access' || (state === undefined && noAccess);
  if (isNoAccess) {
    return (
      <div
        data-component="request-state"
        data-state="no-access"
        className={cx(
          'flex flex-col items-center justify-center rounded-af border border-af-light-200 bg-af-light-secondary px-6 py-8 text-center',
          'text-af-dark-primary dark:border-af-dark-200 dark:bg-af-dark-secondary dark:text-af-light-primary',
          className,
        )}
      >
        <h3 className="text-sm font-semibold text-af-dark-primary dark:text-af-light-primary">{noAccessTitle}</h3>
        {noAccessDescription ? (
          <p className="mt-1 max-w-md text-sm text-af-dark-300 dark:text-af-light-300">{noAccessDescription}</p>
        ) : null}
      </div>
    );
  }

  const isLoading = state === 'loading' || (state === undefined && loading);
  if (isLoading) {
    return (
      <div
        data-component="request-state"
        data-state="loading"
        role="status"
        aria-busy="true"
        className={cx(
          'flex flex-col items-center justify-center gap-3 rounded-af border border-af-light-200 bg-af-light-secondary/50 px-6 py-8 text-center',
          'text-af-dark-300 dark:border-af-dark-200 dark:bg-af-dark-secondary/50 dark:text-af-light-300',
          className,
        )}
      >
        <span
          aria-hidden="true"
          data-spinner="true"
          className="h-5 w-5 animate-spin rounded-full border-2 border-af-accent-500 border-t-transparent"
        />
        <span className="text-sm">{loadingLabel}</span>
      </div>
    );
  }

  const isEmpty = state === 'empty' || (state === undefined && empty);
  if (isEmpty) {
    return (
      <div data-component="request-state" data-state="empty" className={className}>
        <EmptyState title={emptyTitle} description={emptyDescription} action={emptyAction} />
      </div>
    );
  }

  return children ?? null;
}
