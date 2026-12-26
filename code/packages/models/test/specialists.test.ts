import { describe, expect, it, vi } from 'vitest';
import * as coreAi from '@agent-fabric/core/ai';
import {
  ModelSlotRunner,
  RoleCircuitBreaker,
  circuitKey,
  createGatewayEndpointResolver,
  createHttpStatusError,
  extractCooldownMsFromError,
  parseRetryAfterMs,
  parseRoleTargetsEnv,
  type RoleSlotConfig,
} from '../src/slotRunner.js';
import {
  extractTextWithOcr,
  sanitizeSpeechText,
  synthesizeSpeech,
  transcribeAudioWithStt,
} from '../src/specialists.js';

function createRunner(
  slots: Record<string, RoleSlotConfig>,
  fetchImpl?: typeof fetch,
  circuitBreaker?: RoleCircuitBreaker,
) {
  return new ModelSlotRunner({
    getRoleSlot: (role) => slots[role],
    resolveEndpoint: createGatewayEndpointResolver({
      getConfiguredProviders: () => [
        {
          id: 'gw1',
          name: 'Gateway',
          type: 'openai',
          chatModels: [],
          embeddingModels: [],
          config: {
            baseURL: 'https://gateway.example.com/v1',
            apiKey: 'secret-token',
          },
        },
      ],
    }),
    fetchImpl,
    circuitBreaker,
    enableSlotProbing: false,
  });
}

