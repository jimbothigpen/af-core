/**
 * Streaming assistant chat for `@agent-fabric/core/ui` (docs/ARCHITECTURE.md §2.8).
 *
 * `AssistantChat` is a presentational + streaming pane wired to the standard
 * `@agent-fabric/core/agent` `stream()` SSE envelope. It accepts either the async event
 * stream directly or a `fetch`-style transport returning a `Response` with
 * `text/event-stream`, and renders `text_delta`, `tool_call`, `tool_result`,
 * `status`, `done`, and `error` events.
 */

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { readAgentSse } from '../agent/sse.js';
import type { AgentEvent, AgentRunResult, ChatMessage } from '../agent/types.js';
import { cx } from './cx.js';

export { readAgentSse };

const DEFAULT_HISTORY_LIMIT = 20;

/** Transport that returns a streaming `Response` (e.g. `fetch('/api/assistant', …)`). */
export type AssistantChatTransport = (
  input: string,
  init?: { signal?: AbortSignal; messages?: ChatMessage[] },
) => Promise<Response>;

export interface AssistantChatProps {
  /** Async agent event stream (preferred when the runner lives in-process). */
  stream?: (
    input: string,
    options?: { signal?: AbortSignal; messages?: ChatMessage[] },
  ) => AsyncIterable<AgentEvent>;
  /** `fetch`-style transport returning an SSE `Response`. Used when `stream` is absent. */
  transport?: AssistantChatTransport;
  /** Maximum number of recent messages sent with each request. Defaults to `20`. */
  historyLimit?: number;
  /** Called for every event, e.g. to feed a `GenerativeWidgetRegistry`. */
  onEvent?: (event: AgentEvent) => void;
  onDone?: (result: AgentRunResult) => void;
  /** Initial assistant/system greeting. */
  greeting?: string;
  placeholder?: string;
  title?: string;
  /** Extra controls rendered in the header. */
  actions?: ReactNode;
  /** Decisions on pending actions by action id; the tool activity shows them. */
  decisions?: Readonly<Record<string, AssistantActionDecision>>;
  /** Rendered below the conversation, e.g. proposal cards. */
  children?: ReactNode;
  className?: string;
}

export interface AssistantToolActivity {
  id: string;
  name: string;
  /** `pending`: nothing has run; the call waits for the person to confirm it. */
  status: 'running' | 'ok' | 'error' | 'pending';
  output?: string;
  error?: string;
  /** The action to confirm, when `status` is `pending`. */
  actionId?: string;
}

/** What the person did with a pending action. */
export type AssistantActionDecision = 'applied' | 'rejected' | 'expired' | 'failed';

const DECIDED: Record<AssistantActionDecision, { status: string; label: string }> = {
  applied: { status: 'ok', label: 'ok' },
  rejected: { status: 'rejected', label: 'rejected, not run' },
  expired: { status: 'expired', label: 'expired, not run' },
  failed: { status: 'error', label: 'failed' },
};

/** The action id when a tool's output says that it only waits for confirmation. */
function pendingActionId(output: string | undefined, tool: string): string | undefined {
  try {
    const parsed = JSON.parse(output ?? '') as { status?: unknown; actionId?: unknown; tool?: unknown } | null;
    return parsed?.status === 'pending_confirmation' && parsed.tool === tool && typeof parsed.actionId === 'string'
      ? parsed.actionId
      : undefined;
  } catch {
    return undefined;
  }
}

interface AssistantTurn {
  role: 'user' | 'assistant';
  text: string;
}

/** Render state for {@link AssistantChat}. */
export interface AssistantChatState {
  turns: AssistantTurn[];
  tools: AssistantToolActivity[];
  status: string | null;
  error: string | null;
  done: AgentRunResult | null;
}

/** Applies one agent event to the chat state (pure; used by the component and tests). */
export function reduceAssistantChat(state: AssistantChatState, event: AgentEvent): AssistantChatState {
  switch (event.type) {
    case 'status':
      return { ...state, status: event.status };
    case 'text_delta': {
      const last = state.turns[state.turns.length - 1];
      const turns =
        last?.role === 'assistant'
          ? [...state.turns.slice(0, -1), { role: 'assistant' as const, text: last.text + event.text }]
          : [...state.turns, { role: 'assistant' as const, text: event.text }];
      return { ...state, turns };
    }
    case 'tool_call':
      return {
        ...state,
        tools: [...state.tools, { id: event.id, name: event.name, status: 'running' }],
      };
    case 'tool_result':
      return {
        ...state,
        tools: state.tools.map((tool) => {
          if (tool.id !== event.id) return tool;
          const actionId = event.ok ? pendingActionId(event.output, tool.name) : undefined;
          return {
            ...tool,
            status: !event.ok ? ('error' as const) : actionId ? ('pending' as const) : ('ok' as const),
            ...(actionId ? { actionId } : {}),
            ...(event.output !== undefined ? { output: event.output } : {}),
            ...(event.error !== undefined ? { error: event.error } : {}),
          };
        }),
      };
    case 'error':
      return { ...state, error: event.error, status: 'error' };
    case 'done':
      return { ...state, status: 'done', done: event.result };
    default:
      return state;
  }
}

/** Initial chat state, optionally seeded with a greeting. */
export function initialAssistantChatState(greeting?: string): AssistantChatState {
  return {
    turns: greeting ? [{ role: 'assistant', text: greeting }] : [],
    tools: [],
    status: null,
    error: null,
    done: null,
  };
}

