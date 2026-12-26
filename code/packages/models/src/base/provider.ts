import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  DiscoverOptions,
  FetchLike,
  Model,
  ModelList,
  ProviderMetadata,
  ProviderRuntimeContext,
  UIConfigField,
} from '../types.js';
import type BaseEmbedding from './embedding.js';
import type BaseLLM from './llm.js';

const DEFAULT_DISCOVERY_TIMEOUT_MS = 8000;
const discoverySignalStorage = new AsyncLocalStorage<AbortSignal>();

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === 'string' && reason.length > 0) {
    return new Error(reason);
  }
  return new DOMException('Model discovery aborted', 'AbortError');
}

export abstract class BaseModelProvider<CONFIG = Record<string, any>> {
  constructor(
    protected id: string,
    protected name: string,
    protected config: CONFIG,
    protected context: ProviderRuntimeContext = {},
  ) {}

  protected get fetchFn(): FetchLike {
    const baseFetch = this.context.fetchImpl ?? globalThis.fetch;
    const activeSignal = discoverySignalStorage.getStore();
    if (!activeSignal) {
      return baseFetch;
    }
    return (input, init) => {
      const mergedSignal = init?.signal
        ? AbortSignal.any([activeSignal, init.signal])
        : activeSignal;
      return baseFetch(input, { ...init, signal: mergedSignal });
    };
  }

  protected getConfiguredCustomModels(): {
    chatModels: Model[];
    embeddingModels: Model[];
  } {
    const entry = this.context.getConfiguredModels?.(this.id);
    return {
      chatModels: entry?.chatModels ?? [],
      embeddingModels: entry?.embeddingModels ?? [],
    };
  }

  getCustomModels(): ModelList {
    const custom = this.getConfiguredCustomModels();
    return {
      chat: [...custom.chatModels],
      embedding: [...custom.embeddingModels],
    };
  }

  protected async ensureChatModelExists(
    key: string,
    invalidMessage: string,
  ): Promise<void> {
    const custom = this.getConfiguredCustomModels();
    if (custom.chatModels.some((m) => m.key === key)) {
      return;
    }
    const modelList = await this.getModelList();
    if (!modelList.chat.some((m) => m.key === key)) {
      throw new Error(invalidMessage);
    }
  }

  protected async ensureEmbeddingModelExists(
    key: string,
    invalidMessage: string,
  ): Promise<void> {
    const custom = this.getConfiguredCustomModels();
    if (custom.embeddingModels.some((m) => m.key === key)) {
      return;
    }
    const modelList = await this.getModelList();
    if (!modelList.embedding.some((m) => m.key === key)) {
      throw new Error(invalidMessage);
    }
  }

  abstract getDefaultModels(): Promise<ModelList>;
  abstract getModelList(): Promise<ModelList>;
  abstract loadChatModel(modelName: string): Promise<BaseLLM<any>>;
  abstract loadEmbeddingModel(modelName: string): Promise<BaseEmbedding<any>>;

  /** Discovers available models with a bounded timeout and optional abort signal. */
  async discover(options: DiscoverOptions = {}): Promise<ModelList> {
    const { timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS, signal } = options;

    if (signal?.aborted) {
      throw toAbortError(signal.reason);
    }

    const controller = new AbortController();
    const onExternalAbort = () => {
      controller.abort(signal?.reason);
    };
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (Number.isFinite(timeoutMs)) {
      if (timeoutMs <= 0) {
        controller.abort(
          new DOMException(
            `Model discovery timed out after ${timeoutMs}ms`,
            'TimeoutError',
          ),
        );
      } else {
        timer = setTimeout(() => {
          controller.abort(
            new DOMException(
              `Model discovery timed out after ${timeoutMs}ms`,
              'TimeoutError',
            ),
          );
        }, timeoutMs);
        timer.unref?.();
      }
    }

    const abortPromise = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) {
        reject(toAbortError(controller.signal.reason));
        return;
      }
      controller.signal.addEventListener(
        'abort',
        () => reject(toAbortError(controller.signal.reason)),
        { once: true },
      );
    });

    const discoveryPromise = discoverySignalStorage.run(
      controller.signal,
      () => this.getModelList(),
    );
    discoveryPromise.catch(() => {});

    try {
      return await Promise.race([discoveryPromise, abortPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  static getProviderConfigFields(): UIConfigField[] {
    throw new Error('Method not implemented.');
  }
  static getProviderMetadata(): ProviderMetadata {
    throw new Error('Method not Implemented.');
  }
  static parseAndValidate(_raw: any): any {
    /* Static methods can't access class type parameters */
    throw new Error('Method not Implemented.');
  }
}

export type ProviderConstructor<CONFIG> = {
  new (
    id: string,
    name: string,
    config: CONFIG,
    context?: ProviderRuntimeContext,
  ): BaseModelProvider<CONFIG>;
  parseAndValidate(raw: any): CONFIG;
  getProviderConfigFields: () => UIConfigField[];
  getProviderMetadata: () => ProviderMetadata;
};

export const createProviderInstance = <P extends ProviderConstructor<any>>(
  Provider: P,
  id: string,
  name: string,
  rawConfig: unknown,
  context?: ProviderRuntimeContext,
): InstanceType<P> => {
  const cfg = Provider.parseAndValidate(rawConfig);
  return new Provider(id, name, cfg, context) as InstanceType<P>;
};

export default BaseModelProvider;
