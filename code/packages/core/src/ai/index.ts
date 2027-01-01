/**
 * `@agent-fabric/core/ai` — provider-agnostic AI client (docs/ARCHITECTURE.md §2.6).
 *
 * - `createAiClient` / `createOpenAiClient`: OpenAI-compatible client built from
 *   `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `OPENAI_CUSTOM_HEADERS`, with
 *   `/models` discovery and encrypted provider keys.
 * - `defineServiceRoles`: per-service role subsets bound via
 *   `AF_<SVC>_ROLE_<ROLE>` or `app_config`.
 * - `FallbackLLM`: ordered target list with `Retry-After` backoff
 *   (`5s` transient / `180s` hard circuit cooldown).
 * - `createReranker` / `createEmbedder`: shared-GPU guardrails (fail-open).
 */

export {
  DEFAULT_REQUEST_TIMEOUT_MS,
  OpenAiChatModel,
  OpenAiEmbeddingModel,
  createAiClient,
  createOpenAiClient,
  discoverModels,
  parseCustomHeaders,
  resolveProviderConfig,
  resolveProviderKey,
  StreamIncompleteError,
  watchForDone,
} from './client.js';
export type {
  AiClient,
  AiClientOptions,
  ChatCompletionResult,
  ChatMessage,
  ChatModel,
  ChatRequest,
  ChatStreamChunk,
  ChatToolCall,
  ChatToolDefinition,
  CreateOpenAiClientOptions,
  EmbeddingModel,
  EmbeddingRequest,
  EmbeddingResult,
  ModelInfo,
  ProviderConfig,
  TokenUsage,
} from './client.js';

export {
  HARD_COOLDOWN_MS,
  HARD_FAILURE_THRESHOLD,
  TRANSIENT_COOLDOWN_MS,
  CooldownTracker,
  computeCooldown,
  getErrorStatus,
  getRetryAfterMs,
  isSaturationStatus,
  parseRetryAfter,
} from './retryAfter.js';
export type { CooldownDecision, CooldownKind, CooldownTrackerOptions, ComputeCooldownInput } from './retryAfter.js';

export {
  RoleNotConfiguredError,
  defineServiceRoles,
  parseRoleTargets,
  roleEnvSuffix,
  roleEnvVar,
  serviceEnvPrefix,
} from './roles.js';
export type { DefineServiceRolesOptions, RoleConfigSource, RoleTarget, ServiceRoles } from './roles.js';

export { defineRoleCatalogue, formatTargets, parseTargets } from './roleSettings.js';
export type {
  DefineRoleCatalogueOptions,
  ResolveRoleOptions,
  RoleCatalogue,
  RoleCatalogueEntry,
  RoleSettingsStore,
  RoleSlot,
  RoleSlotSource,
  RoleSlotTarget,
} from './roleSettings.js';

export { MODEL_ROLE_CATEGORY_LABELS, STANDARD_MODEL_ROLES, defineModelRoles } from './standardRoles.js';
export type { DefineModelRolesOptions, ModelRoleCategory, StandardModelRoleKey } from './standardRoles.js';

export {
  AllTargetsFailedError,
  FallbackCandidateSkippedError,
  FallbackLLM,
  TargetCircuitBreaker,
  createFallbackLLM,
  extractTargetCooldownMs,
  filterAvailableTargets,
  isTimeoutError,
  runFallbackCandidates,
} from './fallback.js';
export type {
  FallbackCandidateFailureHandler,
  FallbackFailureEvent,
  FallbackLlmOptions,
  FallbackTarget,
  TargetCircuitBreakerOptions,
} from './fallback.js';

export {
  MAX_RERANK_DOCS,
  MAX_RERANK_DOC_CHARS,
  RERANK_SKIP_THRESHOLD,
  RERANK_TIMEOUT_MS,
  createReranker,
} from './reranker.js';
export type { RerankEndpoint, RerankItem, RerankOptions, RerankResult, Reranker } from './reranker.js';

export { EMBED_BATCH_SIZE, EMBED_TIMEOUT_MS, createEmbedder } from './embeddings.js';
export type { EmbedOptions, EmbedResult, Embedder } from './embeddings.js';

export { getTokenCount, splitText } from './text.js';
export { computeSimilarity } from './similarity.js';

export {
  PII_GUARD_SYSTEM_PROMPT,
  PiiUnavailableError,
  createPiiRestorer,
  parsePiiGuardReply,
  piiRestoreMapping,
} from './piiRestore.js';
export type { PiiGuardReply, PiiRestorer, PiiStreamRestorer } from './piiRestore.js';
