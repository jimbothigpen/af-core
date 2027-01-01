# Unified Model Interface (`core/ai` + `models`)

## 1. Architecture & Entry Points

`@agent-fabric/core/ai` defines the consumer-facing client interfaces (`ChatModel`, `EmbeddingModel`, `AiClient`, `FallbackLLM`, `Reranker`). `@agent-fabric/models` provides concrete providers (`BaseLLM`, `BaseEmbedding`, `ModelRegistry`, `ModelSlotRunner`, `RerankerClient`, `SystemOneClient`, specialists, PII guard) behind that interface. See [packages/models/README.md](../code/packages/models/README.md) for package exports and installation.

Core adapter entry points (`@agent-fabric/models`):
- `toChatModel(provider: BaseModelProvider<any> | ActiveModelProvider, modelId: string, options?: CoreAdapterOptions): ChatModel`
- `toEmbedder(provider: BaseModelProvider<any> | ActiveModelProvider, modelId: string, options?: CoreAdapterOptions): EmbeddingModel`
- `CoreAdapterOptions`: `{ timeoutMs?: number; signal?: AbortSignal }`

---

## 2. Core Contract (`@agent-fabric/core/ai`)

### 2.1 Request and Reply Types

- **Chat (`ChatModel`)**:
  - `ChatRequest`: `{ model?: string; messages: ChatMessage[]; tools?: ChatToolDefinition[]; temperature?: number; maxTokens?: number; toolChoice?: 'auto' | 'none' | 'required' | { name: string } | { type: 'function'; function: { name: string } }; responseFormat?: { type: 'text' | 'json_object' } | { type: 'json_schema'; name: string; schema: Record<string, unknown>; strict?: boolean }; timeoutMs?: number; signal?: AbortSignal }`
  - `ChatMessage`: `{ role: 'system' | 'user'; content: string } | { role: 'assistant'; content: string | null; toolCalls?: ChatToolCall[] } | { role: 'tool'; content: string; toolCallId: string; name?: string }`
  - `ChatToolCall`: `{ id: string; name: string; arguments: string }` (raw JSON string; in `@agent-fabric/models`, `OpenAILLM` throws `InvalidToolArgumentsError` on malformed tool arguments)
  - `ChatCompletionResult`: `{ model: string; content: string | null; toolCalls: ChatToolCall[]; finishReason: string | null; usage?: TokenUsage; servedBy?: { target: string; model?: string }; raw?: unknown }`
- **Structured Output (`BaseLLM` in `@agent-fabric/models`)**:
  - `generateObject<T>(input: GenerateObjectInput): Promise<T>` and `streamObject<T>(input: GenerateObjectInput): AsyncGenerator<T>` live on `BaseLLM` in `@agent-fabric/models` (not in `@agent-fabric/core/ai`).
- **Embeddings (`EmbeddingModel` / `Embedder`)**:
  - `EmbeddingRequest`: `{ input: string[]; signal?: AbortSignal }`
  - `EmbeddingResult`: `{ model: string; embeddings: number[][]; usage?: { promptTokens: number; totalTokens: number } }`
  - `EmbedOptions`: `{ model?: EmbeddingModel; batchSize?: number; timeoutMs?: number; signal?: AbortSignal }`
  - `EmbedResult`: `{ vectors: Array<number[] | null>; embeddings: Array<{ index: number; vector: number[] }>; errors: Array<{ batch: number; reason: string }>; degraded: boolean }`
  - Defaults: `EMBED_BATCH_SIZE = 16`, `EMBED_TIMEOUT_MS = 90_000`.
