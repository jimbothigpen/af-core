import { describe, expect, it, vi } from 'vitest';
import BaseEmbedding from '../src/base/embedding.js';
import BaseLLM from '../src/base/llm.js';
import BaseModelProvider from '../src/base/provider.js';
import { ModelRegistry, createInMemoryRegistryCache } from '../src/registry.js';
import type { ConfigModelProvider, ModelList } from '../src/types.js';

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
      },
      {
        id: 'p-bad',
        name: 'Failing Provider',
        chatModels: [{ key: 'error', name: 'upstream timeout' }],
        embeddingModels: [],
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
});
