import BaseEmbedding from '../../base/embedding.js';
import BaseLLM from '../../base/llm.js';
import BaseModelProvider from '../../base/provider.js';
import type {
  Model,
  ModelList,
  ProviderMetadata,
  ProviderRuntimeContext,
  UIConfigField,
} from '../../types.js';
import LMStudioEmbedding from './lmstudioEmbedding.js';
import LMStudioLLM from './lmstudioLLM.js';

export interface LMStudioConfig {
  baseURL: string;
}

const providerConfigFields: UIConfigField[] = [
  {
    type: 'string',
    name: 'Base URL',
    key: 'baseURL',
    description: 'The base URL for LM Studio server',
    required: true,
    placeholder: 'http://localhost:1234',
    env: 'LM_STUDIO_BASE_URL',
    scope: 'server',
  },
];

class LMStudioProvider extends BaseModelProvider<LMStudioConfig> {
  constructor(
    id: string,
    name: string,
    config: LMStudioConfig,
    context?: ProviderRuntimeContext,
  ) {
    super(id, name, config, context);
  }

  private normalizeBaseURL(url: string): string {
    const trimmed = url.trim().replace(/\/+$/, '');
    return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`;
  }

  async getDefaultModels(): Promise<ModelList> {
    try {
      const baseURL = this.normalizeBaseURL(this.config.baseURL);

      const res = await this.fetchFn(`${baseURL}/models`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      });

      if (!res.ok) {
        throw new Error(`LM Studio API returned HTTP ${res.status}`);
      }

      const data = (await res.json()) as { data?: any[] };

      const models: Model[] = (data.data ?? []).map((m: any) => ({
        name: m.id,
        key: m.id,
      }));

      return {
        embedding: models,
        chat: models,
      };
    } catch (err) {
      if (err instanceof TypeError) {
        throw new Error(
          'Error connecting to LM Studio. Please ensure the base URL is correct and the LM Studio server is running.',
        );
      }

      throw err;
    }
  }

  async getModelList(): Promise<ModelList> {
    const defaultModels = await this.getDefaultModels();
    const custom = this.getConfiguredCustomModels();

    return {
      embedding: [...defaultModels.embedding, ...custom.embeddingModels],
      chat: [...defaultModels.chat, ...custom.chatModels],
    };
  }

  async loadChatModel(key: string): Promise<BaseLLM<any>> {
    const modelList = await this.getModelList();

    const exists = modelList.chat.find((m) => m.key === key);

    if (!exists) {
      throw new Error(
        'Error Loading LM Studio Chat Model. Invalid Model Selected',
      );
    }

    return new LMStudioLLM({
      apiKey: 'lm-studio',
      model: key,
      baseURL: this.normalizeBaseURL(this.config.baseURL),
      fetchImpl: this.context.fetchImpl,
      getThinkingLevel: this.context.getThinkingLevel,
    });
  }

  async loadEmbeddingModel(key: string): Promise<BaseEmbedding<any>> {
    const modelList = await this.getModelList();
    const exists = modelList.embedding.find((m) => m.key === key);

    if (!exists) {
      throw new Error(
        'Error Loading LM Studio Embedding Model. Invalid Model Selected.',
      );
    }

    return new LMStudioEmbedding({
      apiKey: 'lm-studio',
      model: key,
      baseURL: this.normalizeBaseURL(this.config.baseURL),
      fetchImpl: this.context.fetchImpl,
    });
  }

  static override parseAndValidate(raw: any): LMStudioConfig {
    if (!raw || typeof raw !== 'object')
      throw new Error('Invalid config provided. Expected object');
    if (!raw.baseURL)
      throw new Error('Invalid config provided. Base URL must be provided');

    return {
      baseURL: String(raw.baseURL),
    };
  }

  static override getProviderConfigFields(): UIConfigField[] {
    return providerConfigFields;
  }

  static override getProviderMetadata(): ProviderMetadata {
    return {
      key: 'lmstudio',
      name: 'LM Studio',
    };
  }
}

export default LMStudioProvider;
