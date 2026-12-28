/**
 * Model roles configuration panel for `@agent-fabric/core/ui`.
 *
 * Renders role definitions grouped by `categoryLabels`, with per-role enabled
 * switch, ordered targets text (`provider::model, model`), fail-open switch,
 * environment-source indicator, and per-role Test action.
 */

'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import {
  formatTargets,
  parseTargets,
  type RoleCatalogueEntry,
  type RoleSlot,
} from '../ai/roleSettings.js';
import { MODEL_ROLE_CATEGORY_LABELS } from '../ai/standardRoles.js';
import { providerModels, type ProviderListItem, type ProviderModelType, type ProvidersPanelApi } from './providers-panel.js';
import { cx } from './cx.js';
import {
  Button,
  Card,
  FormField,
  Input,
  RequestState,
  Section,
  Switch,
} from './primitives.js';
import { StatusPill } from './status-pill.js';

export interface ModelRoleDefinition extends RoleCatalogueEntry {
  envVar?: string;
kind?: ProviderModelType;
}

export interface ModelRoleSlotState extends RoleSlot {
  source?: 'saved' | 'env' | 'environment' | 'default' | (string & {});
  fromEnv?: boolean;
  envVar?: string;
}

export interface ModelRolesLoadResult {
  definitions: readonly ModelRoleDefinition[];
  roles: Record<string, ModelRoleSlotState>;
}

export interface ModelRoleTestResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
}

export interface ModelRolesApi {
  load(): Promise<ModelRolesLoadResult>;
  save(roles: Record<string, RoleSlot>, meta?: { changed: string[] }): Promise<void>;
  test(key: string, slot: RoleSlot): Promise<ModelRoleTestResult>;
}

export interface ModelRolesPanelProps {
  api: ModelRolesApi;
  categoryLabels?: Readonly<Record<string, string>>;
  providersApi?: Pick<ProvidersPanelApi, 'list'>;
  className?: string;
}

interface RoleDraft {
  enabled: boolean;
  targetsText: string;
  failOpen: boolean;
  fromEnv: boolean;
  envVar?: string;
}

interface CategoryGroup {
  category: string;
  label: string;
  definitions: ModelRoleDefinition[];
}

function isSlotFromEnv(slot: ModelRoleSlotState | undefined): boolean {
  if (!slot) return false;
  return slot.fromEnv === true || slot.source === 'env' || slot.source === 'environment';
}

/** Validates `'provider::model, model'` text and returns an error message when malformed. */
function validateTargetsText(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;

  const segments = raw.split(',');
  for (const segment of segments) {
    const entry = segment.trim();
    if (!entry) {
      return 'Empty target entry; remove extra commas';
    }
    const separator = entry.indexOf('::');
    if (separator !== -1) {
      const providerId = entry.slice(0, separator).trim();
      const modelKey = entry.slice(separator + 2).trim();
      if (!modelKey) {
        return 'Target must include a model name after "::"';
      }
      if (/\s/.test(providerId) || /\s/.test(modelKey)) {
        return 'Provider and model names cannot contain spaces';
      }
    } else if (/\s/.test(entry)) {
      return 'Model names cannot contain spaces (separate targets with commas)';
    }
  }

  if (parseTargets(trimmed).length === 0) {
    return 'Enter at least one valid model target';
  }
  return undefined;
}

function buildInitialDrafts(
  definitions: readonly ModelRoleDefinition[],
  roles: Record<string, ModelRoleSlotState>,
): Record<string, RoleDraft> {
  const drafts: Record<string, RoleDraft> = {};
  for (const def of definitions) {
    const slot = roles[def.key];
    drafts[def.key] = {
      enabled: slot ? Boolean(slot.enabled) : true,
      targetsText: slot ? formatTargets(slot.targets ?? []) : '',
      failOpen: slot ? Boolean(slot.failOpen) : Boolean(def.defaultFailOpen),
      fromEnv: isSlotFromEnv(slot),
      envVar: slot?.envVar ?? def.envVar,
    };
  }
  return drafts;
}

