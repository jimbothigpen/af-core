import BaseModelProvider, {
  createProviderInstance,
  type ProviderConstructor,
} from './base/provider.js';
import { providers as defaultProviders } from './providers/index.js';
import type {
  ConfigModelProvider,
  FetchLike,
  MinimalProvider,
  Model,
  ModelList,
  ProviderRuntimeContext,
  ThinkingLevel,
} from './types.js';

const DEFAULT_PROVIDERS_CACHE_KEY = 'providers:active';
const DEFAULT_PROVIDERS_CACHE_TTL_SECONDS = 120;

export interface ModelRegistryCache {
  getOrSet<T>(
    key: string,
    ttlSeconds: number,
    loader: () => Promise<T>,
  ): Promise<T>;
  del(key: string): Promise<void> | void;
}

export function createInMemoryRegistryCache(
  now: () => number = () => Date.now(),
): ModelRegistryCache {
  const entries = new Map<string, { value: unknown; expiresAt: number }>();

  return {
    async getOrSet<T>(
      key: string,
      ttlSeconds: number,
      loader: () => Promise<T>,
    ): Promise<T> {
      const existing = entries.get(key);
      if (existing && now() < existing.expiresAt) {
        return existing.value as T;
      }
      const value = await loader();
      entries.set(key, {
        value,
        expiresAt: now() + Math.max(0, ttlSeconds) * 1000,
      });
      return value;
    },
    del(key: string): void {
      entries.delete(key);
    },
  };
}

export interface ModelRegistryOptions {
  /** Loads currently configured model providers from persistent storage. */
  loadProviders: () => ConfigModelProvider[];
  /** Persists a new provider record. Required for `addProvider()`. */
  saveProvider?: (
    type: string,
    name: string,
    config: Record<string, any>,
  ) => ConfigModelProvider | Promise<ConfigModelProvider>;
  /** Removes a persisted provider by ID. Required for `removeProvider()`. */
  removeProvider?: (providerId: string) => void | Promise<void>;
  /** Updates a persisted provider record. Required for `updateProvider()`. */
  updateProvider?: (
    providerId: string,
    name: string,
    config: Record<string, any>,
  ) => ConfigModelProvider | Promise<ConfigModelProvider>;
  /** Optional custom model persistence hooks. */
  addProviderModel?: (
    providerId: string,
    type: 'embedding' | 'chat',
    model: Model,
  ) => any | Promise<any>;
  removeProviderModel?: (
    providerId: string,
    type: 'embedding' | 'chat',
    modelKey: string,
  ) => void | Promise<void>;
  /** Optional cache adapter (defaults to an in-memory TTL cache). */
  cache?: ModelRegistryCache;
  /** Cache key for `getActiveProviders()` (default `'providers:active'`). */
  cacheKey?: string;
  /** Cache TTL in seconds for `getActiveProviders()` (default `120`). */
  cacheTtlSeconds?: number;
  /** Optional provider constructor map override (defaults to built-in `providers`). */
  providers?: Record<string, ProviderConstructor<any>>;
  /** Optional pre-persistence config validator (e.g. URL guard). */
  validateConfig?: (
    type: string,
    config: Record<string, any>,
  ) => void | Promise<void>;
  /** Optional fetch implementation forwarded to providers. */
  fetchImpl?: FetchLike;
  /** Optional dynamic thinking-level resolver forwarded to LLM instances. */
  getThinkingLevel?: () => ThinkingLevel | undefined;
  /** Optional error logger (defaults to `console.error`). */
  onError?: (message: string, err: unknown) => void;
}

export type ActiveModelProvider = ConfigModelProvider & {
  provider: BaseModelProvider<any>;
};

export class ModelRegistry {
  activeProviders: ActiveModelProvider[] = [];

  private readonly providerMap: Record<string, ProviderConstructor<any>>;
  private readonly cache: ModelRegistryCache;
  private readonly cacheKey: string;
  private readonly cacheTtlSeconds: number;
  private readonly logError: (message: string, err: unknown) => void;

  constructor(private readonly options: ModelRegistryOptions) {
    this.providerMap = options.providers ?? defaultProviders;
    this.cache = options.cache ?? createInMemoryRegistryCache();
    this.cacheKey = options.cacheKey ?? DEFAULT_PROVIDERS_CACHE_KEY;
    this.cacheTtlSeconds =
      options.cacheTtlSeconds ?? DEFAULT_PROVIDERS_CACHE_TTL_SECONDS;
    this.logError =
      options.onError ?? ((message, err) => console.error(message, err));

    this.initializeActiveProviders();
  }

  private createRuntimeContext(): ProviderRuntimeContext {
    return {
      getConfiguredModels: (providerId: string) => {
        const configured = this.options
          .loadProviders()
          .find((p) => p.id === providerId);
        if (configured) {
          return {
            chatModels: configured.chatModels ?? [],
            embeddingModels: configured.embeddingModels ?? [],
          };
        }
        const active = this.activeProviders.find((p) => p.id === providerId);
        return active
          ? {
              chatModels: active.chatModels ?? [],
              embeddingModels: active.embeddingModels ?? [],
            }
          : undefined;
      },
      fetchImpl: this.options.fetchImpl,
      getThinkingLevel: this.options.getThinkingLevel,
    };
  }

  private initializeActiveProviders(): void {
    this.activeProviders = [];
    const configuredProviders = this.options.loadProviders();
    const runtimeContext = this.createRuntimeContext();

    configuredProviders.forEach((p) => {
      try {
        const Provider = this.providerMap[p.type];
        if (!Provider) throw new Error('Invalid provider type');

        this.activeProviders.push({
          ...p,
          provider: createProviderInstance(
            Provider,
            p.id,
            p.name,
            p.config,
            runtimeContext,
          ),
        });
      } catch (err) {
        this.logError(
          `Failed to initialize provider. Type: ${p.type}, ID: ${p.id}, Error: ${err}`,
          err,
        );
      }
    });
  }

