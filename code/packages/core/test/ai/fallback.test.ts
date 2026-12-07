import { describe, expect, it } from 'vitest';
import { AllTargetsFailedError, FallbackLLM } from '../../src/ai/fallback.js';
import type { ChatStreamChunk } from '../../src/ai/client.js';
import { FakeChatModel, apiError, completion } from './fakes.js';

describe('FallbackLLM.complete', () => {
  it('returns the first successful target', async () => {
    const primary = new FakeChatModel('primary', [completion({ content: 'from primary' })]);
    const secondary = new FakeChatModel('secondary', [completion({ content: 'from secondary' })]);
    const llm = new FallbackLLM({ targets: [{ name: 'p', model: primary }, { name: 's', model: secondary }] });
    const result = await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(result.content).toBe('from primary');
    expect(secondary.requests).toHaveLength(0);
  });

  it('fails over on a non-saturation error without cooling down', async () => {
    const primary = new FakeChatModel('primary', [new Error('boom')]);
    const secondary = new FakeChatModel('secondary', [completion({ content: 'ok' })]);
    const llm = new FallbackLLM({
      targets: [{ name: 'p', model: primary }, { name: 's', model: secondary }],
      now: () => 0,
    });
    const result = await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(result.content).toBe('ok');
    expect(llm.status()[0]).toMatchObject({ target: 'p', coolingDown: false, failures: 0 });
  });

  it('cools a saturated target down using Retry-After and skips it', async () => {
    const primary = new FakeChatModel('primary', [apiError(429, { 'retry-after': '30' })]);
    const secondary = new FakeChatModel('secondary', [completion({ content: 'ok' })]);
    let now = 0;
    const llm = new FallbackLLM({
      targets: [{ name: 'p', model: primary }, { name: 's', model: secondary }],
      now: () => now,
    });

    const first = await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(first.content).toBe('ok');
    expect(llm.status()[0]).toMatchObject({ target: 'p', coolingDown: true, remainingMs: 30_000 });

    // Second call must skip the cooling primary entirely.
    secondary.push(completion({ content: 'ok2' }));
    now = 1_000;
    const second = await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(second.content).toBe('ok2');
    expect(primary.requests).toHaveLength(1);

    // After the cooldown expires the primary is tried again.
    now = 30_000;
    primary.push(completion({ content: 'primary again' }));
    const third = await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(third.content).toBe('primary again');
    expect(primary.requests).toHaveLength(2);
  });

  it('escalates to a hard cooldown after three saturation failures', async () => {
    let now = 0;
    const primary = new FakeChatModel('primary', [apiError(503), apiError(503), apiError(503)]);
    const secondary = new FakeChatModel('secondary', []);
    const llm = new FallbackLLM({
      targets: [{ name: 'p', model: primary }, { name: 's', model: secondary }],
      now: () => now,
    });

    for (let i = 0; i < 3; i += 1) {
      secondary.push(completion({ content: `ok${i}` }));
      await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
      // Let the transient cooldown expire so the primary is retried next call.
      now += 5_000;
    }
    const status = llm.status()[0]!;
    expect(status.target).toBe('p');
    expect(status.coolingDown).toBe(true);
    // Remaining is slightly below the full hard window because the clock advanced.
    expect(status.remainingMs).toBeGreaterThan(170_000);
    expect(status.remainingMs).toBeLessThanOrEqual(180_000);
  });

  it('throws AllTargetsFailedError when every target fails', async () => {
    const primary = new FakeChatModel('primary', [apiError(400)]);
    const secondary = new FakeChatModel('secondary', [apiError(500)]);
    const llm = new FallbackLLM({
      targets: [{ name: 'p', model: primary }, { name: 's', model: secondary }],
      now: () => 0,
    });
    await expect(llm.complete({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toBeInstanceOf(
      AllTargetsFailedError,
    );
  });

  it('waits out a cooldown when maxWaitMs allows it', async () => {
    let now = 0;
    const waits: number[] = [];
    const primary = new FakeChatModel('primary', [apiError(429, { 'retry-after': '5' })]);
    const llm = new FallbackLLM({
      targets: [{ name: 'p', model: primary }],
      now: () => now,
      sleep: async (ms: number) => {
        waits.push(ms);
        now += ms;
      },
      maxWaitMs: 60_000,
    });

    primary.push(completion({ content: 'recovered' }));
    const result = await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(result.content).toBe('recovered');
    expect(waits).toEqual([5_000]);
  });

  it('reports fallback events through onFallback', async () => {
    const events: unknown[] = [];
    const primary = new FakeChatModel('primary', [apiError(429, { 'retry-after': '10' })]);
    const secondary = new FakeChatModel('secondary', [completion({ content: 'ok' })]);
    const llm = new FallbackLLM({
      targets: [{ name: 'p', model: primary }, { name: 's', model: secondary }],
      now: () => 0,
      onFallback: (event) => events.push(event),
    });
    await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ target: 'p', status: 429, cooldown: { kind: 'transient' } });
  });

  it('requires at least one target', () => {
    expect(() => new FallbackLLM({ targets: [] })).toThrow(/at least one target/);
  });
});

describe('FallbackLLM.stream', () => {
  it('streams from the first target and records success', async () => {
    const primary = new FakeChatModel('primary');
    primary.streamChunks = [{ contentDelta: 'a' }, { contentDelta: 'b' }];
    const llm = new FallbackLLM({ targets: [{ name: 'p', model: primary }], now: () => 0 });
    const chunks: ChatStreamChunk[] = [];
    for await (const chunk of llm.stream({ messages: [{ role: 'user', content: 'hi' }] })) chunks.push(chunk);
    expect(chunks).toEqual([{ contentDelta: 'a' }, { contentDelta: 'b' }]);
    expect(llm.status()[0]).toMatchObject({ coolingDown: false, failures: 0 });
  });

  it('fails over to the next target when the first errors before emitting', async () => {
    const primary = new FakeChatModel('primary', [apiError(429, { 'retry-after': '20' })]);
    const secondary = new FakeChatModel('secondary');
    secondary.streamChunks = [{ contentDelta: 'fallback' }];
    const llm = new FallbackLLM({
      targets: [{ name: 'p', model: primary }, { name: 's', model: secondary }],
      now: () => 0,
    });
    const chunks: ChatStreamChunk[] = [];
    for await (const chunk of llm.stream({ messages: [{ role: 'user', content: 'hi' }] })) chunks.push(chunk);
    expect(chunks).toEqual([{ contentDelta: 'fallback' }]);
    expect(llm.status()[0]).toMatchObject({ target: 'p', coolingDown: true });
  });
});