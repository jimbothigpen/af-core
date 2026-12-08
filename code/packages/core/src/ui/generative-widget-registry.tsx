/**
 * Generative widget registry for `@agent-fabric/core/ui` (docs/ARCHITECTURE.md §2.8).
 *
 * Agents emit structured, declarative widgets instead of untrusted HTML. The
 * registry renders a fixed set of safe primitives — cards, tables, charts,
 * forms, and `ConfirmDialog` actions — and falls back to a plain notice for
 * unknown kinds. No widget ever injects raw HTML.
 */

'use client';

import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ConfirmDialog } from './confirm-dialog.js';
import { cx } from './cx.js';

export interface GenerativeWidgetAction {
  widgetId?: string;
  kind: string;
  value?: unknown;
}

export interface GenerativeWidgetContext {
  onAction?(action: GenerativeWidgetAction): void;
}

export interface CardWidget {
  kind: 'card';
  id?: string;
  title: string;
  body?: string;
  footer?: string;
  actions?: Array<{ id: string; label: string }>;
}

export interface TableWidget {
  kind: 'table';
  id?: string;
  title?: string;
  columns: string[];
  rows: Array<Array<string | number | boolean | null>>;
}

export interface ChartDatum {
  label: string;
  value: number;
}

export interface ChartWidget {
  kind: 'chart';
  id?: string;
  title?: string;
  chartType?: 'bar';
  data: ChartDatum[];
}

export interface FormField {
  name: string;
  label: string;
  type?: 'text' | 'number' | 'email' | 'password' | 'textarea';
  required?: boolean;
  placeholder?: string;
}

export interface FormWidget {
  kind: 'form';
  id?: string;
  title?: string;
  submitLabel?: string;
  fields: FormField[];
}

export interface ConfirmWidget {
  kind: 'confirm';
  id?: string;
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

export type GenerativeWidget = CardWidget | TableWidget | ChartWidget | FormWidget | ConfirmWidget;
export type GenerativeWidgetKind = GenerativeWidget['kind'];

export type GenerativeWidgetRenderer<W extends GenerativeWidget = GenerativeWidget> = (
  widget: W,
  context: GenerativeWidgetContext,
) => ReactNode;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isFormField(value: unknown): value is FormField {
  return isRecord(value) && typeof value.name === 'string' && typeof value.label === 'string';
}

function isChartDatum(value: unknown): value is ChartDatum {
  return isRecord(value) && typeof value.label === 'string' && typeof value.value === 'number';
}

/** Structural guard for an agent-emitted widget payload. */
export function isGenerativeWidget(value: unknown): value is GenerativeWidget {
  if (!isRecord(value) || typeof value.kind !== 'string') return false;
  switch (value.kind) {
    case 'card':
      return typeof value.title === 'string';
    case 'table':
      return (
        isStringArray(value.columns) &&
        Array.isArray(value.rows) &&
        value.rows.every((row) => Array.isArray(row))
      );
    case 'chart':
      return Array.isArray(value.data) && value.data.every(isChartDatum);
    case 'form':
      return Array.isArray(value.fields) && value.fields.every(isFormField);
    case 'confirm':
      return typeof value.title === 'string';
    default:
      return false;
  }
}

/** Filters a raw array of agent output down to valid widgets. */
export function parseGenerativeWidgets(value: unknown): GenerativeWidget[] {
  if (!Array.isArray(value)) return isGenerativeWidget(value) ? [value] : [];
  return value.filter(isGenerativeWidget);
}

/** Registry mapping widget kinds to safe renderers. */
export class GenerativeWidgetRegistry {
  private readonly renderers = new Map<string, GenerativeWidgetRenderer>();

  constructor(initial?: Iterable<readonly [string, GenerativeWidgetRenderer]>) {
    if (initial) for (const [kind, renderer] of initial) this.register(kind, renderer);
  }

  register(kind: string, renderer: GenerativeWidgetRenderer): this {
    this.renderers.set(kind, renderer);
    return this;
  }

  has(kind: string): boolean {
    return this.renderers.has(kind);
  }

