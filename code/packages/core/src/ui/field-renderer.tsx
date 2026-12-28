/**
 * Schema-driven settings form renderer for `@agent-fabric/core/ui`.
 *
 * Reads a `SettingsSchema` from `defineSettings` and renders controls for
 * `string`, `number` / `int`, `boolean`, `choice`, `secret`, and `json` /
 * `document` fields, with optional per-field UI overrides and `onTest(values)`.
 */

'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { SettingFieldDefinition, SettingType, SettingsSchema } from '../config/schema.js';
import { cx } from './cx.js';
import {
  Button,
  FormField,
  Input,
  Select,
  Switch,
  Textarea,
  type SelectOption,
} from './primitives.js';

export type FieldRendererFieldType = SettingType | 'choice' | 'secret';

export interface FieldRendererFieldOverride {
  type?: FieldRendererFieldType;
  label?: ReactNode;
  description?: ReactNode;
  hint?: ReactNode;
  placeholder?: string;
  secret?: boolean;
  options?: readonly (SelectOption | string)[];
  disabled?: boolean;
  required?: boolean;
  min?: number;
  max?: number;
  step?: number;
}

export interface FieldRendererTestResult {
  ok: boolean;
  message: string;
}

export interface FieldRendererProps {
  schema: SettingsSchema;
  values?: Record<string, unknown>;
  fieldOptions?: Record<string, FieldRendererFieldOverride>;
  onSave?(values: Record<string, unknown>): void | Promise<void>;
  onChange?(values: Record<string, unknown>): void;
  onTest?(values: Record<string, unknown>): FieldRendererTestResult | Promise<FieldRendererTestResult>;
  saveLabel?: string;
  testLabel?: string;
  saving?: boolean;
  disabled?: boolean;
  className?: string;
}

function isSecretField(field: SettingFieldDefinition, override?: FieldRendererFieldOverride): boolean {
  return override?.type === 'secret' || override?.secret === true || field.secret === true;
}

function isSecretValueSet(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '' && value !== false;
}

function parseConfigBool(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off', ''].includes(normalized)) return false;
  }
  return Boolean(value);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false;
  }
  if (a instanceof Date && b instanceof Date) {
    return Object.is(a.getTime(), b.getTime());
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(objB, key) || !deepEqual(objA[key], objB[key])) {
      return false;
    }
  }
  return true;
}

function areValuesEqual(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined,
): boolean {
  return deepEqual(a, b);
}

function normalizeOptions(options?: readonly (SelectOption | string)[]): SelectOption[] {
  if (!options) return [];
  return options.map((opt) => (typeof opt === 'string' ? { value: opt, label: opt } : opt));
}

function buildInitialDraft(
  schema: SettingsSchema,
  values?: Record<string, unknown>,
  fieldOptions?: Record<string, FieldRendererFieldOverride>,
): Record<string, unknown> {
  const draft: Record<string, unknown> = {};
  for (const key of schema.keys) {
    const field = schema.get(key);
    if (!field) continue;
    if (isSecretField(field, fieldOptions?.[key])) continue;

    const raw = values && key in values && values[key] !== undefined ? values[key] : field.default;
    if ((field.type === 'json' || field.type === 'document') && raw !== undefined && typeof raw !== 'string') {
      draft[key] = JSON.stringify(raw, null, 2);
    } else if (raw !== undefined) {
      draft[key] = raw;
    }
  }
  return draft;
}

