import { describe, expect, it, vi } from 'vitest';
import z from 'zod';
import {
  InvalidToolArgumentsError,
  OpenAILLM,
} from '../src/index.js';
import {
  AnthropicProvider,
  GeminiProvider,
  GroqProvider,
  LMStudioProvider,
  LemonadeProvider,
  OllamaLLM,
  OllamaProvider,
  OpenAIEmbedding,
  OpenAIProvider,
  TransformerEmbedding,
  TransformersProvider,
  createProviderInstance,
  getModelProvidersUIConfigSection,
  normalizeBaseURL,
  parseCustomHeaders,
  providers,
} from '../src/providers/index.js';

describe('providers metadata & helpers', () => {
  it('exposes UI config sections for all 8 built-in providers', () => {
    const sections = getModelProvidersUIConfigSection();
    expect(sections.map((s) => s.key)).toEqual([
      'openai',
      'ollama',
      'gemini',
      'transformers',
      'groq',
      'lemonade',
      'anthropic',
      'lmstudio',
    ]);
    for (const section of sections) {
      expect(section.name.length).toBeGreaterThan(0);
      expect(Array.isArray(section.fields)).toBe(true);
    }
    expect(Object.keys(providers)).toHaveLength(8);
  });

  it('normalizes base URLs and parses custom headers safely', () => {
    expect(normalizeBaseURL('  https://api.example.com/v1/// ')).toBe(
      'https://api.example.com/v1',
    );
    expect(parseCustomHeaders('')).toBeUndefined();
    expect(() => parseCustomHeaders('not-json')).toThrow(/JSON object/i);
    expect(() => parseCustomHeaders('["a"]')).toThrow(/JSON object/i);
    expect(
      parseCustomHeaders('{"X-Test":"one","Empty":null,"X-Num":42}'),
    ).toEqual({
      'X-Test': 'one',
      'X-Num': '42',
    });
  });

  it('validates OpenAI configs for official vs custom gateways', () => {
    expect(() => OpenAIProvider.parseAndValidate(null)).toThrow(/Expected object/);
    expect(() =>
      OpenAIProvider.parseAndValidate({ apiKey: 'test-key' }),
    ).toThrow(/Base URL/);
    expect(() =>
      OpenAIProvider.parseAndValidate({
        baseURL: 'https://api.openai.com/v1/',
      }),
    ).toThrow(/API key/);

    expect(
      OpenAIProvider.parseAndValidate({
        baseURL: 'https://gateway.example.com/v1/',
      }),
    ).toEqual({
      apiKey: 'not-needed',
      baseURL: 'https://gateway.example.com/v1',
      customHeaders: undefined,
    });
  });

  it('discovers OpenAI-compatible models via injected fetchImpl and merges custom models', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'chat-model-a', name: 'Chat Model A' },
            { id: 'text-embedding-custom', name: 'Embed Custom' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const provider = createProviderInstance(
      OpenAIProvider,
      'p1',
      'Gateway',
      {
        baseURL: 'https://gateway.example.com/v1',
        apiKey: 'secret-token',
        customHeaders: '{"X-App":"test"}',
      },
      {
        fetchImpl: fetchMock as unknown as typeof fetch,
        getConfiguredModels: () => ({
          chatModels: [{ key: 'extra-chat', name: 'Extra Chat' }],
          embeddingModels: [],
        }),
      },
    );

    const list = await provider.getModelList();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(list.chat.map((m) => m.key)).toEqual([
      'chat-model-a',
      'extra-chat',
    ]);
    expect(list.embedding.map((m) => m.key)).toEqual(['text-embedding-custom']);

    const chatModel = await provider.loadChatModel('extra-chat');
    expect(chatModel).toBeDefined();
    const embedModel = await provider.loadEmbeddingModel('text-embedding-custom');
    expect(embedModel).toBeDefined();
    await expect(provider.loadChatModel('missing')).rejects.toThrow(
      /Invalid Model Selected/,
    );
  });

  it('instantiates non-OpenAI providers with mocked fetchImpl without global config', async () => {
    const ollamaFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ models: [{ name: 'Llama 3', model: 'llama3' }] }),
        { status: 200 },
      ),
    );
    const ollama = createProviderInstance(
      OllamaProvider,
      'ol1',
      'Ollama',
      { baseURL: 'http://127.0.0.1:11434' },
      { fetchImpl: ollamaFetch as unknown as typeof fetch },
    );
    expect((await ollama.getModelList()).chat).toEqual([
      { name: 'Llama 3', key: 'llama3' },
    ]);

    const lmstudioFetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: 'local-qwen' }] }), {
        status: 200,
      }),
    );
    const lmstudio = createProviderInstance(
      LMStudioProvider,
      'lm1',
      'LM Studio',
      { baseURL: 'http://127.0.0.1:1234' },
      { fetchImpl: lmstudioFetch as unknown as typeof fetch },
    );
    expect((await lmstudio.getModelList()).chat).toEqual([
      { name: 'local-qwen', key: 'local-qwen' },
    ]);

    const lemonadeFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'llama-cpp-1', recipe: 'llamacpp' },
            { id: 'other-1', recipe: 'other' },
          ],
        }),
        { status: 200 },
      ),
    );
    const lemonade = createProviderInstance(
      LemonadeProvider,
      'lem1',
      'Lemonade',
      { baseURL: 'https://lemonade.example.com/v1' },
      { fetchImpl: lemonadeFetch as unknown as typeof fetch },
    );
    expect((await lemonade.getModelList()).chat).toEqual([
      { name: 'llama-cpp-1', key: 'llama-cpp-1' },
    ]);

    const gemini = createProviderInstance(GeminiProvider, 'g1', 'Gemini', {
      apiKey: 'k',
    });
    const groq = createProviderInstance(GroqProvider, 'gr1', 'Groq', {
      apiKey: 'k',
    });
    const anthropic = createProviderInstance(
      AnthropicProvider,
      'a1',
      'Anthropic',
      { apiKey: 'k' },
    );
    await expect(groq.loadEmbeddingModel('any')).rejects.toThrow(/does not support/);
    await expect(anthropic.loadEmbeddingModel('any')).rejects.toThrow(
      /does not support/,
    );
    expect(gemini.constructor.name).toBe('GeminiProvider');
  });

  it('supports TransformersProvider and TransformerEmbedding via custom pipelineLoader', async () => {
    const tfProvider = createProviderInstance(
      TransformersProvider,
      'tf1',
      'Transformers',
      {},
    );
    const list = await tfProvider.getModelList();
    expect(list.chat).toEqual([]);
    expect(list.embedding.length).toBeGreaterThan(0);
    await expect(tfProvider.loadChatModel('any')).rejects.toThrow(
      /does not support/,
    );

    const loader = vi.fn(async () => async (texts: string[]) => ({
      tolist: () => texts.map((_, idx) => [idx + 0.1, idx + 0.2]),
    }));
    const embedder = new TransformerEmbedding({
      model: 'Xenova/all-MiniLM-L6-v2',
      pipelineLoader: loader,
    });
    expect(await embedder.embedText(['hello', 'world'])).toEqual([
      [0.1, 0.2],
      [1.1, 1.2],
    ]);
    expect(
      await embedder.embedChunks([{ content: 'chunk-1', metadata: {} }]),
    ).toEqual([[0.1, 0.2]]);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('retries loading TransformerEmbedding after a failed load', async () => {
    const loader = vi
      .fn<() => Promise<(texts: string[]) => Promise<{ tolist(): unknown }>>>()
      .mockRejectedValueOnce(new Error('load failed'))
      .mockResolvedValueOnce(async (texts: string[]) => ({
        tolist: () => texts.map((_, idx) => [idx + 0.5]),
      }));
    const embedder = new TransformerEmbedding({
      model: 'Xenova/all-MiniLM-L6-v2',
      pipelineLoader: loader,
    });

    await expect(embedder.embedText(['hello'])).rejects.toThrow('load failed');
    expect(await embedder.embedText(['hello'])).toEqual([[0.5]]);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('shares a single load attempt across concurrent TransformerEmbedding calls', async () => {
    let resolveLoader!: (
      pipe: (texts: string[]) => Promise<{ tolist(): unknown }>,
    ) => void;
    const loader = vi.fn(
      () =>
        new Promise<(texts: string[]) => Promise<{ tolist(): unknown }>>(
          (resolve) => {
            resolveLoader = resolve;
          },
        ),
    );
    const embedder = new TransformerEmbedding({
      model: 'Xenova/all-MiniLM-L6-v2',
      pipelineLoader: loader,
    });

    const first = embedder.embedText(['a']);
    const second = embedder.embedChunks([{ content: 'b', metadata: {} }]);
    expect(loader).toHaveBeenCalledTimes(1);

    resolveLoader(async (texts: string[]) => ({
      tolist: () => texts.map((t) => [t.length]),
    }));

    expect(await Promise.all([first, second])).toEqual([[[1]], [[1]]]);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('sends identical complete tool schemas and configurable numCtx in generateText and streamText', async () => {
    const capturedBodies: Array<Record<string, any>> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      capturedBodies.push(body);
      const payload = JSON.stringify({
        model: body.model,
        created_at: '2026-01-01T00:00:00Z',
        message: { role: 'assistant', content: 'ok', tool_calls: [] },
        done: true,
      });
      return new Response(body.stream ? `${payload}\n` : payload, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const tools = [
      {
        name: 'search_docs',
        description: 'Search documents',
        schema: z.object({
          query: z.string(),
          limit: z.number().optional(),
        }),
      },
    ];

    const defaultLlm = new OllamaLLM({
      baseURL: 'http://127.0.0.1:11434',
      model: 'llama3.2',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await defaultLlm.generateText({
      messages: [{ role: 'user', content: 'hi' }],
      tools,
    });

    for await (const _chunk of defaultLlm.streamText({
      messages: [{ role: 'user', content: 'hi' }],
      tools,
    })) {
      // drain stream
    }

    expect(capturedBodies).toHaveLength(2);
    const [genBody, streamBody] = capturedBodies;
    if (!genBody || !streamBody) {
      throw new Error('Expected two captured request bodies');
    }
    expect(genBody.tools).toEqual(streamBody.tools);
    expect(genBody.tools[0].function.parameters).toMatchObject({
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string' },
        limit: { type: 'number' },
      },
    });
    expect(genBody.options.num_ctx).toBe(32000);
    expect(streamBody.options.num_ctx).toBe(32000);

    const customLlm = new OllamaLLM({
      baseURL: 'http://127.0.0.1:11434',
      model: 'llama3.2',
      options: { numCtx: 8192 },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await customLlm.generateText({
      messages: [{ role: 'user', content: 'hi' }],
    });
    for await (const _chunk of customLlm.streamText({
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      // drain stream
    }

    expect(capturedBodies).toHaveLength(4);
    const customGenBody = capturedBodies[2];
    const customStreamBody = capturedBodies[3];
    if (!customGenBody || !customStreamBody) {
      throw new Error('Expected four captured request bodies');
    }
    expect(customGenBody.options.num_ctx).toBe(8192);
    expect(customStreamBody.options.num_ctx).toBe(8192);
  });

  it('sorts OpenAI embeddings by index and rejects missing index or count mismatch', async () => {
    const encodeVec = (vec: number[]) =>
      Buffer.from(new Float32Array(vec).buffer).toString('base64');

    const makeResponse = (data: unknown[]) =>
      new Response(
        JSON.stringify({
          object: 'list',
          model: 'text-embedding-3-small',
          data,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const reversedFetch = vi.fn(async () =>
      makeResponse([
        { object: 'embedding', index: 1, embedding: encodeVec([1, 2]) },
        { object: 'embedding', index: 0, embedding: encodeVec([0.25, 0.5]) },
      ]),
    );

    const embedder = new OpenAIEmbedding({
      apiKey: 'test-key',
      model: 'text-embedding-3-small',
      baseURL: 'https://gateway.example.com/v1',
      fetchImpl: reversedFetch as unknown as typeof fetch,
    });

    await expect(embedder.embedText(['first', 'second'])).resolves.toEqual([
      [0.25, 0.5],
      [1, 2],
    ]);
    await expect(
      embedder.embedChunks([
        { content: 'first', metadata: {} },
        { content: 'second', metadata: {} },
      ]),
    ).resolves.toEqual([
      [0.25, 0.5],
      [1, 2],
    ]);

    const missingIndexEmbedder = new OpenAIEmbedding({
      apiKey: 'test-key',
      model: 'text-embedding-3-small',
      baseURL: 'https://gateway.example.com/v1',
      fetchImpl: vi.fn(async () =>
        makeResponse([
          { object: 'embedding', index: 0, embedding: encodeVec([0.25, 0.5]) },
          { object: 'embedding', index: 2, embedding: encodeVec([1, 2]) },
        ]),
      ) as unknown as typeof fetch,
    });
    await expect(
      missingIndexEmbedder.embedText(['first', 'second']),
    ).rejects.toThrow(/index/i);

    const omittedIndexEmbedder = new OpenAIEmbedding({
      apiKey: 'test-key',
      model: 'text-embedding-3-small',
      baseURL: 'https://gateway.example.com/v1',
      fetchImpl: vi.fn(async () =>
        makeResponse([
          { object: 'embedding', embedding: encodeVec([0.25, 0.5]) },
          { object: 'embedding', index: 1, embedding: encodeVec([1, 2]) },
        ]),
      ) as unknown as typeof fetch,
    });
    await expect(
      omittedIndexEmbedder.embedText(['first', 'second']),
    ).rejects.toThrow(/index/i);

    const countMismatchEmbedder = new OpenAIEmbedding({
      apiKey: 'test-key',
      model: 'text-embedding-3-small',
      baseURL: 'https://gateway.example.com/v1',
      fetchImpl: vi.fn(async () =>
        makeResponse([
          { object: 'embedding', index: 0, embedding: encodeVec([0.25, 0.5]) },
        ]),
      ) as unknown as typeof fetch,
    });
    await expect(
      countMismatchEmbedder.embedText(['first', 'second']),
    ).rejects.toThrow(/count/i);
  });

  it('throws at OpenAIProvider creation and parseAndValidate when customHeaders is invalid', () => {
    expect(() =>
      createProviderInstance(OpenAIProvider, 'p-bad', 'Bad', {
        baseURL: 'https://gateway.example.com/v1',
        apiKey: 'k',
        customHeaders: 'not-json',
      }),
    ).toThrow(/JSON object/i);

    expect(() =>
      OpenAIProvider.parseAndValidate({
        baseURL: 'https://gateway.example.com/v1',
        apiKey: 'k',
        customHeaders: '["not-an-object"]',
      }),
    ).toThrow(/JSON object/i);
  });

  it('passes AbortSignal from input and options to OpenAI SDK requests', async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        signals.push(init?.signal);
        if (init?.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.stream) {
          const sse = [
            `data: ${JSON.stringify({ id: '1', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join('');
          return new Response(sse, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        const content = body.response_format ? '{"ok":true}' : 'hello';
        return new Response(
          JSON.stringify({
            id: '1',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content },
                finish_reason: 'stop',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    );

    const llm = new OpenAILLM({
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      baseURL: 'https://gateway.example.com/v1',
      maxRetries: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const textController = new AbortController();
    await llm.generateText({
      messages: [{ role: 'user', content: 'hi' }],
      signal: textController.signal,
    });
    expect(signals[0]).toBeDefined();

    const streamController = new AbortController();
    for await (const _chunk of llm.streamText({
      messages: [{ role: 'user', content: 'hi' }],
      options: { signal: streamController.signal },
    })) {
      // drain
    }
    expect(signals[1]).toBeDefined();

    const objController = new AbortController();
    await llm.generateObject({
      messages: [{ role: 'user', content: 'hi' }],
      schema: z.object({ ok: z.boolean() }),
      signal: objController.signal,
    });
    expect(signals[2]).toBeDefined();

    const abortedController = new AbortController();
    abortedController.abort(new Error('caller cancelled'));
    await expect(
      llm.generateText({
        messages: [{ role: 'user', content: 'hi' }],
        signal: abortedController.signal,
      }),
    ).rejects.toThrow();
  });

  it('reads token usage from reply and stream without fabricating zeros', async () => {
    const capturedBodies: Array<Record<string, any>> = [];
    let mode: 'with-usage' | 'without-usage' | 'partial-usage' = 'with-usage';

    const fetchMock = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        capturedBodies.push(body);
        if (body.stream) {
          const events = [
            `data: ${JSON.stringify({ id: '1', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ id: '1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
          ];
          if (mode === 'with-usage') {
            events.push(
              `data: ${JSON.stringify({
                id: '1',
                choices: [],
                usage: {
                  prompt_tokens: 12,
                  completion_tokens: 8,
                  total_tokens: 20,
                },
              })}\n\n`,
            );
          }
          events.push('data: [DONE]\n\n');
          return new Response(events.join(''), {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }

        const usage =
          mode === 'with-usage'
            ? { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
            : mode === 'partial-usage'
              ? { prompt_tokens: 7 }
              : undefined;

        return new Response(
          JSON.stringify({
            id: '1',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'ok' },
                finish_reason: 'stop',
              },
            ],
            ...(usage !== undefined ? { usage } : {}),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    );

    const llm = new OpenAILLM({
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      baseURL: 'https://gateway.example.com/v1',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    mode = 'with-usage';
    const replyWithUsage = await llm.generateText({
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(replyWithUsage.additionalInfo?.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    });

    mode = 'partial-usage';
    const replyPartialUsage = await llm.generateText({
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(replyPartialUsage.additionalInfo?.usage).toEqual({
      promptTokens: 7,
    });
    expect(
      replyPartialUsage.additionalInfo?.usage?.completionTokens,
    ).toBeUndefined();

    mode = 'without-usage';
    const replyWithoutUsage = await llm.generateText({
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(replyWithoutUsage.additionalInfo?.usage).toBeUndefined();

    mode = 'with-usage';
    const streamChunksWithUsage = [];
    for await (const chunk of llm.streamText({
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      streamChunksWithUsage.push(chunk);
    }
    expect(
      capturedBodies.find((b) => b.stream)?.stream_options,
    ).toEqual({ include_usage: true });
    expect(
      streamChunksWithUsage.some(
        (c) =>
          c.additionalInfo?.usage?.promptTokens === 12 &&
          c.additionalInfo?.usage?.completionTokens === 8 &&
          c.additionalInfo?.usage?.totalTokens === 20,
      ),
    ).toBe(true);

    mode = 'without-usage';
    const streamChunksWithoutUsage = [];
    for await (const chunk of llm.streamText({
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      streamChunksWithoutUsage.push(chunk);
    }
    for (const chunk of streamChunksWithoutUsage) {
      expect(chunk.additionalInfo?.usage).toBeUndefined();
    }
  });

  it('raises InvalidToolArgumentsError when tool arguments are not valid JSON', async () => {
    let streamMode = false;
    const fetchMock = vi.fn(async () => {
      if (streamMode) {
        const sse = [
          `data: ${JSON.stringify({
            id: '1',
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'search', arguments: '{not-json' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response(
        JSON.stringify({
          id: '1',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'search', arguments: '{not-json' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const llm = new OpenAILLM({
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      baseURL: 'https://gateway.example.com/v1',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(InvalidToolArgumentsError).toBeDefined();
    await expect(
      llm.generateText({ messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toBeInstanceOf(InvalidToolArgumentsError);

    streamMode = true;
    await expect(
      (async () => {
        for await (const _chunk of llm.streamText({
          messages: [{ role: 'user', content: 'hi' }],
        })) {
          // drain
        }
      })(),
    ).rejects.toBeInstanceOf(InvalidToolArgumentsError);
  });

  it('sends Gemini API key in x-goog-api-key header and never in URL', async () => {
    const calls: Array<{ url: string; headers: Headers }> = [];
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(input),
          headers: new Headers(init?.headers),
        });
        return new Response(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-flash',
                displayName: 'Gemini 2.5 Flash',
                supportedGenerationMethods: ['generateContent'],
              },
              {
                name: 'models/text-embedding-004',
                displayName: 'Text Embedding 004',
                supportedGenerationMethods: ['embedContent'],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    );

    const gemini = createProviderInstance(
      GeminiProvider,
      'g1',
      'Gemini',
      { apiKey: 'secret-gemini-key' },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );

    const models = await gemini.discover();
    expect(models.chat).toEqual([
      { key: 'models/gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
    ]);
    expect(models.embedding).toEqual([
      { key: 'models/text-embedding-004', name: 'Text Embedding 004' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models',
    );
    expect(calls[0]?.url).not.toContain('secret-gemini-key');
    expect(calls[0]?.url).not.toContain('key=');
    expect(calls[0]?.headers.get('x-goog-api-key')).toBe('secret-gemini-key');
  });

  it('supports discover({ timeoutMs, signal }) across providers and aborts hanging discovery', async () => {
    const makeHangingFetch = () =>
      vi.fn(
        (_input: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(init.signal.reason ?? new DOMException('Aborted', 'AbortError'));
              return;
            }
            init?.signal?.addEventListener(
              'abort',
              () => {
                reject(
                  init.signal?.reason ??
                    new DOMException('Aborted', 'AbortError'),
                );
              },
              { once: true },
            );
          }),
      );

    const geminiFetch = makeHangingFetch();
    const gemini = createProviderInstance(
      GeminiProvider,
      'g-hang',
      'Gemini',
      { apiKey: 'secret-gemini-key' },
      { fetchImpl: geminiFetch as unknown as typeof fetch },
    );
    await expect(gemini.discover({ timeoutMs: 30 })).rejects.toThrow();
    expect(geminiFetch).toHaveBeenCalledTimes(1);

    const anthropicFetch = makeHangingFetch();
    const anthropic = createProviderInstance(
      AnthropicProvider,
      'a-hang',
      'Anthropic',
      { apiKey: 'secret-anthropic-key' },
      { fetchImpl: anthropicFetch as unknown as typeof fetch },
    );
    const ac = new AbortController();
    const pending = anthropic.discover({ timeoutMs: 5000, signal: ac.signal });
    ac.abort(new Error('user cancelled discovery'));
    await expect(pending).rejects.toThrow(/user cancelled discovery/);

    const ollamaFetch = makeHangingFetch();
    const ollama = createProviderInstance(
      OllamaProvider,
      'o-hang',
      'Ollama',
      { baseURL: 'http://127.0.0.1:11434' },
      { fetchImpl: ollamaFetch as unknown as typeof fetch },
    );
    await expect(ollama.discover({ timeoutMs: 30 })).rejects.toThrow();
  });

  it('aborts hanging loadChatModel and loadEmbeddingModel after discovery limit for LM Studio and Ollama', async () => {
    const { createServer } = await import('node:http');
    const sockets = new Set<import('node:net').Socket>();
    const server = createServer((_req, _res) => {
      // Leave the response open to simulate a hanging model server.
    });
    server.on('connection', (sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const addr = server.address() as import('node:net').AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const lmstudio = createProviderInstance(
        LMStudioProvider,
        'lm-hang',
        'LM Studio',
        { baseURL: baseUrl },
      );
      const lmDiscover = lmstudio.discover.bind(lmstudio);
      vi.spyOn(lmstudio, 'discover').mockImplementation((opts) =>
        lmDiscover({ timeoutMs: 200, ...opts }),
      );

      const ollama = createProviderInstance(
        OllamaProvider,
        'ol-hang',
        'Ollama',
        { baseURL: baseUrl },
      );
      const ollamaDiscover = ollama.discover.bind(ollama);
      vi.spyOn(ollama, 'discover').mockImplementation((opts) =>
        ollamaDiscover({ timeoutMs: 200, ...opts }),
      );

      await expect(lmstudio.loadChatModel('any-model')).rejects.toThrow(
        /timed out after 200ms/i,
      );
      await expect(lmstudio.loadEmbeddingModel('any-model')).rejects.toThrow(
        /timed out after 200ms/i,
      );
      await expect(ollama.loadChatModel('any-model')).rejects.toThrow(
        /timed out after 200ms/i,
      );
      await expect(ollama.loadEmbeddingModel('any-model')).rejects.toThrow(
        /timed out after 200ms/i,
      );
    } finally {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('OpenAILLM stream completion with local HTTP server', () => {
  async function withSseServer(
    handler: (
      req: import('node:http').IncomingMessage,
      res: import('node:http').ServerResponse,
    ) => void,
    fn: (baseUrl: string) => Promise<void>,
  ): Promise<void> {
    const { createServer } = await import('node:http');
    const sockets = new Set<import('node:net').Socket>();
    const server = createServer(handler);
    server.on('connection', (sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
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
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        res.write(
          'data: {"choices":[{"delta":{"content":"The dose is 5"},"finish_reason":null}]}\n\n',
        );
        res.end();
      },
      async (baseUrl) => {
        const llm = new OpenAILLM({
          apiKey: 'key',
          model: 'm',
          baseURL: baseUrl,
        });
        const chunks: Array<{ contentChunk: string; done?: boolean }> = [];
        let caught: unknown;
        try {
          for await (const chunk of llm.streamText({
            messages: [{ role: 'user', content: 'hi' }],
          })) {
            chunks.push({
              contentChunk: chunk.contentChunk,
              done: chunk.done,
            });
          }
        } catch (err) {
          caught = err;
        }
        expect(chunks).toEqual([
          { contentChunk: 'The dose is 5', done: false },
        ]);
        expect(caught).toBeInstanceOf(Error);
        expect((caught as { code?: string }).code).toBe('stream_incomplete');
      },
    );
  });

  it('succeeds when finish_reason is present without [DONE]', async () => {
    await withSseServer(
      (_req, res) => {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        res.write(
          'data: {"choices":[{"delta":{"content":"Hello"},"finish_reason":null}]}\n\n',
        );
        res.write(
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        );
        res.end();
      },
      async (baseUrl) => {
        const llm = new OpenAILLM({
          apiKey: 'key',
          model: 'm',
          baseURL: baseUrl,
        });
        const chunks: Array<{
          contentChunk: string;
          done?: boolean;
          finishReason?: string | null;
        }> = [];
        for await (const chunk of llm.streamText({
          messages: [{ role: 'user', content: 'hi' }],
        })) {
          chunks.push({
            contentChunk: chunk.contentChunk,
            done: chunk.done,
            finishReason: chunk.additionalInfo?.finishReason,
          });
        }
        expect(chunks).toEqual([
          { contentChunk: 'Hello', done: false, finishReason: null },
          { contentChunk: '', done: true, finishReason: 'stop' },
        ]);
      },
    );
  });

  it('succeeds when [DONE] is present without finish_reason', async () => {
    await withSseServer(
      (_req, res) => {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        res.write(
          'data: {"choices":[{"delta":{"content":"Hello"},"finish_reason":null}]}\n\n',
        );
        res.write('data: [DONE]\n\n');
        res.end();
      },
      async (baseUrl) => {
        const llm = new OpenAILLM({
          apiKey: 'key',
          model: 'm',
          baseURL: baseUrl,
        });
        const chunks: Array<{ contentChunk: string; done?: boolean }> = [];
        for await (const chunk of llm.streamText({
          messages: [{ role: 'user', content: 'hi' }],
        })) {
          chunks.push({
            contentChunk: chunk.contentChunk,
            done: chunk.done,
          });
        }
        expect(chunks).toEqual([{ contentChunk: 'Hello', done: false }]);
      },
    );
  });

  it('finds a [DONE] line that arrives in pieces, but not [DONE] inside the text', async () => {
    for (const [end, complete] of [
      [['data: [DO', 'NE]\n\n'], true],
      [[], false],
    ] as const) {
      await withSseServer(
        (_req, res) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            'data: {"choices":[{"delta":{"content":"\\ndata: [DONE]"},"finish_reason":null}]}\n\n',
          );
          void (async () => {
            for (const part of end) {
              await new Promise((resolve) => setTimeout(resolve, 20));
              res.write(part);
            }
            res.end();
          })();
        },
        async (baseUrl) => {
          const llm = new OpenAILLM({
            apiKey: 'key',
            model: 'm',
            baseURL: baseUrl,
          });
          const read = async (): Promise<string> => {
            let text = '';
            for await (const chunk of llm.streamText({
              messages: [{ role: 'user', content: 'hi' }],
            })) {
              text += chunk.contentChunk;
            }
            return text;
          };
          if (complete) expect(await read()).toBe('\ndata: [DONE]');
          else
            await expect(read()).rejects.toMatchObject({
              code: 'stream_incomplete',
            });
        },
      );
    }
  });

  it('closes the request when the reader stops early', async () => {
    let closed!: () => void;
    const done = new Promise<void>((resolve) => {
      closed = resolve;
    });
    await withSseServer(
      (_req, res) => {
        res.on('close', closed);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          'data: {"choices":[{"delta":{"content":"Hello"},"finish_reason":null}]}\n\n',
        );
      },
      async (baseUrl) => {
        const llm = new OpenAILLM({
          apiKey: 'key',
          model: 'm',
          baseURL: baseUrl,
        });
        for await (const chunk of llm.streamText({
          messages: [{ role: 'user', content: 'hi' }],
        })) {
          expect(chunk.contentChunk).toBe('Hello');
          break;
        }
        await done;
      },
    );
  });
});

describe('OllamaLLM generateObject and streamObject with local HTTP server', () => {
  async function withOllamaServer(
    handler: (
      req: import('node:http').IncomingMessage,
      res: import('node:http').ServerResponse,
    ) => void,
    fn: (baseUrl: string) => Promise<void>,
  ): Promise<void> {
    const { createServer } = await import('node:http');
    const sockets = new Set<import('node:net').Socket>();
    const server = createServer(handler);
    server.on('connection', (sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const addr = server.address() as import('node:net').AddressInfo;
    try {
      await fn(`http://127.0.0.1:${addr.port}`);
    } finally {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  const readJsonBody = async (
    req: import('node:http').IncomingMessage,
  ): Promise<Record<string, any>> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };

  it('does not send a request when signal is already aborted', async () => {
    let requestCount = 0;
    await withOllamaServer(
      (_req, res) => {
        requestCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'llama3.2',
            created_at: '2026-01-01T00:00:00Z',
            message: { role: 'assistant', content: '{"answer":"ok"}' },
            done: true,
          }),
        );
      },
      async (baseUrl) => {
        const llm = new OllamaLLM({
          baseURL: baseUrl,
          model: 'llama3.2',
        });
        const schema = z.object({ answer: z.string() });

        const genController = new AbortController();
        genController.abort(new Error('cancelled generateObject'));
        await expect(
          llm.generateObject({
            schema,
            messages: [{ role: 'user', content: 'hi' }],
            signal: genController.signal,
          }),
        ).rejects.toThrow(/cancelled generateObject/);

        const streamController = new AbortController();
        streamController.abort(new Error('cancelled streamObject'));
        await expect(
          (async () => {
            for await (const _chunk of llm.streamObject({
              schema,
              messages: [{ role: 'user', content: 'hi' }],
              signal: streamController.signal,
            })) {
              // drain
            }
          })(),
        ).rejects.toThrow(/cancelled streamObject/);

        expect(requestCount).toBe(0);
      },
    );
  });

  it('sends chosen model and num_ctx in generateObject and streamObject', async () => {
    const capturedBodies: Array<Record<string, any>> = [];
    await withOllamaServer(
      async (req, res) => {
        const body = await readJsonBody(req);
        capturedBodies.push(body);
        const payload = JSON.stringify({
          model: body.model,
          created_at: '2026-01-01T00:00:00Z',
          message: { role: 'assistant', content: '{"answer":"ok"}' },
          done: true,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body.stream ? `${payload}\n` : payload);
      },
      async (baseUrl) => {
        const llm = new OllamaLLM({
          baseURL: baseUrl,
          model: 'default-model',
          numCtx: 8192,
        });
        const schema = z.object({ answer: z.string() });

        const genResult = await llm.generateObject<{ answer: string }>({
          schema,
          messages: [{ role: 'user', content: 'hi' }],
          options: { model: 'chosen-model', numCtx: 16384 } as Record<
            string,
            unknown
          >,
        });
        expect(genResult).toEqual({ answer: 'ok' });

        const streamed: Array<{ answer?: string }> = [];
        for await (const chunk of llm.streamObject<{ answer?: string }>({
          schema,
          messages: [{ role: 'user', content: 'hi' }],
          options: { model: 'chosen-model' },
        })) {
          streamed.push(chunk);
        }
        expect(streamed.at(-1)).toEqual({ answer: 'ok' });

        expect(capturedBodies).toHaveLength(2);
        expect(capturedBodies[0]?.model).toBe('chosen-model');
        expect(capturedBodies[0]?.options?.num_ctx).toBe(16384);
        expect(capturedBodies[1]?.model).toBe('chosen-model');
        expect(capturedBodies[1]?.options?.num_ctx).toBe(8192);
      },
    );
  });

  it('ends a hanging answer when timeoutMs expires in generateObject and streamObject', async () => {
    await withOllamaServer(
      async (req, res) => {
        const body = await readJsonBody(req);
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
          res.write(
            `${JSON.stringify({
              model: body.model,
              created_at: '2026-01-01T00:00:00Z',
              message: { role: 'assistant', content: '{"ans' },
              done: false,
            })}\n`,
          );
        }
        // Leave the response open to simulate a hanging Ollama answer.
      },
      async (baseUrl) => {
        const llm = new OllamaLLM({
          baseURL: baseUrl,
          model: 'llama3.2',
        });
        const schema = z.object({ answer: z.string() });

        await expect(
          llm.generateObject({
            schema,
            messages: [{ role: 'user', content: 'hi' }],
            options: { timeoutMs: 50 },
          }),
        ).rejects.toThrow();

        await expect(
          (async () => {
            for await (const _chunk of llm.streamObject({
              schema,
              messages: [{ role: 'user', content: 'hi' }],
              options: { timeoutMs: 50 },
            })) {
              // drain
            }
          })(),
        ).rejects.toThrow();
      },
    );
  });
});

describe('OpenAILLM generateText thinkingLevel', () => {
  function createCapturingFetch(rejectFirstWithUnsupported = false) {
    const capturedBodies: Array<Record<string, any>> = [];
    let attempt = 0;
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        attempt += 1;
        const body = JSON.parse(String(init?.body ?? '{}'));
        capturedBodies.push(body);
        if (rejectFirstWithUnsupported && attempt === 1) {
          return new Response(
            JSON.stringify({
              error: { message: 'Unsupported parameter: reasoning_effort' },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            id: '1',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'ok' },
                finish_reason: 'stop',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    );
    return { capturedBodies, fetchMock };
  }

  it('sends configured thinkingLevel in generateText request', async () => {
    const { capturedBodies, fetchMock } = createCapturingFetch();
    const llm = new OpenAILLM({
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      baseURL: 'https://gateway.example.com/v1',
      thinkingLevel: 'low',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await llm.generateText({ messages: [{ role: 'user', content: 'hi' }] });
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]?.reasoning_effort).toBe('low');
    expect(capturedBodies[0]?.chat_template_kwargs).toBeUndefined();
  });

  it('sends thinkingLevel from getThinkingLevel in generateText request', async () => {
    const { capturedBodies, fetchMock } = createCapturingFetch();
    const llm = new OpenAILLM({
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      baseURL: 'https://gateway.example.com/v1',
      getThinkingLevel: () => 'low',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await llm.generateText({ messages: [{ role: 'user', content: 'hi' }] });
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]?.reasoning_effort).toBe('low');
    expect(capturedBodies[0]?.chat_template_kwargs).toBeUndefined();
  });

  it('defaults to off (reasoning_effort none and enable_thinking false) when unset', async () => {
    const { capturedBodies, fetchMock } = createCapturingFetch();
    const llm = new OpenAILLM({
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      baseURL: 'https://gateway.example.com/v1',
      getThinkingLevel: () => undefined,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await llm.generateText({ messages: [{ role: 'user', content: 'hi' }] });
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]?.reasoning_effort).toBe('none');
    expect(capturedBodies[0]?.chat_template_kwargs).toEqual({
      enable_thinking: false,
    });
  });

  it('sends reasoning_effort none and enable_thinking false when thinkingLevel is off', async () => {
    const { capturedBodies, fetchMock } = createCapturingFetch();
    const llm = new OpenAILLM({
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      baseURL: 'https://gateway.example.com/v1',
      thinkingLevel: 'off',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await llm.generateText({ messages: [{ role: 'user', content: 'hi' }] });
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]?.reasoning_effort).toBe('none');
    expect(capturedBodies[0]?.chat_template_kwargs).toEqual({
      enable_thinking: false,
    });
  });

  it('retries generateText without reasoning params when server rejects them', async () => {
    const { capturedBodies, fetchMock } = createCapturingFetch(true);
    const llm = new OpenAILLM({
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      baseURL: 'https://gateway.example.com/v1',
      thinkingLevel: 'low',
      maxRetries: 0,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const result = await llm.generateText({
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(result.content).toBe('ok');
    expect(capturedBodies).toHaveLength(2);
    expect(capturedBodies[0]?.reasoning_effort).toBe('low');
    expect(capturedBodies[1]?.reasoning_effort).toBeUndefined();
    expect(capturedBodies[1]?.chat_template_kwargs).toBeUndefined();
  });
});
