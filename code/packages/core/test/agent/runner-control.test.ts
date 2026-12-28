import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAgentRunner } from '../../src/agent/runner.js';
import type {
  AgentCheckpoint,
  AgentControl,
  AgentEvent,
  AgentRunResult,
  AgentRunnerConfig,
  AgentTool,
  ChatMessage,
} from '../../src/agent/index.js';
import { FakeChatModel, completion } from '../ai/fakes.js';

const searchTool: AgentTool = {
  name: 'search',
  description: 'Search notes',
  inputSchema: z.object({ query: z.string() }),
  execute: ({ query }) => `hit for ${query} at notes.example.test`,
};

const toolTurn = (id: string, extra: Record<string, unknown> = {}) =>
  completion({
    content: null,
    toolCalls: [{ id, name: 'search', arguments: JSON.stringify({ query: id }) }],
    ...extra,
  });

const script = () => [toolTurn('c1'), toolTurn('c2'), completion({ content: 'final answer' })];

/** A clock that only moves when the model is called, 100 ms per call. */
function setup(responses = script(), config: Partial<AgentRunnerConfig> = {}) {
  const clock = { time: 1_000 };
  const model = new FakeChatModel('fake-model', responses);
  const original = model.complete.bind(model);
  model.complete = async (request) => {
    clock.time += 100;
    return original(request);
  };
  const runner = createAgentRunner({
    modelRole: 'assistant',
    resolveModel: () => model,
    systemPrompt: 'You are helpful.',
    tools: [searchTool],
    now: () => clock.time,
    ...config,
  });
  return { model, runner, clock };
}

const viaJson = (checkpoint: AgentCheckpoint | undefined): AgentCheckpoint => {
  expect(checkpoint).toBeDefined();
  return JSON.parse(JSON.stringify(checkpoint)) as AgentCheckpoint;
};

const pauseAfter = (step: number): AgentControl => ({
  afterStep: (state) => (state.step === step ? { pause: true } : 'continue'),
});

const comparable = (result: AgentRunResult) => ({
  ...result,
  steps: result.steps.map(({ durationMs: _d, ...step }) => ({
    ...step,
    ...(step.toolResults ? { toolResults: step.toolResults.map(({ durationMs: _t, ...r }) => r) } : {}),
  })),
  audit: { ...result.audit, durationMs: 0 },
});

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe('agent run control: pause and resume', () => {
  it.each([0, 1, 2])('gives the same result as a run without pause (paused after step %i)', async (step) => {
    const straight = await setup().runner.run('find it');

    const first = setup();
    const paused = await first.runner.run('find it', { control: pauseAfter(step) });
    expect(paused.status).toBe('paused');
    expect(paused.audit.status).toBe('paused');
    expect(first.model.requests).toHaveLength(step + 1);

    // A new runner and model stand for a restarted service.
    const second = setup(script().slice(step + 1));
    const resumed = await second.runner.resume(viaJson(paused.checkpoint));

    expect(resumed.status).toBeUndefined();
    expect(resumed.checkpoint).toBeUndefined();
    expect(comparable(resumed)).toEqual(comparable(straight));
    expect(second.model.requests).toHaveLength(2 - step);
    expect(resumed.audit.durationMs).toBe(straight.audit.durationMs);
  });

  it('pauses before a step and tells the hook that it was resumed', async () => {
    const beforeStep = vi.fn<NonNullable<AgentControl['beforeStep']>>((state) =>
      state.step === 1 && !state.resumed ? { pause: true } : undefined,
    );
    const { runner, model } = setup();
    const paused = await runner.run('find it', { control: { beforeStep } });
    expect(paused.status).toBe('paused');
    expect(paused.checkpoint?.step).toBe(1);
    expect(model.requests).toHaveLength(1);

    const resumed = await runner.resume(viaJson(paused.checkpoint), [], { control: { beforeStep } });
    expect(resumed.text).toBe('final answer');
    expect(beforeStep.mock.calls.map(([s]) => [s.step, s.resumed])).toEqual([
      [0, false],
      [1, false],
      [1, true],
      [2, false],
    ]);
  });

  it('keeps plain data only: no key, header or unknown message field', async () => {
    const responses = [
      toolTurn('c1', {
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, apiKey: 'sk-usage-secret' },
      }),
    ];
    (responses[0]!.toolCalls[0] as unknown as Record<string, unknown>).auth = 'sk-call-secret';
    const { runner } = setup(responses);
    const input: ChatMessage[] = [
      Object.assign({ role: 'user' as const, content: 'find it' }, { apiKey: 'sk-message-secret' }),
    ];
    const paused = await runner.run({ messages: input }, { control: pauseAfter(0) });
    const checkpoint = paused.checkpoint!;
    expect(viaJson(checkpoint)).toStrictEqual(checkpoint);
    expect(JSON.stringify(checkpoint)).not.toContain('secret');
  });

  it('rejects a checkpoint that is not one, or that belongs to another tenant', async () => {
    const { runner } = setup(script(), { tenantId: 'tenant-a' });
    const paused = await runner.run('find it', { control: pauseAfter(0) });
    const checkpoint = viaJson(paused.checkpoint);

    await expect(runner.resume({ ...checkpoint, usedMs: Number.NaN })).rejects.toThrow(TypeError);
    await expect(runner.resume({ ...checkpoint, step: -1 })).rejects.toThrow(TypeError);
    expect(() => runner.resumeStream({} as AgentCheckpoint)).toThrow(TypeError);
    const other = setup(script(), { tenantId: 'tenant-b' });
    await expect(other.runner.resume(checkpoint)).rejects.toThrow(/tenant/);
    expect(other.model.requests).toHaveLength(0);
  });

  it('emits run_paused and run_resumed', async () => {
    const audits: unknown[] = [];
    const { runner } = setup(script(), { onAudit: (audit) => void audits.push(audit.status) });

    const first = await collect(runner.stream('find it', { control: pauseAfter(0) }));
    expect(first.at(-2)).toEqual({ type: 'run_paused', step: 1, usedTokens: 2, usedMs: 100 });
    const done = first.at(-1);
    if (done?.type !== 'done') throw new Error('expected done');
    expect(done.result.status).toBe('paused');
    expect(first.filter((e) => e.type === 'status').map((e) => e.status)).not.toContain('finalizing');

    const second = await collect(runner.resumeStream(viaJson(done.result.checkpoint)));
    expect(second.slice(0, 2)).toEqual([
      { type: 'status', status: 'started' },
      { type: 'run_resumed', step: 1, usedTokens: 2, usedMs: 100 },
    ]);
    expect(second.at(-1)?.type).toBe('done');
    expect(audits).toEqual(['paused', undefined]);
  });
});