  /** Renders a widget, falling back to a safe notice for unknown kinds. */
  render(widget: GenerativeWidget, context: GenerativeWidgetContext = {}): ReactNode {
    const renderer = this.renderers.get(widget.kind);
    if (!renderer) {
      return (
        <div className="rounded-af border border-dashed border-af-light-300 p-3 text-xs text-af-dark-300 dark:border-af-dark-300 dark:text-af-light-300">
          Unsupported widget: {widget.kind}
        </div>
      );
    }
    return renderer(widget, context);
  }
}

function CardView({ widget, context }: { widget: CardWidget; context: GenerativeWidgetContext }): ReactNode {
  return (
    <article className="rounded-af border border-af-light-200 p-3 text-af-dark-primary dark:border-af-dark-200 dark:text-af-light-primary">
      <h3 className="text-sm font-semibold">{widget.title}</h3>
      {widget.body ? <p className="mt-1 whitespace-pre-wrap text-sm text-af-dark-300 dark:text-af-light-300">{widget.body}</p> : null}
      {widget.footer ? <p className="mt-2 text-xs text-af-dark-300 dark:text-af-light-300">{widget.footer}</p> : null}
      {widget.actions && widget.actions.length > 0 ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {widget.actions.map((action) => (
            <button
              key={action.id}
              type="button"
              onClick={() => context.onAction?.({ widgetId: widget.id, kind: 'card', value: action.id })}
              className="rounded-af border border-af-light-300 px-2.5 py-1 text-xs text-af-dark-primary dark:border-af-dark-300 dark:text-af-light-primary"
            >
              {action.label}
            </button>
          ))}
        </div>
      ) : null}
    </article>
  );
}

