'use client';

import { cx, FormField } from '@agent-fabric/core/ui';
import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import type { FieldError } from '../http/contract.js';
import type { UIConfigField } from '../types.js';

export const CONTROL = cx(
  'w-full rounded-af border border-af-light-300 bg-af-light-primary px-3 py-1.5 text-sm text-af-dark-primary',
  'dark:border-af-dark-300 dark:bg-af-dark-primary dark:text-af-light-primary',
);
export const BUTTON = cx(
  'rounded-af border border-af-light-300 px-3 py-1.5 text-sm text-af-dark-primary disabled:opacity-60',
  'hover:border-af-dark-300 dark:border-af-dark-300 dark:text-af-light-primary',
);
export const PRIMARY = 'rounded-af bg-af-accent-500 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60';

export const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function TextField({
  label,
  value,
  onChange,
  required,
  error,
}: {
  label: string;
  value: string;
  onChange(value: string): void;
  required?: boolean;
  error?: string;
}): ReactNode {
  const id = useId();
  return (
    <FormField label={label} htmlFor={id} required={required} error={error}>
      <input id={id} className={CONTROL} value={value} onChange={(e) => onChange(e.target.value)} />
    </FormField>
  );
}

/** A modal form. Field errors with no field of their own, such as a whole map, show at the top. */
export function FormDialog({
  title,
  submitLabel,
  shownFields = [],
  onSubmit,
  onClose,
  children,
}: {
  title: string;
  submitLabel: string;
  shownFields?: readonly string[];
  onSubmit(): Promise<void>;
  onClose(): void;
  children(errors: Record<string, string>): ReactNode;
}): ReactNode {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ message: string; fields: FieldError[] }>();

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setFailure(undefined);
    try {
      await onSubmit();
      onClose();
    } catch (err) {
      setFailure({ message: errorMessage(err), fields: (err as { fields?: FieldError[] }).fields ?? [] });
      setBusy(false);
    }
  };

  const errors = Object.fromEntries((failure?.fields ?? []).map((e) => [e.field, e.message]));
  const elsewhere = (failure?.fields ?? []).filter((e) => !shownFields.includes(e.field));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="presentation">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="max-h-full w-full max-w-lg overflow-y-auto rounded-af border border-af-light-200 bg-af-light-primary p-5 text-af-dark-primary shadow-xl dark:border-af-dark-200 dark:bg-af-dark-secondary dark:text-af-light-primary"
      >
        <h2 className="mb-3 text-base font-semibold">{title}</h2>
        <form className="space-y-3" onSubmit={submit} noValidate>
          {failure ? (
            <div role="alert" className="text-sm text-af-status-error">
              <p>{failure.message}</p>
              {elsewhere.map((e) => (
                <p key={`${e.field}:${e.message}`}>
                  {e.field}: {e.message}
                </p>
              ))}
            </div>
          ) : null}
          {children(errors)}
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" className={BUTTON} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className={PRIMARY} disabled={busy}>
              {submitLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

const read = (config: Record<string, any>, path: string): unknown =>
  path.split('.').reduce<any>((at, part) => (at && Object.hasOwn(at, part) ? at[part] : undefined), config);

/**
 * Values of the declared fields, by dot path. `stored` is the redacted config of
 * an existing provider; a new one (`undefined`) starts from the field defaults.
 */
export function useConfigValues(fields: readonly UIConfigField[], stored?: Record<string, any>) {
  const [edits, setEdits] = useState<Record<string, string | boolean>>({});

  const current = (field: UIConfigField): unknown => {
    if (field.key in edits) return edits[field.key];
    return stored ? read(stored, field.key) : field.default;
  };

  /** The nested config to send. A field that was never set and is still empty is left out. */
  const config = (): Record<string, any> => {
    const out: Record<string, any> = {};
    for (const field of fields) {
      const value = current(field);
      const wasSet = stored !== undefined && read(stored, field.key) !== undefined;
      if (value === undefined || (value === '' && !wasSet)) continue;
      const parts = field.key.split('.');
      if (parts.some((p) => p === '__proto__' || p === 'constructor' || p === 'prototype')) continue;
      let at = out;
      for (const part of parts.slice(0, -1)) at = at[part] ??= {};
      at[parts[parts.length - 1]!] = value;
    }
    return out;
  };

  return {
    current,
    set: (key: string, value: string | boolean) => setEdits((prev) => ({ ...prev, [key]: value })),
    reset: () => setEdits({}),
    config,
  };
}

function ConfigField({
  field,
  value,
  error,
  onChange,
}: {
  field: UIConfigField;
  value: unknown;
  error?: string;
  onChange(value: string | boolean): void;
}): ReactNode {
  const id = useId();
  const text = value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  const placeholder = 'placeholder' in field ? field.placeholder : undefined;

  let control: ReactNode;
  if (field.type === 'switch') {
    control = <input id={id} type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />;
  } else if (field.type === 'select') {
    control = (
      <select id={id} className={CONTROL} value={text} onChange={(e) => onChange(e.target.value)}>
        <option value="">—</option>
        {field.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.name}
          </option>
        ))}
      </select>
    );
  } else if (field.type === 'textarea') {
    control = (
      <textarea id={id} className={CONTROL} value={text} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
    );
  } else {
    control = (
      <input
        id={id}
        type={field.type === 'password' ? 'password' : 'text'}
        autoComplete={field.type === 'password' ? 'new-password' : 'off'}
        className={CONTROL}
        value={text}
        placeholder={placeholder}
        // Typing over the redaction marker must replace it, not extend it.
        onFocus={field.type === 'password' ? (e) => e.target.select() : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  return (
    <FormField label={field.name} htmlFor={id} required={field.required} hint={field.description} error={error}>
      {control}
    </FormField>
  );
}

export function ConfigFields({
  fields,
  values,
  errors,
}: {
  fields: readonly UIConfigField[];
  values: ReturnType<typeof useConfigValues>;
  errors: Record<string, string>;
}): ReactNode {
  return fields.map((field) => (
    <ConfigField
      key={field.key}
      field={field}
      value={values.current(field)}
      error={errors[field.key]}
      onChange={(value) => values.set(field.key, value)}
    />
  ));
}
