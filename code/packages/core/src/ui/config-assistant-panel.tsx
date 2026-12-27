/**
 * Config Assistant panel for `@agent-fabric/core/ui` (docs/ARCHITECTURE.md §2.8).
 *
 * A natural-language settings chat that reads the redacted `ConfigManager`
 * snapshot + a service-provided setting schema, runs through the standard
 * `@agent-fabric/core/agent` stream envelope, and proposes exact setting diffs. Nothing is
 * written until the operator confirms the diff in a {@link ConfirmDialog}.
 *
 * The assistant signals a diff with the `propose_config_diff` tool call and a
 * feature escalation with `request_feature`. Services wire the optional
 * escalation hook to `af-task` / `af-agnt` (Maintainer PR flow); the library
 * never mutates production on its own.
 */

'use client';

import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { AgentEvent } from '../agent/types.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { cx } from './cx.js';

/** Tool-call name that proposes configuration diffs. */
export const CONFIG_DIFF_TOOL = 'propose_config_diff';
/** Tool-call name that asks for a code change beyond configuration. */
export const CONFIG_ESCALATION_TOOL = 'request_feature';

export interface ConfigAssistantEntry {
  key: string;
  value: string;
  isSecret: boolean;
  updatedAt?: string | null;
}

export interface ConfigAssistantSchemaEntry {
  key: string;
  label?: string;
  description?: string;
  type?: 'string' | 'number' | 'int' | 'boolean' | 'secret' | 'enum' | 'choice';
  secret?: boolean;
  enumValues?: readonly string[];
  options?: readonly string[];
  default?: string;
}

/** Minimal `ConfigManager` shape the panel needs (fully satisfied by ConfigManager). */
export interface ConfigAssistantConfig {
  toPublicEntries(): ConfigAssistantEntry[];
  isLocked?: boolean;
  set?(key: string, value: string, options?: { secret?: boolean }): Promise<void> | void;
  setIfUnchanged?(
    key: string,
    expectedBefore: string | undefined,
    nextValue: string,
    options?: { secret?: boolean },
  ): Promise<void> | void;
  delete?(key: string): Promise<void> | void;
}

/** Structural subset of `AgentRunner` used by the panel. */
export interface ConfigAssistantRunner {
  stream(input: string, options?: { signal?: AbortSignal }): AsyncIterable<AgentEvent>;
}

export interface ConfigDiff {
  key: string;
  before: string | null;
  after: string;
  secret?: boolean;
  action?: 'set' | 'delete';
}

export interface ConfigProposal {
  summary?: string;
  diffs: ConfigDiff[];
}

export interface RefusedConfigDiff {
  diff: ConfigDiff;
  reason: string;
}

export interface ValidatedConfigProposal {
  summary?: string;
  accepted: ConfigDiff[];
  refused: RefusedConfigDiff[];
}

export interface FeatureEscalationRequest {
  title: string;
  summary: string;
  service?: string;
  requestedBy?: string;
  target?: string;
  details?: unknown;
}

export interface ConfigAssistantPanelProps {
  config: ConfigAssistantConfig;
  runner?: ConfigAssistantRunner;
  schema?: readonly ConfigAssistantSchemaEntry[];
  /** Applies one confirmed diff; defaults to `config.set` / `config.delete`. */
  applyDiff?: (diff: ConfigDiff) => Promise<void> | void;
  /** Files a structured feature request with the maintainer flow (`af-task` / `af-agnt`). */
  onEscalate?: (request: FeatureEscalationRequest) => Promise<void> | void;
  service?: string;
  title?: string;
  className?: string;
}