- **Client & Discovery (`AiClient`)**:
  - `ProviderConfig`: `{ name?: string; baseUrl?: string; apiKey?: string; headers?: Record<string, string>; timeoutMs?: number; organization?: string; project?: string; defaultModel?: string; defaultEmbeddingModel?: string }`
  - `CreateOpenAiClientOptions`: `Partial<ProviderConfig> & { env?: NodeJS.ProcessEnv; fetch?: typeof fetch; maxRetries?: number }`
  - `AiClientOptions`: `CreateOpenAiClientOptions & { chatModel?: string; embeddingModel?: string }`
  - `AiClient`: `{ readonly provider: ProviderConfig; readonly client: OpenAI; chat(model?: string): ChatModel; embedding(model?: string): EmbeddingModel; listModels(): Promise<ModelInfo[]> }`
  - `ModelInfo`: `{ id: string; created?: number; ownedBy?: string }`

### 2.2 Tool Schema as JSON Schema

- `ChatToolDefinition`: `{ name: string; description?: string; parameters: Record<string, unknown> }` — `parameters` is plain JSON Schema.
- In `@agent-fabric/models`, `Tool.schema` accepts `z.ZodTypeAny | JsonSchema` (`JsonSchema = Record<string, unknown>`), while `GenerateObjectInput.schema` accepts `z.ZodTypeAny`.

### 2.3 Cancellation (`signal`) vs Timeout

- `signal?: AbortSignal` is supported on `ChatRequest`, `EmbeddingRequest`, `EmbedOptions`, `RerankOptions`, and `GenerateObjectInput`.
- **Caller abort (`request.signal?.aborted === true`)**: rethrow immediately, try no other fallback target, and do not record a failure or cooldown.
- **Timeout** (e.g., per-call `AbortSignal.timeout(timeoutMs)` or `isTimeoutError(error)` while `request.signal?.aborted` is `false`): counts as a target failure, records timeout-streak backoff, and fails over to the next target.

### 2.4 Token Usage (`usage`)

- `TokenUsage`: `{ promptTokens?: number; completionTokens?: number; totalTokens?: number }`
- **Invariant:** `usage` and its fields are `undefined` when unknown — never fabricated as `0`.

### 2.5 Stream Events & `servedBy`

- `ChatModel.stream?(request: ChatRequest): AsyncIterable<ChatStreamChunk>`
- `ChatStreamChunk`: `{ contentDelta?: string; toolCallDeltas?: Array<{ index: number; id?: string; name?: string; argumentsDelta?: string }>; finishReason?: string; usage?: TokenUsage; servedBy?: { target: string; model?: string } }`
- **Failover rule:** `FallbackLLM.stream()` may fail over to the next target only before any chunk has been yielded (`!emittedAny`). Once a chunk is emitted, any subsequent error is rethrown immediately.
- `FallbackLLM` sets `servedBy: { target, model }` on `ChatCompletionResult` and emits a final metadata-only chunk with `servedBy` after `stream()` completes (including empty streams).

### 2.6 Roles with Ordered Fallback (`defineRoleCatalogue` & `defineServiceRoles`)

- `defineRoleCatalogue` (`@agent-fabric/core/ai`):
  - **Settings precedence:** saved settings (`RoleSettingsStore.get`) win over environment variables (`AF_<SVC>_ROLE_<ROLE>`).
  - Supports ordered targets (`RoleSlotTarget[]`, `providerId::modelKey`), per-target `timeoutMs`, and `defaultFailOpen?: boolean` on `RoleCatalogueEntry` (`failOpen: boolean` on `RoleSlot`: when `true`, falls back to `defaultModel`; when `false`, throws `AllTargetsFailedError` when targets fail).
  - `resolveRole()` feeds targets into `createFallbackLLM` with `CooldownTracker` / `TargetCircuitBreaker` (`TRANSIENT_COOLDOWN_MS = 5_000`, `HARD_COOLDOWN_MS = 180_000`, `HARD_FAILURE_THRESHOLD = 3`, timeout streak backoff from 5s doubling to 180s, and `FallbackFailureEvent` via `onFallback`).
- `defineServiceRoles` (`@agent-fabric/core/ai`):
  - Gives `AF_<SVC>_ROLE_<ROLE>` environment variables precedence over `RoleConfigSource.get`. `resolveTargets(role)` parses comma-separated `providerId::modelKey` or `modelKey` chains in order.
