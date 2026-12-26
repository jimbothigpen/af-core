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
import GeminiEmbedding from './geminiEmbedding.js';
import GeminiLLM from './geminiLLM.js';

export interface GeminiConfig {
  apiKey: string;
}

const providerConfigFields: UIConfigField[] = [
  {
    type: 'password',
    name: 'API Key',
    key: 'apiKey',
    description: 'Your Gemini API key',
    required: true,
    placeholder: 'Gemini API Key',
    env: 'GEMINI_API_KEY',
    scope: 'server',
  },
];

class GeminiProvider extends BaseModelProvider<GeminiConfig> {
  constructor(
    id: string,
    name: string,
    config: GeminiConfig,
    context?: ProviderRuntimeContext,
  ) {
    super(id, name, config, context);
  }

  async getDefaultModels(): Promise<ModelList> {
    const res = await this.fetchFn(
      'https://generativelanguage.googleapis.com/v1beta/models',
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.config.apiKey,
        },
      },
    );

    if (!res.ok) {
      throw new Error(`Failed to fetch Gemini models: ${res.statusText}`);
    }

    const data = (await res.json()) as { models?: any[] };

    const defaultEmbeddingModels: Model[] = [];
    const defaultChatModels: Model[] = [];

    (data.models ?? []).forEach((m: any) => {
      const methods: string[] = m.supportedGenerationMethods ?? [];
      if (
        methods.some(
          (genMethod: string) =>
            genMethod === 'embedText' || genMethod === 'embedContent',
        )
      ) {
        defaultEmbeddingModels.push({
          key: m.name,
          name: m.displayName,
        });
      } else if (methods.includes('generateContent')) {
        defaultChatModels.push({
          key: m.name,
          name: m.displayName,
        });
      }
    });

    return {
      embedding: defaultEmbeddingModels,
      chat: defaultChatModels,
    };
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
        'Error Loading Gemini Chat Model. Invalid Model Selected',
      );
    }

    return new GeminiLLM({
      apiKey: this.config.apiKey,
      model: key,
      baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
      fetchImpl: this.context.fetchImpl,
      getThinkingLevel: this.context.getThinkingLevel,
    });
  }

  async loadEmbeddingModel(key: string): Promise<BaseEmbedding<any>> {
    const modelList = await this.getModelList();
    const exists = modelList.embedding.find((m) => m.key === key);

    if (!exists) {
      throw new Error(
        'Error Loading Gemini Embedding Model. Invalid Model Selected.',
      );
    }

    return new GeminiEmbedding({
      apiKey: this.config.apiKey,
      model: key,
      baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
      fetchImpl: this.context.fetchImpl,
    });
  }

  static override parseAndValidate(raw: any): GeminiConfig {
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
      key: 'gemini',
      name: 'Gemini',
    };
  }
}

export default GeminiProvider;