interface ChatTurn {
  role: 'user' | 'assistant' | 'system';
  text: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseArguments(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'string') {
    try {
      return asRecord(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return asRecord(raw);
}

const nonStringAfterTypes = new WeakMap<ConfigDiff, string>();

function parseDiff(raw: unknown): ConfigDiff | null {
  const value = asRecord(raw);
  if (!value || typeof value.key !== 'string' || value.key.trim() === '') return null;
  const action = value.action === 'delete' ? 'delete' : 'set';
  if (action === 'set' && value.after === undefined) return null;
  const isStringAfter = typeof value.after === 'string';
  const after =
    action === 'delete'
      ? ''
      : isStringAfter
        ? (value.after as string)
        : typeof value.after === 'object'
          ? JSON.stringify(value.after)
          : String(value.after);
  const diff: ConfigDiff = {
    key: value.key.trim(),
    before: typeof value.before === 'string' ? value.before : null,
    after,
    ...(value.secret === true ? { secret: true } : {}),
    action,
  };
  if (action === 'set' && !isStringAfter) {
    nonStringAfterTypes.set(diff, value.after === null ? 'null' : typeof value.after);
  }
  return diff;
}

function isSchemaEntrySecret(entry: ConfigAssistantSchemaEntry): boolean {
  return entry.type === 'secret' || entry.secret === true;
}

const VALID_BOOLEAN_VALUES = new Set(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off']);

function validateDiffValue(diff: ConfigDiff, entry: ConfigAssistantSchemaEntry): string | null {
  if (diff.action === 'delete') return null;
  const rawType = nonStringAfterTypes.get(diff);
  if (rawType !== undefined) {
    return `expected ${entry.type ?? 'string'} string, got ${rawType}`;
  }
  switch (entry.type) {
    case 'number':
      if (diff.after.trim() === '' || !Number.isFinite(Number(diff.after))) {
        return `expected a number for "${diff.key}"`;
      }
      return null;
    case 'int':
      if (!/^-?\d+$/.test(diff.after.trim()) || !Number.isSafeInteger(Number(diff.after.trim()))) {
        return `expected an integer for "${diff.key}"`;
      }
      return null;
    case 'boolean':
      if (!VALID_BOOLEAN_VALUES.has(diff.after.trim().toLowerCase())) {
        return `expected a boolean for "${diff.key}"`;
      }
      return null;
    case 'enum':
    case 'choice': {
      const allowed = entry.options ?? entry.enumValues;
      if (allowed && !allowed.includes(diff.after)) {
        return `expected one of (${allowed.join(', ')}) for "${diff.key}"`;
      }
      return null;
    }
    default:
      return null;
  }
}

function resolveSnapshotBefore(
  key: string,
  entry: ConfigAssistantSchemaEntry,
  entries?: readonly ConfigAssistantEntry[],
): string | null | undefined {
  if (!entries) return undefined;
  const current = entries.find((item) => item.key === key);
  if (!current) return null;
  if (current.isSecret || isSchemaEntrySecret(entry)) {
    return current.updatedAt ?? '';
  }
  return current.value;
}

/** Validates a proposed configuration diff list against the known setting schema. */
export function validateConfigProposal(
  proposal: ConfigProposal,
  schema: readonly ConfigAssistantSchemaEntry[] = [],
  entries?: readonly ConfigAssistantEntry[],
): ValidatedConfigProposal {
  const schemaMap = new Map(schema.map((entry) => [entry.key, entry]));
  const accepted: ConfigDiff[] = [];
  const refused: RefusedConfigDiff[] = [];

  for (const diff of proposal.diffs) {
    const entry = schemaMap.get(diff.key);
    if (!entry) {
      refused.push({ diff, reason: `unknown key "${diff.key}"` });
      continue;
    }
    const typeError = validateDiffValue(diff, entry);
    if (typeError) {
      refused.push({ diff, reason: typeError });
      continue;
    }
    const isSecret = isSchemaEntrySecret(entry);
    const snapshotBefore = resolveSnapshotBefore(diff.key, entry, entries);
    const effectiveBefore = snapshotBefore !== undefined ? snapshotBefore : diff.before;
    const normalized: ConfigDiff =
      diff.action === 'delete'
        ? { key: diff.key, before: effectiveBefore, after: diff.after, action: 'delete' }
        : {
            key: diff.key,
            before: effectiveBefore,
            after: diff.after,
            action: 'set',
            ...(isSecret ? { secret: true } : {}),
          };
    accepted.push(normalized);
  }

  return {
    ...(proposal.summary !== undefined ? { summary: proposal.summary } : {}),
    accepted,
    refused,
  };
}

/** Extracts a configuration proposal from an agent `tool_call` event. */
export function extractConfigProposal(event: AgentEvent): ConfigProposal | null {
  if (event.type !== 'tool_call' || event.name !== CONFIG_DIFF_TOOL) return null;
  const args = parseArguments(event.arguments);
  if (!args || !Array.isArray(args.diffs)) return null;
  const diffs = args.diffs.map(parseDiff).filter((diff): diff is ConfigDiff => diff !== null);
  if (diffs.length === 0) return null;
  return { diffs, ...(typeof args.summary === 'string' ? { summary: args.summary } : {}) };
}

/** Extracts a feature escalation from an agent `tool_call` event. */
export function extractFeatureEscalation(event: AgentEvent): FeatureEscalationRequest | null {
  if (event.type !== 'tool_call' || event.name !== CONFIG_ESCALATION_TOOL) return null;
  const args = parseArguments(event.arguments);
  if (!args || typeof args.title !== 'string' || typeof args.summary !== 'string') return null;
  return {
    title: args.title,
    summary: args.summary,
    ...(typeof args.service === 'string' ? { service: args.service } : {}),
    ...(typeof args.requestedBy === 'string' ? { requestedBy: args.requestedBy } : {}),
    ...(typeof args.target === 'string' ? { target: args.target } : {}),
    ...(args.details !== undefined ? { details: args.details } : {}),
  };
}

/** Builds the system prompt handed to the settings agent. */
export function buildConfigAssistantSystemPrompt(
  entries: readonly ConfigAssistantEntry[],
  schema: readonly ConfigAssistantSchemaEntry[] = [],
): string {
  const secretKeys = new Set(schema.filter(isSchemaEntrySecret).map((entry) => entry.key));
  const current = entries
    .map((entry) => `${entry.key} = ${entry.isSecret || secretKeys.has(entry.key) ? '********' : entry.value}`)
    .sort()
    .join('\n');
  const schemaText = schema
    .map((entry) => {
      const type = entry.type ?? 'string';
      const allowed = entry.options ?? entry.enumValues;
      const options = allowed ? ` (one of: ${allowed.join(', ')})` : '';
      return `${entry.key}: ${type}${options}${entry.description ? ` — ${entry.description}` : ''}`;
    })
    .join('\n');
  return [
    'You are the configuration assistant for an Agent Fabric service.',
    'Only propose changes to the settings listed below. Never invent keys.',
    `Call the ${CONFIG_DIFF_TOOL} tool with { summary, diffs: [{ key, before, after, secret?, action? }] } to propose exact diffs.`,
    `If the request needs code changes beyond configuration, call ${CONFIG_ESCALATION_TOOL} with { title, summary, details }.`,
    '',
    'Current settings (secrets redacted):',
    current || '(none)',
    '',
    'Setting schema:',
    schemaText || '(no schema supplied)',
  ].join('\n');
}

/** Applies confirmed diffs through the config store (or a custom applier). */
export async function applyConfigDiffs(
  config: ConfigAssistantConfig,
  diffs: readonly ConfigDiff[],
  applyDiff?: (diff: ConfigDiff) => Promise<void> | void,
  schema?: readonly ConfigAssistantSchemaEntry[],
): Promise<ConfigDiff[]> {
  const schemaMap = schema ? new Map(schema.map((entry) => [entry.key, entry])) : null;
  const normalizedDiffs: ConfigDiff[] = diffs.map((diff) => {
    const schemaEntry = schemaMap?.get(diff.key);
    if (schemaMap && !schemaEntry) {
      throw new Error(`Unknown setting "${diff.key}"`);
    }
    const isSecret = schemaEntry ? isSchemaEntrySecret(schemaEntry) : diff.secret === true;
    return diff.action === 'delete'
      ? { ...diff, action: 'delete' }
      : { ...diff, secret: isSecret, action: 'set' };
  });

  if (!applyDiff && config.setIfUnchanged) {
    const currentEntries = config.toPublicEntries();
    for (const diff of normalizedDiffs) {
      if (diff.action === 'delete') continue;
      const current = currentEntries.find((item) => item.key === diff.key);
      const currentBefore = current
        ? (current.isSecret || diff.secret ? (current.updatedAt ?? '') : current.value)
        : undefined;
      const expectedBefore = diff.before ?? undefined;
      if (currentBefore !== expectedBefore) {
        const conflict = new Error(`409 Conflict: setting "${diff.key}" changed since proposal`);
        (conflict as { status?: number }).status = 409;
        throw conflict;
      }
    }
  }

  const applied: ConfigDiff[] = [];
  for (const resolvedDiff of normalizedDiffs) {
    try {
      if (applyDiff) {
        await applyDiff(resolvedDiff);
      } else if (resolvedDiff.action === 'delete') {
        if (!config.delete) throw new Error(`Config store cannot delete ${resolvedDiff.key}`);
        await config.delete(resolvedDiff.key);
      } else if (config.setIfUnchanged) {
        await config.setIfUnchanged(
          resolvedDiff.key,
          resolvedDiff.before ?? undefined,
          resolvedDiff.after,
          { secret: resolvedDiff.secret },
        );
      } else {
        if (!config.set) throw new Error(`Config store cannot set ${resolvedDiff.key}`);
        await config.set(resolvedDiff.key, resolvedDiff.after, { secret: resolvedDiff.secret });
      }
      applied.push(resolvedDiff);
    } catch (err) {
      if (applied.length > 0 && typeof err === 'object' && err !== null) {
        (err as { appliedDiffs?: ConfigDiff[] }).appliedDiffs = applied;
      }
      throw err;
    }
  }
  return applied;
}

function formatApplyError(err: unknown): string {
  const status = typeof err === 'object' && err !== null && 'status' in err ? (err as { status?: unknown }).status : undefined;
  const message = err instanceof Error ? err.message : String(err);
  if (status === 409 && !message.includes('409')) {
    return `409 Conflict: ${message}`;
  }
  return message;
}

export function ConfigAssistantPanel({
  config,
  runner,
  schema = [],
  applyDiff,
  onEscalate,
  service,
  title = 'Config Assistant',
  className,
}: ConfigAssistantPanelProps): ReactNode {
  const [turns, setTurns] = useState<ChatTurn[]>([
    {
      role: 'system',
      text: 'Describe a settings change. I will show an exact diff before anything is applied.',
    },
  ]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [proposal, setProposal] = useState<ValidatedConfigProposal | null>(null);
  const [escalation, setEscalation] = useState<FeatureEscalationRequest | null>(null);
  const [appliedNote, setAppliedNote] = useState<string | null>(null);

  const entries = config.toPublicEntries();

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const prompt = input.trim();
    if (!prompt || busy) return;
    setInput('');
    setError(null);
    setAppliedNote(null);
    setTurns((current) => [...current, { role: 'user', text: prompt }]);

    if (!runner) {
      setTurns((current) => [
        ...current,
        {
          role: 'system',
          text: 'Config Assistant is not connected to an agent runner. Configure model roles to enable it.',
        },
      ]);
      return;
    }

    setBusy(true);
    let assistantText = '';
    const snapshotEntries = config.toPublicEntries();
    try {
      const systemContext = buildConfigAssistantSystemPrompt(snapshotEntries, schema);
      const runnerInput = `${systemContext}\n\nUser request:\n${prompt}`;
      for await (const agentEvent of runner.stream(runnerInput)) {
        if (agentEvent.type === 'text_delta') {
          assistantText += agentEvent.text;
        } else if (agentEvent.type === 'error') {
          setError(agentEvent.error);
        } else {
          const diff = extractConfigProposal(agentEvent);
          if (diff) setProposal(validateConfigProposal(diff, schema, snapshotEntries));
          const request = extractFeatureEscalation(agentEvent);
          if (request) {
            if (onEscalate) {
              setEscalation(request);
            } else {
              setTurns((current) => [
                ...current,
                {
                  role: 'system',
                  text: `Feature request "${request.title}" cannot be handed over because no escalation handler is configured.`,
                },
              ]);
            }
          }
        }
      }
      if (assistantText.trim() !== '') {
        setTurns((current) => [...current, { role: 'assistant', text: assistantText }]);
      }
    } catch (streamError) {
      setError(streamError instanceof Error ? streamError.message : String(streamError));
    } finally {
      setBusy(false);
    }
  };

  const confirmDiff = async (): Promise<void> => {
    if (!proposal || proposal.accepted.length === 0) return;
    try {
      const applied = await applyConfigDiffs(config, proposal.accepted, applyDiff, schema);
      setAppliedNote(`Applied ${applied.length} change${applied.length === 1 ? '' : 's'}.`);
      setProposal(null);
    } catch (applyError) {
      const applied = (applyError as { appliedDiffs?: ConfigDiff[] } | null)?.appliedDiffs;
      if (applied && applied.length > 0) {
        const appliedKeys = new Set(applied.map((d) => d.key));
        setProposal((current) =>
          current
            ? {
                ...current,
                accepted: current.accepted.filter((d) => !appliedKeys.has(d.key)),
              }
            : null,
        );
        setError(
          `Applied ${applied.map((d) => d.key).join(', ')} before error: ${formatApplyError(applyError)}`,
        );
      } else {
        setError(formatApplyError(applyError));
      }
    }
  };

  const confirmEscalation = async (): Promise<void> => {
    if (!escalation || !onEscalate) return;
    try {
      await onEscalate(escalation);
      setAppliedNote('Feature request submitted to the maintainer queue.');
      setEscalation(null);
    } catch (escalateError) {
      setError(escalateError instanceof Error ? escalateError.message : String(escalateError));
    }
  };

  return (
    <div className={cx('flex h-full min-h-0 flex-col gap-3 text-af-dark-primary dark:text-af-light-primary', className)} data-panel="config-assistant">
      <header className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-af-dark-primary dark:text-af-light-primary">{title}</h3>
        {config.isLocked ? (
          <span className="rounded-af bg-af-status-warning/15 px-2 py-0.5 text-xs text-af-status-warning">
            Locked
          </span>
        ) : null}
      </header>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto rounded-af border border-af-light-200 p-3 dark:border-af-dark-200">
        {turns.map((turn, index) => (
          <p
            key={`${turn.role}-${index}`}
            data-role={turn.role}
            className={cx(
              'max-w-[95%] rounded-af px-3 py-2 text-sm',
              turn.role === 'user'
                ? 'ml-auto bg-af-accent-500/15'
                : turn.role === 'system'
                  ? 'bg-af-light-secondary dark:bg-af-dark-200'
                  : 'bg-af-light-100 dark:bg-af-dark-300',
            )}
          >
            {turn.text}
          </p>
        ))}
        {busy ? <p className="text-xs text-af-dark-300 dark:text-af-light-300">Thinking…</p> : null}
      </div>

      {entries.length > 0 ? (
        <details className="rounded-af border border-af-light-200 px-3 py-2 text-xs dark:border-af-dark-200">
          <summary className="cursor-pointer">Current settings ({entries.length})</summary>
          <dl className="mt-2 grid grid-cols-[auto,1fr] gap-x-3 gap-y-1">
            {entries.map((entry) => (
              <div key={entry.key} className="contents">
                <dt className="font-mono text-af-dark-300 dark:text-af-light-300">{entry.key}</dt>
                <dd className="truncate">{entry.value}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}

      {error ? <p className="text-xs text-af-status-error">{error}</p> : null}
      {appliedNote ? <p className="text-xs text-af-status-success">{appliedNote}</p> : null}

      <form onSubmit={submit} className="flex items-end gap-2">
        <textarea
          aria-label="Settings request"
          value={input}
          onChange={(event) => setInput(event.target.value)}
          rows={2}
          placeholder="e.g. Increase the search result limit to 25"
          className="min-h-[42px] flex-1 resize-none rounded-af border border-af-light-200 bg-transparent px-3 py-2 text-sm text-af-dark-primary dark:border-af-dark-200 dark:text-af-light-primary"
        />
        <button
          type="submit"
          disabled={busy || input.trim() === ''}
          className="rounded-af bg-af-accent-filled px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
        >
          Send
        </button>
      </form>

      <ConfirmDialog
        open={proposal !== null}
        title="Apply configuration changes?"
        confirmLabel="Apply"
        busy={busy || (proposal?.accepted.length ?? 0) === 0}
        onConfirm={() => void confirmDiff()}
        onCancel={() => setProposal(null)}
      >
        {proposal?.summary ? <p className="mb-2">{proposal.summary}</p> : null}
        {proposal && proposal.accepted.length > 0 ? (
          <ul className="space-y-1 font-mono text-xs">
            {proposal.accepted.map((diff) => (
              <li key={`${diff.key}-${diff.action ?? 'set'}`}>
                {diff.key}: {diff.before ?? '(unset)'} →{' '}
                {diff.action === 'delete' ? '(delete)' : diff.secret ? '********' : diff.after}
              </li>
            ))}
          </ul>
        ) : null}
        {proposal && proposal.refused.length > 0 ? (
          <ul data-refused-diffs className="mt-2 space-y-1 font-mono text-xs text-af-status-error">
            {proposal.refused.map((item) => (
              <li key={`refused-${item.diff.key}-${item.diff.action ?? 'set'}`}>
                Refused: {item.diff.key} — {item.reason}
              </li>
            ))}
          </ul>
        ) : null}
      </ConfirmDialog>

      {onEscalate ? (
        <ConfirmDialog
          open={escalation !== null}
          title="Request a code change?"
          confirmLabel="Submit request"
          onConfirm={() => void confirmEscalation()}
          onCancel={() => setEscalation(null)}
        >
          {escalation ? (
            <div className="space-y-1">
              <p className="font-medium">{escalation.title}</p>
              <p>{escalation.summary}</p>
              {service ? <p className="text-xs text-af-dark-300 dark:text-af-light-300">Service: {service}</p> : null}
            </div>
          ) : null}
        </ConfirmDialog>
      ) : null}
    </div>
  );
}