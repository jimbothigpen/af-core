import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentEvent } from '../../src/agent/types.js';
import {
  AssistantChat,
  initialAssistantChatState,
  readAgentSse,
  reduceAssistantChat,
} from '../../src/ui/assistant-chat.js';
import {
  GenerativeWidgetRegistry,
  GenerativeWidgetView,
  createGenerativeWidgetRegistry,
  isGenerativeWidget,
  parseGenerativeWidgets,
  type GenerativeWidget,
} from '../../src/ui/generative-widget-registry.js';
import { SplitWorkspace } from '../../src/ui/split-workspace.js';
import { AppShell } from '../../src/ui/app-shell.js';

function sseResponse(events: AgentEvent[]): Response {
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of readAgentSse(stream)) out.push(event);
  return out;
}

const doneEvent: AgentEvent = {
  type: 'done',
  result: {
    text: 'final',
    messages: [],
    steps: [],
    finishReason: 'stop',
    audit: {
      modelRole: 'r',
      model: 'm',
      tenantId: 'default',
      steps: 0,
      toolCalls: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      durationMs: 0,
      finishReason: 'stop',
    },
  },
};

describe('readAgentSse', () => {
  it('parses a full event stream from an SSE Response body', async () => {
    const response = sseResponse([
      { type: 'status', status: 'started' },
      { type: 'text_delta', text: 'hi' },
      doneEvent,
    ]);
    const events = await collect(response.body!);
    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({ type: 'status', status: 'started' });
    expect(events[2]).toEqual(doneEvent);
  });

  it('handles a final frame without a trailing blank line', async () => {
    const response = new Response('data: {"type":"text_delta","text":"x"}');
    const events = await collect(response.body!);
    expect(events).toEqual([{ type: 'text_delta', text: 'x' }]);
  });
});

describe('reduceAssistantChat', () => {
  it('accumulates text deltas into a single assistant turn', () => {
    let state = initialAssistantChatState('Hello');
    state = reduceAssistantChat(state, { type: 'status', status: 'thinking' });
    state = reduceAssistantChat(state, { type: 'text_delta', text: 'Hel' });
    state = reduceAssistantChat(state, { type: 'text_delta', text: 'lo' });
    expect(state.status).toBe('thinking');
    expect(state.turns).toEqual([{ role: 'assistant', text: 'HelloHello' }]);
  });

  it('starts a new assistant turn after a user message', () => {
    let state = initialAssistantChatState();
    state = { ...state, turns: [...state.turns, { role: 'user', text: 'q' }] };
    state = reduceAssistantChat(state, { type: 'text_delta', text: 'a' });
    state = reduceAssistantChat(state, { type: 'text_delta', text: 'b' });
    expect(state.turns).toEqual([
      { role: 'user', text: 'q' },
      { role: 'assistant', text: 'ab' },
    ]);
  });

  it('tracks tool calls and results', () => {
    let state = initialAssistantChatState();
    state = reduceAssistantChat(state, { type: 'tool_call', id: 'c1', name: 'search', arguments: {} });
    expect(state.tools[0]).toMatchObject({ id: 'c1', name: 'search', status: 'running' });
    state = reduceAssistantChat(state, { type: 'tool_result', id: 'c1', name: 'search', ok: true, output: 'done' });
    expect(state.tools[0]).toMatchObject({ id: 'c1', status: 'ok', output: 'done' });
    state = reduceAssistantChat(state, { type: 'tool_call', id: 'c2', name: 'fail', arguments: {} });
    state = reduceAssistantChat(state, { type: 'tool_result', id: 'c2', name: 'fail', ok: false, error: 'boom' });
    expect(state.tools[1]).toMatchObject({ id: 'c2', status: 'error', error: 'boom' });
  });

  it('records errors and done results', () => {
    let state = initialAssistantChatState();
    state = reduceAssistantChat(state, { type: 'error', error: 'oops', finishReason: 'error' });
    expect(state.error).toBe('oops');
    expect(state.status).toBe('error');
    state = reduceAssistantChat(state, doneEvent);
    expect(state.status).toBe('done');
    expect(state.done?.text).toBe('final');
  });
});

describe('AssistantChat (static render)', () => {
  it('renders a greeting, an accessible message box, and a disabled send button', () => {
    const html = renderToStaticMarkup(
      <AssistantChat greeting="Hi there" stream={async function* () {}} />,
    );
    expect(html).toContain('data-component="assistant-chat"');
    expect(html).toContain('Hi there');
    expect(html).toContain('aria-label="Message"');
    expect(html).toContain('Send');
    expect(html).toContain('disabled');
  });

  it('renders an assistant title and actions', () => {
    const html = renderToStaticMarkup(
      <AssistantChat
        title="Research Bot"
        actions={<span>beta</span>}
        transport={async () => sseResponse([])}
      />,
    );
    expect(html).toContain('Research Bot');
    expect(html).toContain('beta');
  });
});

