import BaseEmbedding from '../base/embedding.js';
import BaseLLM from '../base/llm.js';
import BaseModelProvider, {
  createProviderInstance,
  type ProviderConstructor,
} from '../base/provider.js';
import type { ModelProviderUISection } from '../types.js';
import AnthropicProvider from './anthropic/index.js';
import AnthropicLLM from './anthropic/anthropicLLM.js';
import GeminiProvider from './gemini/index.js';
import GeminiEmbedding from './gemini/geminiEmbedding.js';
import GeminiLLM from './gemini/geminiLLM.js';
import GroqProvider from './groq/index.js';
import GroqLLM from './groq/groqLLM.js';
import LemonadeProvider from './lemonade/index.js';
import LemonadeEmbedding from './lemonade/lemonadeEmbedding.js';
import LemonadeLLM from './lemonade/lemonadeLLM.js';
import LMStudioProvider from './lmstudio/index.js';
import LMStudioEmbedding from './lmstudio/lmstudioEmbedding.js';
import LMStudioLLM from './lmstudio/lmstudioLLM.js';
import OllamaProvider from './ollama/index.js';
import OllamaEmbedding from './ollama/ollamaEmbedding.js';
import OllamaLLM from './ollama/ollamaLLM.js';
import OpenAIProvider, { normalizeBaseURL, parseCustomHeaders } from './openai/index.js';
import OpenAIEmbedding from './openai/openaiEmbedding.js';
import OpenAILLM from './openai/openaiLLM.js';
import TransformersProvider from './transformers/index.js';
import TransformerEmbedding from './transformers/transformerEmbedding.js';

export const providers: Record<string, ProviderConstructor<any>> = {
  openai: OpenAIProvider,
  ollama: OllamaProvider,
  gemini: GeminiProvider,
  transformers: TransformersProvider,
  groq: GroqProvider,
  lemonade: LemonadeProvider,
  anthropic: AnthropicProvider,
  lmstudio: LMStudioProvider,
};

export const getModelProvidersUIConfigSection = (
  providerMap: Record<string, ProviderConstructor<any>> = providers,
): ModelProviderUISection[] => {
  return Object.entries(providerMap).map(([k, p]) => {
    const configFields = p.getProviderConfigFields();
    const metadata = p.getProviderMetadata();

    return {
      fields: configFields,
      key: k,
      name: metadata.name,
    };
  });
};

export {
  BaseEmbedding,
  BaseLLM,
  BaseModelProvider,
  AnthropicLLM,
  AnthropicProvider,
  GeminiEmbedding,
  GeminiLLM,
  GeminiProvider,
  GroqLLM,
  GroqProvider,
  LemonadeEmbedding,
  LemonadeLLM,
  LemonadeProvider,
  LMStudioEmbedding,
  LMStudioLLM,
  LMStudioProvider,
  normalizeBaseURL,
  OllamaEmbedding,
  OllamaLLM,
  OllamaProvider,
  OpenAIEmbedding,
  OpenAILLM,
  OpenAIProvider,
  parseCustomHeaders,
  TransformerEmbedding,
  TransformersProvider,
  createProviderInstance,
};
export type { ProviderConstructor };

export type { AnthropicConfig } from './anthropic/index.js';
export type { GeminiConfig } from './gemini/index.js';
export type { GroqConfig } from './groq/index.js';
export type { LemonadeConfig } from './lemonade/index.js';
export type { LMStudioConfig } from './lmstudio/index.js';
export type { OllamaConfig } from './ollama/index.js';
export type { OllamaEmbeddingConfig } from './ollama/ollamaEmbedding.js';
export type { OllamaLLMConfig } from './ollama/ollamaLLM.js';
export type { OpenAIConfig } from './openai/index.js';
export type { OpenAIEmbeddingConfig } from './openai/openaiEmbedding.js';
export type { OpenAILLMConfig } from './openai/openaiLLM.js';
export type { TransformersConfig } from './transformers/index.js';
export type {
  FeatureExtractionPipelineLike,
  TransformerConfig,
} from './transformers/transformerEmbedding.js';
