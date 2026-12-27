import { describe, expect, it, vi } from 'vitest';
import type { ChatRequest } from '../../src/ai/client.js';
import type { AgentRunOptions } from '../../src/agent/runner.js';
import { PublicError } from '../../src/ops/errors.js';
import { createLogger } from '../../src/ops/logger.js';
import { z } from 'zod';
import { buildSystemPrompt, createAgentRunner, toToolDefinition } from '../../src/agent/runner.js';
import type { AgentEvent, AgentTool } from '../../src/agent/types.js';
import { FakeChatModel, completion } from '../ai/fakes.js';

function searchTool(handler?: AgentTool['execute']): AgentTool {
  return {
    name: 'search',
    description: 'Search notes',
    inputSchema: z.object({ query: z.string().min(1) }).strict(),
    execute: handler ?? (({ query }) => ({ results: [`hit for ${query}`] })),
  };
}

const baseModel = () => new FakeChatModel('fake-model');

describe('toToolDefinition', () => {
  it('converts a Zod schema into an OpenAI function parameters object', () => {
    const def = toToolDefinition(searchTool());
    expect(def.name).toBe('search');
    expect(def.description).toBe('Search notes');
    expect(def.parameters).toMatchObject({
      type: 'object',
      properties: { query: { type: 'string', minLength: 1 } },
      required: ['query'],
      additionalProperties: false,
    });
    expect(def.parameters).not.toHaveProperty('$schema');
  });
});

describe('buildSystemPrompt', () => {
  it('returns undefined without a prompt or skills', () => {
    expect(buildSystemPrompt({})).toBeUndefined();
  });

  it('appends SEP-2640 skills to the base prompt', () => {
    const prompt = buildSystemPrompt({
      systemPrompt: 'You are helpful.',
      skills: [{ name: 'research', description: 'Research workflow', body: 'Step 1. Search.' }],
    });
    expect(prompt).toContain('You are helpful.');
    expect(prompt).toContain('# Skills');
    expect(prompt).toContain('## research');
    expect(prompt).toContain('Research workflow');
    expect(prompt).toContain('Step 1. Search.');
  });
});

