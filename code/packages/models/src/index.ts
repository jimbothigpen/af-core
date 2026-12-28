export * from './types.js';

export { default as BaseEmbedding } from './base/embedding.js';
export { default as BaseLLM } from './base/llm.js';
export {
  default as BaseModelProvider,
  createProviderInstance,
} from './base/provider.js';
export type { ProviderConstructor } from './base/provider.js';

export { InvalidToolArgumentsError, StreamIncompleteError } from './providers/openai/openaiLLM.js';

export {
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
  OllamaEmbedding,
  OllamaLLM,
  OllamaProvider,
  OpenAIEmbedding,
  OpenAILLM,
  OpenAIProvider,
  TransformerEmbedding,
  TransformersProvider,
  getModelProvidersUIConfigSection,
  normalizeBaseURL,
  parseCustomHeaders,
  providers,
} from './providers/index.js';
export type {
  AnthropicConfig,
  FeatureExtractionPipelineLike,
  GeminiConfig,
  GroqConfig,
  LemonadeConfig,
  LMStudioConfig,
  OllamaConfig,
  OllamaEmbeddingConfig,
  OllamaLLMConfig,
  OpenAIConfig,
  OpenAIEmbeddingConfig,
  OpenAILLMConfig,
  TransformerConfig,
  TransformersConfig,
} from './providers/index.js';

export {
  ModelRegistry,
  createInMemoryRegistryCache,
} from './registry.js';
export type {
  ActiveModelProvider,
  ModelRegistryCache,
  ModelRegistryOptions,
} from './registry.js';

export {
  ModelSlotRunner,
  RoleCircuitBreaker,
  circuitKey,
  createGatewayEndpointResolver,
  createHttpStatusError,
  extractCooldownMsFromError,
  parseRetryAfterMs,
  parseRoleTargetsEnv,
  resolveSlotRunner,
} from './slotRunner.js';
export type {
  EndpointResolver,
  GatewayEndpointResolverOptions,
  LlamaSlotLoad,
  ModelSlotRunnerContext,
  ResolvedGatewayEndpoint,
  RoleSlotConfig,
  RoleTarget,
} from './slotRunner.js';

export {
  extractTextWithOcr,
  sanitizeSpeechText,
  synthesizeSpeech,
  transcribeAudio,
  transcribeAudioWithStt,
} from './specialists.js';
export type {
  SpeechSynthesisResult,
  SpeechTranscriptionResult,
} from './specialists.js';

export { PiiUnavailableError, scrubPii } from './piiGuard.js';
export type { PiiScrubResult } from './piiGuard.js';

export {
  SystemOneClient,
  SystemOneError,
  askSystemOne,
  decideSystemOne,
} from './systemOne.js';
export type {
  SystemOneAnswersResponse,
  SystemOneCallOptions,
  SystemOneClientOptions,
  SystemOneDecision,
  SystemOneErrorCode,
  SystemOneNoulAnswer,
  SystemOneQuestion,
  SystemOneRequest,
} from './systemOne.js';

export {
  MAX_RERANK_DOC_CHARS,
  MAX_RERANK_DOCS,
  RERANK_SKIP_THRESHOLD,
  RERANK_TIMEOUT_MS,
  RerankerClient,
  rerankDocuments,
} from './reranker.js';
export type {
  RerankCallOptions,
  RerankItem,
  RerankRequest,
  RerankResult,
  RerankerClientOptions,
  RerankerTargetsOptions,
  RerankTarget,
} from './reranker.js';

export { toChatModel, toEmbedder } from './coreAdapter.js';
export type { CoreAdapterOptions } from './coreAdapter.js';

export { buildModelRoleOpenApiRoutes, createModelRoleRoutes } from './modelRoleRoutes.js';
export type { ModelRoleRoutesOptions, ModelRoleTestResult } from './modelRoleRoutes.js';

export {
  buildProviderOpenApiRoutes,
  createConfigManagerProviderStore,
  createProviderHandlers,
  createProviderRoutes,
  handleAddProviderModel,
  handleCreateProvider,
  handleListProviders,
  handleRemoveProvider,
  handleRemoveProviderModel,
  handleUpdateProvider,
} from './providerRoutes.js';
export type {
  ConfigManagerProviderStoreOptions,
  ProviderAuthorize,
  ProviderHandlers,
  ProviderListResponsePayload,
  ProviderOpenApiOptions,
  ProviderRouteAction,
  ProviderRouteItem,
  ProviderRoutesAuditSink,
  ProviderRoutesOptions,
  ProviderTypeRouteItem,
} from './providerRoutes.js';