describe('GenerativeWidgetRegistry', () => {
  it('isGenerativeWidget validates all built-in kinds', () => {
    const widgets: GenerativeWidget[] = [
      { kind: 'card', title: 't' },
      { kind: 'table', columns: ['a'], rows: [[1]] },
      { kind: 'chart', data: [{ label: 'x', value: 1 }] },
      { kind: 'form', fields: [{ name: 'n', label: 'l' }] },
      { kind: 'confirm', title: 't' },
    ];
    for (const widget of widgets) expect(isGenerativeWidget(widget)).toBe(true);
  });

  it('rejects malformed widgets', () => {
    expect(isGenerativeWidget(null)).toBe(false);
    expect(isGenerativeWidget({ kind: 'card' })).toBe(false);
    expect(isGenerativeWidget({ kind: 'table', columns: 'a', rows: [] })).toBe(false);
    expect(isGenerativeWidget({ kind: 'chart', data: [{ label: 'x', value: 'y' }] })).toBe(false);
    expect(isGenerativeWidget({ kind: 'form', fields: [{ name: 'n' }] })).toBe(false);
    expect(isGenerativeWidget({ kind: 'unknown', title: 't' })).toBe(false);
  });

  it('parseGenerativeWidgets filters invalid entries', () => {
    const parsed = parseGenerativeWidgets([
      { kind: 'card', title: 'ok' },
      { kind: 'bogus' },
      'nope',
    ]);
    expect(parsed).toEqual([{ kind: 'card', title: 'ok' }]);
    expect(parseGenerativeWidgets({ kind: 'card', title: 'single' })).toHaveLength(1);
    expect(parseGenerativeWidgets('nope')).toEqual([]);
  });

  it('renders cards, tables, charts, forms, and confirm actions', () => {
    const registry = createGenerativeWidgetRegistry();
    expect(registry.has('card')).toBe(true);
    expect(registry.has('table')).toBe(true);
    expect(registry.has('chart')).toBe(true);
    expect(registry.has('form')).toBe(true);
    expect(registry.has('confirm')).toBe(true);
    expect(registry.has('unknown')).toBe(false);

    const widgets: GenerativeWidget[] = [
      { kind: 'card', id: 'c', title: 'Card', body: 'body', footer: 'foot' },
      { kind: 'table', columns: ['a', 'b'], rows: [['x', 1]] },
      { kind: 'chart', data: [{ label: 'x', value: 3 }] },
      { kind: 'form', fields: [{ name: 'n', label: 'Name', required: true }] },
      { kind: 'confirm', id: 'cf', title: 'Archive?', message: 'Sure?' },
    ];
    for (const widget of widgets) {
      const html = renderToStaticMarkup(<GenerativeWidgetView widget={widget} registry={registry} />);
      expect(html).toContain(`data-widget="${widget.kind}"`);
    }
  });

  it('renders a safe notice for unknown widget kinds', () => {
    const registry = new GenerativeWidgetRegistry();
    const html = renderToStaticMarkup(
      <GenerativeWidgetView
        widget={{ kind: 'card', title: 't' }}
        registry={registry}
      />,
    );
    expect(html).toContain('Unsupported widget');
  });

  it('supports registering a custom renderer', () => {
    const registry = createGenerativeWidgetRegistry().register('custom', () => <p>custom-rendered</p>);
    const html = renderToStaticMarkup(
      <GenerativeWidgetView widget={{ kind: 'card', title: 't' }} registry={registry} />,
    );
    // The card renderer is still the built-in one; custom only affects 'custom'.
    expect(html).toContain('t');
    expect(registry.has('custom')).toBe(true);
  });

  it('renders an error notice for an invalid widget payload', () => {
    const html = renderToStaticMarkup(
      <GenerativeWidgetView widget={{ kind: 'card' } as unknown as GenerativeWidget} />,
    );
    expect(html).toContain('Invalid widget payload');
  });
});

describe('SplitWorkspace (static render)', () => {
  it('renders chat and canvas panes inside the app shell', () => {
    const html = renderToStaticMarkup(
      <AppShell items={[{ id: 'home', label: 'Home', href: '/' }]} header="af-template">
        <SplitWorkspace
          chat={<div data-testid="chat">chat pane</div>}
          canvas={<div data-testid="canvas">canvas pane</div>}
        />
      </AppShell>,
    );
    expect(html).toContain('data-component="split-workspace"');
    expect(html).toContain('aria-label="Assistant"');
    expect(html).toContain('aria-label="Workspace"');
    expect(html).toContain('chat pane');
    expect(html).toContain('canvas pane');
  });

  it('honours custom labels and chat width', () => {
    const html = renderToStaticMarkup(
      <SplitWorkspace chat={<span>c</span>} canvas={<span>v</span>} chatLabel="Chat" canvasLabel="Canvas" chatWidth="420px" />,
    );
    expect(html).toContain('aria-label="Chat"');
    expect(html).toContain('aria-label="Canvas"');
    expect(html).toContain('420px');
  });
});