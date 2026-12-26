import { describe, expect, it } from 'vitest';
import { AllTargetsFailedError, FallbackLLM } from '../../src/ai/fallback.js';
import type { ChatModel, ChatStreamChunk } from '../../src/ai/client.js';
import { FakeChatModel, apiError, completion } from './fakes.js';

describe('FallbackLLM.complete', () => {
  it('returns the first successful target', async () => {
    const primary = new FakeChatModel('primary', [completion({ content: 'from primary' })]);
    const secondary = new FakeChatModel('secondary', [completion({ content: 'from secondary' })]);
    const llm = new FallbackLLM({
      targets: [
        { name: 'p', model: primary },
        { name: 's', model: secondary },
      ],
    });
    const result = await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(result.content).toBe('from primary');
    expect(secondary.requests).toHaveLength(0);
  });

  it('fails over on a non-saturation error without cooling down', async () => {
    const primary = new FakeChatModel('primary', [new Error('boom')]);
    const secondary = new FakeChatModel('secondary', [completion({ content: 'ok' })]);
    const llm = new FallbackLLM({
      targets: [
        { name: 'p', model: primary },
        { name: 's', model: secondary },
      ],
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
      targets: [
        { name: 'p', model: primary },
        { name: 's', model: secondary },
      ],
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
      targets: [
        { name: 'p', model: primary },
        { name: 's', model: secondary },
      ],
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
      targets: [
        { name: 'p', model: primary },
        { name: 's', model: secondary },
      ],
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
      targets: [
        { name: 'p', model: primary },
        { name: 's', model: secondary },
      ],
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

  it('cools down when a configured custom saturation status (502) is returned', async () => {
    const primary = new FakeChatModel('primary', [apiError(502, { 'retry-after': '15' })]);
    const secondary = new FakeChatModel('secondary', [completion({ content: 'ok1' }), completion({ content: 'ok2' })]);
    let now = 0;
    const llm = new FallbackLLM({
      targets: [
        { name: 'p', model: primary },
        { name: 's', model: secondary },
      ],
      saturationStatuses: [502],
      now: () => now,
    });

    const first = await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(first.content).toBe('ok1');
    expect(llm.status()[0]).toMatchObject({ target: 'p', coolingDown: true, remainingMs: 15_000, failures: 1 });

    now = 1_000;
    const second = await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(second.content).toBe('ok2');
    expect(primary.requests).toHaveLength(1);
  });

  it('does not cool down on 429 when 429 is removed from saturationStatuses', async () => {
    const primary = new FakeChatModel('primary', [
      apiError(429, { 'retry-after': '30' }),
      completion({ content: 'primary recovered' }),
    ]);
    const secondary = new FakeChatModel('secondary', [completion({ content: 'ok' })]);
    const llm = new FallbackLLM({
      targets: [
        { name: 'p', model: primary },
        { name: 's', model: secondary },
      ],
      saturationStatuses: [502],
      now: () => 0,
    });

    const first = await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(first.content).toBe('ok');
    expect(llm.status()[0]).toMatchObject({ target: 'p', coolingDown: false, remainingMs: 0, failures: 0 });

    const second = await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(second.content).toBe('primary recovered');
    expect(primary.requests).toHaveLength(2);
  });

  it('makes no further target call when aborted between targets in complete', async () => {
    const controller = new AbortController();
    const primary = new FakeChatModel('primary', [apiError(500)]);
    const secondary = new FakeChatModel('secondary', [completion({ content: 'should not run' })]);
    const llm = new FallbackLLM({
      targets: [
        { name: 'p', model: primary },
        { name: 's', model: secondary },
      ],
      onFallback: () => controller.abort(new Error('cancelled')),
    });

    await expect(
      llm.complete({ messages: [{ role: 'user', content: 'hi' }], signal: controller.signal }),
    ).rejects.toThrow('cancelled');
    expect(primary.requests).toHaveLength(1);
    expect(secondary.requests).toHaveLength(0);
  });
});

describe('FallbackLLM.stream', () => {
  it('streams from the first target and records success', async () => {
    const primary = new FakeChatModel('primary');
    primary.streamChunks = [{ contentDelta: 'a' }, { contentDelta: 'b' }];
    const llm = new FallbackLLM({ targets: [{ name: 'p', model: primary }], now: () => 0 });
    const chunks: ChatStreamChunk[] = [];
    for await (const chunk of llm.stream({ messages: [{ role: 'user', content: 'hi' }] })) chunks.push(chunk);
    expect(chunks).toEqual([
      { contentDelta: 'a' },
      { contentDelta: 'b' },
      { servedBy: { target: 'p', model: 'primary' } },
    ]);
    expect(llm.status()[0]).toMatchObject({ coolingDown: false, failures: 0 });
  });

  it('fails over to the next target when the first errors before emitting', async () => {
    const primary = new FakeChatModel('primary', [apiError(429, { 'retry-after': '20' })]);
    const secondary = new FakeChatModel('secondary');
    secondary.streamChunks = [{ contentDelta: 'fallback' }];
    const llm = new FallbackLLM({
      targets: [
        { name: 'p', model: primary },
        { name: 's', model: secondary },
      ],
      now: () => 0,
    });
    const chunks: ChatStreamChunk[] = [];
    for await (const chunk of llm.stream({ messages: [{ role: 'user', content: 'hi' }] })) chunks.push(chunk);
    expect(chunks).toEqual([{ contentDelta: 'fallback' }, { servedBy: { target: 's', model: 'secondary' } }]);
    expect(llm.status()[0]).toMatchObject({ target: 'p', coolingDown: true });
  });

  it('makes no further target call when aborted between targets in stream', async () => {
    const controller = new AbortController();
    const primary = new FakeChatModel('primary', [apiError(500)]);
    const secondary = new FakeChatModel('secondary');
    secondary.streamChunks = [{ contentDelta: 'should not run' }];
    const llm = new FallbackLLM({
      targets: [
        { name: 'p', model: primary },
        { name: 's', model: secondary },
      ],
      onFallback: () => controller.abort(new Error('stream cancelled')),
    });

    const consume = async (): Promise<void> => {
      for await (const _chunk of llm.stream({
        messages: [{ role: 'user', content: 'hi' }],
        signal: controller.signal,
      })) {
        // no-op
      }
    };
    await expect(consume()).rejects.toThrow('stream cancelled');
    expect(primary.requests).toHaveLength(1);
    expect(secondary.requests).toHaveLength(0);
  });
});
describe('FallbackLLM unified engine keep behaviors', () => {
  const request = { messages: [] };
  const collect = async (llm: FallbackLLM) => {
    const chunks: ChatStreamChunk[] = [];
    for await (const chunk of llm.stream(request)) chunks.push(chunk);
    return chunks;
  };

  it('ordered candidate failover unwraps nested fallbackLlm and reports servedBy', async () => {
    const leaf = new FakeChatModel('leaf', [completion({ model: 'actual', content: 'ok' })]);
    const nested = new FallbackLLM({ targets: [{ name: 'leaf-target', model: leaf }] });
    const events: unknown[] = [];
    const llm = new FallbackLLM({
      targets: [{ name: 'primary', model: new FakeChatModel('primary', [apiError(400)]) }],
      fallbackLlm: nested,
      onFallback: (event) => events.push(event),
    });
    expect((await llm.complete(request)).servedBy).toEqual({ target: 'leaf-target', model: 'actual' });
    expect(llm.targetNames).toEqual(['primary', 'leaf-target']);
    expect(events).toHaveLength(1);
  });

  it('circuit-filtered ordering uses all-open fallback for complete and stream', async () => {
    const primary = new FakeChatModel('p', [apiError(503), completion()]);
    const llm = new FallbackLLM({ targets: [{ name: 'p', model: primary }], now: () => 0 });
    await expect(llm.complete(request)).rejects.toBeInstanceOf(AllTargetsFailedError);
    expect((await llm.complete(request)).servedBy?.target).toBe('p');
    primary.push(apiError(503));
    await expect(llm.complete(request)).rejects.toBeInstanceOf(AllTargetsFailedError);
    primary.streamChunks = [{ contentDelta: 'ok' }];
    expect((await collect(llm)).at(-1)?.servedBy).toEqual({ target: 'p', model: 'p' });
  });

  it('pre-chunk streaming failover never splices outputs after any chunk', async () => {
    const error = apiError(503);
    const primary: ChatModel = {
      model: 'p',
      complete: async () => completion(),
      async *stream() {
        yield { contentDelta: 'first' };
        throw error;
      },
    };
    const secondary = new FakeChatModel('s');
    secondary.streamChunks = [{ contentDelta: 'second' }];
    const chunks: ChatStreamChunk[] = [];
    const llm = new FallbackLLM({ targets: [{ model: primary }, { model: secondary }] });
    await expect(
      (async () => {
        for await (const chunk of llm.stream(request)) chunks.push(chunk);
      })(),
    ).rejects.toBe(error);
    expect(chunks).toEqual([{ contentDelta: 'first' }]);
    expect(secondary.requests).toHaveLength(0);
  });

  it('FallbackFailureEvent emission and status snapshot include timeout streak cooldown', async () => {
    const events: unknown[] = [];
    const primary = new FakeChatModel('p');
    const llm = new FallbackLLM({ targets: [{ model: primary }], now: () => 0, onFallback: (e) => events.push(e) });
    for (const ms of [5000, 10000, 20000, 40000, 80000, 160000, 180000, 180000]) {
      primary.push(new DOMException('timed out', 'TimeoutError'));
      await expect(llm.complete(request)).rejects.toBeInstanceOf(AllTargetsFailedError);
      expect(llm.status()[0]?.remainingMs).toBe(ms);
    }
    const snapshot = llm.status();
    primary.push(completion());
    await llm.complete(request);
    expect(snapshot[0]?.coolingDown).toBe(true);
    expect(llm.status()[0]).toMatchObject({ coolingDown: false, failures: 0 });
    primary.push(new DOMException('timed out', 'TimeoutError'));
    await expect(llm.complete(request)).rejects.toBeInstanceOf(AllTargetsFailedError);
    expect(llm.status()[0]?.remainingMs).toBe(5000);
    expect(events[0]).toMatchObject({ target: 'p', attempt: 1, cooldown: { cooldownMs: 5000 } });
  });

  it('servedBy identifies final stream chunk including empty streams', async () => {
    const primary = new FakeChatModel('p');
    primary.streamChunks = [];
    const llm = new FallbackLLM({ targets: [{ name: 'target', model: primary }] });
    expect(await collect(llm)).toEqual([{ servedBy: { target: 'target', model: 'p' } }]);
  });

  it('caller cancellation during complete or stream records no failure or cooldown', async () => {
    for (const streaming of [false, true]) {
      const controller = new AbortController();
      const reason = new Error('cancelled in call');
      const events: unknown[] = [];
      const model: ChatModel = {
        model: 'p',
        complete: async () => {
          controller.abort(reason);
          throw reason;
        },
        async *stream() {
          controller.abort(reason);
          throw reason;
        },
      };
      const llm = new FallbackLLM({ targets: [{ model }], onFallback: (e) => events.push(e) });
      const call = streaming
        ? (async () => {
            for await (const chunk of llm.stream({ ...request, signal: controller.signal })) void chunk;
          })()
        : llm.complete({ ...request, signal: controller.signal });
      await expect(call).rejects.toBe(reason);
      expect(events).toEqual([]);
      expect(llm.status()[0]).toMatchObject({ coolingDown: false, failures: 0 });
    }
  });

  it('aborts cooldown wait immediately when request.signal aborts', async () => {
    const controller = new AbortController();
    const model: ChatModel = {
      model: 'sat-model',
      complete: async () => {
        throw Object.assign(new Error('HTTP 429'), { status: 429 });
      },
    };
    const llm = new FallbackLLM({ targets: [{ model }], maxWaitMs: 8000 });
    const timer = setTimeout(() => controller.abort(new Error('user-cancel')), 40);
    const started = Date.now();
    try {
      await expect(llm.complete({ ...request, signal: controller.signal })).rejects.toThrow('user-cancel');
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      clearTimeout(timer);
    }
  });

  it('does not treat HTTP 400 with "timeout" in message as a timeout cooldown', async () => {
    const events: Array<{ cooldown?: { cooldownMs: number } }> = [];
    const model: ChatModel = {
      model: 'bad-req',
      complete: async () => {
        throw Object.assign(new Error('invalid parameter: timeout'), { status: 400 });
      },
    };
    const llm = new FallbackLLM({ targets: [{ model }], onFallback: (e) => events.push(e) });
    await expect(llm.complete(request)).rejects.toThrow(AllTargetsFailedError);
    expect(events[0]?.cooldown).toBeUndefined();
    expect(llm.status()[0]).toMatchObject({ coolingDown: false, failures: 0 });
  });

  it('throws on mid-stream timeout and caller abort against a real HTTP server without emitting servedBy', async () => {
    const { createServer } = await import('node:http');
    const OpenAI = (await import('openai')).default;
    const { OpenAiChatModel } = await import('../../src/ai/index.js');

    const sockets = new Set<import('node:net').Socket>();
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(
        `data: ${JSON.stringify({ id: '1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: 'par' }, finish_reason: null }] })}\n\n`,
      );
    });
    server.on('connection', (sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as import('node:net').AddressInfo;
    const baseURL = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const client = new OpenAI({ apiKey: 'test-key', baseURL, maxRetries: 0 });
      const chatModel = new OpenAiChatModel(client, 'm');
      const events: Array<{ cooldown?: { cooldownMs: number } }> = [];
      const llm = new FallbackLLM({ targets: [{ name: 'local', model: chatModel }], onFallback: (e) => events.push(e) });

      // 1) Mid-stream timeout: must throw, not emit servedBy, and record timeout in streak
      const chunksTimeout: unknown[] = [];
      await expect(
        (async () => {
          for await (const chunk of llm.stream({ ...request, timeoutMs: 1000 })) {
            chunksTimeout.push(chunk);
          }
        })(),
      ).rejects.toThrow();
      expect(chunksTimeout.some((c) => Boolean((c as { servedBy?: unknown }).servedBy))).toBe(false);
      expect(events).toHaveLength(1);
      expect(events[0]?.cooldown?.cooldownMs).toBe(5000);
      expect(llm.status()[0]?.coolingDown).toBe(true);

      // 2) Mid-stream caller cancel: must throw, not emit servedBy, and not record a failure
      const llm2 = new FallbackLLM({ targets: [{ name: 'local', model: chatModel }] });
      const controller = new AbortController();
      const chunksAbort: unknown[] = [];
      await expect(
        (async () => {
          for await (const chunk of llm2.stream({ ...request, signal: controller.signal })) {
            chunksAbort.push(chunk);
            controller.abort(new Error('mid-stream-cancel'));
          }
        })(),
      ).rejects.toThrow('mid-stream-cancel');
      expect(chunksAbort.some((c) => Boolean((c as { servedBy?: unknown }).servedBy))).toBe(false);
      expect(llm2.status()[0]).toMatchObject({ coolingDown: false, failures: 0 });
    } finally {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