describe('createAgentRunner.run', () => {
  it('runs a single-turn completion and returns a structured result', async () => {
    const model = baseModel();
    model.push(completion({ content: 'Final answer', usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 } }));
    const audits: unknown[] = [];
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      systemPrompt: 'Be brief.',
      onAudit: (summary) => audits.push(summary),
    });

    const result = await runner.run('hello');
    expect(result.text).toBe('Final answer');
    expect(result.finishReason).toBe('stop');
    expect(result.messages[0]).toEqual({ role: 'system', content: 'Be brief.' });
    expect(result.messages[1]).toEqual({ role: 'user', content: 'hello' });
    expect(result.steps).toHaveLength(1);
    expect(result.audit).toMatchObject({
      modelRole: 'assistant',
      model: 'fake-model',
      steps: 1,
      toolCalls: 0,
      promptTokens: 4,
      completionTokens: 2,
      totalTokens: 6,
      finishReason: 'stop',
    });
    expect(audits).toHaveLength(1);
  });

  it('resolves the model via the role resolver', async () => {
    const model = baseModel();
    model.push(completion({ content: 'ok' }));
    const roles: string[] = [];
    const runner = createAgentRunner({
      modelRole: 'writerBalanced',
      resolveModel: (role) => {
        roles.push(role);
        return model;
      },
    });
    await runner.run('hi');
    expect(roles).toEqual(['writerBalanced']);
  });

  it('executes tool calls and feeds results back to the model', async () => {
    const model = baseModel();
    model.push(
      completion({
        content: null,
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'call-1', name: 'search', arguments: '{"query":"pizza"}' }],
      }),
      completion({ content: 'Here is the answer.' }),
    );
    const executions: unknown[] = [];
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [
        searchTool(({ query }) => {
          executions.push(query);
          return { results: [`hit for ${query}`] };
        }),
      ],
    });

    const result = await runner.run('find pizza');
    expect(executions).toEqual(['pizza']);
    expect(result.text).toBe('Here is the answer.');
    expect(result.finishReason).toBe('stop');
    expect(result.audit.toolCalls).toBe(1);
    // user, assistant(tool_calls), tool, assistant
    expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    const toolMessage = result.messages[2]!;
    expect(toolMessage).toMatchObject({ role: 'tool', toolCallId: 'call-1', name: 'search' });
    expect(result.steps.map((s) => s.type)).toEqual(['model', 'tool', 'model']);

    // The tool result was forwarded to the model on the second turn.
    const secondRequest = model.requests[1]!;
    expect(secondRequest.tools).toHaveLength(1);
    expect(JSON.stringify(secondRequest.messages)).toContain('hit for pizza');
  });

  it('reports invalid tool arguments without executing the tool', async () => {
    const model = baseModel();
    model.push(
      completion({
        content: null,
        toolCalls: [{ id: 'c1', name: 'search', arguments: '{"query":""}' }],
      }),
      completion({ content: 'recovered' }),
    );
    let executed = false;
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [searchTool(() => {
        executed = true;
        return {};
      })],
    });
    const result = await runner.run('x');
    expect(executed).toBe(false);
    const toolStep = result.steps.find((s) => s.type === 'tool')!;
    expect(toolStep.toolResults?.[0]).toMatchObject({ ok: false });
    expect(toolStep.toolResults?.[0]?.error).toContain('Invalid arguments');
  });

  it('reports unknown tools as failed tool results', async () => {
    const model = baseModel();
    model.push(
      completion({ content: null, toolCalls: [{ id: 'c1', name: 'missing', arguments: '{}' }] }),
      completion({ content: 'done' }),
    );
    const runner = createAgentRunner({ modelRole: 'assistant', resolveModel: () => model, tools: [searchTool()] });
    const result = await runner.run('x');
    const toolStep = result.steps.find((s) => s.type === 'tool')!;
    expect(toolStep.toolResults?.[0]?.error).toContain('Unknown tool');
  });

  it('enforces maxSteps', async () => {
    const model = baseModel();
    // Always returns a tool call, so the loop never naturally terminates.
    for (let i = 0; i < 3; i += 1) {
      model.push(completion({ content: null, toolCalls: [{ id: `c${i}`, name: 'search', arguments: '{"query":"q"}' }] }));
    }
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [searchTool()],
      maxSteps: 3,
    });
    const result = await runner.run('loop');
    expect(result.finishReason).toBe('max_steps');
    expect(result.audit.toolCalls).toBe(3);
    expect(model.requests).toHaveLength(3);
  });

  it('enforces a total token budget', async () => {
    const model = baseModel();
    model.push(
      completion({
        content: null,
        toolCalls: [{ id: 'c1', name: 'search', arguments: '{"query":"q"}' }],
        usage: { promptTokens: 100, completionTokens: 100, totalTokens: 200 },
      }),
      completion({ content: 'never reached' }),
    );
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [searchTool()],
      maxTotalTokens: 50,
    });
    const result = await runner.run('x');
    expect(result.finishReason).toBe('budget');
    expect(result.audit.totalTokens).toBe(200);
  });

  it('starts no tools when over the total token limit with tool calls', async () => {
    const model = baseModel();
    model.push(
      completion({
        content: null,
        toolCalls: [{ id: 'c1', name: 'search', arguments: '{"query":"q"}' }],
        usage: { promptTokens: 30, completionTokens: 30, totalTokens: 60 },
      }),
      completion({ content: 'never reached' }),
    );
    let toolCalled = false;
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [
        searchTool(() => {
          toolCalled = true;
          return { results: [] };
        }),
      ],
      maxTotalTokens: 50,
    });
    const result = await runner.run('x');
    expect(toolCalled).toBe(false);
    expect(result.finishReason).toBe('budget');
    expect(result.audit.toolCalls).toBe(0);
    expect(result.audit.totalTokens).toBe(60);
    expect(model.requests).toHaveLength(1);
  });

  it('keeps content and reports budget when over the total token limit without tool calls', async () => {
    const model = baseModel();
    model.push(
      completion({
        content: 'final answer',
        usage: { promptTokens: 30, completionTokens: 30, totalTokens: 60 },
      }),
    );
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      maxTotalTokens: 50,
    });
    const result = await runner.run('x');
    expect(result.text).toBe('final answer');
    expect(result.finishReason).toBe('budget');
    expect(result.audit.totalTokens).toBe(60);
  });

  it('allows execution when total tokens are exactly at the limit', async () => {
    const model = baseModel();
    model.push(
      completion({
        content: null,
        toolCalls: [{ id: 'c1', name: 'search', arguments: '{"query":"q"}' }],
        usage: { promptTokens: 25, completionTokens: 25, totalTokens: 50 },
      }),
      completion({
        content: 'done',
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      }),
    );
    let toolCalled = false;
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [
        searchTool(() => {
          toolCalled = true;
          return { results: ['ok'] };
        }),
      ],
      maxTotalTokens: 50,
    });
    const result = await runner.run('x');
    expect(toolCalled).toBe(true);
    expect(result.text).toBe('done');
    expect(result.finishReason).toBe('stop');
    expect(result.audit.toolCalls).toBe(1);
    expect(result.audit.totalTokens).toBe(50);
  });

  it('bounds tool output with maxToolResultChars', async () => {
    const model = baseModel();
    model.push(
      completion({ content: null, toolCalls: [{ id: 'c1', name: 'search', arguments: '{"query":"q"}' }] }),
      completion({ content: 'ok' }),
    );
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [searchTool(() => 'X'.repeat(5_000))],
      maxToolResultChars: 200,
    });
    const result = await runner.run('x');
    const toolStep = result.steps.find((s) => s.type === 'tool')!;
    expect(toolStep.toolResults?.[0]?.output.length).toBeLessThanOrEqual(200);
    expect(toolStep.toolResults?.[0]?.output).toContain('truncated');
  });

  it('retries on 429 using Retry-After then succeeds', async () => {
    const model = baseModel();
    const error = Object.assign(new Error('busy'), { status: 429, headers: { 'retry-after': '2' } });
    model.push(error, completion({ content: 'after retry' }));
    const sleeps: number[] = [];
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const result = await runner.run('x');
    expect(result.text).toBe('after retry');
    expect(sleeps).toEqual([2_000]);
  });

  it('gives up after maxRetries and reports an error', async () => {
    const model = baseModel();
    const error = Object.assign(new Error('busy'), { status: 503 });
    model.push(error, error, error, error);
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      retry: { maxRetries: 1, baseDelayMs: 1 },
      sleep: async () => undefined,
    });
    const result = await runner.run('x');
    expect(result.finishReason).toBe('error');
    expect(result.audit.error).toContain('busy');
  });

  it('honours an already-aborted signal', async () => {
    const model = baseModel();
    const controller = new AbortController();
    controller.abort(new Error('client gone'));
    const runner = createAgentRunner({ modelRole: 'assistant', resolveModel: () => model });
    const result = await runner.run('x', { signal: controller.signal });
    expect(result.finishReason).toBe('aborted');
    expect(model.requests).toHaveLength(0);
  });

  it('does not call resolveModel when options.signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('already aborted'));
    let resolveModelCalled = false;
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => {
        resolveModelCalled = true;
        return Promise.reject(new Error('should not reject unhandled'));
      },
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const result = await runner.run('x', { signal: controller.signal });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(result.finishReason).toBe('aborted');
      expect(resolveModelCalled).toBe(false);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('handles resolveModel aborting options.signal and then rejecting without unhandledRejection', async () => {
    const controller = new AbortController();
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => {
        controller.abort(new Error('abort during resolveModel'));
        return Promise.reject(new Error('resolveModel failed after abort'));
      },
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const result = await runner.run('x', { signal: controller.signal });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(result.finishReason).toBe('aborted');
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('handles a tool aborting options.signal and then rejecting without unhandledRejection', async () => {
    const controller = new AbortController();
    const model = baseModel();
    model.push(
      completion({ content: null, toolCalls: [{ id: 'c1', name: 'search', arguments: '{"query":"q"}' }] }),
    );
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [
        searchTool(() => {
          controller.abort(new Error('abort during tool'));
          return Promise.reject(new Error('tool failed after abort'));
        }),
      ],
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const result = await runner.run('x', { signal: controller.signal });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(result.finishReason).toBe('aborted');
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('times out a hung model', async () => {
    const hanging = { model: 'hang', complete: () => new Promise<never>(() => undefined) };
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => hanging as never,
      timeoutMs: 10,
    });
    const result = await runner.run('x');
    expect(result.finishReason).toBe('timeout');
  });

  it('times out a hanging resolveModel', async () => {
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => new Promise<never>(() => undefined),
      timeoutMs: 20,
    });
    const started = Date.now();
    const result = await runner.run('x');
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.finishReason).toBe('timeout');
  }, 10000);

  it('times out a hanging tool', async () => {
    const model = baseModel();
    model.push(
      completion({ content: null, toolCalls: [{ id: 'c1', name: 'search', arguments: '{"query":"q"}' }] }),
    );
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [searchTool(() => new Promise<never>(() => undefined))],
      timeoutMs: 20,
    });
    const started = Date.now();
    const result = await runner.run('x');
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.finishReason).toBe('timeout');
    const toolStep = result.steps.find((s) => s.type === 'tool')!;
    expect(toolStep.toolResults?.[0]).toMatchObject({
      toolCallId: 'c1',
      ok: false,
      error: 'outcome unknown: cancelled',
    });
  }, 10000);

  it('does not call a second tool after an abort', async () => {
    const controller = new AbortController();
    const model = baseModel();
    model.push(
      completion({
        content: null,
        toolCalls: [
          { id: 'c1', name: 'first', arguments: '{}' },
          { id: 'c2', name: 'second', arguments: '{}' },
        ],
      }),
    );
    let secondCalled = false;
    const firstTool: AgentTool = {
      name: 'first',
      description: 'First tool',
      inputSchema: z.object({}).strict(),
      execute: () => {
        controller.abort(new Error('cancelled'));
        return 'first-done';
      },
    };
    const secondTool: AgentTool = {
      name: 'second',
      description: 'Second tool',
      inputSchema: z.object({}).strict(),
      execute: () => {
        secondCalled = true;
        return 'second-done';
      },
    };
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [firstTool, secondTool],
    });
    const result = await runner.run('x', { signal: controller.signal });
    expect(secondCalled).toBe(false);
    expect(result.finishReason).toBe('aborted');
    const toolStep = result.steps.find((s) => s.type === 'tool')!;
    expect(toolStep.toolResults).toHaveLength(2);
    expect(toolStep.toolResults?.[0]).toMatchObject({
      toolCallId: 'c1',
      ok: false,
      error: 'outcome unknown: cancelled',
    });
    expect(toolStep.toolResults?.[1]).toMatchObject({
      toolCallId: 'c2',
      ok: false,
      error: 'not run: cancelled',
    });
  });

  it('rejects duplicate tool names at construction', () => {
    expect(() =>
      createAgentRunner({
        modelRole: 'assistant',
        resolveModel: () => baseModel(),
        tools: [searchTool(), searchTool()],
      }),
    ).toThrow(/Duplicate agent tool/);
  });

  it('accepts structured message input', async () => {
    const model = baseModel();
    model.push(completion({ content: 'ok' }));
    const runner = createAgentRunner({ modelRole: 'assistant', resolveModel: () => model });
    await runner.run({ messages: [{ role: 'user', content: 'structured' }] });
    expect(model.requests[0]!.messages).toEqual([{ role: 'user', content: 'structured' }]);
  });
});