  /** Reloads `activeProviders` from `loadProviders()` and invalidates the cache. */
  async reload(): Promise<void> {
    this.initializeActiveProviders();
    await this.cache.del(this.cacheKey);
  }

  private async fetchProviderModelsSafe(
    instance: BaseModelProvider<any>,
    type: string,
    id: string,
    contextLabel: string,
  ): Promise<ModelList> {
    try {
      return await instance.getModelList();
    } catch (err: any) {
      const message = err instanceof Error ? err.message : String(err);
      this.logError(
        `Failed to get model list${contextLabel}. Type: ${type}, ID: ${id}, Error: ${message}`,
        err,
      );
      return {
        chat: [{ key: 'error', name: message }],
        embedding: [],
      };
    }
  }

  async getActiveProviders(): Promise<MinimalProvider[]> {
    return this.cache.getOrSet<MinimalProvider[]>(
      this.cacheKey,
      this.cacheTtlSeconds,
      async () => {
        const active: MinimalProvider[] = [];

        await Promise.all(
          this.activeProviders.map(async (p) => {
            const m = await this.fetchProviderModelsSafe(
              p.provider,
              p.type,
              p.id,
              '',
            );

            active.push({
              id: p.id,
              name: p.name,
              chatModels: m.chat,
              embeddingModels: m.embedding,
            });
          }),
        );

        return active;
      },
    );
  }

  async loadChatModel(providerId: string, modelName: string) {
    const provider = this.activeProviders.find((p) => p.id === providerId);

    if (!provider) throw new Error('Invalid provider id');

    return provider.provider.loadChatModel(modelName);
  }

  async loadEmbeddingModel(providerId: string, modelName: string) {
    const provider = this.activeProviders.find((p) => p.id === providerId);

    if (!provider) throw new Error('Invalid provider id');

    return provider.provider.loadEmbeddingModel(modelName);
  }

  async addProvider(
    type: string,
    name: string,
    config: Record<string, any>,
  ): Promise<ConfigModelProvider> {
    const Provider = this.providerMap[type];
    if (!Provider) throw new Error('Invalid provider type');
    if (!this.options.saveProvider) {
      throw new Error('ModelRegistry: saveProvider option is required');
    }

    await this.options.validateConfig?.(type, config);

    const newProvider = await this.options.saveProvider(type, name, config);
    const instance = createProviderInstance(
      Provider,
      newProvider.id,
      newProvider.name,
      newProvider.config,
      this.createRuntimeContext(),
    );

    const m = await this.fetchProviderModelsSafe(
      instance,
      type,
      newProvider.id,
      ' for newly added provider',
    );

    this.activeProviders.push({
      ...newProvider,
      provider: instance,
    });
    await this.cache.del(this.cacheKey);

    return {
      ...newProvider,
      chatModels: m.chat || [],
      embeddingModels: m.embedding || [],
    };
  }

  async removeProvider(providerId: string): Promise<void> {
    if (!this.options.removeProvider) {
      throw new Error('ModelRegistry: removeProvider option is required');
    }

    await this.options.removeProvider(providerId);
    this.activeProviders = this.activeProviders.filter(
      (p) => p.id !== providerId,
    );
    await this.cache.del(this.cacheKey);
  }

  async updateProvider(
    providerId: string,
    name: string,
    config: Record<string, any>,
  ): Promise<ConfigModelProvider> {
    if (!this.options.updateProvider) {
      throw new Error('ModelRegistry: updateProvider option is required');
    }

    const existing = this.activeProviders.find((p) => p.id === providerId);
    await this.options.validateConfig?.(existing?.type ?? '', config);

    const updated = await this.options.updateProvider(providerId, name, config);
    const Provider = this.providerMap[updated.type];
    if (!Provider) throw new Error('Invalid provider type');

    const instance = createProviderInstance(
      Provider,
      providerId,
      name,
      updated.config,
      this.createRuntimeContext(),
    );

    const m = await this.fetchProviderModelsSafe(
      instance,
      updated.type,
      updated.id,
      ' for updated provider',
    );

    const existingIdx = this.activeProviders.findIndex(
      (p) => p.id === providerId,
    );
    const updatedEntry: ActiveModelProvider = {
      ...updated,
      provider: instance,
    };
    if (existingIdx >= 0) {
      this.activeProviders[existingIdx] = updatedEntry;
    } else {
      this.activeProviders.push(updatedEntry);
    }
    await this.cache.del(this.cacheKey);

    return {
      ...updated,
      chatModels: m.chat || [],
      embeddingModels: m.embedding || [],
    };
  }

  async addProviderModel(
    providerId: string,
    type: 'embedding' | 'chat',
    model: Model,
  ): Promise<any> {
    if (!this.options.addProviderModel) {
      throw new Error('ModelRegistry: addProviderModel option is required');
    }
    const addedModel = await this.options.addProviderModel(
      providerId,
      type,
      model,
    );
    await this.cache.del(this.cacheKey);
    return addedModel;
  }

  async removeProviderModel(
    providerId: string,
    type: 'embedding' | 'chat',
    modelKey: string,
  ): Promise<void> {
    if (!this.options.removeProviderModel) {
      throw new Error('ModelRegistry: removeProviderModel option is required');
    }
    await this.options.removeProviderModel(providerId, type, modelKey);
    await this.cache.del(this.cacheKey);
  }
}

export default ModelRegistry;
