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
import OpenAIEmbedding from './openaiEmbedding.js';
import OpenAILLM, { InvalidToolArgumentsError } from './openaiLLM.js';

export { InvalidToolArgumentsError };

export interface OpenAIConfig {
  apiKey: string;
  baseURL: string;
  customHeaders?: string;
}

const OFFICIAL_OPENAI_BASE_URL = 'https://api.openai.com/v1';

const defaultChatModels: Model[] = [
  { name: 'GPT-3.5 Turbo', key: 'gpt-3.5-turbo' },
  { name: 'GPT-4', key: 'gpt-4' },
  { name: 'GPT-4 turbo', key: 'gpt-4-turbo' },
  { name: 'GPT-4 omni', key: 'gpt-4o' },
  { name: 'GPT-4o (2024-05-13)', key: 'gpt-4o-2024-05-13' },
  { name: 'GPT-4 omni mini', key: 'gpt-4o-mini' },
  { name: 'GPT 4.1 nano', key: 'gpt-4.1-nano' },
  { name: 'GPT 4.1 mini', key: 'gpt-4.1-mini' },
  { name: 'GPT 4.1', key: 'gpt-4.1' },
  { name: 'GPT 5 nano', key: 'gpt-5-nano' },
  { name: 'GPT 5', key: 'gpt-5' },
  { name: 'GPT 5 Mini', key: 'gpt-5-mini' },
  { name: 'GPT 5 Pro', key: 'gpt-5-pro' },
  { name: 'GPT 5.1', key: 'gpt-5.1' },
  { name: 'GPT 5.2', key: 'gpt-5.2' },
  { name: 'GPT 5.2 Pro', key: 'gpt-5.2-pro' },
  { name: 'o1', key: 'o1' },
  { name: 'o3', key: 'o3' },
  { name: 'o3 Mini', key: 'o3-mini' },
  { name: 'o4 Mini', key: 'o4-mini' },
];

const defaultEmbeddingModels: Model[] = [
  { name: 'Text Embedding 3 Small', key: 'text-embedding-3-small' },
  { name: 'Text Embedding 3 Large', key: 'text-embedding-3-large' },
];

const providerConfigFields: UIConfigField[] = [
  {
    type: 'password',
    name: 'API Key',
    key: 'apiKey',
    description: 'Your OpenAI or OpenAI-compatible gateway API key',
    required: true,
    placeholder: 'OpenAI API Key',
    env: 'OPENAI_API_KEY',
    scope: 'server',
  },
  {
    type: 'string',
    name: 'Base URL',
    key: 'baseURL',
    description: 'The base URL for the OpenAI or OpenAI-compatible API',
    required: true,
    placeholder: 'https://api.openai.com/v1',
    default: OFFICIAL_OPENAI_BASE_URL,
    env: 'OPENAI_BASE_URL',
    scope: 'server',
  },
  {
    type: 'string',
    name: 'Custom Headers (JSON)',
    key: 'customHeaders',
    description:
      'Optional JSON object of additional HTTP headers (e.g. {"X-App-Name": "agent-fabric"})',
    required: false,
    placeholder: '{"X-Custom-Header": "value"}',
    default: '',
    env: 'OPENAI_CUSTOM_HEADERS',
    scope: 'server',
  },
];

