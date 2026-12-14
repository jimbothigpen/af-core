import { describe, expect, it, vi } from 'vitest';
import {
  AnthropicProvider,
  GeminiProvider,
  GroqProvider,
  LMStudioProvider,
  LemonadeProvider,
  OllamaProvider,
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
    expect(parseCustomHeaders('not-json')).toBeUndefined();
    expect(parseCustomHeaders('["a"]')).toBeUndefined();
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
});
