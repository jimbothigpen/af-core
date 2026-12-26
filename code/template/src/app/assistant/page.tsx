'use client';

import { useState } from 'react';
import type { AgentEvent } from '@agent-fabric/core/agent';
import {
  AssistantChat,
  AuthGate,
  GenerativeWidgetView,
  SplitWorkspace,
  createGenerativeWidgetRegistry,
  parseGenerativeWidgets,
  type GenerativeWidget,
  type ParsedGenerativeWidget,
} from '@agent-fabric/core/ui';

/**
 * Reference "assistant" preset for `af-template`.
 *
 * Demonstrates `SplitWorkspace` (chat + domain canvas inside the root
 * `AppShell`), `AssistantChat` wired to the `@agent-fabric/core/agent` stream envelope,
 * and `GenerativeWidgetRegistry` rendering structured, agent-emitted widgets.
 *
 * The demo agent below is deterministic and never calls a model; replace it with
 * `createAgentRunner(...)` (or an SSE `transport`) in a real service.
 */

const DEMO_WIDGETS: GenerativeWidget[] = [
  {
    kind: 'card',
    id: 'summary',
    title: 'Workspace ready',
    body: 'This canvas is driven by structured widgets emitted by the assistant, never raw HTML.',
  },
  {
    kind: 'table',
    id: 'results',
    title: 'Recent results',
    columns: ['Title', 'Score', 'Status'],
    rows: [
      ['Notes on retrieval', 0.94, 'ready'],
      ['Shared-GPU guardrails', 0.88, 'ready'],
      ['Tenant isolation', 0.81, 'draft'],
    ],
  },
  {
    kind: 'chart',
    id: 'throughput',
    title: 'Requests per minute',
    chartType: 'bar',
    data: [
      { label: 'search', value: 42 },
      { label: 'embed', value: 18 },
      { label: 'rerank', value: 9 },
    ],
  },
  {
    kind: 'form',
    id: 'query',
    title: 'Ask the domain canvas',
    submitLabel: 'Run',
    fields: [{ name: 'q', label: 'Query', required: true, placeholder: 'Search the workspace…' }],
  },
  {
    kind: 'confirm',
    id: 'archive',
    title: 'Archive workspace',
    message: 'Archive this workspace? This action is reversible for 30 days.',
    confirmLabel: 'Archive',
    destructive: true,
  },
];

async function* demoAssistant(prompt: string): AsyncGenerator<AgentEvent> {
  yield { type: 'status', status: 'started' };
  yield { type: 'status', status: 'thinking' };
  const text = `Demo assistant received: “${prompt}”. This preset streams the same event envelope a real agent emits.`;
  for (const chunk of text.match(/.{1,24}/g) ?? [text]) {
    yield typeDelta(chunk);
  }
  yield { type: 'tool_call', id: 'tool-1', name: 'render_widgets', arguments: { widgets: DEMO_WIDGETS } };
  yield { type: 'tool_result', id: 'tool-1', name: 'render_widgets', ok: true, output: 'rendered' };
  yield { type: 'status', status: 'finalizing' };
  yield {
    type: 'done',
    result: {
      text,
      messages: [],
      steps: [],
      finishReason: 'stop',
      audit: {
        modelRole: 'assistant',
        model: 'demo',
        tenantId: 'default',
        steps: 0,
        toolCalls: 1,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        durationMs: 0,
        finishReason: 'stop',
      },
    },
  };
}

function typeDelta(text: string): AgentEvent {
  return { type: 'text_delta', text };
}

export default function AssistantPage() {
  const [widgets, setWidgets] = useState<ParsedGenerativeWidget[]>(DEMO_WIDGETS);
  const registry = createGenerativeWidgetRegistry();

  return (
    <AuthGate>
      <SplitWorkspace
        chatLabel="Assistant"
        canvasLabel="Generated workspace"
        chat={
          <AssistantChat
            title="Assistant"
            greeting="Ask me to build a workspace. I emit structured widgets for the canvas."
            stream={(input) => demoAssistant(input)}
            onEvent={(event) => {
              if (event.type === 'tool_call' && event.name === 'render_widgets') {
                const args = event.arguments as { widgets?: unknown } | null;
                const next = parseGenerativeWidgets(args?.widgets);
                if (next.length > 0) setWidgets(next);
              }
            }}
          />
        }
        canvas={
          <div className="space-y-3">
            <h1 className="text-xl font-semibold">Assistant preset</h1>
            <p className="text-sm opacity-80">
              Generated widgets are validated and rendered by a typed registry. No widget can inject raw HTML.
            </p>
            <div className="grid gap-3">
              {widgets.map((widget, index) => (
                <GenerativeWidgetView
                  key={widget.id ?? `${widget.kind}-${index}`}
                  widget={widget}
                  registry={registry}
                />
              ))}
            </div>
          </div>
        }
      />
    </AuthGate>
  );
}