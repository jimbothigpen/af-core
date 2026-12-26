import { createAgentRunner } from '../../src/agent/runner.js';
import type { ChatRequest } from '../../src/ai/client.js';
import { completion } from '../ai/fakes.js';
import { describe, expect, it } from 'vitest';
import { SSE_HEADERS, encodeSseEvent, parseSse, readAgentSse, toSseResponse } from '../../src/agent/sse.js';
import type { AgentEvent } from '../../src/agent/types.js';

const events: AgentEvent[] = [
  { type: 'status', status: 'started' },
  { type: 'text_delta', text: 'hello' },
  { type: 'tool_call', id: 'c1', name: 'search', arguments: { q: 'x' } },
  { type: 'tool_result', id: 'c1', name: 'search', ok: true, output: 'done' },
  { type: 'error', error: 'oops', finishReason: 'error' },
  { type: 'done', result: { text: 'final', messages: [], steps: [], finishReason: 'stop', audit: { modelRole: 'r', model: 'm', tenantId: 'default', steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, durationMs: 0, finishReason: 'stop' } } },
];

describe('SSE encoding', () => {
  it('encodes each event as an event/data frame', () => {
    expect(encodeSseEvent(events[0]!)).toBe('event: status\ndata: {"type":"status","status":"started"}\n\n');
  });

  it('uses the expected content-type headers', () => {
    expect(SSE_HEADERS['content-type']).toContain('text/event-stream');
    expect(SSE_HEADERS['cache-control']).toContain('no-cache');
  });

  it('round-trips every event type through parseSse', async () => {
    const body = events.map(encodeSseEvent).join('');
    const parsed: AgentEvent[] = [];
    for await (const event of parseSse(body)) parsed.push(event);
    expect(parsed).toEqual(events);
  });

  it('ignores comments and non-data frames', async () => {
    const body = ': keep-alive\n\nevent: status\ndata: {"type":"status","status":"started"}\n\n';
    const parsed: AgentEvent[] = [];
    for await (const event of parseSse(body)) parsed.push(event);
    expect(parsed).toEqual([{ type: 'status', status: 'started' }]);
  });

  it('exports readAgentSse from agent/sse and shares it with parseSse', async () => {
    const body = events.map(encodeSseEvent).join('');
    const response = new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    const viaRead: AgentEvent[] = [];
    for await (const event of readAgentSse(response.body!)) viaRead.push(event);
    expect(viaRead).toEqual(events);

    const viaParse: AgentEvent[] = [];
    for await (const event of parseSse(new Response(body).body!)) viaParse.push(event);
    expect(viaParse).toEqual(viaRead);
  });
});

describe('toSseResponse', () => {
  it('aborts the model when the SSE reader cancels', async () => {
    let started!: (signal: AbortSignal) => void;
    const ready = new Promise<AbortSignal>((resolve) => { started = resolve; });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => ({
        model: 'pending',
        stream: async function* () {},
        complete: async (request: ChatRequest) => {
          started(request.signal!);
          await pending;
          return completion();
        },
      }),
    });
    const reader = runner.stream('go').toSseResponse().body!.getReader();
    const signal = await ready;
    await reader.cancel();
    try {
      expect(signal.aborted).toBe(true);
    } finally {
      finish();
    }
  });
  it('streams events as a Web Standard Response', async () => {
    async function* source(): AsyncGenerator<AgentEvent> {
      for (const event of events) yield event;
    }
    const response = toSseResponse(source());
    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(response.headers.get('x-accel-buffering')).toBe('no');

    const text = await response.text();
    expect(text).toBe(events.map(encodeSseEvent).join(''));
  });

  it('serializes an error frame when the source throws', async () => {
    async function* source(): AsyncGenerator<AgentEvent> {
      yield { type: 'status', status: 'started' };
      throw new Error('mid-stream failure');
    }
    const text = await toSseResponse(source()).text();
    expect(text).toContain('event: status');
    expect(text).toContain('event: error');
    expect(text).toContain('mid-stream failure');
  });
});