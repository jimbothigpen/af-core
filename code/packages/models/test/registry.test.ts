import { describe, expect, it, vi } from 'vitest';
import BaseEmbedding from '../src/base/embedding.js';
import BaseLLM from '../src/base/llm.js';
import BaseModelProvider from '../src/base/provider.js';
import { ModelRegistry, createInMemoryRegistryCache } from '../src/registry.js';
import type { ConfigModelProvider, FetchLike, ModelList } from '../src/types.js';

class MockChatLLM extends BaseLLM<Record<string, any>> {
  async generateText() {
    return { content: 'ok', toolCalls: [] };
  }
  async *streamText() {
    yield { contentChunk: 'ok', toolCallChunk: [], done: true };
  }
  async generateObject<T>() {
    return {} as T;
  }
  async *streamObject<T>() {
    yield {} as Partial<T>;
  }
}

class MockEmbedding extends BaseEmbedding<Record<string, any>> {
  async embedText(texts: string[]) {
    return texts.map(() => [0.5, 0.5]);
  }
  async embedChunks(chunks: { content: string; metadata: Record<string, any> }[]) {
    return chunks.map(() => [0.5, 0.5]);
  }
}

function makeMockProviderClass(behavior: {
  models?: ModelList;
  failList?: Error;
}) {
  const getModelListSpy = vi.fn(async () => {
    if (behavior.failList) throw behavior.failList;
    return (
      behavior.models ?? {
        chat: [{ key: 'm-chat', name: 'M Chat' }],
        embedding: [{ key: 'm-embed', name: 'M Embed' }],
      }
    );
  });

  class MockProvider extends BaseModelProvider<Record<string, any>> {
    async getDefaultModels(): Promise<ModelList> {
      return getModelListSpy();
    }
    async getModelList(): Promise<ModelList> {
      return getModelListSpy();
    }
    async loadChatModel() {
      return new MockChatLLM({});
    }
    async loadEmbeddingModel() {
      return new MockEmbedding({});
    }
    static override parseAndValidate(raw: any) {
      return raw ?? {};
    }
    static override getProviderConfigFields() {
      return [];
    }
    static override getProviderMetadata() {
      return { key: 'mock', name: 'Mock' };
    }
  }

  return { MockProvider, getModelListSpy };
}

