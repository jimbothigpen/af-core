'use client';

import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { SettingsSchema } from '../config/schema.js';
import type { SettingsFieldItem, SettingsPayload } from '../config/settingsRoutes.js';
import { FieldRenderer, deepEqual, type FieldRendererFieldOverride } from './field-renderer.js';
import { RequestState } from './primitives.js';
import { settingsApi, type SettingsApi } from './settingsApi.js';

export interface GeneralSettingsPanelProps {
  /** The service's own settings, as given to `createSettingsRoutes`. */
  schema: SettingsSchema;
  /** Defaults to `settingsApi()`. */
  api?: SettingsApi;
}

/** Turns an internal setting key (e.g. `agent.decisions.retentionDays`) into a readable label. */
function labelFromKey(key: string): string {
  const segments = key.split('.').filter(Boolean);
  const relevant = segments.length > 2 ? segments.slice(1) : segments;
  const words = relevant
    .flatMap((segment) =>
      segment
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .trim()
        .split(/\s+/),
    )
    .filter(Boolean);
  if (words.length === 0) return key;
  const formatted = words.map((word) => (/^[A-Z]{2,}$/.test(word) ? word : word.toLowerCase())).join(' ');
  return formatted.charAt(0).toUpperCase() + formatted.slice(1);
}

function hintFor(field: SettingsFieldItem, data: SettingsPayload): ReactNode {
  const source = data.sources[field.key];
  const details = [
    field.description,
    source === 'environment' && field.env ? `Set by the environment variable ${field.env}.` : undefined,
    field.locked && source !== 'environment' ? 'Locked by the deployment.' : undefined,
    !field.locked && source === 'default' ? 'Default value.' : undefined,
    field.restart ? 'Takes effect after a restart.' : undefined,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <>
      {details ? <span className="block">{details}</span> : null}
      <code className="block text-[11px]">{field.key}</code>
    </>
  );
}

/** The service's own settings, read and saved through `/api/settings`. */
export function GeneralSettingsPanel({ schema, api }: GeneralSettingsPanelProps): ReactNode {
  const client = useMemo(() => api ?? settingsApi(), [api]);
  const [data, setData] = useState<SettingsPayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [restart, setRestart] = useState<string[]>([]);

  useEffect(() => {
    let active = true;
    client.load().then(
      (state) => active && setData(state),
      (error: unknown) => active && setLoadError(error instanceof Error ? error.message : String(error)),
    );
    return () => {
      active = false;
    };
  }, [client]);

  const form = useMemo(() => {
    if (!data) return null;
    const fieldOptions: Record<string, FieldRendererFieldOverride> = {};
    const values: Record<string, unknown> = { ...data.values };
    for (const field of data.fields) {
      fieldOptions[field.key] = {
        disabled: field.locked,
        label: field.label ?? schema.get(field.key)?.label ?? labelFromKey(field.key),
        hint: hintFor(field, data),
      };
      // The renderer takes a string as JSON text.
      if (field.type === 'json' && typeof values[field.key] === 'string') {
        values[field.key] = JSON.stringify(values[field.key]);
      }
    }
    return { fieldOptions, values };
  }, [data]);

  if (loadError) return <RequestState error={loadError} />;
  if (!data || !form) return <RequestState loading />;

  const save = async (payload: Record<string, unknown>): Promise<void> => {
    const changed: Record<string, unknown> = {};
    for (const field of data.fields) {
      const value = payload[field.key];
      if (field.locked || value === undefined) continue;
      // The renderer sends a secret only when it was entered or cleared.
      if (!field.secret && deepEqual(value, data.values[field.key])) continue;
      if ((field.type === 'json' || field.type === 'document') && typeof value === 'string') {
        throw new Error(`${field.key} is not valid JSON`);
      }
      changed[field.key] = value;
    }
    setRestart([]);
    if (Object.keys(changed).length === 0) return;
    const next = await client.save(changed);
    setData(next);
    setRestart(next.restartRequired);
  };

  return (
    <div className="space-y-3">
      <FieldRenderer
        schema={schema}
        values={form.values}
        fieldOptions={form.fieldOptions}
        onSave={save}
        disabled={data.fields.every((field) => field.locked)}
      />
      {restart.length > 0 ? (
        <p role="status" className="text-sm text-af-dark-300 dark:text-af-light-300">
          Saved. Restart the service to apply: {restart.join(', ')}
        </p>
      ) : null}
    </div>
  );
}
