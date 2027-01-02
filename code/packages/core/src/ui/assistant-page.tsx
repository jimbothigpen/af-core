/**
 * The "Assistant" page of every service (`@agent-fabric/core/ui`): one chat, with
 * settings proposals and pending data actions as cards. Uses the addresses of
 * `createAssistantEntryRoutes`; the page never calls a model itself, never writes
 * a setting without the person pressing "Apply" and never runs a pending action
 * without "Confirm".
 */

'use client';

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { SettingsAgentDiff } from '../agent/settingsAgent.js';
import { AssistantChat, type AssistantActionDecision, type AssistantChatTransport } from './assistant-chat.js';
import { cx } from './cx.js';
import { Button } from './primitives.js';
import { readApiError } from './read-api-error.js';

export interface AssistantPageProps {
  /** Where `createAssistantEntryRoutes` is served. Defaults to `/api/assistant`. */
  basePath?: string;
  /** Defaults to `/api/auth/session`. */
  sessionUrl?: string;
  /** Where the models are set. Defaults to `/settings?section=models`. */
  modelsHref?: string;
  className?: string;
}

interface Proposal {
  id: string;
  summary?: string;
  diffs: SettingsAgentDiff[];
}

interface PendingAction {
  id: string;
  tool: string;
  args: unknown;
}

type CardState = 'pending' | 'applied' | 'rejected' | 'expired' | 'failed';

function isProposal(value: unknown): value is Proposal {
  const record = value as { type?: unknown; id?: unknown; diffs?: unknown } | null;
  return record?.type === undefined && typeof record?.id === 'string' && Array.isArray(record.diffs);
}

function isPendingAction(value: unknown): value is PendingAction {
  const record = value as { type?: unknown; id?: unknown; tool?: unknown } | null;
  return record?.type === 'pending_action' && typeof record.id === 'string' && typeof record.tool === 'string';
}

function isSignedIn(session: unknown): boolean {
  const record = session as { authenticated?: unknown; user?: unknown } | null;
  return record?.authenticated !== false && typeof record?.user === 'object' && record.user !== null;
}

function DiffValue({ side, value }: { side: 'before' | 'after'; value: string | null }): ReactNode {
  return (
    <>
      <dt className="text-af-dark-300 dark:text-af-light-300">{side === 'before' ? 'Before' : 'After'}</dt>
      <dd {...{ [`data-diff-${side}`]: true }} className="min-w-0 whitespace-pre-wrap break-all font-mono">
        {value ?? '(not set)'}
      </dd>
    </>
  );
}

function ProposalCard({ proposal, basePath }: { proposal: Proposal; basePath: string }): ReactNode {
  const [state, setState] = useState<CardState>('pending');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const decide = async (action: 'apply' | 'reject'): Promise<void> => {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch(`${basePath}/proposals/${encodeURIComponent(proposal.id)}/${action}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      });
      if (response.ok) {
        if (action === 'reject') {
          setState('rejected');
          setMessage('Rejected.');
        } else {
          const body = (await response.json().catch(() => null)) as { restartRequired?: unknown } | null;
          const restart = Array.isArray(body?.restartRequired) && body.restartRequired.length > 0;
          setState('applied');
          setMessage(restart ? 'Applied. Restart the service for this to take effect.' : 'Applied.');
        }
      } else if (response.status === 410) {
        setState('expired');
        setMessage('Expired. Nothing was changed.');
      } else {
        // A server fault may pass, so the buttons stay; a refusal is final.
        if (response.status < 500 && response.status !== 429) setState('failed');
        setMessage(await readApiError(response));
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <article
      data-proposal={proposal.id}
      data-state={state}
      className="min-w-0 space-y-2 rounded-af border border-af-light-200 p-3 text-sm dark:border-af-dark-200"
    >
      {proposal.summary ? <h3 className="break-words font-semibold">{proposal.summary}</h3> : null}
      {proposal.diffs.map((diff) => (
        <div key={diff.key} className="min-w-0 space-y-1">
          <p className="break-all font-mono font-medium">{diff.key}</p>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 text-xs">
            <DiffValue side="before" value={diff.before} />
            <DiffValue side="after" value={diff.action === 'delete' ? '(back to default)' : diff.after} />
          </dl>
        </div>
      ))}
      {state === 'pending' ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy} onClick={() => void decide('apply')}>
            Apply
          </Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void decide('reject')}>
            Reject
          </Button>
        </div>
      ) : null}
      {message ? (
        <p role="status" className="break-words text-xs">
          {message}
        </p>
      ) : null}
    </article>
  );
}

function ActionCard({
  action,
  basePath,
  onDecided,
}: {
  action: PendingAction;
  basePath: string;
  onDecided: (id: string, decision: AssistantActionDecision) => void;
}): ReactNode {
  const [state, setState] = useState<CardState>('pending');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const settle = (next: AssistantActionDecision): void => {
    setState(next);
    onDecided(action.id, next);
  };

  const decide = async (decision: 'confirm' | 'reject'): Promise<void> => {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch(`${basePath}/actions/${encodeURIComponent(action.id)}/${decision}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      });
      if (response.ok) {
        if (decision === 'reject') {
          settle('rejected');
          setMessage('Rejected. Nothing was run.');
        } else {
          const body = (await response.json().catch(() => null)) as { ok?: unknown; error?: unknown } | null;
          if (body?.ok === true) {
            settle('applied');
            setMessage('Done.');
          } else {
            // The confirmation is used up, so there is no second try.
            settle('failed');
            setMessage(typeof body?.error === 'string' ? `Failed: ${body.error}` : 'The result is unknown.');
          }
        }
      } else if (response.status === 410) {
        settle('expired');
        setMessage('Expired. Nothing was run.');
      } else {
        // A server fault may pass, so the buttons stay; a refusal is final.
        if (response.status < 500 && response.status !== 429) settle('failed');
        setMessage(await readApiError(response));
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <article
      data-pending-action={action.id}
      data-state={state}
      className="min-w-0 space-y-2 rounded-af border border-af-light-200 p-3 text-sm dark:border-af-dark-200"
    >
      <h3 className="break-words font-semibold">
        Confirm this action: <span className="break-all font-mono">{action.tool}</span>
      </h3>
      <pre className="min-w-0 whitespace-pre-wrap break-all font-mono text-xs">
        {JSON.stringify(action.args, null, 2)}
      </pre>
      {state === 'pending' ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="danger" disabled={busy} onClick={() => void decide('confirm')}>
            Confirm
          </Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void decide('reject')}>
            Reject
          </Button>
        </div>
      ) : null}
      {message ? (
        <p role="status" className="break-words text-xs">
          {message}
        </p>
      ) : null}
    </article>
  );
}