describe('ModelRegistry', () => {
  it('uses cache on repeated getActiveProviders calls and handles provider errors gracefully', async () => {
    const healthy = makeMockProviderClass({});
    const failing = makeMockProviderClass({
      failList: new Error('upstream timeout'),
    });

    const configured: ConfigModelProvider[] = [
      {
        id: 'p-good',
        name: 'Good Provider',
        type: 'good',
        chatModels: [],
        embeddingModels: [],
        config: {},
      },
      {
        id: 'p-bad',
        name: 'Failing Provider',
        type: 'bad',
        chatModels: [],
        embeddingModels: [],
        config: {},
      },
      {
        id: 'p-unknown',
        name: 'Unknown Type',
        type: 'nonexistent',
        chatModels: [],
        embeddingModels: [],
        config: {},
      },
    ];

    let now = 1_000;
    const cache = createInMemoryRegistryCache(() => now);
    const onError = vi.fn();

    const registry = new ModelRegistry({
      loadProviders: () => configured,
      providers: {
        good: healthy.MockProvider,
        bad: failing.MockProvider,
      },
      cache,
      cacheTtlSeconds: 60,
      onError,
    });

    // Unknown provider type is logged and skipped during init.
    expect(registry.activeProviders).toHaveLength(2);
    expect(onError).toHaveBeenCalledTimes(1);

    // First call: cache miss -> calls both providers.
    const first = await registry.getActiveProviders();
    expect(healthy.getModelListSpy).toHaveBeenCalledTimes(1);
    expect(failing.getModelListSpy).toHaveBeenCalledTimes(1);
    expect(first).toEqual([
      {
        id: 'p-good',
        name: 'Good Provider',
        chatModels: [{ key: 'm-chat', name: 'M Chat' }],
        embeddingModels: [{ key: 'm-embed', name: 'M Embed' }],
        status: 'ok',
      },
      {
        id: 'p-bad',
        name: 'Failing Provider',
        chatModels: [],
        embeddingModels: [],
        status: 'error',
        error: 'upstream timeout',
      },
    ]);

    // Second call within TTL: cache hit -> zero extra getModelList calls.
    now += 10_000;
    const second = await registry.getActiveProviders();
    expect(second).toEqual(first);
    expect(healthy.getModelListSpy).toHaveBeenCalledTimes(1);

    // After TTL expires: cache miss -> queries providers again.
    now += 60_000;
    await registry.getActiveProviders();
    expect(healthy.getModelListSpy).toHaveBeenCalledTimes(2);
  });

  it('throws on missing provider for loadChatModel / loadEmbeddingModel and loads valid ones', async () => {
    const { MockProvider } = makeMockProviderClass({});
    const registry = new ModelRegistry({
      loadProviders: () => [
        {
          id: 'p1',
          name: 'P1',
          type: 'mock',
          chatModels: [],
          embeddingModels: [],
          config: {},
        },
      ],
      providers: { mock: MockProvider },
    });

    await expect(registry.loadChatModel('missing', 'm-chat')).rejects.toThrow(
      'Invalid provider id',
    );
    await expect(
      registry.loadEmbeddingModel('missing', 'm-embed'),
    ).rejects.toThrow('Invalid provider id');

    const chat = await registry.loadChatModel('p1', 'm-chat');
    expect((await chat.generateText({ messages: [] })).content).toBe('ok');
    const embed = await registry.loadEmbeddingModel('p1', 'm-embed');
    expect(await embed.embedText(['hi'])).toEqual([[0.5, 0.5]]);
  });

  it('supports addProvider, updateProvider, removeProvider with config validation and cache invalidation', async () => {
    const { MockProvider } = makeMockProviderClass({});
    const store: ConfigModelProvider[] = [];
    const validateConfig = vi.fn(async (_type: string, cfg: Record<string, any>) => {
      if (cfg.blocked) throw new Error('Blocked URL');
    });

    const registry = new ModelRegistry({
      loadProviders: () => store,
      saveProvider: (type, name, config) => {
        const created: ConfigModelProvider = {
          id: `id-${store.length + 1}`,
          name,
          type,
          chatModels: [],
          embeddingModels: [],
          config,
        };
        store.push(created);
        return created;
      },
      updateProvider: (id, name, config) => {
        const entry = store.find((p) => p.id === id)!;
        entry.name = name;
        entry.config = config;
        return entry;
      },
      removeProvider: (id) => {
        const idx = store.findIndex((p) => p.id === id);
        if (idx >= 0) store.splice(idx, 1);
      },
      validateConfig,
      providers: { mock: MockProvider },
    });

    await expect(
      registry.addProvider('mock', 'Bad', { blocked: true }),
    ).rejects.toThrow('Blocked URL');

    const added = await registry.addProvider('mock', 'Good', { baseURL: 'https://example.com' });
    expect(added.id).toBe('id-1');
    expect(await registry.getActiveProviders()).toHaveLength(1);

    await registry.updateProvider('id-1', 'Updated', { baseURL: 'https://example.org' });
    expect((await registry.getActiveProviders())[0]?.name).toBe('Updated');

    await registry.removeProvider('id-1');
    expect(await registry.getActiveProviders()).toHaveLength(0);
  });

  it('does not save or update invalid provider settings and persists parsed settings', async () => {
    const store: ConfigModelProvider[] = [];
    const saveProvider = vi.fn((type: string, name: string, config: Record<string, any>) => {
      const created: ConfigModelProvider = {
        id: `id-${store.length + 1}`,
        name,
        type,
        chatModels: [],
        embeddingModels: [],
        config,
      };
      store.push(created);
      return created;
    });
    const updateProvider = vi.fn((id: string, name: string, config: Record<string, any>) => {
      const entry = store.find((p) => p.id === id)!;
      entry.name = name;
      entry.config = config;
      return entry;
    });

    const registry = new ModelRegistry({
      loadProviders: () => store,
      saveProvider,
      updateProvider,
      fetchImpl: vi.fn(async () =>
        new Response(JSON.stringify({ data: [] }), { status: 200 }),
      ) as unknown as typeof fetch,
    });

    await expect(registry.addProvider('gemini', 'Bad Gemini', {})).rejects.toThrow(
      /API key/i,
    );
    expect(saveProvider).not.toHaveBeenCalled();

    const added = await registry.addProvider('openai', 'Gateway', {
      baseURL: 'https://gateway.example.com/v1///',
    });
    expect(saveProvider).toHaveBeenCalledWith('openai', 'Gateway', {
      apiKey: 'not-needed',
      baseURL: 'https://gateway.example.com/v1',
      customHeaders: undefined,
    });
    expect(added.config.baseURL).toBe('https://gateway.example.com/v1');

    await expect(
      registry.updateProvider(added.id, 'Bad Update', { baseURL: '' }),
    ).rejects.toThrow(/Base URL/i);
    expect(updateProvider).not.toHaveBeenCalled();

    const updated = await registry.updateProvider(added.id, 'Gateway 2', {
      baseURL: 'https://gateway2.example.com/v1/',
    });
    expect(updateProvider).toHaveBeenCalledWith(added.id, 'Gateway 2', {
      apiKey: 'not-needed',
      baseURL: 'https://gateway2.example.com/v1',
      customHeaders: undefined,
    });
    expect(updated.config.baseURL).toBe('https://gateway2.example.com/v1');
  });

  it('reports hanging or failing provider discovery as status error with no models', async () => {
    class HangingProvider extends BaseModelProvider<Record<string, any>> {
      async getDefaultModels(): Promise<ModelList> {
        return new Promise(() => {});
      }
      async getModelList(): Promise<ModelList> {
        return this.getDefaultModels();
      }
      async loadChatModel() {
        return new MockChatLLM({});
      }
      async loadEmbeddingModel() {
        return new MockEmbedding({});
      }
      static override parseAndValidate(raw: any) {
        return raw ?? {};
      }
      static override getProviderConfigFields() {
        return [];
      }
      static override getProviderMetadata() {
        return { key: 'hanging', name: 'Hanging' };
      }
    }

    const store: ConfigModelProvider[] = [
      {
        id: 'p-hang',
        name: 'Hanging Provider',
        type: 'hanging',
        chatModels: [],
        embeddingModels: [],
        config: {},
      },
    ];
    const onError = vi.fn();

    const registry = new ModelRegistry({
      loadProviders: () => store,
      saveProvider: (type, name, config) => ({
        id: 'p-hang-2',
        name,
        type,
        chatModels: [],
        embeddingModels: [],
        config,
      }),
      providers: { hanging: HangingProvider },
      discoveryTimeoutMs: 30,
      onError,
    });

    const active = await registry.getActiveProviders();
    expect(active).toHaveLength(1);
    expect(active[0]?.chatModels).toEqual([]);
    expect(active[0]?.embeddingModels).toEqual([]);
    expect(active[0]?.status).toBe('error');
    expect(active[0]?.error).toBeTruthy();

    const added = await registry.addProvider('hanging', 'Hanging 2', {});
    expect(added.chatModels).toEqual([]);
    expect(added.embeddingModels).toEqual([]);
    expect(added.status).toBe('error');
    expect(added.error).toBeTruthy();
  });

  it.each([
    {
      type: 'openai',
      config: {
        apiKey: `${'sk'}-secret-key-openai-1234`,
        baseURL: 'https://compat.example.com/v1',
      },
    },
    {
      type: 'groq',
      config: { apiKey: `${'gsk'}_secret_key_groq_1234` },
    },
    {
      type: 'gemini',
      config: { apiKey: `${'AIza'}SecretGeminiKey1234` },
    },
    {
      type: 'anthropic',
      config: { apiKey: `${'sk'}-ant-secret-key-1234` },
    },
    {
      type: 'ollama',
      config: { baseURL: 'http://127.0.0.1:11434' },
    },
    {
      type: 'lmstudio',
      config: { baseURL: 'http://127.0.0.1:1234/v1' },
    },
    {
      type: 'lemonade',
      config: { baseURL: 'http://127.0.0.1:8000/api/v1', apiKey: 'lem-secret-key-1234' },
    },
  ])(
    'reports status error without leaking keys or body on 401, connection refused, and hang for $type',
    async ({ type, config }) => {
      const secretMarker =
        typeof (config as { apiKey?: unknown }).apiKey === 'string'
          ? (config as { apiKey: string }).apiKey
          : '';
      const bodyMarker = 'UPSTREAM_SENSITIVE_BODY_MARKER';

      const modes: Array<'401' | 'refused' | 'hang'> = ['401', 'refused', 'hang'];
      for (const mode of modes) {
        const fetchImpl: FetchLike = (_input, init) => {
          if (mode === '401') {
            return Promise.resolve(
              new Response(JSON.stringify({ error: bodyMarker, key: secretMarker }), {
                status: 401,
                statusText: `Unauthorized ${bodyMarker} ${secretMarker}`,
                headers: { 'Content-Type': 'application/json' },
              }),
            );
          }
          if (mode === 'refused') {
            return Promise.reject(new TypeError('fetch failed: ECONNREFUSED'));
          }
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason ?? new Error('aborted'));
            });
          });
        };

        const registry = new ModelRegistry({
          loadProviders: () => [
            {
              id: `p-${type}-${mode}`,
              name: `${type}-${mode}`,
              type,
              chatModels: [],
              embeddingModels: [],
              config,
            },
          ],
          fetchImpl,
          discoveryTimeoutMs: 30,
          onError: () => {},
        });

        const active = await registry.getActiveProviders();
        expect(active).toHaveLength(1);
        expect(active[0]?.status).toBe('error');
        expect(active[0]?.chatModels).toEqual([]);
        expect(active[0]?.embeddingModels).toEqual([]);
        expect(active[0]?.error).toBeTruthy();
        expect(active[0]!.error!.length).toBeLessThanOrEqual(200);
        expect(active[0]?.error).not.toContain(bodyMarker);
        if (secretMarker) {
          expect(active[0]?.error).not.toContain(secretMarker);
        }
      }
    },
  );

  it.each([
    {
      type: 'openai',
      config: {
        apiKey: `${'sk'}-custom-openai`,
        baseURL: 'https://compat.example.com/v1',
      },
    },
    {
      type: 'groq',
      config: { apiKey: `${'gsk'}_custom_groq` },
    },
    {
      type: 'gemini',
      config: { apiKey: `${'AIza'}CustomGemini` },
    },
    {
      type: 'anthropic',
      config: { apiKey: `${'sk'}-ant-custom` },
    },
    {
      type: 'ollama',
      config: { baseURL: 'http://127.0.0.1:11434' },
    },
    {
      type: 'lmstudio',
      config: { baseURL: 'http://127.0.0.1:1234/v1' },
    },
    {
      type: 'lemonade',
      config: { baseURL: 'http://127.0.0.1:8000/api/v1' },
    },
  ])(
    'keeps configured custom models loadable and listed alongside status error on 404 for $type',
    async ({ type, config }) => {
      const fetchImpl: FetchLike = () =>
        Promise.resolve(
          new Response('Not Found', { status: 404, statusText: 'Not Found' }),
        );

      const registry = new ModelRegistry({
        loadProviders: () => [
          {
            id: `p-custom-${type}`,
            name: `Custom ${type}`,
            type,
            chatModels: [],
            embeddingModels: [],
            config,
          },
        ],
        getConfiguredModels: () => [{ key: 'mine', name: 'Mine' }],
        fetchImpl,
        onError: () => {},
      });

      const active = await registry.getActiveProviders();
      expect(active).toHaveLength(1);
      expect(active[0]?.status).toBe('error');
      expect(active[0]?.error).toContain('404');
      expect(active[0]?.chatModels).toEqual([{ key: 'mine', name: 'Mine' }]);

      const loadedMine = await registry.loadChatModel(`p-custom-${type}`, 'mine');
      expect(loadedMine).toBeDefined();

      await expect(
        registry.loadChatModel(`p-custom-${type}`, 'unknown-model'),
      ).rejects.toThrow(/404/);
    },
  );
});