describe('agent run control: new instructions and stop', () => {
  it('shows a message added by beforeStep to the model', async () => {
    const { runner, model } = setup();
    const result = await runner.run('find it', {
      control: {
        beforeStep: (state) =>
          state.step === 1 ? { addMessages: [{ role: 'user', content: 'focus on example.test' }] } : undefined,
      },
    });
    expect(model.requests[1]!.messages.at(-1)).toEqual({ role: 'user', content: 'focus on example.test' });
    expect(model.requests[1]!.messages.at(-2)?.role).toBe('tool');
    expect(result.messages).toContainEqual({ role: 'user', content: 'focus on example.test' });
  });

  it('shows the extra messages of resume() to the model', async () => {
    const { runner, model } = setup();
    const paused = await runner.run('find it', { control: pauseAfter(0) });
    await runner.resume(viaJson(paused.checkpoint), [{ role: 'user', content: 'new instruction' }]);
    expect(model.requests[1]!.messages.at(-1)).toEqual({ role: 'user', content: 'new instruction' });
  });

  it('goes on when a message is added after the final answer', async () => {
    const { runner, model } = setup([completion({ content: 'first' }), completion({ content: 'second' })]);
    const result = await runner.run('find it', {
      control: {
        afterStep: (state) =>
          state.step === 0 ? { addMessages: [{ role: 'user', content: 'also this' }] } : undefined,
      },
    });
    expect(result.text).toBe('second');
    expect(result.finishReason).toBe('stop');
    expect(model.requests[1]!.messages.at(-1)).toEqual({ role: 'user', content: 'also this' });
  });

  it('continues an answered run only when resume() brings a new message', async () => {
    const first = setup([completion({ content: 'first' })]);
    const paused = await first.runner.run('find it', { control: pauseAfter(0) });
    expect(paused.checkpoint?.answered).toBe(true);

    const second = setup([completion({ content: 'second' })]);
    const same = await second.runner.resume(viaJson(paused.checkpoint));
    expect(same.text).toBe('first');
    expect(same.finishReason).toBe('stop');
    expect(second.model.requests).toHaveLength(0);

    const next = await second.runner.resume(viaJson(paused.checkpoint), [{ role: 'user', content: 'more' }]);
    expect(next.text).toBe('second');
  });

  it('stops with the reason given by the hook', async () => {
    const { runner, model } = setup();
    const result = await runner.run('find it', {
      control: { afterStep: () => ({ stop: true, reason: 'enough evidence' }) },
    });
    expect(result.status).toBe('stopped');
    expect(result.stopReason).toBe('enough evidence');
    expect(result.audit).toMatchObject({ status: 'stopped', stopReason: 'enough evidence' });
    expect(result.finishReason).toBe('stop');
    expect(result.checkpoint).toBeUndefined();
    expect(model.requests).toHaveLength(1);
  });

  it('ends a run whose hook never answers when the time budget is over', async () => {
    const { runner } = setup(script(), { timeoutMs: 30 });
    const result = await runner.run('find it', {
      control: { beforeStep: () => new Promise<never>(() => {}) },
    });
    expect(result.finishReason).toBe('timeout');
  });

  it('treats a throwing hook as a run error without leaking its text', async () => {
    const onError = vi.fn();
    const { runner } = setup(script(), { onError, logger: { error: () => {} } });
    const events = await collect(
      runner.stream('find it', {
        control: {
          beforeStep: () => {
            throw new Error('db at internal.example.test down');
          },
        },
      }),
    );
    const failure = events.find((e) => e.type === 'error');
    expect(failure).toMatchObject({ finishReason: 'error' });
    expect(JSON.stringify(events)).not.toContain('internal.example.test');
    expect(onError).toHaveBeenCalledOnce();
  });

  it('adds nothing to the result without control', async () => {
    const result = await setup().runner.run('find it');
    expect(Object.keys(result).sort()).toEqual(['audit', 'finishReason', 'messages', 'steps', 'text']);
    expect(result.audit).not.toHaveProperty('status');
    expect(result.audit).not.toHaveProperty('stopReason');
  });
});

