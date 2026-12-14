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
import AnthropicLLM from './anthropicLLM.js';

export interface AnthropicConfig {
  apiKey: string;
}

const providerConfigFields: UIConfigField[] = [
  {
    type: 'password',
    name: 'API Key',
    key: 'apiKey',
    description: 'Your Anthropic API key',
    required: true,
    placeholder: 'Anthropic API Key',
    env: 'ANTHROPIC_API_KEY',
    scope: 'server',
  },
];

class AnthropicProvider extends BaseModelProvider<AnthropicConfig> {
  constructor(
    id: string,
    name: string,
    config: AnthropicConfig,
    context?: ProviderRuntimeContext,
  ) {
    super(id, name, config, context);
  }

  async getDefaultModels(): Promise<ModelList> {
    const res = await this.fetchFn(
      'https://api.anthropic.com/v1/models?limit=999',
      {
        method: 'GET',
        headers: {
          'x-api-key': this.config.apiKey,
          'anthropic-version': '2023-06-01',
          'Content-type': 'application/json',
        },
      },
    );

    if (!res.ok) {
      throw new Error(`Failed to fetch Anthropic models: ${res.statusText}`);
    }

    const payload = (await res.json()) as { data?: any[] };
    const data = payload.data ?? [];

    const models: Model[] = data.map((m: any) => ({
      key: m.id,
      name: m.display_name,
    }));

    return {
      embedding: [],
      chat: models,
    };
  }

  async getModelList(): Promise<ModelList> {
    const defaultModels = await this.getDefaultModels();
    const custom = this.getConfiguredCustomModels();

    return {
      embedding: [],
      chat: [...defaultModels.chat, ...custom.chatModels],
    };
  }

  async loadChatModel(key: string): Promise<BaseLLM<any>> {
    const modelList = await this.getModelList();

    const exists = modelList.chat.find((m) => m.key === key);

    if (!exists) {
      throw new Error(
        'Error Loading Anthropic Chat Model. Invalid Model Selected',
      );
    }

    return new AnthropicLLM({
      apiKey: this.config.apiKey,
      model: key,
      baseURL: 'https://api.anthropic.com/v1',
      fetchImpl: this.context.fetchImpl,
      getThinkingLevel: this.context.getThinkingLevel,
    });
  }

  async loadEmbeddingModel(_key: string): Promise<BaseEmbedding<any>> {
    throw new Error('Anthropic provider does not support embedding models.');
  }

  static override parseAndValidate(raw: any): AnthropicConfig {
    if (!raw || typeof raw !== 'object')
      throw new Error('Invalid config provided. Expected object');
    if (!raw.apiKey)
      throw new Error('Invalid config provided. API key must be provided');

    return {
      apiKey: String(raw.apiKey),
    };
  }

  static override getProviderConfigFields(): UIConfigField[] {
    return providerConfigFields;
  }

  static override getProviderMetadata(): ProviderMetadata {
    return {
      key: 'anthropic',
      name: 'Anthropic',
    };
  }
}

export default AnthropicProvider;
