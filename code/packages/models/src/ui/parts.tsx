'use client';

import { cx, FormField } from '@agent-fabric/core/ui';
import { useId, useState, type ReactNode } from 'react';
import type { ModelKind, ProviderView, TestResult } from '../http/contract.js';
import type { ModelWithProvider } from '../types.js';
import { BUTTON, CONTROL, errorMessage } from './form.js';

export interface ModelSelectProps {
  label: string;
  type: ModelKind;
  providers: readonly Pick<ProviderView, 'id' | 'name' | 'chatModels' | 'embeddingModels'>[];
  value: ModelWithProvider | null;
  onChange(value: ModelWithProvider | null): void;
  disabled?: boolean;
}

const encode = (value: ModelWithProvider): string => JSON.stringify([value.providerId, value.key]);

export function ModelSelect({ label, type, providers, value, onChange, disabled }: ModelSelectProps): ReactNode {
  const id = useId();
  return (
    <FormField label={label} htmlFor={id}>
      <select
        id={id}
        className={CONTROL}
        disabled={disabled}
        value={value ? encode(value) : ''}
        onChange={(e) => {
          if (!e.target.value) return onChange(null);
          const [providerId, key] = JSON.parse(e.target.value) as [string, string];
          onChange({ providerId, key });
        }}
      >
        <option value="">Select a model</option>
        {providers.map((p) => (
          <optgroup key={p.id} label={p.name}>
            {(type === 'chat' ? p.chatModels : p.embeddingModels)
              .filter((m) => m.key !== 'error')
              .map((m) => (
                <option key={m.key} value={encode({ providerId: p.id, key: m.key })}>
                  {m.name}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
    </FormField>
  );
}

export interface TestConnectionButtonProps {
  onTest(): Promise<TestResult>;
}

export function TestConnectionButton({ onTest }: TestConnectionButtonProps): ReactNode {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TestResult>();
  const count = result?.modelsCount;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        type="button"
        className={BUTTON}
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setResult(undefined);
          try {
            setResult(await onTest());
          } catch (err) {
            setResult({ ok: false, error: errorMessage(err) });
          }
          setBusy(false);
        }}
      >
        Test connection
      </button>
      <span role="status" className={cx('text-sm', result && !result.ok && 'text-af-status-error')}>
        {busy ? 'Testing…' : null}
        {result?.ok
          ? [
              'OK',
              count === undefined ? null : `${count} ${count === 1 ? 'model' : 'models'}`,
              result.sample ? `“${result.sample}”` : result.reasoningOnly ? 'answered with reasoning only' : null,
            ]
              .filter(Boolean)
              .join(' · ')
          : result?.error}
      </span>
    </span>
  );
}