describe('bounded event channel', () => {
  it('bounds queued events and preserves all text through runner.stream()', async () => {
    let calls = 0;
    const runner = createAgentRunner({
      modelRole: 'assistant',
      maxSteps: 20,
      tools: [searchTool()],
      resolveModel: () => ({
        model: 'many',
        stream: async function* () {},
        complete: async () => {
          const index = calls++;
          return completion({
            content: `${index},`,
            toolCalls: index < 19 ? [{ id: `${index}`, name: 'search', arguments: '{"query":"q"}' }] : [],
          });
        },
      }),
    });
    const stream = runner.stream('go', { maxQueuedEvents: 3 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toBeLessThanOrEqual(1);
    const events: AgentEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }
    const text = events.filter((e) => e.type === 'text_delta').map((e) => e.text).join('');
    expect(text).toBe(Array.from({ length: 20 }, (_, i) => `${i},`).join(''));
    expect(events.at(-1)?.type).toBe('done');
  });
});

describe('createAgentRunner.stream', () => {
  it.each([false, true])('return() handles detached=%s', async (detached) => {
    let started!: (signal: AbortSignal) => void;
    const ready = new Promise<AbortSignal>((resolve) => { started = resolve; });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    let audited!: () => void;
    const done = new Promise<void>((resolve) => { audited = resolve; });
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => ({
        model: 'pending',
        stream: async function* () {},
        complete: async (request: ChatRequest) => {
          started(request.signal!);
          await pending;
          return completion({ content: 'finished' });
        },
      }),
      onAudit: () => audited(),
    });
    const iterator = runner.stream('go', { detached } as AgentRunOptions)[Symbol.asyncIterator]();
    const signal = await ready;
    await iterator.return!();
    try {
      expect(signal.aborted).toBe(!detached);
    } finally {
      finish();
      await done;
    }
  });

  it('return() aborts an active tool and settles a pending next()', async () => {
    const model = baseModel();
    model.push(completion({ content: null, toolCalls: [{ id: 'c1', name: 'search', arguments: '{"query":"q"}' }] }));
    let started!: (signal: AbortSignal) => void;
    const ready = new Promise<AbortSignal>((resolve) => { started = resolve; });
    let audited!: () => void;
    const done = new Promise<void>((resolve) => { audited = resolve; });
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [searchTool((_, { signal }) => {
        started(signal);
        return new Promise<never>(() => undefined);
      })],
      onAudit: () => audited(),
    });
    const iterator = runner.stream('go')[Symbol.asyncIterator]();
    const signal = await ready;
    for (let i = 0; i < 4; i += 1) await iterator.next();
    const next = iterator.next();
    await iterator.return!();
    expect(signal.aborted).toBe(true);
    expect(await next).toMatchObject({ done: true });
    await done;
  });

  it.each(['return', 'external', 'timeout'])('unblocks a full queue on %s', async (kind) => {
    const model = baseModel();
    model.push(completion());
    const controller = new AbortController();
    let audited!: () => void;
    const done = new Promise<void>((resolve) => { audited = resolve; });
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      timeoutMs: kind === 'timeout' ? 20 : 1000,
      onAudit: () => audited(),
    });
    const iterator = runner.stream('go', { signal: controller.signal, maxQueuedEvents: 1 })[Symbol.asyncIterator]();
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (kind === 'return') await iterator.return!();
    if (kind === 'external') controller.abort();
    await done;
    expect(model.requests).toHaveLength(0);
  }, 1500);

  it('bounds slow-reader production and preserves 5000 text events', async () => {
    let calls = 0;
    const runner = createAgentRunner({
      modelRole: 'assistant',
      maxSteps: 5000,
      tools: [searchTool()],
      resolveModel: () => ({
        model: 'many',
        stream: async function* () {},
        complete: async () => {
          const index = calls++;
          return completion({ content: `${index},`, toolCalls: index < 4999
            ? [{ id: `${index}`, name: 'search', arguments: '{"query":"q"}' }] : [] });
        },
      }),
    });
    const stream = runner.stream('go', { maxQueuedEvents: 4 } as AgentRunOptions);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const ahead = calls;
    let text = '';
    let count = 0;
    for await (const event of stream) {
      if (event.type === 'text_delta') text += event.text;
      if (++count % 500 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(ahead).toBeLessThanOrEqual(1);
    expect(text).toBe(Array.from({ length: 5000 }, (_, i) => `${i},`).join(''));
  }, 30000);
  async function collect(stream: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
    const events: AgentEvent[] = [];
    for await (const event of stream) events.push(event);
    return events;
  }

  it('emits the consistent event envelope', async () => {
    const model = baseModel();
    model.push(
      completion({ content: null, toolCalls: [{ id: 'c1', name: 'search', arguments: '{"query":"q"}' }] }),
      completion({ content: 'final text' }),
    );
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [searchTool()],
    });
    const events = await collect(runner.stream('go'));
    const types = events.map((e) => e.type);
    expect(types).toContain('status');
    expect(types).toContain('tool_call');
    expect(types).toContain('tool_result');
    expect(types).toContain('text_delta');
    expect(types.at(-1)).toBe('done');

    const textDeltas = events.filter((e) => e.type === 'text_delta');
    expect(textDeltas).toEqual([{ type: 'text_delta', text: 'final text' }]);
    const toolCall = events.find((e) => e.type === 'tool_call');
    expect(toolCall).toMatchObject({ type: 'tool_call', id: 'c1', name: 'search', arguments: { query: 'q' } });
    const toolResult = events.find((e) => e.type === 'tool_result');
    expect(toolResult).toMatchObject({ type: 'tool_result', id: 'c1', ok: true });
    const done = events.at(-1) as Extract<AgentEvent, { type: 'done' }>;
    expect(done.result.text).toBe('final text');
  });

  it('emits an error event when the model fails', async () => {
    const model = baseModel();
    model.push(new Error('provider down'));
    const runner = createAgentRunner({ modelRole: 'assistant', resolveModel: () => model });
    const events = await collect(runner.stream('go'));
    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ type: 'error', finishReason: 'error' });
    expect(events.at(-1)?.type).toBe('done');
  });

  it('serializes to a text/event-stream Response', async () => {
    const model = baseModel();
    model.push(completion({ content: 'streamed' }));
    const runner = createAgentRunner({ modelRole: 'assistant', resolveModel: () => model });
    const response = runner.stream('go').toSseResponse();
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const body = await response.text();
    expect(body).toContain('event: text_delta');
    expect(body).toContain('event: done');
    expect(body).toContain('streamed');
  });

  it('ends stream() at timeoutMs when resolveModel hangs', async () => {
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => new Promise<never>(() => undefined),
      timeoutMs: 20,
    });
    const started = Date.now();
    const events = await collect(runner.stream('go'));
    expect(Date.now() - started).toBeLessThan(5000);
    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ type: 'error', finishReason: 'timeout' });
    const done = events.at(-1) as Extract<AgentEvent, { type: 'done' }>;
    expect(done.type).toBe('done');
    expect(done.result.finishReason).toBe('timeout');
  }, 10000);

  it('ends stream() at timeoutMs when a tool hangs', async () => {
    const model = baseModel();
    model.push(
      completion({ content: null, toolCalls: [{ id: 'c1', name: 'search', arguments: '{"query":"q"}' }] }),
    );
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [searchTool(() => new Promise<never>(() => undefined))],
      timeoutMs: 20,
    });
    const started = Date.now();
    const events = await collect(runner.stream('go'));
    expect(Date.now() - started).toBeLessThan(5000);
    const toolResult = events.find((e) => e.type === 'tool_result');
    expect(toolResult).toMatchObject({
      type: 'tool_result',
      id: 'c1',
      ok: false,
      error: 'outcome unknown: cancelled',
    });
    const done = events.at(-1) as Extract<AgentEvent, { type: 'done' }>;
    expect(done.type).toBe('done');
    expect(done.result.finishReason).toBe('timeout');
  }, 10000);

  it('delivers final done event to slow reader after timeout on full queue', async () => {
    const model = baseModel();
    model.push(
      completion({
        content: 'partial',
        toolCalls: [{ id: 'c1', name: 'search', arguments: '{"query":"q"}' }],
      }),
    );
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [searchTool()],
      timeoutMs: 150,
    });
    const stream = runner.stream('go', { maxQueuedEvents: 4 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const events = await collect(stream);
    expect(events.slice(0, 4)).toEqual([
      { type: 'status', status: 'started' },
      { type: 'status', status: 'thinking' },
      { type: 'text_delta', text: 'partial' },
      { type: 'status', status: 'tool_call' },
    ]);
    const done = events.at(-1) as Extract<AgentEvent, { type: 'done' }>;
    expect(done.type).toBe('done');
    expect(done.result.finishReason).toBe('timeout');
  }, 2000);

  it('delivers final error and done events to slow reader when model times out on full queue', async () => {
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => ({
        model: 'hang',
        stream: async function* () {},
        complete: () => new Promise<never>(() => undefined),
      }),
      timeoutMs: 150,
    });
    const stream = runner.stream('go', { maxQueuedEvents: 2 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const events = await collect(stream);
    expect(events.slice(0, 2)).toEqual([
      { type: 'status', status: 'started' },
      { type: 'status', status: 'thinking' },
    ]);
    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ type: 'error', finishReason: 'timeout' });
    const done = events.at(-1) as Extract<AgentEvent, { type: 'done' }>;
    expect(done.type).toBe('done');
    expect(done.result.finishReason).toBe('timeout');
  }, 2000);

  it('delivers final error and done events to slow reader on external abort with full queue', async () => {
    const controller = new AbortController();
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => ({
        model: 'hang',
        stream: async function* () {},
        complete: () => new Promise<never>(() => undefined),
      }),
      timeoutMs: 5000,
    });
    const stream = runner.stream('go', { signal: controller.signal, maxQueuedEvents: 2 });
    setTimeout(() => controller.abort(new Error('client aborted')), 50);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const events = await collect(stream);
    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ type: 'error', finishReason: 'aborted' });
    const done = events.at(-1) as Extract<AgentEvent, { type: 'done' }>;
    expect(done.type).toBe('done');
    expect(done.result.finishReason).toBe('aborted');
  }, 2000);

  it('delivers no final event after SSE body cancel()', async () => {
    const model = baseModel();
    model.push(completion({ content: 'hello' }));
    let audited!: () => void;
    const done = new Promise<void>((resolve) => { audited = resolve; });
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      onAudit: () => audited(),
    });
    const response = runner.stream('go', { maxQueuedEvents: 1 }).toSseResponse();
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await reader.cancel();
    await done;
    const after = await reader.read();
    expect(after.done).toBe(true);
  }, 1500);
});