function buildPayload(
  schema: SettingsSchema,
  draft: Record<string, unknown>,
  secretInputs: Record<string, string>,
  clearedSecrets: Record<string, boolean>,
  fieldOptions?: Record<string, FieldRendererFieldOverride>,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const key of schema.keys) {
    const field = schema.get(key);
    if (!field) continue;

    const override = fieldOptions?.[key];
    if (isSecretField(field, override)) {
      const entered = secretInputs[key] ?? '';
      if (entered !== '') {
        payload[key] = entered;
      } else if (clearedSecrets[key]) {
        payload[key] = null;
      }
      continue;
    }

    if (!(key in draft) || draft[key] === undefined) continue;
    const raw = draft[key];
    if (raw === null) {
      payload[key] = null;
      continue;
    }
    if ((field.type === 'json' || field.type === 'document') && typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed === '') {
        payload[key] = null;
        continue;
      }
      try {
        payload[key] = JSON.parse(trimmed);
      } catch {
        payload[key] = raw;
      }
    } else if (field.type === 'boolean') {
      payload[key] = parseConfigBool(raw);
    } else {
      payload[key] = raw;
    }
  }
  return payload;
}

/**
 * Renders a settings form from a `defineSettings` `SettingsSchema`.
 * Unchanged secrets are never emitted in `onSave`, `onChange`, or `onTest` payloads.
 */
