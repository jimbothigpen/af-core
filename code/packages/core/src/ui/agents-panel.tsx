/**
 * The "Agents" settings section (`@agent-fabric/core/ui`): the built-in agents
 * of the service, each on or off, with its model role and own additional
 * instructions.
 */

'use client';

import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { BuiltInAgentUpdate, BuiltInAgentView } from '../agent/definitions.js';
import { agentsApi, type AgentsApi } from './agentsApi.js';
import { Button, Switch, Textarea } from './primitives.js';

/** Same as `MAX_AGENT_ADDITIONAL_INSTRUCTIONS_LENGTH`; importing it would bundle the schema code. */
const MAX_INSTRUCTIONS = 4000;

export interface AgentsPanelProps {
  /** Defaults to the addresses of `createAgentDefinitionRoutes` at `/api/agents`. */
  api?: AgentsApi;
  modelsHref?: string;
}

function AgentCard({ initial, api, modelsHref }: { initial: BuiltInAgentView; api: AgentsApi; modelsHref: string }): ReactNode {
  const [agent, setAgent] = useState(initial);
  const [instructions, setInstructions] = useState(initial.additionalInstructions);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const save = async (patch: BuiltInAgentUpdate): Promise<void> => {
    setBusy(true);
    setNote(null);
    setError(null);
    try {
      setAgent(await api.update(agent.key, patch));
      setNote('Saved.');
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <article data-agent={agent.key} className="min-w-0 space-y-3 rounded-af border border-af-light-200 p-3 dark:border-af-dark-200">
      <header className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">{agent.name}</h3>
        <span className="rounded-full border border-af-light-200 px-2 py-0.5 text-xs dark:border-af-dark-200">
          {agent.source}
        </span>
      </header>
      <p className="text-sm text-af-dark-300 dark:text-af-light-300">{agent.description}</p>
      <p className="text-xs">
        Model role: {agent.modelRole} ·{' '}
        <a href={modelsHref} className="underline">
          Models
        </a>
      </p>
      <Switch
        label="Enabled"
        checked={agent.enabled}
        disabled={busy}
        onCheckedChange={(enabled) => void save({ enabled })}
      />
      <Textarea
        label="Additional instructions"
        hint="Added after the built-in instructions. They give the agent no further tools or rights."
        rows={4}
        maxLength={MAX_INSTRUCTIONS}
        value={instructions}
        onChange={(event) => setInstructions(event.target.value)}
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" disabled={busy} onClick={() => void save({ additionalInstructions: instructions })}>
          Save
        </Button>
        {note ? (
          <span role="status" className="text-xs">
            {note}
          </span>
        ) : null}
        {error ? (
          <span role="alert" className="text-xs text-af-status-error">
            {error}
          </span>
        ) : null}
      </div>
    </article>
  );
}

export function AgentsPanel({ api, modelsHref = '/settings?section=models' }: AgentsPanelProps): ReactNode {
  const client = useMemo(() => api ?? agentsApi(), [api]);
  const [agents, setAgents] = useState<BuiltInAgentView[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    client.list().then(
      (list) => current && setAgents(list),
      (loadError: unknown) => current && setError(loadError instanceof Error ? loadError.message : String(loadError)),
    );
    return () => {
      current = false;
    };
  }, [client]);

  if (error) {
    return (
      <p role="alert" className="text-sm text-af-status-error">
        {error}
      </p>
    );
  }
  if (!agents) return <p className="text-sm">Loading…</p>;
  if (agents.length === 0) return <p className="text-sm">This service has no built-in agents.</p>;
  return (
    <div data-panel="agents" className="space-y-3">
      {agents.map((agent) => (
        <AgentCard key={agent.key} initial={agent} api={client} modelsHref={modelsHref} />
      ))}
    </div>
  );
}
