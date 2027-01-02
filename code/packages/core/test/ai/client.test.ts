import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptSecret } from '../../src/config/crypto.js';
import { assertCoreEnv } from '../../src/config/index.js';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  OpenAiChatModel,
  OpenAiEmbeddingModel,
  createAiClient,
  createOpenAiClient,
  discoverModels,
  parseCustomHeaders,
  resolveProviderConfig,
  resolveProviderKey,
} from '../../src/ai/client.js';

const ORIGINAL_ENV = { ...process.env };

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
}

function captureFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init: init ?? {} });
    return handler(url, init ?? {});
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const CHAT_RESPONSE = {
  id: 'chat-1',
  object: 'chat.completion',
  created: 1,
  model: 'resolved-model',
  choices: [
    {
      index: 0,
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'search', arguments: '{"q":"hello"}' },
          },
        ],
      },
    },
  ],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
};

const EMBEDDING_RESPONSE = {
  object: 'list',
  model: 'embed-model',
  data: [
    { object: 'embedding', index: 1, embedding: [0.2, 0.3] },
    { object: 'embedding', index: 0, embedding: [0.1, 0.2] },
  ],
  usage: { prompt_tokens: 2, total_tokens: 2 },
};

describe('provider config', () => {
  beforeEach(() => {
    for (const key of Object.keys(process.env)) {
      if (/^(OPENAI_|APP_ENCRYPTION_KEY)/.test(key)) delete process.env[key];
    }
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('resolves base url, key, headers and timeout from the normalized env', () => {
    process.env.OPENAI_BASE_URL = 'http://localhost:8000/v1/';
    process.env.OPENAI_API_KEY = 'test-key';
    process.env.OPENAI_CUSTOM_HEADERS = '{"x-routing":"shared-gpu","x-tenant":"alpha"}';
    process.env.OPENAI_TIMEOUT_MS = '45000';

    const config = resolveProviderConfig(process.env);
    expect(config.baseUrl).toBe('http://localhost:8000/v1');
    expect(config.apiKey).toBe('test-key');
    expect(config.headers).toEqual({ 'x-routing': 'shared-gpu', 'x-tenant': 'alpha' });
    expect(config.timeoutMs).toBe(45_000);
  });

  it('decrypts enc:v1: provider keys', () => {
    process.env.APP_ENCRYPTION_KEY = 'a'.repeat(64);
    const encrypted = encryptSecret('super-secret-key');
    const config = resolveProviderConfig({ OPENAI_API_KEY: encrypted, APP_ENCRYPTION_KEY: 'a'.repeat(64) });
    expect(config.apiKey).toBe('super-secret-key');
    expect(resolveProviderKey(encrypted)).toBe('super-secret-key');
    expect(resolveProviderKey('plaintext')).toBe('plaintext');
    expect(resolveProviderKey(undefined)).toBeUndefined();
  });

  it('rejects malformed custom headers', () => {
    expect(() => parseCustomHeaders('not json')).toThrow(/JSON object/);
    expect(() => parseCustomHeaders('[1,2]')).toThrow(/JSON object/);
    expect(() => parseCustomHeaders('{"x":1}')).toThrow(/must be a string/);
    expect(parseCustomHeaders(undefined)).toEqual({});
  });

  it('falls back to a safe placeholder key when none is configured', () => {
    const config = resolveProviderConfig({});
    expect(config.apiKey).toBeUndefined();
    const client = createOpenAiClient({ env: {} });
    expect(client).toBeDefined();
  });

  it('validates OPENAI_TIMEOUT_MS: refuses 30s and non-positive values, accepts 30000, and defaults when empty', () => {
    expect(() => resolveProviderConfig({ OPENAI_TIMEOUT_MS: '30s' })).toThrow(/OPENAI_TIMEOUT_MS/);
    expect(() => resolveProviderConfig({ OPENAI_TIMEOUT_MS: '0' })).toThrow(/OPENAI_TIMEOUT_MS/);
    expect(() => resolveProviderConfig({ OPENAI_TIMEOUT_MS: '-5' })).toThrow(/OPENAI_TIMEOUT_MS/);
    expect(() => assertCoreEnv({ OPENAI_TIMEOUT_MS: '30s' })).toThrow(/OPENAI_TIMEOUT_MS/);

    expect(resolveProviderConfig({ OPENAI_TIMEOUT_MS: '30000' }).timeoutMs).toBe(30_000);
    expect(resolveProviderConfig({ OPENAI_TIMEOUT_MS: '' }).timeoutMs).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(resolveProviderConfig({}).timeoutMs).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
  });
});

describe('OpenAI-compatible adapters', () => {
  it('sends normalized chat requests with tools and parses tool calls', async () => {
    const { fetchImpl, calls } = captureFetch(() => jsonResponse(CHAT_RESPONSE));
    const client = createOpenAiClient({ baseUrl: 'http://localhost:8000/v1', apiKey: 'key', fetch: fetchImpl });
    const model = new OpenAiChatModel(client, 'model-a');

    const result = await model.complete({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: null, toolCalls: [{ id: 'c0', name: 'old', arguments: '{}' }] },
        { role: 'tool', content: 'result', toolCallId: 'c0', name: 'old' },
      ],
      tools: [{ name: 'search', description: 'Search', parameters: { type: 'object' } }],
      temperature: 0.3,
      maxTokens: 100,
    });

    expect(result.content).toBeNull();
    expect(result.toolCalls).toEqual([{ id: 'call-1', name: 'search', arguments: '{"q":"hello"}' }]);
    expect(result.finishReason).toBe('tool_calls');
    expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
    expect(calls).toHaveLength(1);

    const body = JSON.parse(calls[0]!.init.body as string) as {
      model: string;
      messages: Array<{ role: string }>;
      tools: Array<{ type: string }>;
      temperature: number;
      max_tokens: number;
    };
    expect(body.model).toBe('model-a');
    expect(body.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(body.tools).toEqual([{ type: 'function', function: expect.any(Object) }]);
    expect(body.temperature).toBe(0.3);
    expect(body.max_tokens).toBe(100);
  });

  it('forwards custom headers on every request', async () => {
    const { fetchImpl, calls } = captureFetch(() => jsonResponse(CHAT_RESPONSE));
    const client = createOpenAiClient({
      baseUrl: 'http://localhost:8000/v1',
      apiKey: 'key',
      headers: { 'x-routing': 'test' },
      fetch: fetchImpl,
    });
    await new OpenAiChatModel(client, 'm').complete({ messages: [{ role: 'user', content: 'hi' }] });
    const headers = calls[0]!.init.headers as Headers;
    expect(headers.get('x-routing')).toBe('test');
  });

  it('streams normalized text deltas and tool-call deltas', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"Hel"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"search","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    const { fetchImpl } = captureFetch(
      () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } }),
    );
    const client = createOpenAiClient({ baseUrl: 'http://localhost:8000/v1', apiKey: 'key', fetch: fetchImpl });
    const model = new OpenAiChatModel(client, 'm');

    const chunks = [];
    for await (const chunk of model.stream({ messages: [{ role: 'user', content: 'hi' }] })) chunks.push(chunk);
    expect(chunks).toEqual([
      { contentDelta: 'Hel' },
      { contentDelta: 'lo' },
      {
        toolCallDeltas: [{ index: 0, id: 'c1', name: 'search', argumentsDelta: '{}' }],
        finishReason: 'tool_calls',
      },
      { usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 } },
    ]);
  });

  it('sorts embeddings by index and maps usage', async () => {
    const { fetchImpl, calls } = captureFetch(() => jsonResponse(EMBEDDING_RESPONSE));
    const client = createOpenAiClient({ baseUrl: 'http://localhost:8000/v1', apiKey: 'key', fetch: fetchImpl });
    const result = await new OpenAiEmbeddingModel(client, 'embed-model').embed({ input: ['a', 'b'] });
    expect(result.embeddings).toEqual([
      [0.1, 0.2],
      [0.2, 0.3],
    ]);
    expect(result.usage).toEqual({ promptTokens: 2, totalTokens: 2 });
    const body = JSON.parse(calls[0]!.init.body as string) as { input: string[] };
    expect(body.input).toEqual(['a', 'b']);
  });

  it('discovers models via /models', async () => {
    const { fetchImpl, calls } = captureFetch(() =>
      jsonResponse({ object: 'list', data: [{ id: 'm1', created: 5, owned_by: 'owner' }] }),
    );
    const client = createOpenAiClient({ baseUrl: 'http://localhost:8000/v1', apiKey: 'key', fetch: fetchImpl });
    expect(await discoverModels(client)).toEqual([{ id: 'm1', created: 5, ownedBy: 'owner' }]);
    expect(calls[0]!.url).toBe('http://localhost:8000/v1/models');
  });

  it('exposes chat/embedding adapters and listModels from createAiClient', async () => {
    const { fetchImpl } = captureFetch((url) =>
      jsonResponse(url.endsWith('/models') ? { object: 'list', data: [{ id: 'm1' }] } : CHAT_RESPONSE),
    );
    const ai = createAiClient({
      baseUrl: 'http://localhost:8000/v1',
      apiKey: 'key',
      chatModel: 'chat-1',
      embeddingModel: 'embed-model',
      fetch: fetchImpl,
    });
    expect(ai.chat().model).toBe('chat-1');
    expect(ai.embedding().model).toBe('embed-model');
    expect(await ai.listModels()).toEqual([{ id: 'm1' }]);
  });

  it('forwards model, toolChoice: required, responseFormat json_schema, and timeoutMs', async () => {
    const { fetchImpl, calls } = captureFetch(() => jsonResponse(CHAT_RESPONSE));
    const client = createOpenAiClient({ baseUrl: 'http://localhost:8000/v1', apiKey: 'key', fetch: fetchImpl });
    const model = new OpenAiChatModel(client, 'default-model');

    await model.complete({
      model: 'override-model',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'search', description: 'Search', parameters: { type: 'object' } }],
      toolChoice: 'required',
      responseFormat: {
        type: 'json_schema',
        name: 'Answer',
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        strict: true,
      },
      timeoutMs: 2500,
    });

    const body = JSON.parse(calls[0]!.init.body as string) as Record<string, unknown>;
    expect(body.model).toBe('override-model');
    expect(body.tool_choice).toBe('required');
    expect(body.response_format).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'Answer',
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        strict: true,
      },
    });
    expect(calls[0]!.init.signal).toBeDefined();
  });

  it('keeps missing usage and missing usage fields undefined instead of fabricating zeros', async () => {
    const noUsageResponse = {
      id: 'chat-2',
      object: 'chat.completion',
      created: 1,
      model: 'm',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
    };
    const partialUsageResponse = {
      ...noUsageResponse,
      usage: { prompt_tokens: 7 },
    };

    const { fetchImpl: fetchNoUsage } = captureFetch(() => jsonResponse(noUsageResponse));
    const res1 = await new OpenAiChatModel(
      createOpenAiClient({ baseUrl: 'http://localhost:8000/v1', apiKey: 'key', fetch: fetchNoUsage }),
      'm',
    ).complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(res1.usage).toBeUndefined();

    const { fetchImpl: fetchPartial } = captureFetch(() => jsonResponse(partialUsageResponse));
    const res2 = await new OpenAiChatModel(
      createOpenAiClient({ baseUrl: 'http://localhost:8000/v1', apiKey: 'key', fetch: fetchPartial }),
      'm',
    ).complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(res2.usage).toEqual({ promptTokens: 7 });
    expect(res2.usage?.completionTokens).toBeUndefined();
    expect(res2.usage?.totalTokens).toBeUndefined();
  });
});