- `@agent-fabric/models` (`slotRunner.ts`):
  - Exports `RoleTarget`, `RoleSlotConfig`, `RoleCircuitBreaker` (extends `TargetCircuitBreaker`), `ModelSlotRunner`, `EndpointResolver`, `ResolvedGatewayEndpoint`, `GatewayEndpointResolverOptions`, `ModelSlotRunnerContext`, and `LlamaSlotLoad`.

### 2.7 Rerank Time Budget

- `@agent-fabric/core/ai` (`Reranker`, `RerankOptions`, `RerankItem`, `RerankResult`, `RerankEndpoint`):
  - Rerank models only: `createReranker` takes a `/rerank` model (`RerankEndpoint`); a chat model is never asked to rank.
  - `MAX_RERANK_DOCS = 16`, `MAX_RERANK_DOC_CHARS = 450`, `RERANK_SKIP_THRESHOLD = 3`, `RERANK_TIMEOUT_MS = 35_000`.
  - `RerankOptions.budgetMs?: number` bounds the total call. When spent, the reranker returns the input documents in original order with `reranked: false`, `skipped: false`, `failOpen: true`, and `reason: 'busy'`, and aborts the in-flight model signal.
  - `RerankResult.reranked?: boolean` is `true` when the model reordered the documents and `false` when skipped, failed open, or out of budget.
  - Fail-open on model errors, timeouts, and budget expiry: returns original order with `reranked: false` and `reason` (`'too_few_candidates' | 'no_model' | 'busy' | 'failed' | 'unsupported_model' | (string & {})`). Caller `AbortSignal` cancellation still rejects.
- `@agent-fabric/models` (`RerankerClient`, `RerankerClientOptions`, `RerankerTargetsOptions`, `RerankRequest`, `RerankCallOptions`):
  - Calls `POST /rerank` with the same defaults (`MAX_RERANK_DOCS`, `MAX_RERANK_DOC_CHARS`, `RERANK_SKIP_THRESHOLD`, `RERANK_TIMEOUT_MS`) and fail-open contract (`failOpen: true` with original order on HTTP, network, timeout, abort, or parse errors). An answer without a single valid score counts as failed; documents without a score come last, in input order. Supports `targets` with opt-in `raceFreeTargets`, `maxQueue`, `queueMs`, and prompt caller `AbortSignal` cancellation.

---

## 3. Complete Exported Type Inventory

### 3.1 `@agent-fabric/core/ai` (`code/packages/core/src/ai/index.ts`)

| Module | Exported Types |
|---|---|
| `client.ts` | `TokenUsage`, `ChatToolCall`, `ChatToolDefinition`, `ChatMessage`, `ChatRequest`, `ChatCompletionResult`, `ChatStreamChunk`, `ChatModel`, `EmbeddingRequest`, `EmbeddingResult`, `EmbeddingModel`, `ModelInfo`, `ProviderConfig`, `CreateOpenAiClientOptions`, `AiClientOptions`, `AiClient` |
| `retryAfter.ts` | `CooldownKind`, `CooldownDecision`, `ComputeCooldownInput`, `CooldownTrackerOptions` |
| `roles.ts` | `RoleConfigSource`, `DefineServiceRolesOptions`, `RoleTarget`, `ServiceRoles<Role>` |
| `roleSettings.ts` | `RoleSlotTarget`, `RoleSlot`, `RoleCatalogueEntry`, `RoleSettingsStore`, `ResolveRoleOptions`, `DefineRoleCatalogueOptions`, `RoleCatalogue` |
| `fallback.ts` | `FallbackTarget`, `FallbackLlmOptions`, `FallbackFailureEvent`, `FallbackCandidateFailureHandler`, `TargetCircuitBreakerOptions` |
| `reranker.ts` | `RerankOptions`, `RerankItem`, `RerankResult`, `Reranker` |
| `embeddings.ts` | `EmbedOptions`, `EmbedResult`, `Embedder` |

