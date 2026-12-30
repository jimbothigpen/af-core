/**
 * The "Preferences" settings section: what a user sets for themselves,
 * the same in every service.
 */

'use client';

import { useContext, useEffect, useMemo, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { Preferences } from '../auth/preferencesRoutes.js';
import { cx } from './cx.js';
import { preferencesApi, type PreferencesApi } from './preferencesApi.js';
import { Button, FormField, Input, RequestState, Select, Switch, Textarea } from './primitives.js';
import { ThemeContext } from './theme-provider.js';

export interface PreferencesPanelProps {
  /** API client; defaults to {@link preferencesApi} (`'/api/user/preferences'`). */
  api?: PreferencesApi;
  className?: string;
}

interface Form {
  theme: string;
  density: string;
  language: string;
  voiceName: string;
  readAloud: boolean;
  instructions: string;
  measurementUnits: string;
}

function toForm(preferences: Preferences, mode: string): Form {
  return {
    theme: preferences.theme ?? mode,
    density: preferences.density ?? '',
    language: preferences.language ?? '',
    voiceName: preferences.voice?.name ?? '',
    readAloud: preferences.voice?.readAloud ?? false,
    instructions: preferences.instructions ?? '',
    measurementUnits: preferences.measurementUnits ?? '',
  };
}

/** Only what was changed is sent, so a value set elsewhere in the meantime stays. */
function changes(before: Form, after: Form): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const key of ['theme', 'density', 'language', 'instructions', 'measurementUnits'] as const) {
    if (after[key] !== before[key]) patch[key] = after[key] === '' ? null : after[key];
  }
  const voice: Record<string, unknown> = {};
  if (after.voiceName !== before.voiceName) voice.name = after.voiceName === '' ? null : after.voiceName;
  if (after.readAloud !== before.readAloud) voice.readAloud = after.readAloud;
  if (Object.keys(voice).length > 0) patch.voice = voice;
  return patch;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function PreferencesPanel({ api, className }: PreferencesPanelProps): ReactNode {
  const client = useMemo(() => api ?? preferencesApi(), [api]);
  const theme = useContext(ThemeContext);
  const [saved, setSaved] = useState<Form | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setError(null);
    client.get().then(
      (preferences) => {
        if (!live) return;
        const loaded = toForm(preferences, theme?.mode ?? 'system');
        setSaved(loaded);
        setForm(loaded);
      },
      (failure) => live && setError(message(failure)),
    );
    return () => {
      live = false;
    };
    // The theme is read once; later switches are followed below.
  }, [client, attempt]);

  // The theme switch of the shell saves for itself; the form follows it.
  useEffect(() => {
    const mode = theme?.mode;
    if (!mode) return;
    setSaved((current) => current && { ...current, theme: mode });
    setForm((current) => current && { ...current, theme: mode });
  }, [theme?.mode]);

  if (!form || !saved) {
    return <RequestState loading={!error} error={error} onRetry={() => setAttempt((n) => n + 1)} />;
  }

  const set = (patch: Partial<Form>): void => {
    setStatus('');
    setForm({ ...form, ...patch });
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const patch = changes(saved, form);
    if (Object.keys(patch).length === 0) return;
    setBusy(true);
    setError(null);
    setStatus('');
    try {
      const next = toForm(await client.update(patch), form.theme);
      setSaved(next);
      setForm(next);
      if ('theme' in patch) theme?.adoptMode(next.theme as 'light' | 'dark' | 'system');
      setStatus('Saved');
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} className={cx('space-y-4', className)}>
      <FormField label="Theme">
        <Select
          name="theme"
          value={form.theme}
          onChange={(event) => set({ theme: event.target.value })}
          options={[
            { value: 'system', label: 'As the system' },
            { value: 'light', label: 'Light' },
            { value: 'dark', label: 'Dark' },
          ]}
        />
      </FormField>
      <FormField label="Density">
        <Select
          name="density"
          value={form.density}
          onChange={(event) => set({ density: event.target.value })}
          options={[
            { value: '', label: 'Default' },
            { value: 'comfortable', label: 'Comfortable' },
            { value: 'compact', label: 'Compact' },
          ]}
        />
      </FormField>
      <FormField label="Language" hint="A language tag such as en or de-CH.">
        <Input name="language" maxLength={35} value={form.language} onChange={(event) => set({ language: event.target.value })} />
      </FormField>
      <FormField label="Voice" hint="The text-to-speech voice.">
        <Input name="voice" maxLength={100} value={form.voiceName} onChange={(event) => set({ voiceName: event.target.value })} />
      </FormField>
      <Switch label="Read answers aloud" checked={form.readAloud} onCheckedChange={(readAloud) => set({ readAloud })} />
      <fieldset className="space-y-4">
        <legend className="text-sm font-semibold">Personalization</legend>
        <FormField label="Measurement units">
          <Select
            name="measurementUnits"
            value={form.measurementUnits}
            onChange={(event) => set({ measurementUnits: event.target.value })}
            options={[
              { value: '', label: 'Default' },
              { value: 'metric', label: 'Metric' },
              { value: 'imperial', label: 'Imperial' },
            ]}
          />
        </FormField>
        <FormField label="Instructions for the agents" hint="At most 4000 characters.">
          <Textarea
            name="instructions"
            rows={6}
            maxLength={4000}
            value={form.instructions}
            onChange={(event) => set({ instructions: event.target.value })}
          />
        </FormField>
      </fieldset>
      {error ? (
        <p role="alert" className="text-sm text-af-status-error">
          {error}
        </p>
      ) : null}
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={busy}>
          Save preferences
        </Button>
        <span role="status" className="text-sm">
          {status}
        </span>
      </div>
    </form>
  );
}