function TableView({ widget }: { widget: TableWidget }): ReactNode {
  return (
    <div className="overflow-x-auto rounded-af border border-af-light-200 text-af-dark-primary dark:border-af-dark-200 dark:text-af-light-primary">
      {widget.title ? <p className="border-b border-af-light-200 px-3 py-2 text-sm font-semibold dark:border-af-dark-200">{widget.title}</p> : null}
      <table className="w-full text-left text-sm">
        <thead>
          <tr>
            {widget.columns.map((column) => (
              <th key={column} className="border-b border-af-light-200 px-3 py-1.5 font-medium dark:border-af-dark-200">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {widget.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, cellIndex) => (
                <td key={cellIndex} className="border-b border-af-light-200 px-3 py-1.5 dark:border-af-dark-200">
                  {cell === null ? '—' : String(cell)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ChartView({ widget }: { widget: ChartWidget }): ReactNode {
  const max = Math.max(1, ...widget.data.map((datum) => Math.abs(datum.value)));
  return (
    <figure className="rounded-af border border-af-light-200 p-3 text-af-dark-primary dark:border-af-dark-200 dark:text-af-light-primary" role="img" aria-label={widget.title ?? 'Chart'}>
      {widget.title ? <figcaption className="mb-2 text-sm font-semibold">{widget.title}</figcaption> : null}
      <ul className="space-y-1">
        {widget.data.map((datum) => (
          <li key={datum.label} className="flex items-center gap-2 text-xs">
            <span className="w-24 truncate text-af-dark-300 dark:text-af-light-300">{datum.label}</span>
            <span className="h-2 flex-1 overflow-hidden rounded-af bg-af-light-200 dark:bg-af-dark-300">
              <span
                className="block h-full bg-af-accent-500"
                style={{ width: `${Math.round((Math.abs(datum.value) / max) * 100)}%` }}
              />
            </span>
            <span className="w-10 text-right font-mono">{datum.value}</span>
          </li>
        ))}
      </ul>
    </figure>
  );
}

function FormView({ widget, context }: { widget: FormWidget; context: GenerativeWidgetContext }): ReactNode {
  const [values, setValues] = useState<Record<string, string>>({});
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    context.onAction?.({ widgetId: widget.id, kind: 'form', value: values });
  };
  return (
    <form onSubmit={submit} className="space-y-2 rounded-af border border-af-light-200 p-3 text-af-dark-primary dark:border-af-dark-200 dark:text-af-light-primary">
      {widget.title ? <p className="text-sm font-semibold">{widget.title}</p> : null}
      {widget.fields.map((field) => (
        <label key={field.name} className="block text-xs">
          <span className="mb-1 block text-af-dark-300 dark:text-af-light-300">{field.label}</span>
          {field.type === 'textarea' ? (
            <textarea
              name={field.name}
              required={field.required}
              placeholder={field.placeholder}
              value={values[field.name] ?? ''}
              onChange={(event) => setValues((current) => ({ ...current, [field.name]: event.target.value }))}
              className="w-full rounded-af border border-af-light-200 bg-transparent px-2 py-1.5 text-af-dark-primary dark:border-af-dark-200 dark:text-af-light-primary"
            />
          ) : (
            <input
              name={field.name}
              type={field.type ?? 'text'}
              required={field.required}
              placeholder={field.placeholder}
              value={values[field.name] ?? ''}
              onChange={(event) => setValues((current) => ({ ...current, [field.name]: event.target.value }))}
              className="w-full rounded-af border border-af-light-200 bg-transparent px-2 py-1.5 text-af-dark-primary dark:border-af-dark-200 dark:text-af-light-primary"
            />
          )}
        </label>
      ))}
      <button type="submit" className="rounded-af bg-af-accent-500 px-3 py-1.5 text-xs font-medium text-white">
        {widget.submitLabel ?? 'Submit'}
      </button>
    </form>
  );
}

function ConfirmView({ widget, context }: { widget: ConfirmWidget; context: GenerativeWidgetContext }): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-af border border-af-light-200 p-3 text-af-dark-primary dark:border-af-dark-200 dark:text-af-light-primary">
      <p className="text-sm font-semibold">{widget.title}</p>
      {widget.message ? <p className="mt-1 text-xs text-af-dark-300 dark:text-af-light-300">{widget.message}</p> : null}
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mt-2 rounded-af bg-af-accent-500 px-3 py-1.5 text-xs font-medium text-white"
      >
        {widget.confirmLabel ?? 'Review'}
      </button>
      <ConfirmDialog
        open={open}
        title={widget.title}
        confirmLabel={widget.confirmLabel ?? 'Confirm'}
        cancelLabel={widget.cancelLabel ?? 'Cancel'}
        destructive={widget.destructive === true}
        onConfirm={() => {
          setOpen(false);
          context.onAction?.({ widgetId: widget.id, kind: 'confirm', value: true });
        }}
        onCancel={() => setOpen(false)}
      >
        {widget.message}
      </ConfirmDialog>
    </div>
  );
}

/** Registry pre-loaded with the five safe built-in renderers. */
export function createGenerativeWidgetRegistry(): GenerativeWidgetRegistry {
  return new GenerativeWidgetRegistry([
    ['card', (widget, context) => <CardView widget={widget as CardWidget} context={context} />],
    ['table', (widget) => <TableView widget={widget as TableWidget} />],
    ['chart', (widget) => <ChartView widget={widget as ChartWidget} />],
    ['form', (widget, context) => <FormView widget={widget as FormWidget} context={context} />],
    ['confirm', (widget, context) => <ConfirmView widget={widget as ConfirmWidget} context={context} />],
  ]);
}

let defaultRegistry: GenerativeWidgetRegistry | undefined;

/** Shared default registry (lazily created). */
export function getDefaultGenerativeWidgetRegistry(): GenerativeWidgetRegistry {
  defaultRegistry ??= createGenerativeWidgetRegistry();
  return defaultRegistry;
}

export interface GenerativeWidgetViewProps {
  widget: GenerativeWidget;
  registry?: GenerativeWidgetRegistry;
  onAction?(action: GenerativeWidgetAction): void;
  className?: string;
}

/** Renders one widget through a registry (defaults to the safe built-ins). */
export function GenerativeWidgetView({ widget, registry, onAction, className }: GenerativeWidgetViewProps): ReactNode {
  if (!isGenerativeWidget(widget)) {
    return (
      <div className="rounded-af border border-dashed border-af-status-error/50 p-3 text-xs text-af-status-error">
        Invalid widget payload.
      </div>
    );
  }
  const active = registry ?? getDefaultGenerativeWidgetRegistry();
  return (
    <div className={cx('text-af-dark-primary dark:text-af-light-primary', className)} data-widget={widget.kind}>
      {active.render(widget, { onAction })}
    </div>
  );
}