describe('specialists (OCR, STT, TTS) and RoleCircuitBreaker', () => {
  it('returns null without fetching when specialist slots are disabled', async () => {
    const fetchMock = vi.fn();
    const runner = createRunner(
      {
        ocr: { enabled: false, targets: [{ modelKey: 'ocr-1' }], failOpen: true },
        stt: { enabled: false, targets: [{ modelKey: 'stt-1' }], failOpen: true },
        tts: { enabled: false, targets: [{ modelKey: 'tts-1' }], failOpen: true },
      },
      fetchMock as unknown as typeof fetch,
    );

    expect(
      await extractTextWithOcr(Buffer.from('img'), 'image/png', runner),
    ).toBeNull();
    expect(
      await transcribeAudioWithStt(
        Buffer.from('audio'),
        'clip.wav',
        'audio/wav',
        runner,
      ),
    ).toBeNull();
    expect(await synthesizeSpeech('Hello world', 'alloy', runner)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('extracts text via OCR and fails open on upstream error', async () => {
    const okFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '  # Extracted Heading  ' } }],
        }),
        { status: 200 },
      ),
    );
    const runner = createRunner(
      {
        ocr: { enabled: true, targets: [{ modelKey: 'ocr-vision' }], failOpen: true },
      },
      okFetch as unknown as typeof fetch,
    );

    const text = await extractTextWithOcr(
      Buffer.from('abc'),
      'image/png',
      runner,
    );
    expect(text).toBe('# Extracted Heading');
    expect(okFetch).toHaveBeenCalledTimes(1);

    const errFetch = vi.fn(async () => new Response('error', { status: 500 }));
    const failRunner = createRunner(
      {
        ocr: { enabled: true, targets: [{ modelKey: 'ocr-vision' }], failOpen: true },
      },
      errFetch as unknown as typeof fetch,
    );
    expect(
      await extractTextWithOcr(Buffer.from('abc'), 'image/png', failRunner),
    ).toBeNull();
  });

  it('transcribes audio via STT and falls back to audioUnderstanding', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      const form = init?.body as FormData;
      const model = form.get('model');
      if (model === 'stt-primary') {
        return new Response('busy', { status: 503 });
      }
      return new Response(JSON.stringify({ text: '  hello from fallback  ' }), {
        status: 200,
      });
    });

    const runner = createRunner(
      {
        stt: {
          enabled: true,
          targets: [{ modelKey: 'stt-primary' }],
          failOpen: true,
        },
        audioUnderstanding: {
          enabled: true,
          targets: [{ modelKey: 'audio-fallback' }],
          failOpen: true,
        },
      },
      fetchMock as unknown as typeof fetch,
    );

    const result = await transcribeAudioWithStt(
      Buffer.from('bytes'),
      'voice.webm',
      'audio/webm',
      runner,
    );
    expect(calls).toBe(2);
    expect(result).toEqual({
      text: 'hello from fallback',
      model: 'audio-fallback',
    });
  });

  it('synthesizes speech, strips markdown/think tags, and falls back from wav to mp3', async () => {
    expect(
      sanitizeSpeechText(
        '<think>internal</think>Hello [world](https://example.com) [1] ```ts\ncode\n```',
      ),
    ).toBe('Hello world');

    const formats: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      formats.push(body.response_format);
      if (body.response_format === 'wav') {
        return new Response('Unsupported response_format: use mp3', {
          status: 400,
        });
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    });

    const runner = createRunner(
      {
        tts: { enabled: true, targets: [{ modelKey: 'tts-1' }], failOpen: true },
      },
      fetchMock as unknown as typeof fetch,
    );

    const result = await synthesizeSpeech('Hello **world**', runner);
    expect(formats).toEqual(['wav', 'mp3']);
    expect(result).toEqual({
      audio: Buffer.from([1, 2, 3]),
      contentType: 'audio/mpeg',
      model: 'tts-1',
    });
  });

  it('tracks saturation vs hard cooldowns via RoleCircuitBreaker and parses targets', () => {
    expect(parseRoleTargetsEnv('gw1::m1, m2')).toEqual([
      { providerId: 'gw1', modelKey: 'm1' },
      { modelKey: 'm2' },
    ]);
    expect(parseRetryAfterMs('2')).toBe(2000);
    expect(parseRetryAfterMs('0')).toBe(500);

    let now = 10_000;
    const breaker = new RoleCircuitBreaker({ now: () => now });
    const key = circuitKey('ocr', { modelKey: 'm1' });

    const msFloor = breaker.recordFailure(key, {
      status: 429,
      headers: { 'retry-after': '3' },
    });
    expect(msFloor).toBe(5000);
    expect(breaker.isOpen(key)).toBe(true);

    now += 5001;
    expect(breaker.isOpen(key)).toBe(false);

    const msHonored = breaker.recordFailure(key, {
      status: 503,
      headers: { 'retry-after': '12' },
    });
    expect(msHonored).toBe(12000);
    expect(breaker.isOpen(key)).toBe(true);

    now += 12001;
    expect(breaker.isOpen(key)).toBe(false);

    const hardMs = breaker.recordFailure(key, new Error('connection refused'));
    expect(hardMs).toBe(180_000);
    expect(breaker.isOpen(key)).toBe(true);

    breaker.recordSuccess(key);
    expect(breaker.isOpen(key)).toBe(false);
  });

  it.each([
    {
      name: 'prefers parsed retryAfterMs over headers',
      error: { status: 429, retryAfterMs: 7000, headers: { 'retry-after': '12' } },
      expectedMs: 7000,
    },
    {
      name: 'reads Retry-After headers when parsed milliseconds are absent',
      error: { status: 429, headers: new Headers({ 'Retry-After': '7' }) },
      expectedMs: 7000,
    },
    {
      name: 'uses the default when no waiting time is provided',
      error: { status: 429 },
      expectedMs: 5000,
    },
  ])('$name', ({ error, expectedMs }) => {
    let now = 10_000;
    const breaker = new RoleCircuitBreaker({ now: () => now });
    const key = circuitKey('ocr', { modelKey: 'm1' });

    expect(breaker.recordFailure(key, error)).toBe(expectedMs);
    now += expectedMs - 1;
    expect(breaker.isOpen(key)).toBe(true);
    now += 1;
    expect(breaker.isOpen(key)).toBe(false);
  });

  it('keeps the waiting time from an HTTP 429 response', () => {
    let now = 10_000;
    const breaker = new RoleCircuitBreaker({ now: () => now });
    const key = circuitKey('ocr', { modelKey: 'm1' });
    const error = createHttpStatusError(new Response('busy', {
      status: 429,
      headers: { 'Retry-After': '7' },
    }));

    expect(breaker.recordFailure(key, error)).toBe(7000);
    now += 6999;
    expect(breaker.isOpen(key)).toBe(true);
    now += 1;
    expect(breaker.isOpen(key)).toBe(false);
  });

  it.each([NaN, Infinity, -1, '7000'])('ignores invalid retryAfterMs %s', (retryAfterMs) => {
    const breaker = new RoleCircuitBreaker();
    const key = circuitKey('ocr', { modelKey: 'm1' });

    expect(breaker.recordFailure(key, {
      status: 429,
      retryAfterMs,
      response: { headers: { 'Retry-After': '7' } },
    })).toBe(7000);
  });

  it('rejects unknown provider id without falling back to env and continues to next target', async () => {
    const resolveEndpoint = createGatewayEndpointResolver({
      getConfiguredProviders: () => [
        {
          id: 'gw1',
          name: 'Gateway',
          type: 'openai',
          chatModels: [],
          embeddingModels: [],
          config: {
            baseURL: 'https://gateway.example.com/v1',
            apiKey: 'secret-token',
          },
        },
        {
          id: 'empty-gw',
          name: 'Empty Gateway',
          type: 'openai',
          chatModels: [],
          embeddingModels: [],
          config: {},
        },
      ],
      env: {
        OPENAI_BASE_URL: 'https://env.example.com/v1',
        OPENAI_API_KEY: 'env-secret',
      },
    });

    expect(() =>
      resolveEndpoint({ providerId: 'missing-provider', modelKey: 'm1' }, 15_000),
    ).toThrow(/unknown provider missing-provider/);

    // Known provider without baseURL must not fall back to env
    expect(
      resolveEndpoint({ providerId: 'empty-gw', modelKey: 'm1' }, 15_000),
    ).toBeNull();

    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toMatch(/^https:\/\/gateway\.example\.com\/v1/);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'ok' } }],
        }),
        { status: 200 },
      );
    });

    const runner = new ModelSlotRunner({
      getRoleSlot: (role) =>
        role === 'ocr'
          ? {
              enabled: true,
              targets: [
                { providerId: 'missing-provider', modelKey: 'm1' },
                { providerId: 'gw1', modelKey: 'm2' },
              ],
              failOpen: true,
            }
          : undefined,
      resolveEndpoint,
      fetchImpl: fetchMock as unknown as typeof fetch,
      enableSlotProbing: true,
    });

    const errors: string[] = [];
    const ordered = await runner.orderedCandidates(
      'ocr',
      [
        { providerId: 'missing-provider', modelKey: 'm1' },
        { providerId: 'gw1', modelKey: 'm2' },
      ],
      15_000,
    );
    const result = await runner.runEntries(
      ordered.map((target) => ({ role: 'ocr', target })),
      15_000,
      async ({ endpoint, fetchFn }) => {
        const res = await fetchFn(`${endpoint.baseURL}/chat/completions`, {
          method: 'POST',
        });
        return (await res.json()) as { choices: Array<{ message: { content: string } }> };
      },
      (_entry, err) => {
        errors.push(err instanceof Error ? err.message : String(err));
      },
    );

    expect(errors).toEqual(['unknown provider missing-provider']);
    expect(result?.choices?.[0]?.message?.content).toBe('ok');
    expect(fetchMock).toHaveBeenCalled();
    for (const [url] of fetchMock.mock.calls) {
      expect(String(url)).not.toContain('env.example.com');
    }
  });

  it('uses environment settings when target names no provider', () => {
    const resolveEndpoint = createGatewayEndpointResolver({
      getConfiguredProviders: () => [],
      env: {
        OPENAI_BASE_URL: 'https://env.example.com/v1',
        OPENAI_API_KEY: 'env-secret',
      },
    });

    const endpoint = resolveEndpoint({ modelKey: 'env-model' }, 15_000);
    expect(endpoint).toEqual({
      baseURL: 'https://env.example.com/v1',
      apiKey: 'env-secret',
      headers: { Authorization: 'Bearer env-secret' },
      modelKey: 'env-model',
      timeoutMs: 15_000,
    });
  });

  it('does not cool down a model on HTTP 400', async () => {
    const breaker = new RoleCircuitBreaker();
    const key = circuitKey('ocr', { providerId: 'gw1', modelKey: 'm1' });

    expect(breaker.recordFailure(key, { status: 400 })).toBe(0);
    expect(breaker.isOpen(key)).toBe(false);

    const http400 = createHttpStatusError(new Response('bad request', { status: 400 }));
    expect(breaker.recordFailure(key, http400)).toBe(0);
    expect(breaker.isOpen(key)).toBe(false);

    const fetchMock = vi.fn(async () => new Response('bad request', { status: 400 }));
    const runner = createRunner(
      {
        ocr: {
          enabled: true,
          targets: [{ providerId: 'gw1', modelKey: 'm1' }],
          failOpen: true,
        },
      },
      fetchMock as unknown as typeof fetch,
      breaker,
    );

    expect(await extractTextWithOcr(Buffer.from('img'), 'image/png', runner)).toBeNull();
    expect(breaker.isOpen(key)).toBe(false);
  });

  it('slotRunner delegates cooldown filtering and failover to core/ai', async () => {
    const core = coreAi as unknown as {
      TargetCircuitBreaker: typeof RoleCircuitBreaker;
      extractTargetCooldownMs: (err: unknown) => number;
    };
    expect(core.TargetCircuitBreaker).toBeTypeOf('function');
    expect(core.extractTargetCooldownMs).toBeTypeOf('function');

    let now = 20_000;
    const breaker = new RoleCircuitBreaker({ now: () => now });
    const primary = { providerId: 'gw1', modelKey: 'm1' };
    const secondary = { providerId: 'gw1', modelKey: 'm2' };
    const missing = { providerId: 'missing', modelKey: 'm3' };
    const primaryKey = circuitKey('ocr', primary);
    const secondaryKey = circuitKey('ocr', secondary);
    const missingKey = circuitKey('ocr', missing);

    expect(core.extractTargetCooldownMs({ status: 404 })).toBe(0);
    expect(core.extractTargetCooldownMs({ status: 400 })).toBe(0);
    expect(core.extractTargetCooldownMs({ status: 429 })).toBe(5000);
    expect(extractCooldownMsFromError({ status: 404 })).toBe(0);
    expect(breaker).toBeInstanceOf(core.TargetCircuitBreaker);

    const breakerKeys: string[] = [];
    const isOpenSpy = vi.spyOn(breaker, 'isOpen').mockImplementation((key) => {
      breakerKeys.push(key);
      return key === primaryKey;
    });
    const resolveEndpoint = createGatewayEndpointResolver({
      getConfiguredProviders: () => [],
      env: { OPENAI_BASE_URL: 'https://gateway.example.com/v1' },
    });
    const runner = new ModelSlotRunner({
      getRoleSlot: () => undefined,
      resolveEndpoint: (target, timeoutMs) =>
        target === missing ? null : resolveEndpoint({ modelKey: target.modelKey }, timeoutMs),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      circuitBreaker: breaker,
      enableSlotProbing: false,
    });
    const ordered = await runner.orderedCandidates(
      'ocr',
      [primary, secondary],
      15_000,
    );
    expect(ordered).toEqual([secondary]);
    expect(breakerKeys).toContain(primaryKey);
    expect(breakerKeys).toContain(secondaryKey);
    isOpenSpy.mockRestore();

    const executor = vi.fn(async ({ target }: { target: { modelKey: string } }) => {
      if (target.modelKey === 'm1') {
        throw new Error('primary failed');
      }
      return target.modelKey;
    });
    const errors: Array<{ modelKey: string; message: string }> = [];
    const result = await runner.runEntries(
      [
        { role: 'ocr', target: primary },
        { role: 'ocr', target: missing },
        { role: 'ocr', target: secondary },
      ],
      15_000,
      executor,
      (entry, err) => {
        errors.push({
          modelKey: entry.target.modelKey,
          message: err instanceof Error ? err.message : String(err),
        });
      },
    );

    expect(result).toBe('m2');
    expect(executor).toHaveBeenCalledTimes(2);
    expect(errors).toEqual([{ modelKey: 'm1', message: 'primary failed' }]);
    expect(breaker.isOpen(primaryKey)).toBe(true);
    expect(breaker.isOpen(secondaryKey)).toBe(false);
    expect(breaker.isOpen(missingKey)).toBe(false);
    expect(runner.circuitBreaker).toBe(breaker);

    now += 180_001;
    expect(breaker.isOpen(primaryKey)).toBe(false);
  });

  it('slotRunner delegation preserves null exhaustion and propagates onError throws', async () => {
    const runner = createRunner({});
    const primary = { role: 'ocr', target: { modelKey: 'm1' } };
    const secondary = { role: 'ocr', target: { modelKey: 'm2' } };
    const upstreamError = new Error('upstream failed');
    const callbackError = new Error('callback failed');
    const executor = vi.fn(async () => {
      throw upstreamError;
    });
    const onError = vi.fn(() => {
      throw callbackError;
    });

    await expect(
      runner.runEntries([primary, secondary], 15_000, executor, onError),
    ).rejects.toBe(callbackError);
    expect(executor).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledExactlyOnceWith(primary, upstreamError);

    const reportError = vi.fn();
    expect(
      await runner.runEntries([primary, secondary], 15_000, executor, reportError),
    ).toBeNull();
    expect(reportError).toHaveBeenCalledTimes(2);
    expect(await runner.runEntries([], 15_000, executor, reportError)).toBeNull();

    const skippedRunner = new ModelSlotRunner({
      getRoleSlot: () => undefined,
      resolveEndpoint: () => null,
      enableSlotProbing: false,
    });
    executor.mockClear();
    reportError.mockClear();
    expect(
      await skippedRunner.runEntries([primary, secondary], 15_000, executor, reportError),
    ).toBeNull();
    expect(executor).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
  });

  it('timeout backoff starts at 5s, doubles to 180s, and resets on success', () => {
    const core = coreAi as unknown as {
      TargetCircuitBreaker: new (options?: { now?: () => number }) => {
        isOpen(key: string): boolean;
        recordFailure(key: string, error?: unknown): number;
        recordSuccess(key: string): void;
      };
    };
    let now = 30_000;
    const breaker = new core.TargetCircuitBreaker({ now: () => now });
    const key = 'ocr:default:m1';
    const error = new Error('timeout');
    const expected = [5000, 10_000, 20_000, 40_000, 80_000, 160_000, 180_000];

    for (const ms of expected) {
      expect(breaker.recordFailure(key, error)).toBe(ms);
      expect(breaker.isOpen(key)).toBe(true);
      now += ms - 1;
      expect(breaker.isOpen(key)).toBe(true);
      now += 1;
      expect(breaker.isOpen(key)).toBe(false);
    }

    expect(breaker.recordFailure(key, error)).toBe(180_000);
    now += 180_000;
    breaker.recordSuccess(key);
    expect(breaker.isOpen(key)).toBe(false);
    expect(breaker.recordFailure(key, error)).toBe(5000);

    const roleBreaker = new RoleCircuitBreaker({ now: () => now });
    expect(roleBreaker.recordFailure(key, error)).toBe(5000);
    now += 5000;
    expect(roleBreaker.recordFailure(key, error)).toBe(10_000);
    roleBreaker.recordSuccess(key);
    expect(roleBreaker.recordFailure(key, error)).toBe(5000);
  });

  it.each([401, 403, 404, 405])('/slots idle-first probing is flag-gated and caches %s for 10 minutes', async (status) => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const slots = vi.fn(async (url: string | URL | Request) => {
        if (String(url).startsWith('https://busy.example.com/slots')) {
          return new Response(
            JSON.stringify([
              { is_processing: true },
              { is_processing: false },
            ]),
            { status: 200 },
          );
        }
        if (String(url).startsWith('https://idle.example.com/slots')) {
          return new Response(JSON.stringify([{ is_processing: false }]), {
            status: 200,
          });
        }
        return new Response('not found', { status: 404 });
      });
      const baseContext = {
        getRoleSlot: () => undefined,
        resolveEndpoint: (target: { modelKey: string }) => ({
          baseURL:
            target.modelKey === 'busy'
              ? 'https://busy.example.com/v1'
              : 'https://idle.example.com/v1',
          apiKey: 'not-needed',
          headers: {},
          modelKey: target.modelKey,
          timeoutMs: 15_000,
        }),
        fetchImpl: slots as unknown as typeof fetch,
      };
      const disabled = new ModelSlotRunner({
        ...baseContext,
        enableSlotProbing: false,
      });
      expect(
        await disabled.prioritizeByLlamaSlotAvailability(
          [{ modelKey: 'busy' }, { modelKey: 'idle' }],
          (target) => {
            const endpoint = disabled.resolveEndpoint(target, 15_000);
            return endpoint
              ? {
                  baseURL: endpoint.baseURL,
                  modelKey: endpoint.modelKey,
                  headers: endpoint.headers,
                }
              : null;
          },
        ),
      ).toEqual([{ modelKey: 'busy' }, { modelKey: 'idle' }]);
      expect(slots).not.toHaveBeenCalled();

      const enabled = new ModelSlotRunner({
        ...baseContext,
        enableSlotProbing: true,
      });
      const ordered = await enabled.prioritizeByLlamaSlotAvailability(
        [{ modelKey: 'busy' }, { modelKey: 'idle' }],
        (target) => {
          const endpoint = enabled.resolveEndpoint(target, 15_000);
          return endpoint
            ? {
                baseURL: endpoint.baseURL,
                modelKey: endpoint.modelKey,
                headers: endpoint.headers,
              }
            : null;
        },
      );
      expect(ordered).toEqual([{ modelKey: 'idle' }, { modelKey: 'busy' }]);

      slots.mockClear();
      slots.mockImplementation(async () => new Response('not found', { status }));
      expect(
        await enabled.probeLlamaSlotLoad('https://missing.example.com/v1', 'm1'),
      ).toBeNull();
      expect(slots).toHaveBeenCalledTimes(1);

      nowSpy.mockReturnValue(1_000_000 + 10 * 60_000 - 1);
      expect(
        await enabled.probeLlamaSlotLoad('https://missing.example.com/v1', 'm1'),
      ).toBeNull();
      expect(slots).toHaveBeenCalledTimes(1);

      nowSpy.mockReturnValue(1_000_000 + 10 * 60_000);
      expect(
        await enabled.probeLlamaSlotLoad('https://missing.example.com/v1', 'm1'),
      ).toBeNull();
      expect(slots).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
