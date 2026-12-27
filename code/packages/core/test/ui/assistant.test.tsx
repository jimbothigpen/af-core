// @vitest-environment jsdom
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentEvent, ChatMessage } from '../../src/agent/types.js';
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

  it('parseGenerativeWidgets preserves order and replaces invalid entries with placeholders', () => {
    const parsed = parseGenerativeWidgets([
      { kind: 'card', title: 'ok' },
      { kind: 'bogus' },
      'nope',
    ]);
    expect(parsed).toEqual([
      { kind: 'card', title: 'ok' },
      { kind: 'invalid' },
      { kind: 'invalid' },
    ]);
    expect(parseGenerativeWidgets({ kind: 'card', title: 'single' })).toHaveLength(1);
    expect(parseGenerativeWidgets('nope')).toEqual([]);
  });

  it('renders a good widget and an in-place notice for a broken widget in order', () => {
    const registry = createGenerativeWidgetRegistry();
    const parsed = parseGenerativeWidgets([
      { kind: 'card', id: 'good-1', title: 'Good Card' },
      { kind: 'card', id: 'broken-1' },
      { kind: 'card', id: 'good-2', title: 'Second Good Card' },
    ]);
    const html = renderToStaticMarkup(
      <div>
        {parsed.map((widget, index) => (
          <GenerativeWidgetView key={widget.id ?? `${widget.kind}-${index}`} widget={widget} registry={registry} />
        ))}
      </div>,
    );
    const good1Idx = html.indexOf('Good Card');
    const noticeIdx = html.indexOf('Invalid widget payload.');
    const good2Idx = html.indexOf('Second Good Card');
    expect(good1Idx).toBeGreaterThan(-1);
    expect(noticeIdx).toBeGreaterThan(good1Idx);
    expect(good2Idx).toBeGreaterThan(noticeIdx);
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

  it('rejects a card with a broken footer and renders a notice', () => {
    const broken = { kind: 'card', title: 'Card', footer: 123 };
    expect(isGenerativeWidget(broken)).toBe(false);
    const html = renderToStaticMarkup(
      <GenerativeWidgetView widget={broken as unknown as GenerativeWidget} />,
    );
    expect(html).toContain('Invalid widget payload');
  });

  it('rejects a card with a broken action or more than 50 actions', () => {
    const brokenAction = { kind: 'card', title: 'Card', actions: [{ id: 'a' }] };
    expect(isGenerativeWidget(brokenAction)).toBe(false);
    expect(isGenerativeWidget({ kind: 'card', title: 'Card', actions: 'bad' })).toBe(false);
    const html = renderToStaticMarkup(
      <GenerativeWidgetView widget={brokenAction as unknown as GenerativeWidget} />,
    );
    expect(html).toContain('Invalid widget payload');

    const fiftyActions = Array.from({ length: 50 }, (_, i) => ({ id: `a${i}`, label: `Action ${i}` }));
    expect(isGenerativeWidget({ kind: 'card', title: 'Card', actions: fiftyActions })).toBe(true);

    const tooManyActions = Array.from({ length: 51 }, (_, i) => ({ id: `a${i}`, label: `Action ${i}` }));
    expect(isGenerativeWidget({ kind: 'card', title: 'Card', actions: tooManyActions })).toBe(false);
  });

  it('rejects a table with more than 200 rows or non-finite/invalid cells', () => {
    const maxRows = Array.from({ length: 200 }, (_, i) => [`row-${i}`, i]);
    expect(isGenerativeWidget({ kind: 'table', columns: ['a', 'b'], rows: maxRows })).toBe(true);

    const tooManyRows = Array.from({ length: 201 }, (_, i) => [`row-${i}`, i]);
    const brokenTable = { kind: 'table', columns: ['a', 'b'], rows: tooManyRows };
    expect(isGenerativeWidget(brokenTable)).toBe(false);
    const html = renderToStaticMarkup(
      <GenerativeWidgetView widget={brokenTable as unknown as GenerativeWidget} />,
    );
    expect(html).toContain('Invalid widget payload');

    expect(isGenerativeWidget({ kind: 'table', columns: ['a'], rows: [[Number.NaN]] })).toBe(false);
    expect(isGenerativeWidget({ kind: 'table', columns: ['a'], rows: [[Number.POSITIVE_INFINITY]] })).toBe(false);
    expect(isGenerativeWidget({ kind: 'table', columns: ['a'], rows: [[{ bad: true }]] })).toBe(false);
  });

  it('rejects a table with more than 50 columns', () => {
    const fiftyColumns = Array.from({ length: 50 }, (_, i) => `col-${i}`);
    expect(isGenerativeWidget({ kind: 'table', columns: fiftyColumns, rows: [] })).toBe(true);

    const tooManyColumns = Array.from({ length: 51 }, (_, i) => `col-${i}`);
    expect(isGenerativeWidget({ kind: 'table', columns: tooManyColumns, rows: [] })).toBe(false);
  });

  it('rejects a chart with more than 200 data points', () => {
    const maxData = Array.from({ length: 200 }, (_, i) => ({ label: `p-${i}`, value: i }));
    expect(isGenerativeWidget({ kind: 'chart', data: maxData })).toBe(true);

    const tooManyData = Array.from({ length: 201 }, (_, i) => ({ label: `p-${i}`, value: i }));
    expect(isGenerativeWidget({ kind: 'chart', data: tooManyData })).toBe(false);
  });

  it('refuses password forms with an explicit notice, including after parsing', () => {
    const widget = {
      kind: 'form',
      id: 'unsafe-form',
      fields: [
        { name: 'email', label: 'Email', type: 'email' },
        { name: 'secret', label: 'Secret', type: 'password' },
      ],
    };
    const rawHtml = renderToStaticMarkup(<GenerativeWidgetView widget={widget} />);
    const parsed = parseGenerativeWidgets([widget]);
    const parsedHtml = renderToStaticMarkup(<GenerativeWidgetView widget={parsed[0]} />);
    for (const html of [rawHtml, parsedHtml]) {
      expect(html).toContain('Field type password is not allowed.');
      expect(html).not.toContain('<form');
      expect(html).not.toContain('<input');
      expect(html).not.toContain('Submit');
    }
    expect(isGenerativeWidget(widget)).toBe(false);
    expect(parsed[0]).toMatchObject({ kind: 'invalid', id: 'unsafe-form' });
  });

  it('labels every assistant form and preserves allowed field types', () => {
    const fields = [
      { name: 'default', label: 'Default' },
      ...(['text', 'number', 'email', 'textarea'] as const).map((type) => ({ name: type, label: type, type })),
    ];
    for (const widget of [{ kind: 'form', fields }, { kind: 'form', title: 'Empty', fields: [] }]) {
      expect(isGenerativeWidget(widget)).toBe(true);
      const html = renderToStaticMarkup(<GenerativeWidgetView widget={widget} />);
      expect(html).toContain('<form');
      expect(html).toContain('This form was made by the assistant. Do not enter passwords or keys.');
    }
  });

  it('rejects a form with more than 50 fields', () => {
    const maxFields = Array.from({ length: 50 }, (_, i) => ({ name: `f${i}`, label: `Field ${i}` }));
    expect(isGenerativeWidget({ kind: 'form', fields: maxFields })).toBe(true);

    const tooManyFields = Array.from({ length: 51 }, (_, i) => ({ name: `f${i}`, label: `Field ${i}` }));
    expect(isGenerativeWidget({ kind: 'form', fields: tooManyFields })).toBe(false);
  });

  it('rejects non-finite chart values and invalid optional fields on form/confirm', () => {
    expect(isGenerativeWidget({ kind: 'chart', data: [{ label: 'x', value: Number.NaN }] })).toBe(false);
    expect(isGenerativeWidget({ kind: 'chart', data: [{ label: 'x', value: Number.POSITIVE_INFINITY }] })).toBe(false);
    expect(isGenerativeWidget({ kind: 'chart', chartType: 'pie', data: [{ label: 'x', value: 1 }] })).toBe(false);
    expect(isGenerativeWidget({ kind: 'form', fields: [{ name: 'n', label: 'N', type: 'date' }] })).toBe(false);
    expect(isGenerativeWidget({ kind: 'form', fields: [{ name: 'n', label: 'N', required: 'yes' }] })).toBe(false);
    expect(isGenerativeWidget({ kind: 'confirm', title: 'Ok', destructive: 'yes' })).toBe(false);
    expect(isGenerativeWidget({ kind: 'confirm', title: 'Ok', message: 42 })).toBe(false);
  });
});