export function FieldRenderer({
  schema,
  values,
  fieldOptions,
  onSave,
  onChange,
  onTest,
  saveLabel = 'Save',
  testLabel = 'Test',
  saving = false,
  disabled = false,
  className,
}: FieldRendererProps): ReactNode {
  const formId = useId();
  const [draft, setDraft] = useState<Record<string, unknown>>(() =>
    buildInitialDraft(schema, values, fieldOptions),
  );
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  const [clearedSecrets, setClearedSecrets] = useState<Record<string, boolean>>({});
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<FieldRendererTestResult | null>(null);
  const [internalSaving, setInternalSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const lastSchemaRef = useRef(schema);
  const lastValuesRef = useRef(values);
  const lastEmittedRef = useRef<Record<string, unknown> | null>(null);
  const draftRef = useRef(draft);
  const secretInputsRef = useRef(secretInputs);
  const clearedSecretsRef = useRef(clearedSecrets);
  draftRef.current = draft;
  secretInputsRef.current = secretInputs;
  clearedSecretsRef.current = clearedSecrets;

  useEffect(() => {
    if (lastSchemaRef.current === schema) {
      if (areValuesEqual(lastValuesRef.current, values)) {
        return;
      }
      if (lastEmittedRef.current !== null && areValuesEqual(lastEmittedRef.current, values)) {
        lastValuesRef.current = values;
        return;
      }
    }
    lastEmittedRef.current = null;
    lastSchemaRef.current = schema;
    lastValuesRef.current = values;
    const nextDraft = buildInitialDraft(schema, values, fieldOptions);
    draftRef.current = nextDraft;
    secretInputsRef.current = {};
    clearedSecretsRef.current = {};
    setDraft(nextDraft);
    setSecretInputs({});
    setClearedSecrets({});
  }, [schema, values, fieldOptions]);

  const emitChange = (
    nextDraft: Record<string, unknown>,
    nextSecretInputs: Record<string, string>,
    nextCleared: Record<string, boolean>,
  ): void => {
    const payload = buildPayload(schema, nextDraft, nextSecretInputs, nextCleared, fieldOptions);
    lastEmittedRef.current = payload;
    if (!onChange) return;
    onChange(payload);
  };

  const updateField = (key: string, nextValue: unknown): void => {
    const nextDraft = { ...draftRef.current, [key]: nextValue };
    draftRef.current = nextDraft;
    setDraft(nextDraft);
    emitChange(nextDraft, secretInputsRef.current, clearedSecretsRef.current);
  };

  const updateSecret = (key: string, nextValue: string): void => {
    const nextSecretInputs = { ...secretInputsRef.current, [key]: nextValue };
    const nextCleared =
      nextValue !== '' ? { ...clearedSecretsRef.current, [key]: false } : clearedSecretsRef.current;
    secretInputsRef.current = nextSecretInputs;
    clearedSecretsRef.current = nextCleared;
    setSecretInputs(nextSecretInputs);
    setClearedSecrets(nextCleared);
    emitChange(draftRef.current, nextSecretInputs, nextCleared);
  };

  const clearSecret = (key: string): void => {
    const nextSecretInputs = { ...secretInputsRef.current, [key]: '' };
    const nextCleared = { ...clearedSecretsRef.current, [key]: true };
    secretInputsRef.current = nextSecretInputs;
    clearedSecretsRef.current = nextCleared;
    setSecretInputs(nextSecretInputs);
    setClearedSecrets(nextCleared);
    emitChange(draftRef.current, nextSecretInputs, nextCleared);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!onSave || disabled || saving || internalSaving) return;
    const payload = buildPayload(schema, draft, secretInputs, clearedSecrets, fieldOptions);
    setSaveError(null);
    setInternalSaving(true);
    try {
      await onSave(payload);
      setSecretInputs({});
      setClearedSecrets({});
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setInternalSaving(false);
    }
  };

  const handleTest = async (): Promise<void> => {
    if (!onTest || disabled || testing) return;
    const payload = buildPayload(schema, draft, secretInputs, clearedSecrets, fieldOptions);
    setTesting(true);
    setTestResult(null);
    try {
      const result = await onTest(payload);
      setTestResult(result);
    } catch (error) {
      setTestResult({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setTesting(false);
    }
  };

  const isBusy = saving || internalSaving;

  return (
    <form
      data-component="field-renderer"
      onSubmit={handleSubmit}
      className={cx('space-y-4', className)}
    >
      {schema.keys.map((key) => {
        const field = schema.get(key);
        if (!field) return null;

        const override = fieldOptions?.[key];
        const fieldId = `${formId}-${key}`;
        const label = override?.label ?? field.label ?? key;
        const hint = override?.hint ?? override?.description ?? field.description;
        const fieldDisabled = disabled || override?.disabled === true;
        const required = override?.required === true;

        if (isSecretField(field, override)) {
          const serverSet = isSecretValueSet(values?.[key]);
          const entered = secretInputs[key] ?? '';
          const isCleared = clearedSecrets[key] === true;
          const isCurrentlySet = entered !== '' || (serverSet && !isCleared);

          return (
            <div key={key} data-field={key} className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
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
                <span
                  data-secret-status={isCurrentlySet ? 'set' : 'not set'}
                  className={cx(
                    'rounded-af px-2 py-0.5 text-xs font-medium',
                    isCurrentlySet
                      ? 'bg-af-accent-500/15 text-af-accent-600 dark:text-af-accent-500'
                      : 'bg-af-light-200 text-af-dark-300 dark:bg-af-dark-200 dark:text-af-light-300',
                  )}
                >
                  {isCurrentlySet ? 'set' : 'not set'}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <Input
                  id={fieldId}
                  name={key}
                  type="password"
                  autoComplete="new-password"
                  value={entered}
                  disabled={fieldDisabled}
                  required={required && !isCurrentlySet}
                  placeholder={
                    override?.placeholder ??
                    (isCurrentlySet ? 'Leave empty to keep unchanged' : 'Enter secret value')
                  }
                  onChange={(event) => updateSecret(key, event.target.value)}
                  wrapperClassName="min-w-0 flex-1"
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-action="clear-secret"
                  aria-label={`Clear ${key}`}
                  disabled={fieldDisabled || !isCurrentlySet}
                  onClick={() => clearSecret(key)}
                >
                  Clear
                </Button>
              </div>

              {hint ? (
                <p className="text-xs text-af-dark-300 dark:text-af-light-300">{hint}</p>
              ) : null}
            </div>
          );
        }

        const options = normalizeOptions(override?.options ?? field.options);
        const isChoice = override?.type === 'choice' || field.type === 'choice' || options.length > 0;
        const currentValue = draft[key];

        if (isChoice) {
          const stringValue =
            currentValue === undefined || currentValue === null ? '' : String(currentValue);
          const hasMatchingOption = options.some((opt) => opt.value === stringValue);

          return (
            <div key={key} data-field={key}>
              <Select
                id={fieldId}
                name={key}
                label={label}
                hint={hint}
                required={required}
                disabled={fieldDisabled}
                value={stringValue}
                onChange={(event) => updateField(key, event.target.value)}
              >
                {!hasMatchingOption ? (
                  <option value="" disabled>
                    Select...
                  </option>
                ) : null}
                {options.map((opt) => (
                  <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                    {opt.label}
                  </option>
                ))}
              </Select>
            </div>
          );
        }

        const effectiveType = override?.type ?? field.type;

        if (effectiveType === 'boolean') {
          return (
            <div key={key} data-field={key}>
              <Switch
                id={fieldId}
                name={key}
                label={label}
                hint={hint}
                required={required}
                disabled={fieldDisabled}
                checked={parseConfigBool(currentValue)}
                onCheckedChange={(checked) => updateField(key, checked)}
              />
            </div>
          );
        }

        if (effectiveType === 'number' || effectiveType === 'int') {
          return (
            <div key={key} data-field={key}>
              <Input
                id={fieldId}
                name={key}
                type="number"
                label={label}
                hint={hint}
                required={required}
                disabled={fieldDisabled}
                placeholder={override?.placeholder}
                min={override?.min}
                max={override?.max}
                step={override?.step ?? (effectiveType === 'int' ? 1 : 'any')}
                value={currentValue === undefined || currentValue === null ? '' : String(currentValue)}
                onChange={(event) => {
                  const raw = event.target.value;
                  if (raw === '') {
                    updateField(key, null);
                    return;
                  }
                  const parsed = Number(raw);
                  if (!Number.isNaN(parsed)) {
                    updateField(key, effectiveType === 'int' ? Math.trunc(parsed) : parsed);
                  }
                }}
              />
            </div>
          );
        }

        if (effectiveType === 'json' || effectiveType === 'document') {
          return (
            <div key={key} data-field={key}>
              <FormField label={label} htmlFor={fieldId} hint={hint} required={required}>
                <Textarea
                  id={fieldId}
                  name={key}
                  disabled={fieldDisabled}
                  required={required}
                  placeholder={override?.placeholder}
                  value={currentValue === undefined || currentValue === null ? '' : String(currentValue)}
                  onChange={(event) => updateField(key, event.target.value)}
                />
              </FormField>
            </div>
          );
        }

        return (
          <div key={key} data-field={key}>
            <Input
              id={fieldId}
              name={key}
              type="text"
              label={label}
              hint={hint}
              required={required}
              disabled={fieldDisabled}
              placeholder={override?.placeholder}
              value={currentValue === undefined || currentValue === null ? '' : String(currentValue)}
              onChange={(event) => {
                const next = event.target.value;
                updateField(key, next === '' ? null : next);
              }}
            />
          </div>
        );
      })}

      {saveError ? (
        <div
          role="alert"
          className="rounded-af border border-af-status-error/30 bg-af-status-error/10 px-3 py-2 text-xs text-af-status-error"
        >
          {saveError}
        </div>
      ) : null}

      {(onSave || onTest) ? (
        <div className="flex flex-wrap items-center gap-2 pt-2">
          {onSave ? (
            <Button type="submit" variant="primary" busy={isBusy} disabled={disabled}>
              {saveLabel}
            </Button>
          ) : null}
          {onTest ? (
            <Button
              type="button"
              variant="secondary"
              data-action="test-settings"
              busy={testing}
              disabled={disabled}
              onClick={handleTest}
            >
              {testLabel}
            </Button>
          ) : null}
        </div>
      ) : null}

      {testResult ? (
        <div
          role={testResult.ok ? 'status' : 'alert'}
          data-test-result={testResult.ok ? 'ok' : 'error'}
          className={cx(
            'rounded-af border px-3 py-2 text-sm',
            testResult.ok
              ? 'border-af-accent-500/40 bg-af-accent-500/10 text-af-dark-primary dark:text-af-light-primary'
              : 'border-af-status-error/40 bg-af-status-error/10 text-af-status-error',
          )}
        >
          {testResult.message}
        </div>
      ) : null}
    </form>
  );
}
