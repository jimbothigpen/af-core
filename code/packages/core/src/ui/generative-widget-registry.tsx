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
import { z } from 'zod';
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
  type?: 'text' | 'number' | 'email' | 'textarea';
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

export interface InvalidGenerativeWidget {
  kind: 'invalid';
  id?: string;
  reason?: 'password-field';
}

export type GenerativeWidget = CardWidget | TableWidget | ChartWidget | FormWidget | ConfirmWidget;
export type ParsedGenerativeWidget = GenerativeWidget | InvalidGenerativeWidget;
export type GenerativeWidgetKind = GenerativeWidget['kind'];

export type GenerativeWidgetRenderer<W extends GenerativeWidget = GenerativeWidget> = (
  widget: W,
  context: GenerativeWidgetContext,
) => ReactNode;

const MAX_WIDGET_ROWS = 200;
const MAX_WIDGET_ACTIONS = 50;
const MAX_WIDGET_CHART_DATA = 200;
const MAX_WIDGET_FORM_FIELDS = 50;
const MAX_WIDGET_TABLE_COLUMNS = 50;

const cardActionSchema = z.object({
  id: z.string(),
  label: z.string(),
});

const cardWidgetSchema = z.object({
  kind: z.literal('card'),
  id: z.string().optional(),
  title: z.string(),
  body: z.string().optional(),
  footer: z.string().optional(),
  actions: z.array(cardActionSchema).max(MAX_WIDGET_ACTIONS).optional(),
});

const tableCellSchema = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);

const tableWidgetSchema = z.object({
  kind: z.literal('table'),
  id: z.string().optional(),
  title: z.string().optional(),
  columns: z.array(z.string()).max(MAX_WIDGET_TABLE_COLUMNS),
  rows: z.array(z.array(tableCellSchema)).max(MAX_WIDGET_ROWS),
});

const chartDatumSchema = z.object({
  label: z.string(),
  value: z.number().finite(),
});

const chartWidgetSchema = z.object({
  kind: z.literal('chart'),
  id: z.string().optional(),
  title: z.string().optional(),
  chartType: z.literal('bar').optional(),
  data: z.array(chartDatumSchema).max(MAX_WIDGET_CHART_DATA),
});

const formFieldSchema = z.object({
  name: z.string(),
  label: z.string(),
  type: z.enum(['text', 'number', 'email', 'textarea']).optional(),
  required: z.boolean().optional(),
  placeholder: z.string().optional(),
});

const formWidgetSchema = z.object({
  kind: z.literal('form'),
  id: z.string().optional(),
  title: z.string().optional(),
  submitLabel: z.string().optional(),
  fields: z.array(formFieldSchema).max(MAX_WIDGET_FORM_FIELDS),
});

const confirmWidgetSchema = z.object({
  kind: z.literal('confirm'),
  id: z.string().optional(),
  title: z.string(),
  message: z.string().optional(),
  confirmLabel: z.string().optional(),
  cancelLabel: z.string().optional(),
  destructive: z.boolean().optional(),
});

const generativeWidgetSchema = z.discriminatedUnion('kind', [
  cardWidgetSchema,
  tableWidgetSchema,
  chartWidgetSchema,
  formWidgetSchema,
  confirmWidgetSchema,
]);

/** Structural guard for an agent-emitted widget payload. */
export function isGenerativeWidget(value: unknown): value is GenerativeWidget {
  return generativeWidgetSchema.safeParse(value).success;
}

function hasPasswordField(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const widget = value as { kind?: unknown; fields?: unknown };
  return widget.kind === 'form' && Array.isArray(widget.fields) && widget.fields.some(
    (field: unknown) => typeof field === 'object' && field !== null && (field as { type?: unknown }).type === 'password',
  );
}

function toInvalidWidget(value: unknown): InvalidGenerativeWidget {
  const id =
    typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'string'
      ? (value as { id: string }).id
      : undefined;
  const invalid: InvalidGenerativeWidget = id !== undefined ? { kind: 'invalid', id } : { kind: 'invalid' };
  if (hasPasswordField(value)) invalid.reason = 'password-field';
  return invalid;
}

/**
 * Parses raw agent output into widgets, replacing invalid entries with
 * `{ kind: 'invalid' }` placeholders in place so the UI renders a short notice
 * alongside valid widgets without dropping or reordering siblings.
 */
export function parseGenerativeWidgets(value: unknown): ParsedGenerativeWidget[] {
  if (Array.isArray(value)) {
    return value.map((entry) => (isGenerativeWidget(entry) ? entry : toInvalidWidget(entry)));
  }
  if (isGenerativeWidget(value)) return [value];
  if (typeof value === 'object' && value !== null) return [toInvalidWidget(value)];
  return [];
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
      <p className="text-xs">This form was made by the assistant. Do not enter passwords or keys.</p>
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
      <button type="submit" className="rounded-af bg-af-accent-filled px-3 py-1.5 text-xs font-medium text-white">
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
        className="mt-2 rounded-af bg-af-accent-filled px-3 py-1.5 text-xs font-medium text-white"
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
  widget: unknown;
  registry?: GenerativeWidgetRegistry;
  onAction?(action: GenerativeWidgetAction): void;
  className?: string;
}

/** Renders one widget through a registry (defaults to the safe built-ins). */
export function GenerativeWidgetView({ widget, registry, onAction, className }: GenerativeWidgetViewProps): ReactNode {
  if (!isGenerativeWidget(widget)) {
    return (
      <div className="rounded-af border border-dashed border-af-status-error/50 p-3 text-xs text-af-status-error">
        {hasPasswordField(widget) || (typeof widget === 'object' && widget !== null &&
          (widget as InvalidGenerativeWidget).kind === 'invalid' && (widget as InvalidGenerativeWidget).reason === 'password-field')
          ? 'Field type password is not allowed.'
          : 'Invalid widget payload.'}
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