describe('SplitWorkspace (static render)', () => {
  it('renders chat and canvas panes inside the app shell', () => {
    const html = renderToStaticMarkup(
      <AppShell items={[{ id: 'home', label: 'Home', href: '/' }]}>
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

describe('AssistantChat (interactive)', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
  });

  function mount(node: ReactNode): HTMLDivElement {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(node));
    return container;
  }

  async function submitMessage(host: HTMLDivElement, text: string): Promise<void> {
    const textarea = host.querySelector('textarea[aria-label="Message"]') as HTMLTextAreaElement;
    const form = host.querySelector('form')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(textarea, text);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
  }

  it('sends the last historyLimit messages in the request and defaults to 20', async () => {
    const seenTransportMessages: Array<ChatMessage[] | undefined> = [];
    const host1 = mount(
      <AssistantChat
        historyLimit={4}
        transport={async (prompt, init) => {
          seenTransportMessages.push(init?.messages);
          return sseResponse([{ type: 'text_delta', text: `reply:${prompt}` }, doneEvent]);
        }}
      />,
    );

    await submitMessage(host1, 'u1');
    await submitMessage(host1, 'u2');
    await submitMessage(host1, 'u3');

    expect(seenTransportMessages).toEqual([
      [{ role: 'user', content: 'u1' }],
      [
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'reply:u1' },
        { role: 'user', content: 'u2' },
      ],
      [
        { role: 'assistant', content: 'reply:u1' },
        { role: 'user', content: 'u2' },
        { role: 'assistant', content: 'reply:u2' },
        { role: 'user', content: 'u3' },
      ],
    ]);

    act(() => root!.unmount());
    root = null;

    const seenStreamMessages: Array<ChatMessage[] | undefined> = [];
    const host2 = mount(
      <AssistantChat
        stream={async function* (prompt, options) {
          seenStreamMessages.push(options?.messages);
          yield { type: 'text_delta', text: `a:${prompt}` };
          yield doneEvent;
        }}
      />,
    );

    for (let i = 1; i <= 11; i++) {
      await submitMessage(host2, `m${i}`);
    }
    expect(seenStreamMessages[10]).toHaveLength(20);
    expect(seenStreamMessages[10]?.[0]).toEqual({ role: 'assistant', content: 'a:m1' });
    expect(seenStreamMessages[10]?.[19]).toEqual({ role: 'user', content: 'm11' });
  });

  it('aborts an in-flight request when unmounted', async () => {
    let capturedSignal: AbortSignal | undefined;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });

    const host = mount(
      <AssistantChat
        stream={async function* (_prompt, options) {
          capturedSignal = options?.signal;
          await pending;
        }}
      />,
    );

    await submitMessage(host, 'hello');
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    act(() => root!.unmount());
    root = null;
    release();

    expect(capturedSignal?.aborted).toBe(true);
  });

  it('joins three text_delta parts without replacing earlier text', async () => {
    const host = mount(
      <AssistantChat
        stream={async function* () {
          yield { type: 'text_delta', text: 'one ' };
          yield { type: 'text_delta', text: 'two ' };
          yield { type: 'text_delta', text: 'three' };
          yield doneEvent;
        }}
      />,
    );

    await submitMessage(host, 'go');
    const assistantTurns = host.querySelectorAll('p[data-role="assistant"]');
    expect(assistantTurns).toHaveLength(1);
    expect(assistantTurns[0]?.textContent).toBe('one two three');
  });
});