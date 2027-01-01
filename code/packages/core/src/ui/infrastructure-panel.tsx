'use client';

import { useCallback, useEffect, useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { cx } from './cx.js';
import { infraSettingsApi, type InfraSettingsApi, type InfraSettingsSnapshot, type InfraTarget } from './infraSettingsApi.js';
import { Button, Card, FormField, Input, RequestState } from './primitives.js';
import { StatusPill } from './status-pill.js';

export interface InfrastructurePanelProps {
  api?: InfraSettingsApi;
  className?: string;
}

const MASKED = '********';
const defaultApi = infraSettingsApi();

const SECRET_NAME =
  /password|passwd|passphrase|^pass$|pwd|secret|token|credential|api_?key|access_?key|private_?key|encryption_?key|signing_?key|^key$|^auth$|^authorization$|cookie/i;

interface GroupDefinition {
  key: 'database' | 'redis' | 's3';
  title: string;
  target: InfraTarget;
  statusKey: 'database' | 'redis' | 'storage';
}

const GROUPS: readonly GroupDefinition[] = [
  { key: 'database', title: 'Database', target: 'postgres', statusKey: 'database' },
  { key: 'redis', title: 'Redis', target: 'redis', statusKey: 'redis' },
  { key: 's3', title: 'Object storage', target: 's3', statusKey: 'storage' },
];

interface Field {
  path: string[];
  name: string;
  kind: 'string' | 'number' | 'boolean';
  secret: boolean;
}

interface TestState {
  loading?: boolean;
  result?: { ok?: boolean; latencyMs?: number; error?: unknown; message?: unknown };
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function humanize(name: string): string {
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function collectFields(value: unknown, prefix: string[] = []): Field[] {
  if (!isRecord(value)) return [];
  const fields: Field[] = [];
  for (const [key, child] of Object.entries(value)) {
    const path = [...prefix, key];
    if (typeof child === 'string' || typeof child === 'number' || typeof child === 'boolean') {
      const secret = child === MASKED || SECRET_NAME.test(key);
      fields.push({
        path,
        name: path.join('.'),
        kind: typeof child as Field['kind'],
        secret,
      });
    } else if (isRecord(child)) {
      fields.push(...collectFields(child, path));
    }
  }
  return fields;
}

function getAtPath(value: unknown, path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

function setAtPath(value: unknown, path: string[], next: unknown): Record<string, unknown> {
  const [head, ...rest] = path;
  if (head === undefined) return isRecord(value) ? value : {};
  const base = isRecord(value) ? value : {};
  if (rest.length === 0) return { ...base, [head]: next };
  return { ...base, [head]: setAtPath(base[head], rest, next) };
}

function parseValue(field: Field, text: string): unknown {
  if (field.kind === 'number') {
    if (text.trim() === '') return '';
    const number = Number(text);
    return Number.isNaN(number) ? text : number;
  }
  if (field.kind === 'boolean') {
    if (text === 'true') return true;
    if (text === 'false') return false;
  }
  return text;
}

function statusView(raw: unknown): { ok?: boolean; message?: string } {
  if (typeof raw === 'boolean') return { ok: raw };
  if (!isRecord(raw)) return {};
  const message =
    typeof raw.error === 'string' ? raw.error : typeof raw.message === 'string' ? raw.message : undefined;
  return { ok: typeof raw.ok === 'boolean' ? raw.ok : undefined, message };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isLockedError(error: unknown): boolean {
  return (isRecord(error) && error.code === 'infra_config_locked') ||
    /INFRA_CONFIG_LOCKED|infra_config_locked/.test(errorMessage(error));
}

export function InfrastructurePanel({ api, className }: InfrastructurePanelProps): ReactNode {
  const client = api ?? defaultApi;
  const panelId = useId();
  const [snapshot, setSnapshot] = useState<InfraSettingsSnapshot | null>(null);
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [locked, setLocked] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [tests, setTests] = useState<Record<string, TestState>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const next = await client.get();
      setSnapshot(next);
      setDraft(clone(next.config ?? {}));
      setLocked(next.locked === true);
    } catch (error) {
      setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const updateField = (group: GroupDefinition, field: Field, text: string): void => {
    setDraft((current) => ({
      ...current,
      [group.key]: setAtPath(current[group.key], field.path, parseValue(field, text)),
    }));
    setSaved(false);
  };

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (locked || saving) return;
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      const patch = clone(draft);
      // The server refuses these; `database` also stands for its backend choice.
      for (const name of [...(snapshot?.readOnly ?? []), ...(snapshot?.hidden ?? [])]) {
        delete patch[name];
        if (name === 'database') delete patch.dbBackend;
      }
      const next = await client.update(patch);
      setSnapshot((current) => ({ ...current, ...next }));
      setDraft(clone(next.config));
      if (next.locked !== undefined) setLocked(next.locked);
      setSaved(true);
    } catch (error) {
      setSaveError(errorMessage(error));
      if (isLockedError(error)) setLocked(true);
    } finally {
      setSaving(false);
    }
  };

  const test = async (group: GroupDefinition): Promise<void> => {
    setTests((current) => ({ ...current, [group.target]: { loading: true } }));
    const config = draft[group.key];
    try {
      const result = await client.test(group.target, isRecord(config) ? clone(config) : undefined);
      setTests((current) => ({ ...current, [group.target]: { result: result as TestState['result'] } }));
    } catch (error) {
      setTests((current) => ({ ...current, [group.target]: { error: errorMessage(error) } }));
    }
  };

  const status = snapshot?.status;

  return (
    <div data-component="infrastructure-panel" className={cx('space-y-4', className)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-af-dark-primary dark:text-af-light-primary">
            Infrastructure
          </h3>
          <p className="text-xs text-af-dark-300 dark:text-af-light-300">
            Connections used by this service. Changes take effect after a restart.
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
          Reload
        </Button>
      </div>

      {locked ? (
        <div
          role="status"
          data-infra-locked="true"
          className="rounded-af border border-af-light-300 bg-af-light-primary px-3 py-2 text-sm text-af-dark-300 dark:border-af-dark-300 dark:bg-af-dark-primary dark:text-af-light-300"
        >
          Infrastructure configuration is locked by INFRA_CONFIG_LOCKED. Settings can be read and tested but not changed.
        </div>
      ) : null}

      {snapshot?.warnings?.map((warning) => (
        <p
          key={warning}
          role="alert"
          className="rounded-af border border-af-status-warning px-3 py-2 text-sm text-af-dark-300 dark:text-af-light-300"
        >
          {warning}
        </p>
      ))}

      <RequestState loading={loading} error={loadError} onRetry={() => void load()}>
        <form onSubmit={(event) => void save(event)} className="space-y-4">
          {GROUPS.filter((group) => !snapshot?.hidden?.includes(group.key)).map((group) => {
            const readOnly = snapshot?.readOnly?.includes(group.key) === true;
            const fields = collectFields(snapshot?.config[group.key]);
            const view = statusView(isRecord(status) ? status[group.statusKey] : undefined);
            const testState = tests[group.target] ?? {};
            const result = testState.result;
            return (
              <Card
                key={group.key}
                title={
                  <span className="flex flex-wrap items-center gap-2">
                    {group.title}
                    <span data-infra-status={group.statusKey}>
                      <StatusPill status={view.ok === false ? 'error' : view.ok === true ? 'success' : 'info'}>
                        {view.ok === false ? 'Unavailable' : view.ok === true ? 'Healthy' : 'Unknown'}
                      </StatusPill>
                      {view.message ? (
                        <span className="ml-2 text-xs font-normal text-af-dark-300 dark:text-af-light-300">
                          {view.message}
                        </span>
                      ) : null}
                    </span>
                  </span>
                }
                footer={
                  <div className="flex flex-wrap items-center gap-3">
                    <Button
                      variant="secondary"
                      size="sm"
                      data-test-target={group.target}
                      busy={testState.loading}
                      onClick={() => void test(group)}
                    >
                      Test connection
                    </Button>
                    <div data-infra-test={group.target} role="status" className="text-xs">
                      {testState.error
                        ? `Test failed: ${testState.error}`
                        : result?.ok === true
                          ? `Connected${typeof result.latencyMs === 'number' ? ` in ${result.latencyMs} ms` : ''}.`
                          : result?.ok === false
                            ? `Not connected: ${String(result.message ?? result.error ?? 'unknown error')}`
                            : null}
                    </div>
                  </div>
                }
              >
                {readOnly ? (
                  <p className="mb-3 text-xs text-af-dark-300 dark:text-af-light-300">
                    Set by the environment; it cannot be changed here.
                  </p>
                ) : null}
                {fields.length === 0 ? (
                  <p className="text-sm text-af-dark-300 dark:text-af-light-300">
                    No settings reported for this connection.
                  </p>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2">
                    {fields.map((field) => (
                      <FormField key={field.name} label={humanize(field.path[field.path.length - 1] ?? field.name)}>
                        <Input
                          id={`${panelId}-${group.key}-${field.name}`}
                          name={`${group.key}.${field.name}`}
                          type={field.secret ? 'password' : 'text'}
                          autoComplete="off"
                          value={String(getAtPath(draft[group.key], field.path) ?? '')}
                          disabled={locked || saving || readOnly}
                          onChange={(event) => updateField(group, field, event.target.value)}
                        />
                      </FormField>
                    ))}
                  </div>
                )}
              </Card>
            );
          })}

          {saveError ? (
            <p role="alert" className="text-sm text-af-status-error">
              {saveError}
            </p>
          ) : null}
          {saved ? (
            <p role="status" className="text-sm text-af-status-success">
              Restart the service to apply the new settings.
            </p>
          ) : null}

          <div className="flex items-center gap-2">
            <Button type="submit" disabled={locked} busy={saving}>
              Save infrastructure
            </Button>
            <Button variant="secondary" type="button" onClick={() => void load()} disabled={loading || saving}>
              Discard changes
            </Button>
          </div>
        </form>
      </RequestState>
    </div>
  );
}