export function AssistantChat({
  stream,
  transport,
  historyLimit = DEFAULT_HISTORY_LIMIT,
  onEvent,
  onDone,
  greeting,
  placeholder = 'Ask the assistant…',
  title = 'Assistant',
  actions,
  decisions,
  children,
  className,
}: AssistantChatProps): ReactNode {
  const [chat, setChat] = useState<AssistantChatState>(() => initialAssistantChatState(greeting));
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const handleEvent = useCallback(
    (event: AgentEvent): void => {
      onEvent?.(event);
      setChat((current) => reduceAssistantChat(current, event));
      if (event.type === 'done') onDone?.(event.result);
    },
    [onDone, onEvent],
  );

  const run = async (prompt: string): Promise<void> => {
    const nextTurns: AssistantTurn[] = [...chat.turns, { role: 'user', text: prompt }];
    const allMessages: ChatMessage[] = nextTurns.map((turn) => ({ role: turn.role, content: turn.text }));
    const messages =
      historyLimit > 0
        ? Number.isFinite(historyLimit)
          ? allMessages.slice(-historyLimit)
          : allMessages
        : [];
    setBusy(true);
    setChat((current) => ({
      ...current,
      turns: [...current.turns, { role: 'user', text: prompt }],
      tools: [],
      error: null,
    }));
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      if (stream) {
        for await (const event of stream(prompt, { signal: controller.signal, messages })) handleEvent(event);
      } else if (transport) {
        const response = await transport(prompt, { signal: controller.signal, messages });
        if (!response.ok || !response.body) {
          throw new Error(`Assistant request failed with ${response.status}`);
        }
        for await (const event of readAgentSse(response.body)) handleEvent(event);
      } else {
        throw new Error('AssistantChat requires either `stream` or `transport`');
      }
    } catch (runError) {
      const message = runError instanceof Error ? runError.message : String(runError);
      setChat((current) => ({ ...current, error: message }));
    } finally {
      setBusy(false);
      abortRef.current = null;
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const prompt = input.trim();
    if (!prompt || busy) return;
    setInput('');
    void run(prompt);
  };

  const stop = (): void => {
    abortRef.current?.abort();
  };

  return (
    <section
      className={cx('flex h-full min-h-0 flex-col rounded-af border border-af-light-200 text-af-dark-primary dark:border-af-dark-200 dark:text-af-light-primary', className)}
      data-component="assistant-chat"
    >
      <header className="flex items-center justify-between border-b border-af-light-200 px-3 py-2 dark:border-af-dark-200">
        <h2 className="text-sm font-semibold text-af-dark-primary dark:text-af-light-primary">{title}</h2>
        <div className="flex items-center gap-2">
          {chat.status ? (
            <span data-status={chat.status} className="text-xs text-af-dark-300 dark:text-af-light-300">
              {chat.status}
            </span>
          ) : null}
          {actions}
        </div>
      </header>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {chat.turns.map((turn, index) => (
          <p
            key={`${turn.role}-${index}`}
            data-role={turn.role}
            className={cx(
              'max-w-[90%] whitespace-pre-wrap rounded-af px-3 py-2 text-sm',
              turn.role === 'user'
                ? 'ml-auto bg-af-accent-500/15'
                : 'bg-af-light-secondary dark:bg-af-dark-200',
            )}
          >
            {turn.text}
          </p>
        ))}
        {chat.tools.length > 0 ? (
          <ul className="space-y-1 text-xs" aria-label="Tool activity">
            {chat.tools.map((tool) => {
              const decision = tool.actionId ? decisions?.[tool.actionId] : undefined;
              const shown = decision
                ? DECIDED[decision]
                : { status: tool.status, label: tool.status === 'pending' ? 'waiting for confirmation' : tool.status };
              return (
                <li key={tool.id} data-tool-status={shown.status} className="rounded-af bg-af-light-100 px-2 py-1 dark:bg-af-dark-300">
                  <span className="font-mono">{tool.name}</span> — {shown.label}
                  {tool.error ? <span className="text-af-status-error"> ({tool.error})</span> : null}
                </li>
              );
            })}
          </ul>
        ) : null}
        {children}
        {chat.error ? <p className="text-xs text-af-status-error">{chat.error}</p> : null}
      </div>

      <form onSubmit={submit} className="flex items-end gap-2 border-t border-af-light-200 p-2 dark:border-af-dark-200">
        <textarea
          aria-label="Message"
          value={input}
          onChange={(event) => setInput(event.target.value)}
          rows={2}
          placeholder={placeholder}
          className="min-h-[42px] flex-1 resize-none rounded-af border border-af-light-200 bg-transparent px-3 py-2 text-sm text-af-dark-primary dark:border-af-dark-200 dark:text-af-light-primary"
        />
        {busy ? (
          <button
            type="button"
            onClick={stop}
            className="rounded-af border border-af-light-300 px-3 py-2 text-sm text-af-dark-primary dark:border-af-dark-300 dark:text-af-light-primary"
          >
            Stop
          </button>
        ) : (
          <button
            type="submit"
            disabled={input.trim() === ''}
            className="rounded-af bg-af-accent-filled px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
          >
            Send
          </button>
        )}
      </form>
    </section>
  );
}