export function normalizeBaseURL(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function parseCustomHeaders(
  raw?: string,
): Record<string, string> | undefined {
  if (!raw || raw.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error('Invalid custom headers: expected a JSON object', {
      cause: err,
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid custom headers: expected a JSON object');
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (k.trim() && v !== undefined && v !== null) {
      headers[k.trim()] = String(v);
    }
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

function isLikelyEmbeddingModel(id: string): boolean {
  return /(embed|bge-|e5-|nomic-embed|text-embedding|voyage-|jina-embed|mxbai-embed)/i.test(
    id,
  );
}

function dedupeModels(models: Model[]): Model[] {
  const seen = new Set<string>();
  const out: Model[] = [];
  for (const m of models) {
    if (!m?.key || seen.has(m.key)) continue;
    seen.add(m.key);
    out.push(m);
  }
  return out;
}

class OpenAIProvider extends BaseModelProvider<OpenAIConfig> {
  constructor(
    id: string,
    name: string,
    config: OpenAIConfig,
    context?: ProviderRuntimeContext,
  ) {
    super(id, name, config, context);
    parseCustomHeaders(config.customHeaders);
  }

  private getNormalizedBaseURL(): string {
    return normalizeBaseURL(this.config.baseURL || OFFICIAL_OPENAI_BASE_URL);
  }

  private getDefaultHeaders(): Record<string, string> | undefined {
    return parseCustomHeaders(this.config.customHeaders);
  }

  async getDefaultModels(): Promise<ModelList> {
    const baseURL = this.getNormalizedBaseURL();
    if (baseURL === OFFICIAL_OPENAI_BASE_URL) {
      return {
        embedding: defaultEmbeddingModels,
        chat: defaultChatModels,
      };
    }

    // Auto-discover models from OpenAI-compatible endpoints (e.g. vLLM, LiteLLM, custom gateways)
    try {
      const headers: Record<string, string> = {
        ...(this.getDefaultHeaders() || {}),
      };
      if (this.config.apiKey && this.config.apiKey !== 'not-needed') {
        headers['Authorization'] = `Bearer ${this.config.apiKey}`;
      }

      const res = await this.fetchFn(`${baseURL}/models`, {
        headers,
        signal: AbortSignal.timeout(8000),
      });

      if (!res.ok) {
        console.warn(
          `OpenAI-compatible /models discovery at ${baseURL} returned HTTP ${res.status}`,
        );
        return { embedding: [], chat: [] };
      }

      const payload = (await res.json()) as { data?: unknown[] } | unknown[];
      const rawModels: any[] = Array.isArray((payload as any)?.data)
        ? (payload as any).data
        : Array.isArray(payload)
          ? payload
          : [];

      const chat: Model[] = [];
      const embedding: Model[] = [];

      for (const item of rawModels) {
        const id = typeof item === 'string' ? item : item?.id;
        if (!id || typeof id !== 'string') continue;
        const modelEntry: Model = { name: item?.name || id, key: id };

        if (isLikelyEmbeddingModel(id)) {
          embedding.push(modelEntry);
        } else {
          chat.push(modelEntry);
        }
      }

      return {
        chat: dedupeModels(chat),
        embedding: dedupeModels(embedding),
      };
    } catch (err) {
      console.warn(
        `OpenAI-compatible /models discovery failed for ${baseURL}:`,
        err instanceof Error ? err.message : err,
      );
      return { embedding: [], chat: [] };
    }
  }

  async getModelList(): Promise<ModelList> {
    const defaultModels = await this.getDefaultModels();
    const custom = this.getConfiguredCustomModels();

    return {
      embedding: dedupeModels([
        ...defaultModels.embedding,
        ...custom.embeddingModels,
      ]),
      chat: dedupeModels([...defaultModels.chat, ...custom.chatModels]),
    };
  }

  async loadChatModel(key: string): Promise<BaseLLM<any>> {
    const modelList = await this.getModelList();

    const exists = modelList.chat.find((m) => m.key === key);

    if (!exists) {
      throw new Error(
        `Error Loading OpenAI Chat Model. Invalid Model Selected: ${key}`,
      );
    }

    return new OpenAILLM({
      apiKey: this.config.apiKey || 'not-needed',
      model: key,
      baseURL: this.getNormalizedBaseURL(),
      defaultHeaders: this.getDefaultHeaders(),
      fetchImpl: this.context.fetchImpl,
      getThinkingLevel: this.context.getThinkingLevel,
    });
  }

  async loadEmbeddingModel(key: string): Promise<BaseEmbedding<any>> {
    const modelList = await this.getModelList();
    const exists = modelList.embedding.find((m) => m.key === key);

    if (!exists) {
      throw new Error(
        `Error Loading OpenAI Embedding Model. Invalid Model Selected: ${key}`,
      );
    }

    return new OpenAIEmbedding({
      apiKey: this.config.apiKey || 'not-needed',
      model: key,
      baseURL: this.getNormalizedBaseURL(),
      defaultHeaders: this.getDefaultHeaders(),
      fetchImpl: this.context.fetchImpl,
    });
  }

  static override parseAndValidate(raw: any): OpenAIConfig {
    if (!raw || typeof raw !== 'object')
      throw new Error('Invalid config provided. Expected object');
    if (!raw.baseURL)
      throw new Error('Invalid config provided. Base URL must be provided');
    if (
      !raw.apiKey &&
      normalizeBaseURL(String(raw.baseURL)) === OFFICIAL_OPENAI_BASE_URL
    )
      throw new Error(
        'Invalid config provided. API key must be provided for official OpenAI API',
      );

    const customHeaders = raw.customHeaders
      ? String(raw.customHeaders)
      : undefined;
    parseCustomHeaders(customHeaders);

    return {
      apiKey: raw.apiKey ? String(raw.apiKey) : 'not-needed',
      baseURL: normalizeBaseURL(String(raw.baseURL)),
      customHeaders,
    };
  }

  static override getProviderConfigFields(): UIConfigField[] {
    return providerConfigFields;
  }

  static override getProviderMetadata(): ProviderMetadata {
    return {
      key: 'openai',
      name: 'OpenAI',
    };
  }
}

export default OpenAIProvider;
