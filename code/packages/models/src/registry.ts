import { redactText } from '@agent-fabric/core/ops';
import BaseModelProvider, {
  createProviderInstance,
  type ProviderConstructor,
} from './base/provider.js';
import {
  getModelProvidersUIConfigSection,
  providers as defaultProviders,
} from './providers/index.js';
import type {
  ConfigModelProvider,
  FetchLike,
  MinimalProvider,
  Model,
  ModelKind,
  ModelList,
  ModelProviderUISection,
  ProviderRuntimeContext,
  ProviderStatus,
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
    type: ModelKind,
    model: Model,
  ) => any | Promise<any>;
  removeProviderModel?: (
    providerId: string,
    type: ModelKind,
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
  /** Optional discovery timeout in milliseconds (defaults to provider `discover()` default). */
  discoveryTimeoutMs?: number;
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

  /** Returns UI configuration sections for all registered provider types. */
  getProviderTypes(): ModelProviderUISection[] {
    return getModelProvidersUIConfigSection(this.providerMap);
  }

  /** Returns the provider constructor for a registered type, if any. */
  getProviderClass(type: string): ProviderConstructor<any> | undefined {
    return this.providerMap[type];
  }

  /** Returns the configured providers from the backing store. */
  getConfiguredProviders(): ConfigModelProvider[] {
    return this.options.loadProviders();
  }

  private async fetchProviderModelsSafe(
    instance: BaseModelProvider<any>,
    type: string,
    id: string,
    contextLabel: string,
  ): Promise<{ models: ModelList; status: ProviderStatus; error?: string }> {
    try {
      const models =
        typeof instance.discover === 'function'
          ? await instance.discover({
              timeoutMs: this.options.discoveryTimeoutMs,
            })
          : await instance.getModelList();
      return {
        models,
        status: 'ok',
      };
    } catch (err: any) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const redacted = redactText(rawMessage).replace(/\s+/g, ' ').trim();
      const message =
        redacted.length > 200 ? `${redacted.slice(0, 197)}...` : redacted;
      this.logError(
        `Failed to get model list${contextLabel}. Type: ${type}, ID: ${id}, Error: ${message}`,
        err,
      );
      const customModels =
        typeof instance.getCustomModels === 'function'
          ? instance.getCustomModels()
          : { chat: [], embedding: [] };
      return {
        models: customModels,
        status: 'error',
        error: message,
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
            const result = await this.fetchProviderModelsSafe(
              p.provider,
              p.type,
              p.id,
              '',
            );

            active.push({
              id: p.id,
              name: p.name,
              chatModels: result.models.chat,
              embeddingModels: result.models.embedding,
              ...(p.models !== undefined ? { models: p.models } : {}),
              status: result.status,
              ...(result.error !== undefined ? { error: result.error } : {}),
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

    const parsedConfig = Provider.parseAndValidate(config);
    await this.options.validateConfig?.(type, parsedConfig);

    const newProvider = await this.options.saveProvider(
      type,
      name,
      parsedConfig,
    );
    const instance = createProviderInstance(
      Provider,
      newProvider.id,
      newProvider.name,
      newProvider.config,
      this.createRuntimeContext(),
    );

    const result = await this.fetchProviderModelsSafe(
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
      chatModels: result.models.chat || [],
      embeddingModels: result.models.embedding || [],
      status: result.status,
      ...(result.error !== undefined ? { error: result.error } : {}),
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

    const existing =
      this.activeProviders.find((p) => p.id === providerId) ??
      this.options.loadProviders().find((p) => p.id === providerId);
    const existingProvider = existing
      ? this.providerMap[existing.type]
      : undefined;
    if (existing && !existingProvider) {
      throw new Error('Invalid provider type');
    }

    const parsedConfig = existingProvider
      ? existingProvider.parseAndValidate(config)
      : config;
    await this.options.validateConfig?.(existing?.type ?? '', parsedConfig);

    const updated = await this.options.updateProvider(
      providerId,
      name,
      parsedConfig,
    );
    const Provider = this.providerMap[updated.type];
    if (!Provider) throw new Error('Invalid provider type');

    const instance = createProviderInstance(
      Provider,
      providerId,
      name,
      updated.config,
      this.createRuntimeContext(),
    );

    const result = await this.fetchProviderModelsSafe(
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
      chatModels: result.models.chat || [],
      embeddingModels: result.models.embedding || [],
      status: result.status,
      ...(result.error !== undefined ? { error: result.error } : {}),
    };
  }

  async addProviderModel(
    providerId: string,
    type: ModelKind,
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
    this.initializeActiveProviders();
    await this.cache.del(this.cacheKey);
    return addedModel;
  }

  async removeProviderModel(
    providerId: string,
    type: ModelKind,
    modelKey: string,
  ): Promise<void> {
    if (!this.options.removeProviderModel) {
      throw new Error('ModelRegistry: removeProviderModel option is required');
    }
    await this.options.removeProviderModel(providerId, type, modelKey);
    this.initializeActiveProviders();
    await this.cache.del(this.cacheKey);
  }
}

export default ModelRegistry;