function groupDefinitionsByCategory(
  definitions: readonly ModelRoleDefinition[],
  categoryLabels: Readonly<Record<string, string>>,
): CategoryGroup[] {
  const byCategory = new Map<string, ModelRoleDefinition[]>();
  for (const def of definitions) {
    const list = byCategory.get(def.category);
    if (list) {
      list.push(def);
    } else {
      byCategory.set(def.category, [def]);
    }
  }

  const groups: CategoryGroup[] = [];
  const seen = new Set<string>();

  for (const [category, label] of Object.entries(categoryLabels)) {
    const defs = byCategory.get(category);
    if (defs && defs.length > 0) {
      groups.push({ category, label, definitions: defs });
    }
    seen.add(category);
  }

  for (const [category, defs] of byCategory.entries()) {
    if (!seen.has(category) && defs.length > 0) {
      groups.push({ category, label: category, definitions: defs });
    }
  }

  return groups;
}

function targetIdentityKey(target: { providerId?: string; modelKey: string }): string {
  return `${target.providerId ?? ''}::${target.modelKey}`;
}

function buildLoadedTimeouts(
  definitions: readonly ModelRoleDefinition[],
  roles: Record<string, ModelRoleSlotState>,
): Record<string, Map<string, number>> {
  const timeouts: Record<string, Map<string, number>> = {};
  for (const def of definitions) {
    const map = new Map<string, number>();
    const slot = roles[def.key];
    if (slot?.targets) {
      for (const target of slot.targets) {
        if (typeof target.timeoutMs === 'number') {
          map.set(targetIdentityKey(target), target.timeoutMs);
        }
      }
    }
    timeouts[def.key] = map;
  }
  return timeouts;
}

function isRoleDraftChanged(draft: RoleDraft, initial: RoleDraft | undefined): boolean {
  if (!initial) return true;
  return (
    draft.enabled !== initial.enabled ||
    draft.failOpen !== initial.failOpen ||
    draft.targetsText.trim() !== initial.targetsText.trim()
  );
}

function toRoleSlot(draft: RoleDraft, timeouts?: Map<string, number>): RoleSlot {
  const targets = parseTargets(draft.targetsText).map((target) => {
    const timeoutMs = timeouts?.get(targetIdentityKey(target));
    return timeoutMs !== undefined ? { ...target, timeoutMs } : target;
  });
  return {
    enabled: draft.enabled,
    targets,
    failOpen: draft.failOpen,
  };
}

interface RoleRowProps {
  definition: ModelRoleDefinition;
  draft: RoleDraft;
  fieldError?: string;
  testResult?: ModelRoleTestResult;
  testing: boolean;
  disabled: boolean;
  baseId: string;
  models: { value: string; label: string }[];
  onChange(patch: Partial<RoleDraft>): void;
  onTest(): void;
}

function RoleRow({
  definition,
  draft,
  fieldError,
  testResult,
  testing,
  disabled,
  baseId,
  models,
  onChange,
  onTest,
}: RoleRowProps): ReactNode {
  const inputId = `${baseId}-${definition.key}-targets`;

  return (
    <Card>
      <div data-role-key={definition.key} className="space-y-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-af-dark-primary dark:text-af-light-primary">
                {definition.name}
              </h3>
              {draft.fromEnv ? (
                <StatusPill status="info" dot={false}>
                  {draft.envVar ? `From environment (${draft.envVar})` : 'From environment'}
                </StatusPill>
              ) : null}
            </div>
            {definition.description ? (
              <p className="text-xs text-af-dark-300 dark:text-af-light-300">
                {definition.description}
              </p>
            ) : null}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-3">
            <Switch
              name={`${definition.key}.enabled`}
              label="Enabled"
              aria-label={`Enable ${definition.name}`}
              checked={draft.enabled}
              disabled={disabled}
              onCheckedChange={(enabled) => onChange({ enabled })}
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={disabled || testing}
              onClick={onTest}
            >
              {testing ? 'Testing…' : 'Test'}
            </Button>
            {testResult ? (
              <div aria-live="polite" className="flex items-center gap-2 text-xs">
                <StatusPill status={testResult.ok ? 'success' : 'error'}>
                  {testResult.ok ? 'OK' : 'Failed'}
                </StatusPill>
                <span
                  className={cx(
                    testResult.ok
                      ? 'text-af-dark-300 dark:text-af-light-300'
                      : 'text-af-status-error',
                  )}
                >
                  {testResult.message}
                  {testResult.latencyMs !== undefined ? ` (${testResult.latencyMs} ms)` : ''}
                </span>
              </div>
            ) : null}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-[1fr_auto] sm:items-end">
          <label className="text-sm">
            Add fallback model
            <select
              aria-label={`Add model for ${definition.name}`}
              value=""
              disabled={disabled}
              onChange={(event) => {
                if (event.target.value) onChange({ targetsText: [draft.targetsText.trim(), event.target.value].filter(Boolean).join(', ') });
              }}
            >
              <option value="">Choose a model</option>
              {models.map(model => <option key={model.value} value={model.value}>{model.label}</option>)}
            </select>
          </label>
          <FormField
            label="Targets"
            htmlFor={inputId}
            hint="Ordered targets: provider::model, model"
            error={fieldError}
          >
            <Input
              id={inputId}
              type="text"
              value={draft.targetsText}
              placeholder={definition.placeholder ?? 'provider::model, model'}
              disabled={disabled}
              aria-invalid={fieldError ? true : undefined}
              onChange={(event) => onChange({ targetsText: event.target.value })}
            />
          </FormField>

          <div className="pb-1">
            <Switch
              name={`${definition.key}.failOpen`}
              label="Fail open"
              aria-label={`Fail open for ${definition.name}`}
              checked={draft.failOpen}
              disabled={disabled}
              onCheckedChange={(failOpen) => onChange({ failOpen })}
            />
          </div>
        </div>
      </div>
    </Card>
  );
}