describe('createAgentRunner usage accounting', () => {
  it('computes totalTokens from promptTokens + completionTokens to enforce maxTotalTokens', async () => {
    const model = baseModel();
    model.push({
      model: 'fake-model',
      content: 'step 1',
      toolCalls: [{ id: 'c1', name: 'search', arguments: '{"query":"a"}' }],
      finishReason: 'tool_calls',
      usage: { promptTokens: 60, completionTokens: 50 },
    });
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [searchTool()],
      maxTotalTokens: 100,
    });

    const result = await runner.run('go');
    expect(result.finishReason).toBe('budget');
    expect(result.audit.promptTokens).toBe(60);
    expect(result.audit.completionTokens).toBe(50);
    expect(result.audit.totalTokens).toBe(110);
  });

  it('keeps audit usage fields undefined when no usage is reported', async () => {
    const model = baseModel();
    model.push({
      model: 'fake-model',
      content: 'done',
      toolCalls: [],
      finishReason: 'stop',
    });
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
    });

    const result = await runner.run('hi');
    expect(result.finishReason).toBe('stop');
    expect(result.audit.promptTokens).toBeUndefined();
    expect(result.audit.completionTokens).toBeUndefined();
    expect(result.audit.totalTokens).toBeUndefined();
  });
});

describe('createAgentRunner publicError handling', () => {
  const INTERNAL_DB_ERR = 'connect ECONNREFUSED 192.0.2.7:5432 user=svc_admin';

  it('redacts internal tool errors from events, stream, and model messages while logging cause', async () => {
    const model = baseModel();
    model.push(
      completion({
        content: null,
        toolCalls: [{ id: 'c1', name: 'search', arguments: '{"query":"q"}' }],
      }),
      completion({ content: 'handled gracefully' }),
    );
    const logs: string[] = [];
    const logger = createLogger('test-agent', { sink: (line) => logs.push(line) });
    const onErrorCalls: Array<{ error: unknown; context: unknown }> = [];
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [
        searchTool(() => {
          throw new Error(INTERNAL_DB_ERR);
        }),
      ],
      logger,
      onError: (error, context) => {
        onErrorCalls.push({ error, context });
      },
    });

    const events: AgentEvent[] = [];
    for await (const event of runner.stream('go')) {
      events.push(event);
    }

    expect(JSON.stringify(events)).not.toContain(INTERNAL_DB_ERR);
    const toolResult = events.find((e) => e.type === 'tool_result') as Extract<AgentEvent, { type: 'tool_result' }>;
    expect(toolResult.ok).toBe(false);
    expect(toolResult.error).toContain('Internal error');

    const secondReqMessages = JSON.stringify(model.requests[1]!.messages);
    expect(secondReqMessages).not.toContain(INTERNAL_DB_ERR);
    expect(secondReqMessages).toContain('Internal error');

    expect(logs).toHaveLength(1);
    const logRecord = JSON.parse(logs[0]!) as { requestId?: string };
    expect(logRecord.requestId).toBeTruthy();
    expect(logs[0]).toContain(INTERNAL_DB_ERR);
    expect(toolResult.error).toContain(logRecord.requestId!);
    expect(onErrorCalls).toHaveLength(1);
    expect((onErrorCalls[0]!.error as Error).message).toBe(INTERNAL_DB_ERR);
  });

  it('redacts internal model errors from events and SSE stream while logging cause', async () => {
    const model = baseModel();
    model.push(new Error(INTERNAL_DB_ERR));
    const logs: string[] = [];
    const logger = createLogger('test-agent', { sink: (line) => logs.push(line) });
    const onErrorCalls: Array<{ error: unknown; context: unknown }> = [];
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      logger,
      onError: (error, context) => {
        onErrorCalls.push({ error, context });
      },
    });

    const sseText = await runner.stream('go').toSseResponse().text();
    expect(sseText).not.toContain(INTERNAL_DB_ERR);
    expect(sseText).toContain('event: error');
    expect(sseText).toContain('Internal error');

    expect(logs).toHaveLength(1);
    const logRecord = JSON.parse(logs[0]!) as { requestId?: string };
    expect(logRecord.requestId).toBeTruthy();
    expect(logs[0]).toContain(INTERNAL_DB_ERR);
    expect(sseText).toContain(logRecord.requestId!);
    expect(onErrorCalls).toHaveLength(1);
    expect((onErrorCalls[0]!.error as Error).message).toBe(INTERNAL_DB_ERR);
  });

  it('keeps PublicError message for tool and model errors without logging internal error', async () => {
    const model = baseModel();
    model.push(
      completion({
        content: null,
        toolCalls: [{ id: 'c1', name: 'search', arguments: '{"query":"q"}' }],
      }),
      new PublicError(503, 'model_busy', 'Model quota exceeded'),
    );
    const logs: string[] = [];
    const logger = createLogger('test-agent', { sink: (line) => logs.push(line) });
    const onErrorCalls: unknown[] = [];
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [
        searchTool(() => {
          throw new PublicError(400, 'bad_query', 'Query must include a date range');
        }),
      ],
      logger,
      retry: { maxRetries: 0 },
      onError: (error) => {
        onErrorCalls.push(error);
      },
    });

    const events: AgentEvent[] = [];
    for await (const event of runner.stream('go')) {
      events.push(event);
    }

    const toolResult = events.find((e) => e.type === 'tool_result') as Extract<AgentEvent, { type: 'tool_result' }>;
    expect(toolResult.error).toBe('Query must include a date range');
    expect(JSON.stringify(model.requests[1]!.messages)).toContain('Query must include a date range');

    const errorEvent = events.find((e) => e.type === 'error') as Extract<AgentEvent, { type: 'error' }>;
    expect(errorEvent.error).toBe('Model quota exceeded');
    expect(logs).toHaveLength(0);
    expect(onErrorCalls).toHaveLength(0);
  });

  it('does not log a cancelled run as a fault', async () => {
    const logger = { error: vi.fn() };
    const onError = vi.fn();
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => { throw new Error('unused'); },
      logger,
      onError,
    } as never);
    const controller = new AbortController();
    controller.abort(new Error('reader at 10.0.0.7 has gone')); // af-verify-scrub-ignore: internal text must stay inside
    const events: AgentEvent[] = [];
    for await (const event of runner.stream({ prompt: 'hi' } as never, { signal: controller.signal })) events.push(event);
    expect(JSON.stringify(events)).not.toContain('10.0.0.7'); // af-verify-scrub-ignore: internal text must stay inside
    expect(logger.error).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('createAgentRunner audit and error budget hardening', () => {
  it('catches and logs a synchronously throwing onAudit without failing the run', async () => {
    const model = baseModel();
    model.push(completion({ content: 'Final answer' }));
    const logs: string[] = [];
    const logger = createLogger('test-agent', { sink: (line) => logs.push(line) });
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      logger,
      onAudit: () => {
        throw new Error('audit sink exploded');
      },
    });

    const result = await runner.run('hello');
    expect(result.text).toBe('Final answer');
    expect(result.finishReason).toBe('stop');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('audit sink exploded');
  });

  it('does not wait for an audit write that never ends', async () => {
    const model = baseModel();
    model.push(completion({ content: 'Final answer' }));
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      onAudit: () => new Promise<void>(() => {}),
    });
    expect((await runner.run('hello')).text).toBe('Final answer');
  });

  it('catches and logs a rejecting onAudit without failing the run', async () => {
    const model = baseModel();
    model.push(completion({ content: 'Final answer' }));
    const logs: string[] = [];
    const logger = createLogger('test-agent', { sink: (line) => logs.push(line) });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const runner = createAgentRunner({
        modelRole: 'assistant',
        resolveModel: () => model,
        logger,
        onAudit: async () => {
          throw new Error('audit store rejected');
        },
      });

      const result = await runner.run('hello');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(result.text).toBe('Final answer');
      expect(result.finishReason).toBe('stop');
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('audit store rejected');
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('bounds tool error text with maxToolResultChars so at most the limit reaches the model', async () => {
    const model = baseModel();
    model.push(
      completion({ content: null, toolCalls: [{ id: 'c1', name: 'search', arguments: '{"query":"q"}' }] }),
      completion({ content: 'ok' }),
    );
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [
        searchTool(() => {
          throw new PublicError(400, 'huge_error', 'E'.repeat(500_000));
        }),
      ],
      maxToolResultChars: 1_000,
    });

    const result = await runner.run('x');
    const toolStep = result.steps.find((s) => s.type === 'tool')!;
    expect(toolStep.toolResults?.[0]?.ok).toBe(false);
    expect(toolStep.toolResults?.[0]?.error?.length).toBeLessThanOrEqual(1_000);
    expect(toolStep.toolResults?.[0]?.error).toContain('truncated');

    const toolMessage = model.requests[1]!.messages.find((m) => m.role === 'tool');
    expect(typeof toolMessage?.content).toBe('string');
    expect((toolMessage!.content as string).length).toBeLessThanOrEqual(1_000);
    expect(toolMessage!.content).toContain('truncated');
  });
});