describe('agent run control: budgets hold across the pause', () => {
  async function pausedCheckpoint(config: Partial<AgentRunnerConfig>) {
    const { runner } = setup(script(), config);
    const paused = await runner.run('find it', { control: pauseAfter(0) });
    return viaJson(paused.checkpoint);
  }

  it('counts the steps of the first segment against maxSteps', async () => {
    const checkpoint = await pausedCheckpoint({ maxSteps: 2 });
    const { runner, model } = setup(script().slice(1), { maxSteps: 2 });
    const result = await runner.resume(checkpoint);
    expect(result.finishReason).toBe('max_steps');
    expect(model.requests).toHaveLength(1);
  });

  it('counts the used tokens against maxTotalTokens', async () => {
    const checkpoint = await pausedCheckpoint({ maxTotalTokens: 3 });
    expect(checkpoint.usedTokens).toBe(2);
    const { runner } = setup(script().slice(1), { maxTotalTokens: 3 });
    const result = await runner.resume(checkpoint);
    expect(result.finishReason).toBe('budget');
    expect(result.audit.totalTokens).toBe(4);
  });

  it('asks the model nothing when the token budget is already over', async () => {
    const checkpoint = await pausedCheckpoint({});
    const { runner, model } = setup(script().slice(1), { maxTotalTokens: 1 });
    const result = await runner.resume(checkpoint);
    expect(result.finishReason).toBe('budget');
    expect(model.requests).toHaveLength(0);
  });

  it('gives the resumed run only the time that is left', async () => {
    const checkpoint = await pausedCheckpoint({ timeoutMs: 60_000 });
    expect(checkpoint.usedMs).toBe(100);
    const spy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const { runner } = setup(script().slice(1), { timeoutMs: 60_000 });
      await runner.resume(checkpoint);
      expect(spy.mock.calls.map((call) => call[1])).toContain(59_900);
    } finally {
      spy.mockRestore();
    }
  });

  it('times out at once when no time is left', async () => {
    const checkpoint = await pausedCheckpoint({});
    const { runner, model } = setup(script().slice(1), { timeoutMs: 100 });
    const result = await runner.resume(checkpoint);
    expect(result.finishReason).toBe('timeout');
    expect(model.requests).toHaveLength(0);
  });

  it('does not count the time between pause and resume', async () => {
    const checkpoint = await pausedCheckpoint({ timeoutMs: 1_000 });
    const second = setup(script().slice(1), { timeoutMs: 1_000 });
    second.clock.time = 10_000_000;
    const result = await second.runner.resume(checkpoint);
    expect(result.finishReason).toBe('stop');
    expect(result.audit.durationMs).toBe(300);
  });
});