/**
 * Shared settings panel for configuring per-role AI model targets,
 * enabled/fail-open switches, environment provenance, and connectivity tests.
 */
export function ModelRolesPanel({
  api,
  categoryLabels = MODEL_ROLE_CATEGORY_LABELS,
  providersApi,
  className,
}: ModelRolesPanelProps): ReactNode {
  const baseId = useId();
  const apiRef = useRef(api);
  apiRef.current = api;
  const loadSeqRef = useRef(0);
  const testSeqRef = useRef<Record<string, number>>({});
  const initialDraftsRef = useRef<Record<string, RoleDraft>>({});
  const loadedTimeoutsRef = useRef<Record<string, Map<string, number>>>({});

  const providersRef = useRef(providersApi);
  providersRef.current = providersApi;
  const [providers, setProviders] = useState<readonly ProviderListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [definitions, setDefinitions] = useState<readonly ModelRoleDefinition[]>([]);
  const [drafts, setDrafts] = useState<Record<string, RoleDraft>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string | undefined>>({});
  const [testResults, setTestResults] = useState<Record<string, ModelRoleTestResult | undefined>>({});
  const [testingKeys, setTestingKeys] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  const loadRoles = useCallback(async (opts: { silent?: boolean; notice?: string } = {}) => {
    const seq = ++loadSeqRef.current;
    if (!opts.silent) {
      setLoading(true);
    }
    setLoadError(null);
    try {
      const [result, availableProviders] = await Promise.all([apiRef.current.load(), providersRef.current?.list() ?? Promise.resolve([])]);
      if (seq !== loadSeqRef.current) return;
      setProviders(availableProviders);
      const nextDrafts = buildInitialDrafts(result.definitions, result.roles);
      initialDraftsRef.current = nextDrafts;
      loadedTimeoutsRef.current = buildLoadedTimeouts(result.definitions, result.roles);
      setDefinitions(result.definitions);
      setDrafts(nextDrafts);
      setFieldErrors({});
      setTestResults({});
      setSaveError(null);
      setSaveNotice(opts.notice ?? null);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setLoadError(err instanceof Error ? err.message : 'Failed to load model roles');
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadRoles();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [loadRoles]);

  const updateDraft = (key: string, patch: Partial<RoleDraft>): void => {
    setSaveNotice(null);
    setSaveError(null);
    setDrafts((prev) => {
      const current = prev[key];
      if (!current) return prev;
      return { ...prev, [key]: { ...current, ...patch } };
    });
    if (patch.targetsText !== undefined || patch.enabled !== undefined || patch.failOpen !== undefined) {
      testSeqRef.current[key] = (testSeqRef.current[key] ?? 0) + 1;
      setTestResults((prev) => ({ ...prev, [key]: undefined }));
    }
    if (patch.targetsText !== undefined) {
      const error = validateTargetsText(patch.targetsText);
      setFieldErrors((prev) => ({ ...prev, [key]: error }));
    }
  };

  const handleTest = async (key: string): Promise<void> => {
    const draft = drafts[key];
    if (!draft) return;

    const validationError = validateTargetsText(draft.targetsText);
    if (validationError) {
      setFieldErrors((prev) => ({ ...prev, [key]: validationError }));
      return;
    }

    const seq = (testSeqRef.current[key] = (testSeqRef.current[key] ?? 0) + 1);
    setTestingKeys((prev) => ({ ...prev, [key]: true }));
    try {
      const result = await apiRef.current.test(key, toRoleSlot(draft, loadedTimeoutsRef.current[key]));
      if (testSeqRef.current[key] !== seq) return;
      setTestResults((prev) => ({ ...prev, [key]: result }));
    } catch (err) {
      if (testSeqRef.current[key] !== seq) return;
      setTestResults((prev) => ({
        ...prev,
        [key]: {
          ok: false,
          message: err instanceof Error ? err.message : 'Test failed',
        },
      }));
    } finally {
      setTestingKeys((prev) => ({ ...prev, [key]: false }));
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setSaveError(null);
    setSaveNotice(null);

    const nextErrors: Record<string, string | undefined> = {};
    let hasError = false;
    const changed: string[] = [];
    for (const def of definitions) {
      const draft = drafts[def.key];
      if (!draft || draft.fromEnv) continue;
      const isChanged = isRoleDraftChanged(draft, initialDraftsRef.current[def.key]);
      if (isChanged) {
        changed.push(def.key);
      }
      if (!draft.enabled && !isChanged) {
        continue;
      }
      const err = validateTargetsText(draft.targetsText);
      if (err) {
        nextErrors[def.key] = err;
        hasError = true;
      }
    }
    if (hasError) {
      setFieldErrors(nextErrors);
      return;
    }

    const payload: Record<string, RoleSlot> = {};
    for (const def of definitions) {
      const draft = drafts[def.key];
      if (draft && !draft.fromEnv) {
        payload[def.key] = toRoleSlot(draft, loadedTimeoutsRef.current[def.key]);
      }
    }

    setSaving(true);
    try {
      await apiRef.current.save(payload, { changed });
      await loadRoles({ silent: true, notice: 'Saved' });
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save model roles');
    } finally {
      setSaving(false);
    }
  };

  if (loading || loadError || definitions.length === 0) {
    return (
      <RequestState
        loading={loading}
        error={loadError}
        empty={!loading && !loadError && definitions.length === 0}
        onRetry={() => void loadRoles()}
        emptyTitle="No model roles configured"
        className={className}
      />
    );
  }

  const groups = groupDefinitionsByCategory(definitions, categoryLabels);

  return (
    <form
      data-component="model-roles-panel"
      onSubmit={(e) => void handleSubmit(e)}
      className={cx('space-y-6', className)}
    >
      {groups.map((group) => (
        <Section key={group.category} title={group.label}>
          <div className="space-y-3">
            {group.definitions.map((def) => {
              const draft = drafts[def.key];
              if (!draft) return null;
              return (
                <RoleRow
                  key={def.key}
                  definition={def}
                  draft={draft}
                  fieldError={fieldErrors[def.key]}
                  testResult={testResults[def.key]}
                  testing={Boolean(testingKeys[def.key])}
                  disabled={saving || draft.fromEnv}
                  models={providers.flatMap(provider => providerModels(provider)
                    .filter(model => model.type === (def.kind ?? (def.key === 'agent' || def.key === 'utility' ? 'chat' : def.key)))
                    .map(model => ({ value: `${provider.id}::${model.key}`, label: `${provider.name}: ${model.name}` })))}
                  baseId={baseId}
                  onChange={(patch) => updateDraft(def.key, patch)}
                  onTest={() => void handleTest(def.key)}
                />
              );
            })}
          </div>
        </Section>
      ))}

      {saveError ? (
        <p role="alert" className="text-sm text-af-status-error">
          {saveError}
        </p>
      ) : null}

      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
        {saveNotice ? (
          <StatusPill status="success">{saveNotice}</StatusPill>
        ) : null}
      </div>
    </form>
  );
}