export function AssistantPage({
  basePath = '/api/assistant',
  sessionUrl = '/api/auth/session',
  modelsHref = '/settings?section=models',
  className,
}: AssistantPageProps = {}): ReactNode {
  const base = basePath.replace(/\/+$/, '');
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [actions, setActions] = useState<PendingAction[]>([]);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [decisions, setDecisions] = useState<Record<string, AssistantActionDecision>>({});
  const [noModel, setNoModel] = useState(false);

  useEffect(() => {
    let current = true;
    void (async () => {
      let next = false;
      try {
        const response = await fetch(sessionUrl, { credentials: 'same-origin', headers: { accept: 'application/json' } });
        next = response.ok && isSignedIn(await response.json());
      } catch {
        // Without a session reply nobody is shown the chat.
      }
      if (current) setSignedIn(next);
    })();
    return () => {
      current = false;
    };
  }, [sessionUrl]);

  const transport: AssistantChatTransport = async (input, init) => {
    setNoModel(false);
    const response = await fetch(`${base}/chat`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { accept: 'text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ input }),
      signal: init?.signal,
    });
    if (response.ok) return response;
    const body = (await response
      .clone()
      .json()
      .catch(() => null)) as { error?: unknown } | null;
    if (body?.error === 'no_model_for_role') {
      setNoModel(true);
      throw new Error('The message was not answered.');
    }
    throw new Error(await readApiError(response));
  };

  if (signedIn === null) return <p className="text-sm">Loading…</p>;
  if (!signedIn) return <p className="text-sm">Sign in to use the assistant.</p>;

  return (
    <div data-component="assistant-page" className={cx('flex h-[75dvh] min-h-[24rem] min-w-0 flex-col gap-3', className)}>
      {noModel ? (
        <p data-no-model="true" role="alert" className="rounded-af bg-af-status-warning/15 px-3 py-2 text-sm">
          No model is set for the assistant.{' '}
          <a href={modelsHref} className="underline">
            Set one in Settings &gt; Models
          </a>
        </p>
      ) : null}
      <AssistantChat
        className="min-w-0 flex-1"
        greeting="Ask about your data or the settings of this service. A deletion waits until you press Confirm, a settings change until you press Apply."
        transport={transport}
        decisions={decisions}
        onEvent={(event: unknown) => {
          if (isProposal(event)) setProposals((current) => [...current, event]);
          if (isPendingAction(event)) setActions((current) => [...current, event]);
        }}
      >
        {proposals.map((proposal) => (
          <ProposalCard key={proposal.id} proposal={proposal} basePath={base} />
        ))}
        {actions.map((action) => (
          <ActionCard
            key={action.id}
            action={action}
            basePath={base}
            onDecided={(id, decision) => setDecisions((current) => ({ ...current, [id]: decision }))}
          />
        ))}
      </AssistantChat>
    </div>
  );
}
