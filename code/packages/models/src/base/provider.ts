import type {
  FetchLike,
  Model,
  ModelList,
  ProviderMetadata,
  ProviderRuntimeContext,
  UIConfigField,
} from '../types.js';
import type BaseEmbedding from './embedding.js';
import type BaseLLM from './llm.js';

export abstract class BaseModelProvider<CONFIG = Record<string, any>> {
  constructor(
    protected id: string,
    protected name: string,
    protected config: CONFIG,
    protected context: ProviderRuntimeContext = {},
  ) {}

  protected get fetchFn(): FetchLike {
    return this.context.fetchImpl ?? globalThis.fetch;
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

  abstract getDefaultModels(): Promise<ModelList>;
  abstract getModelList(): Promise<ModelList>;
  abstract loadChatModel(modelName: string): Promise<BaseLLM<any>>;
  abstract loadEmbeddingModel(modelName: string): Promise<BaseEmbedding<any>>;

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
