/**
 * The "Assistant" page of every service (`@agent-fabric/core/ui`): the chat of
 * the settings agent plus its proposals as cards. Uses the addresses of
 * `createAssistantRoutes`; the page never calls a model itself and never writes a
 * setting without the person pressing "Apply".
 */

'use client';

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { SettingsAgentDiff } from '../agent/settingsAgent.js';
import { AssistantChat, type AssistantChatTransport } from './assistant-chat.js';
import { cx } from './cx.js';
import { isAdminSession } from './is-admin.js';
import { Button } from './primitives.js';
import { readApiError } from './read-api-error.js';

export interface AssistantPageProps {
  /** Where `createAssistantRoutes` is served. Defaults to `/api/assistant`. */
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

type CardState = 'pending' | 'applied' | 'rejected' | 'expired' | 'failed';

function isProposal(value: unknown): value is Proposal {
  const record = value as { type?: unknown; id?: unknown; diffs?: unknown } | null;
  return record?.type === undefined && typeof record?.id === 'string' && Array.isArray(record.diffs);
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

export function AssistantPage({
  basePath = '/api/assistant',
  sessionUrl = '/api/auth/session',
  modelsHref = '/settings?section=models',
  className,
}: AssistantPageProps = {}): ReactNode {
  const base = basePath.replace(/\/+$/, '');
  const [admin, setAdmin] = useState<boolean | null>(null);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [noModel, setNoModel] = useState(false);

  useEffect(() => {
    let current = true;
    void (async () => {
      let next = false;
      try {
        const response = await fetch(sessionUrl, { credentials: 'same-origin', headers: { accept: 'application/json' } });
        next = response.ok && isAdminSession(await response.json());
      } catch {
        // Without a session reply nobody is shown the chat.
      }
      if (current) setAdmin(next);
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

  if (admin === null) return <p className="text-sm">Loading…</p>;
  if (!admin) return <p className="text-sm">Only administrators can use the assistant.</p>;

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
        greeting="Ask about the settings of this service, or say what should change. Nothing changes until you press Apply."
        transport={transport}
        onEvent={(event: unknown) => {
          if (isProposal(event)) setProposals((current) => [...current, event]);
        }}
      >
        {proposals.map((proposal) => (
          <ProposalCard key={proposal.id} proposal={proposal} basePath={base} />
        ))}
      </AssistantChat>
    </div>
  );
}
