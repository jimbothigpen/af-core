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
import OllamaEmbedding from './ollamaEmbedding.js';
import OllamaLLM from './ollamaLLM.js';

export interface OllamaConfig {
  baseURL: string;
}

const providerConfigFields: UIConfigField[] = [
  {
    type: 'string',
    name: 'Base URL',
    key: 'baseURL',
    description: 'The base URL for the Ollama',
    required: true,
    placeholder:
      typeof process !== 'undefined' && process.env?.DOCKER
        ? 'http://host.docker.internal:11434'
        : 'http://localhost:11434',
    env: 'OLLAMA_BASE_URL',
    scope: 'server',
  },
];

class OllamaProvider extends BaseModelProvider<OllamaConfig> {
  constructor(
    id: string,
    name: string,
    config: OllamaConfig,
    context?: ProviderRuntimeContext,
  ) {
    super(id, name, config, context);
  }

  async getDefaultModels(): Promise<ModelList> {
    try {
      const baseURL = this.config.baseURL.replace(/\/+$/, '');
      const res = await this.fetchFn(`${baseURL}/api/tags`, {
        method: 'GET',
        headers: {
          'Content-type': 'application/json',
        },
      });

      if (!res.ok) {
        throw new Error(`Ollama API returned HTTP ${res.status}`);
      }

      const data = (await res.json()) as { models?: any[] };

      const models: Model[] = (data.models ?? []).map((m: any) => ({
        name: m.name,
        key: m.model,
      }));

      return {
        embedding: models,
        chat: models,
      };
    } catch (err) {
      if (err instanceof TypeError) {
        throw new Error(
          'Error connecting to Ollama API. Please ensure the base URL is correct and the Ollama server is running.',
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
        'Error Loading Ollama Chat Model. Invalid Model Selected',
      );
    }

    return new OllamaLLM({
      baseURL: this.config.baseURL,
      model: key,
      fetchImpl: this.context.fetchImpl,
    });
  }

  async loadEmbeddingModel(key: string): Promise<BaseEmbedding<any>> {
    const modelList = await this.getModelList();
    const exists = modelList.embedding.find((m) => m.key === key);

    if (!exists) {
      throw new Error(
        'Error Loading Ollama Embedding Model. Invalid Model Selected.',
      );
    }

    return new OllamaEmbedding({
      model: key,
      baseURL: this.config.baseURL,
      fetchImpl: this.context.fetchImpl,
    });
  }

  static override parseAndValidate(raw: any): OllamaConfig {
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
      key: 'ollama',
      name: 'Ollama',
    };
  }
}

export default OllamaProvider;
