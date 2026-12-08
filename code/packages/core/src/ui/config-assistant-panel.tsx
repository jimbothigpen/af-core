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
 * escalation hook to `af-ldgr` / `af-agnt` (Maintainer PR flow); the library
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
  type?: 'string' | 'number' | 'boolean' | 'secret' | 'enum';
  enumValues?: readonly string[];
  default?: string;
}

/** Minimal `ConfigManager` shape the panel needs (fully satisfied by ConfigManager). */
export interface ConfigAssistantConfig {
  toPublicEntries(): ConfigAssistantEntry[];
  isLocked?: boolean;
  set?(key: string, value: string, options?: { secret?: boolean }): Promise<void> | void;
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
  /** Files a structured feature request with the maintainer flow (`af-ldgr` / `af-agnt`). */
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

function parseDiff(raw: unknown): ConfigDiff | null {
  const value = asRecord(raw);
  if (!value || typeof value.key !== 'string' || value.key.trim() === '') return null;
  const action = value.action === 'delete' ? 'delete' : 'set';
  const after = typeof value.after === 'string' ? value.after : '';
  if (action === 'set' && typeof value.after !== 'string') return null;
  return {
    key: value.key.trim(),
    before: typeof value.before === 'string' ? value.before : null,
    after,
    ...(value.secret === true ? { secret: true } : {}),
    action,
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
  const current = entries
    .map((entry) => `${entry.key} = ${entry.isSecret ? '********' : entry.value}`)
    .sort()
    .join('\n');
  const schemaText = schema
    .map((entry) => {
      const type = entry.type ?? 'string';
      const options = entry.enumValues ? ` (one of: ${entry.enumValues.join(', ')})` : '';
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
): Promise<ConfigDiff[]> {
  const applied: ConfigDiff[] = [];
  for (const diff of diffs) {
    if (applyDiff) {
      await applyDiff(diff);
    } else if (diff.action === 'delete') {
      if (!config.delete) throw new Error(`Config store cannot delete ${diff.key}`);
      await config.delete(diff.key);
    } else {
      if (!config.set) throw new Error(`Config store cannot set ${diff.key}`);
      await config.set(diff.key, diff.after, { secret: diff.secret === true });
    }
    applied.push(diff);
  }
  return applied;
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
  const [proposal, setProposal] = useState<ConfigProposal | null>(null);
  const [escalation, setEscalation] = useState<FeatureEscalationRequest | null>(null);
  const [appliedNote, setAppliedNote] = useState<string | null>(null);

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
    try {
      for await (const agentEvent of runner.stream(prompt)) {
        if (agentEvent.type === 'text_delta') {
          assistantText += agentEvent.text;
        } else if (agentEvent.type === 'error') {
          setError(agentEvent.error);
        } else {
          const diff = extractConfigProposal(agentEvent);
          if (diff) setProposal(diff);
          const request = extractFeatureEscalation(agentEvent);
          if (request) setEscalation(request);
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
    if (!proposal) return;
    try {
      const applied = await applyConfigDiffs(config, proposal.diffs, applyDiff);
      setAppliedNote(`Applied ${applied.length} change${applied.length === 1 ? '' : 's'}.`);
      setProposal(null);
    } catch (applyError) {
      setError(applyError instanceof Error ? applyError.message : String(applyError));
    }
  };

  const confirmEscalation = async (): Promise<void> => {
    if (!escalation) return;
    try {
      await onEscalate?.(escalation);
      setAppliedNote('Feature request submitted to the maintainer queue.');
      setEscalation(null);
    } catch (escalateError) {
      setError(escalateError instanceof Error ? escalateError.message : String(escalateError));
    }
  };

  const entries = config.toPublicEntries();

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
          className="rounded-af bg-af-accent-500 px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
        >
          Send
        </button>
      </form>

      <ConfirmDialog
        open={proposal !== null}
        title="Apply configuration changes?"
        confirmLabel="Apply"
        busy={busy}
        onConfirm={() => void confirmDiff()}
        onCancel={() => setProposal(null)}
      >
        {proposal?.summary ? <p className="mb-2">{proposal.summary}</p> : null}
        <ul className="space-y-1 font-mono text-xs">
          {proposal?.diffs.map((diff) => (
            <li key={`${diff.key}-${diff.action ?? 'set'}`}>
              {diff.key}: {diff.before ?? '(unset)'} → {diff.action === 'delete' ? '(delete)' : diff.after}
            </li>
          ))}
        </ul>
      </ConfirmDialog>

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
    </div>
  );
}