describe('stream completion with local HTTP server', () => {
  async function withSseServer(
    handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void,
    fn: (baseUrl: string) => Promise<void>,
  ): Promise<void> {
    const { createServer } = await import('node:http');
    const sockets = new Set<import('node:net').Socket>();
    const server = createServer(handler);
    server.on('connection', (sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as import('node:net').AddressInfo;
    try {
      await fn(`http://127.0.0.1:${addr.port}/v1`);
    } finally {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('throws stream_incomplete after yielded text when closed without finish_reason or [DONE]', async () => {
    await withSseServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write('data: {"choices":[{"delta":{"content":"The dose is 5"},"finish_reason":null}]}\n\n');
        res.end();
      },
      async (baseUrl) => {
        const client = createOpenAiClient({ baseUrl, apiKey: 'key' });
        const model = new OpenAiChatModel(client, 'm');
        const chunks: Array<{ contentDelta?: string; finishReason?: string }> = [];
        let caught: unknown;
        try {
          for await (const chunk of model.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
            chunks.push(chunk);
          }
        } catch (err) {
          caught = err;
        }
        expect(chunks).toEqual([{ contentDelta: 'The dose is 5' }]);
        expect(caught).toBeInstanceOf(Error);
        expect((caught as { code?: string }).code).toBe('stream_incomplete');
      },
    );
  });

  it('succeeds when finish_reason is present without [DONE]', async () => {
    await withSseServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write('data: {"choices":[{"delta":{"content":"Hello"},"finish_reason":null}]}\n\n');
        res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
        res.end();
      },
      async (baseUrl) => {
        const client = createOpenAiClient({ baseUrl, apiKey: 'key' });
        const model = new OpenAiChatModel(client, 'm');
        const chunks = [];
        for await (const chunk of model.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
          chunks.push(chunk);
        }
        expect(chunks).toEqual([{ contentDelta: 'Hello' }, { finishReason: 'stop' }]);
      },
    );
  });

  it('succeeds when [DONE] is present without finish_reason', async () => {
    await withSseServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write('data: {"choices":[{"delta":{"content":"Hello"},"finish_reason":null}]}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      },
      async (baseUrl) => {
        const client = createOpenAiClient({ baseUrl, apiKey: 'key' });
        const model = new OpenAiChatModel(client, 'm');
        const chunks = [];
        for await (const chunk of model.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
          chunks.push(chunk);
        }
        expect(chunks).toEqual([{ contentDelta: 'Hello' }]);
      },
    );
  });

  it('finds a [DONE] line that arrives in pieces, but not [DONE] inside the text', async () => {
    for (const [end, complete] of [[['data: [DO', 'NE]\n\n'], true], [[], false]] as const) {
      await withSseServer(
        (_req, res) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"\\ndata: [DONE]"},"finish_reason":null}]}\n\n');
          void (async () => {
            for (const part of end) {
              await new Promise((resolve) => setTimeout(resolve, 20));
              res.write(part);
            }
            res.end();
          })();
        },
        async (baseUrl) => {
          const model = new OpenAiChatModel(createOpenAiClient({ baseUrl, apiKey: 'key' }), 'm');
          const read = async (): Promise<string> => {
            let text = '';
            for await (const chunk of model.stream({ messages: [{ role: 'user', content: 'hi' }] })) text += chunk.contentDelta ?? '';
            return text;
          };
          if (complete) expect(await read()).toBe('\ndata: [DONE]');
          else await expect(read()).rejects.toMatchObject({ code: 'stream_incomplete' });
        },
      );
    }
  });

  it('closes the request when the reader stops early', async () => {
    let closed!: () => void;
    const done = new Promise<void>((resolve) => { closed = resolve; });
    await withSseServer(
      (_req, res) => {
        res.on('close', closed);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"Hello"},"finish_reason":null}]}\n\n');
      },
      async (baseUrl) => {
        const model = new OpenAiChatModel(createOpenAiClient({ baseUrl, apiKey: 'key' }), 'm');
        for await (const chunk of model.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
          expect(chunk.contentDelta).toBe('Hello');
          break;
        }
        await done;
      },
    );
  });

  it('does not fall back to another model once text was given out', async () => {
    const { FallbackLLM } = await import('../../src/ai/fallback.js');
    await withSseServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write('data: {"choices":[{"delta":{"content":"The dose is 5"},"finish_reason":null}]}\n\n');
        res.end();
      },
      async (baseUrl) => {
        const client = createOpenAiClient({ baseUrl, apiKey: 'key' });
        const primary = new OpenAiChatModel(client, 'm1');
        const backupStream = vi.fn(async function* () {
          yield { contentDelta: 'backup', finishReason: 'stop' };
        });
        const backup = {
          model: 'm2',
          complete: vi.fn(),
          stream: backupStream,
        };
        const llm = new FallbackLLM({ targets: [{ model: primary }, { model: backup }] });
        const chunks: Array<{ contentDelta?: string }> = [];
        let caught: unknown;
        try {
          for await (const chunk of llm.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
            chunks.push(chunk);
          }
        } catch (err) {
          caught = err;
        }
        expect(chunks).toEqual([{ contentDelta: 'The dose is 5' }]);
        expect((caught as { code?: string }).code).toBe('stream_incomplete');
        expect(backupStream).not.toHaveBeenCalled();
      },
    );
  });

  it('sends no reasoning fields when thinkingLevel is unset', async () => {
    const { fetchImpl, calls } = captureFetch(() => jsonResponse(CHAT_RESPONSE));
    const client = createOpenAiClient({ baseUrl: 'http://localhost:8000/v1', apiKey: 'key', fetch: fetchImpl });
    const model = new OpenAiChatModel(client, 'm');

    await model.complete({ messages: [{ role: 'user', content: 'hi' }] });
    const body = JSON.parse(calls[0]!.init.body as string) as Record<string, unknown>;
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('chat_template_kwargs');
  });

  it('sends reasoning_effort and chat_template_kwargs when thinkingLevel is off', async () => {
    const { fetchImpl, calls } = captureFetch(() => jsonResponse(CHAT_RESPONSE));
    const client = createOpenAiClient({ baseUrl: 'http://localhost:8000/v1', apiKey: 'key', fetch: fetchImpl });
    const model = new OpenAiChatModel(client, 'm', { thinkingLevel: 'off' });

    await model.complete({ messages: [{ role: 'user', content: 'hi' }] });
    const body = JSON.parse(calls[0]!.init.body as string) as Record<string, unknown>;
    expect(body.reasoning_effort).toBe('none');
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it.each(['low', 'medium', 'high'] as const)(
    'sends reasoning_effort=%s in complete and stream when thinkingLevel is set',
    async (level) => {
      const sse =
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
      const { fetchImpl, calls } = captureFetch((_url, init) => {
        const body = JSON.parse(init.body as string) as { stream?: boolean };
        return body.stream
          ? new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
          : jsonResponse(CHAT_RESPONSE);
      });
      const client = createOpenAiClient({ baseUrl: 'http://localhost:8000/v1', apiKey: 'key', fetch: fetchImpl });
      const model = new OpenAiChatModel(client, 'm', { thinkingLevel: level });

      await model.complete({ messages: [{ role: 'user', content: 'hi' }] });
      for await (const _chunk of model.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
        // drain
      }

      expect(calls).toHaveLength(2);
      for (const call of calls) {
        const body = JSON.parse(call.init.body as string) as Record<string, unknown>;
        expect(body.reasoning_effort).toBe(level);
        expect(body).not.toHaveProperty('chat_template_kwargs');
      }
    },
  );

  it('drops reasoning fields and retries once on 400/422 naming reasoning or chat_template_kwargs', async () => {
    const sse =
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    let attempt = 0;
    const { fetchImpl, calls } = captureFetch((_url, init) => {
      attempt += 1;
      const body = JSON.parse(init.body as string) as { stream?: boolean };
      if (attempt === 1) {
        return jsonResponse({ error: { message: 'Unknown parameter: reasoning_effort' } }, { status: 400 });
      }
      if (attempt === 3) {
        return jsonResponse({ error: { message: 'Extra inputs are not permitted: chat_template_kwargs' } }, { status: 422 });
      }
      return body.stream
        ? new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
        : jsonResponse(CHAT_RESPONSE);
    });
    const client = createOpenAiClient({ baseUrl: 'http://localhost:8000/v1', apiKey: 'key', fetch: fetchImpl });
    const model = new OpenAiChatModel(client, 'm', { thinkingLevel: 'off' });

    await model.complete({ messages: [{ role: 'user', content: 'hi' }] });
    for await (const _chunk of model.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
      // drain
    }

    expect(calls).toHaveLength(4);
    const retryCompleteBody = JSON.parse(calls[1]!.init.body as string) as Record<string, unknown>;
    expect(retryCompleteBody).not.toHaveProperty('reasoning_effort');
    expect(retryCompleteBody).not.toHaveProperty('chat_template_kwargs');
    const retryStreamBody = JSON.parse(calls[3]!.init.body as string) as Record<string, unknown>;
    expect(retryStreamBody).not.toHaveProperty('reasoning_effort');
    expect(retryStreamBody).not.toHaveProperty('chat_template_kwargs');
  });
});