### 3.2 `@agent-fabric/models` (`code/packages/models/src/index.ts`)

| Module | Exported Types |
|---|---|
| `types.ts` | `FetchLike`, `ThinkingLevel`, `ToolCall`, `SystemMessage`, `AssistantMessage`, `UserMessage`, `ToolMessage`, `ChatTurnMessage`, `Message`, `ChatMessage`, `DocumentChunk`, `Chunk`, `BaseUIConfigField`, `StringUIConfigField`, `SelectUIConfigFieldOptions`, `SelectUIConfigField`, `PasswordUIConfigField`, `TextareaUIConfigField`, `SwitchUIConfigField`, `UIConfigField`, `Model`, `ModelList`, `DiscoverOptions`, `ProviderStatus`, `ProviderMetadata`, `MinimalProvider`, `ModelWithProvider`, `ModelProviderUISection`, `ConfigModelProvider`, `ChatToolChoice`, `ChatResponseFormat`, `GenerateOptions`, `JsonSchema`, `Tool`, `GenerateTextInput`, `GenerateTextOutput`, `StreamTextOutput`, `GenerateObjectInput`, `GenerateObjectOutput<T>`, `StreamObjectOutput<T>`, `ProviderRuntimeContext` |
| `base/provider.ts` | `ProviderConstructor` |
| `providers/index.ts` | `AnthropicConfig`, `FeatureExtractionPipelineLike`, `GeminiConfig`, `GroqConfig`, `LemonadeConfig`, `LMStudioConfig`, `OllamaConfig`, `OllamaEmbeddingConfig`, `OllamaLLMConfig`, `OpenAIConfig`, `OpenAIEmbeddingConfig`, `OpenAILLMConfig`, `TransformerConfig`, `TransformersConfig` |
| `registry.ts` | `ActiveModelProvider`, `ModelRegistryCache`, `ModelRegistryOptions` |
| `slotRunner.ts` | `RoleTarget`, `RoleSlotConfig`, `ResolvedGatewayEndpoint`, `LlamaSlotLoad`, `EndpointResolver`, `ModelSlotRunnerContext`, `GatewayEndpointResolverOptions` |
| `specialists.ts` | `SpeechSynthesisResult`, `SpeechTranscriptionResult` |
| `piiGuard.ts` | `PiiScrubResult` |
| `systemOne.ts` | `SystemOneAnswersResponse`, `SystemOneCallOptions`, `SystemOneClientOptions`, `SystemOneDecision`, `SystemOneErrorCode`, `SystemOneNoulAnswer`, `SystemOneQuestion`, `SystemOneRequest` |
| `reranker.ts` | `RerankCallOptions`, `RerankItem`, `RerankRequest`, `RerankResult`, `RerankerClientOptions` |
| `coreAdapter.ts` | `CoreAdapterOptions` |

---

## 4. Text & Similarity Helpers (`@agent-fabric/core/ai`)

- `getTokenCount(text: string): number` — `cl100k_base` token count (falls back to `Math.ceil(text.length / 4)`).
- `splitText(text: string, maxTokens = 512, overlapTokens = 64): string[]` — sentence-aware chunking bounded by `maxTokens` with `overlapTokens` overlap.
- `computeSimilarity(a: number[], b: number[]): number` — cosine similarity between two vectors.

---

## 5. Unified Fallback Engine

- `FallbackLLM` accepts ordered `targets` plus optional `fallbackLlm`; nested `FallbackLLM` chains are flattened. Healthy targets retain configured order; when every circuit is open, `complete()` can wait up to `maxWaitMs` for the earliest cooldown or try all targets, and `stream()` tries all targets.
- `status()` returns detached per-target cooldown snapshots and `onFallback` receives `FallbackFailureEvent`.
- `ModelSlotRunner` retains its public functions and flag-gated `/slots` probing (`enableSlotProbing`, default `true`, with a 10-minute unsupported-endpoint cache) while delegating failover and cooldowns to `@agent-fabric/core/ai`.
