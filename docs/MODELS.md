# Unified Model Interface (`core/ai` + `models`)

**Status:** Design specification for `core-401` (pending coordinator approval before `core-402`).

## 1. Decision

Keep `@agent-fabric/core/ai`'s client interface (`ChatModel`, `EmbeddingModel`, `AiClient`, `FallbackLLM`, `Reranker`) as the single consumer-facing contract. `@agent-fabric/models` providers (`BaseLLM`, `BaseEmbedding`, `ModelRegistry`, `ModelSlotRunner`, `RerankerClient`, `SystemOneClient`, specialists, PII guard) sit **behind** this interface so services do not maintain separate `fallbackLLM.ts` / `chatModel.ts` / `roles.ts` bridges.

---

## 2. Core Contract (`@agent-fabric/core/ai`)

### 2.1 Request and Reply Types

- **Chat (`ChatModel`)**:
  - `ChatRequest`: `{ model?: string; messages: ChatMessage[]; tools?: ChatToolDefinition[]; toolChoice?: 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } }; responseFormat?: { type: 'text' | 'json_object' }; temperature?: number; maxTokens?: number; timeoutMs?: number; signal?: AbortSignal }`
  - `ChatMessage`: `{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string | null; name?: string; toolCallId?: string; toolCalls?: ChatToolCall[] }`
  - `ChatToolCall`: `{ id: string; name: string; arguments: string }` (raw JSON string; parsed/validated at tool-execution boundary)
  - `ChatCompletionResult`: `{ content: string | null; toolCalls: ChatToolCall[]; finishReason: string | null; usage?: TokenUsage; raw?: unknown }`
- **Embeddings (`EmbeddingModel` / `Embedder`)**:
  - `EmbeddingRequest`: `{ model?: string; input: string | string[]; timeoutMs?: number; signal?: AbortSignal }`
  - `EmbeddingResult`: `{ embeddings: number[][]; usage?: TokenUsage }`
  - `EmbedOptions`: `{ model?: EmbeddingModel; batchSize?: number; timeoutMs?: number; signal?: AbortSignal }`
  - `EmbedResult`: `{ embeddings: number[][]; totalTokens?: number; failedIndices?: number[] }`
- **Client & Discovery (`AiClient`)**:
  - `ProviderConfig`: `{ baseURL: string; apiKey: string; customHeaders: Record<string, string>; timeoutMs: number }`
  - `CreateOpenAiClientOptions`: `Partial<ProviderConfig> & { env?: NodeJS.ProcessEnv; fetch?: typeof fetch }`
  - `AiClientOptions`: `CreateOpenAiClientOptions & { chatModel?: string; embeddingModel?: string }`
  - `AiClient`: `{ openai: OpenAI; chat(model?: string): ChatModel; embedding(model?: string): EmbeddingModel; discoverModels(): Promise<ModelInfo[]> }`
  - `ModelInfo`: `{ id: string; ownedBy?: string }`

### 2.2 Tool Schema as JSON Schema

- `ChatToolDefinition`: `{ name: string; description?: string; parameters: Record<string, unknown> }` — **`parameters` is plain JSON Schema** (not a Zod instance), avoiding Zod version coupling across callers and `core/mcp`.
- Behind the boundary, `models` providers that use `Tool` (`{ name: string; description: string; schema: z.ZodObject<any> }`) or `GenerateObjectInput` (`{ schema: z.ZodTypeAny; messages: Message[]; options?: GenerateOptions }`) convert JSON Schema <-> Zod (e.g. `jsonSchemaToZodObject`) and parse/stringify `ChatToolCall.arguments` <-> `ToolCall.arguments`.

### 2.3 Cancellation (`signal`)

- `signal?: AbortSignal` is first-class on `ChatRequest`, `EmbeddingRequest`, `EmbedOptions`, and `RerankOptions`.
- Providers forward `signal` to `fetch` / underlying HTTP SDKs.
- `FallbackLLM` checks `request.signal?.throwIfAborted()` **before each target attempt** so a cancelled caller never cascades through remaining fallback targets.
- Note: `@agent-fabric/models`'s `GenerateTextInput` / `GenerateObjectInput` currently omit `signal` and rely on `timeoutMs`; the `core-402`+ adapter/provider updates must thread `AbortSignal` through `BaseLLM` / `FetchLike`.

### 2.4 Token Usage (`usage`)

- `TokenUsage`: `{ promptTokens?: number; completionTokens?: number; totalTokens?: number }`
- **Invariant:** `usage` (and its fields) MUST be **`undefined` when unknown — never `0`**. Fabricating `0` masks missing telemetry and breaks token-budget accounting.

### 2.5 Stream Events

- `ChatModel.stream?(request: ChatRequest): AsyncIterable<ChatStreamChunk>`
- `ChatStreamChunk`: `{ contentDelta?: string; toolCallDeltas?: Array<{ index: number; id?: string; name?: string; argumentsDelta?: string }>; finishReason?: string | null; usage?: TokenUsage }`
- **Failover rule:** `FallbackLLM.stream()` may fail over to the next target **only before any chunk has been yielded** (`!emittedAny`). Once a chunk is emitted to the caller, any subsequent error MUST be rethrown immediately (never splice two model outputs).
- Behind the boundary, `models`' `StreamTextOutput` (`{ contentChunk, toolCallChunk, additionalInfo?, done? }`) and `StreamObjectOutput<T>` (`{ objectChunk, additionalInfo?, done? }`) map to `ChatStreamChunk` deltas and `usage` (omitted/`undefined` when absent).

### 2.6 Roles with Ordered Fallback

- `@agent-fabric/core/ai` provides:
  - `defineServiceRoles<Role>(options: DefineServiceRolesOptions): ServiceRoles<Role>` using `RoleConfigSource` (`getConfig`/`env`), throwing `RoleNotConfiguredError` when unset.
  - `FallbackLLM` (`createFallbackLLM(options: FallbackLlmOptions)`) with `FallbackTarget[]` (`{ name, model, weight? }`), `CooldownTracker` (`CooldownKind`: `'transient' | 'hard'`, `CooldownDecision`, `CooldownTrackerOptions`, `ComputeCooldownInput`, `TRANSIENT_COOLDOWN_MS = 5_000`, `HARD_COOLDOWN_MS = 180_000`, `HARD_FAILURE_THRESHOLD = 3`), `FallbackFailureEvent` (`onFallback`), and `AllTargetsFailedError`.
- `@agent-fabric/models` (`slotRunner.ts`) adds multi-target role slots:
  - `RoleTarget` (`{ providerId?, modelKey, timeoutMs? }`), `RoleSlotConfig` (`{ enabled, targets: RoleTarget[], failOpen? }`), `RoleCircuitBreaker`, `ModelSlotRunner`, `EndpointResolver` -> `ResolvedGatewayEndpoint`, `GatewayEndpointResolverOptions`, `ModelSlotRunnerContext`, `LlamaSlotLoad`.
- **Target design:** Unify ordered multi-target fallback, `providerId::modelKey` parsing, `RoleCircuitBreaker` (including timeout streak backoff: 5s doubling to 180s, reset on success), all-open fallback (if every target is cooling down, try all targets anyway rather than failing immediately), and per-role call timeouts behind `FallbackLLM` / `ServiceRoles` while keeping simple single-model env overrides working.

### 2.7 Rerank Time Budget

- `@agent-fabric/core/ai` (`Reranker`, `RerankOptions`, `RerankItem`, `RerankResult`):
  - `MAX_RERANK_DOCS = 16`, `MAX_RERANK_DOC_CHARS = 450`, `RERANK_SKIP_THRESHOLD = 3`, `RERANK_TIMEOUT_MS = 35_000`.
  - Fail-open contract: never throws; returns original order with `reranked: false` and `reason` on skip/failure/timeout/circuit-open.
- `@agent-fabric/models` (`RerankerClient`, `RerankerClientOptions`, `RerankRequest`, `RerankCallOptions`):
  - Calls `POST /rerank` with the same document caps and fail-open contract.
- **Target time-budget & queue contract (from services):**
  - **Per-target FIFO queue (`concurrency = 1`)** to prevent GPU thrashing under concurrent searches.
  - **Dual time limits**: per-target request timeout (`limitMs`, starting *when the target is acquired*, not while queued, with transport grace) vs total caller budget (`budgetMs`, including queue wait). Total budget expiry returns `reranked: false, reason: 'busy'` **without cooling any target**.
  - **Parallel racing (`Promise.any`)** across free healthy targets so one hung target does not block another; losers are aborted and not cooled.

---

## 3. Complete Exported Type Inventory

### 3.1 `@agent-fabric/core/ai` (`code/packages/core/src/ai/index.ts`)

| Module | Exported Types |
|---|---|
| `client.ts` | `TokenUsage`, `ChatToolCall`, `ChatToolDefinition`, `ChatMessage`, `ChatRequest`, `ChatCompletionResult`, `ChatStreamChunk`, `ChatModel`, `EmbeddingRequest`, `EmbeddingResult`, `EmbeddingModel`, `ModelInfo`, `ProviderConfig`, `CreateOpenAiClientOptions`, `AiClientOptions`, `AiClient` |
| `retryAfter.ts` | `CooldownKind`, `CooldownDecision`, `ComputeCooldownInput`, `CooldownTrackerOptions` |
| `roles.ts` | `RoleConfigSource`, `DefineServiceRolesOptions`, `ServiceRoles<Role>` |
| `fallback.ts` | `FallbackTarget`, `FallbackLlmOptions`, `FallbackFailureEvent` |
| `reranker.ts` | `RerankOptions`, `RerankItem`, `RerankResult`, `Reranker` |
| `embeddings.ts` | `EmbedOptions`, `EmbedResult`, `Embedder` |

### 3.2 `@agent-fabric/models` (`code/packages/models/src/index.ts`)

| Module | Exported Types |
|---|---|
| `types.ts` | `FetchLike`, `ThinkingLevel`, `ToolCall`, `SystemMessage`, `AssistantMessage`, `UserMessage`, `ToolMessage`, `ChatTurnMessage`, `Message`, `ChatMessage`, `DocumentChunk`, `Chunk`, `BaseUIConfigField`, `StringUIConfigField`, `SelectUIConfigFieldOptions`, `SelectUIConfigField`, `PasswordUIConfigField`, `TextareaUIConfigField`, `SwitchUIConfigField`, `UIConfigField`, `Model`, `ModelList`, `ProviderMetadata`, `MinimalProvider`, `ModelWithProvider`, `ModelProviderUISection`, `ConfigModelProvider`, `GenerateOptions`, `Tool`, `GenerateTextInput`, `GenerateTextOutput`, `StreamTextOutput`, `GenerateObjectInput`, `GenerateObjectOutput<T>`, `StreamObjectOutput<T>`, `ProviderRuntimeContext` |
| `base/provider.ts` | `ProviderConstructor` |
| `providers/index.ts` | `AnthropicConfig`, `FeatureExtractionPipelineLike`, `GeminiConfig`, `GroqConfig`, `LemonadeConfig`, `LMStudioConfig`, `OllamaConfig`, `OllamaEmbeddingConfig`, `OllamaLLMConfig`, `OpenAIConfig`, `OpenAIEmbeddingConfig`, `OpenAILLMConfig`, `TransformerConfig`, `TransformersConfig` |
| `registry.ts` | `ActiveModelProvider`, `ModelRegistryCache`, `ModelRegistryOptions` |
| `slotRunner.ts` | `RoleTarget`, `RoleSlotConfig`, `ResolvedGatewayEndpoint`, `LlamaSlotLoad`, `EndpointResolver`, `ModelSlotRunnerContext`, `GatewayEndpointResolverOptions` |
| `specialists.ts` | `SpeechSynthesisResult`, `SpeechTranscriptionResult` |
| `piiGuard.ts` | `PiiScrubResult` |
| `systemOne.ts` | `SystemOneAnswersResponse`, `SystemOneCallOptions`, `SystemOneClientOptions`, `SystemOneDecision`, `SystemOneErrorCode`, `SystemOneNoulAnswer`, `SystemOneQuestion`, `SystemOneRequest` |
| `reranker.ts` | `RerankCallOptions`, `RerankItem`, `RerankRequest`, `RerankResult`, `RerankerClientOptions` |

---

## 4. Service `fallbackLLM`, `roles`, and `reranker` Behavior & Test Matrix

Audited at commits: `af-mmry` `abf369fb`, `af-wiki` `8eb6b0c4`, `af-rsch` `87bcd102`.

### 4.1 `FallbackLLM` Behaviors

| Service(s) | Behavior | Test file & test name | Decision |
|---|---|---|---|
| `af-mmry`, `af-wiki`, `af-rsch` | Ordered candidate failover (`generateText`, `generateObject`) with fallback to `fallbackLlm` (unwrapping nested `FallbackLLM`) | `af-rsch`: `tests/phase3.test.ts` — `FallbackLLM fails over across targets and falls back to defaultLlm when all targets fail`; `af-wiki`: `tests/task-8.5-ui-icons-core.test.cjs` — `FallbackLLM failover emits FallbackFailureEvent with status/cooldown and records cooldown`; `af-mmry`: `no test` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | Pre-chunk streaming failover (`streamText`, `streamObject`): fail over only if `!emittedAny`; rethrow after any chunk | `no test` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | Circuit-filtered ordering + all-open fallback (tries all candidates if every circuit is open) | `no test` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | `llama-server` `/slots` idle-first prioritization (flag-gated, 10-min 4xx cache) | `af-mmry`: `src/lib/models/rerankBudget.test.cjs` — `slot probes are inside the budget` (none on `FallbackLLM` directly) | **keep** (flag-gated) |
| `af-wiki` | `FallbackFailureEvent` emission (`onFallback`) & `status()` snapshot | `af-wiki`: `tests/task-8.5-ui-icons-core.test.cjs` — `fallbackLLM.ts emits core-shaped FallbackFailureEvent and exposes status()`, `FallbackLLM failover emits FallbackFailureEvent with status/cooldown and records cooldown` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | Last-used target display label (`getLastUsedLabel()`) | `no test` | **drop** |
| `af-mmry` | Failure status/retry-after formatting (`describeTargetFailure`) | `no test` | **drop** (covered by `FallbackFailureEvent`) |

### 4.2 `roles.ts` & Bridge Behaviors

| Service(s) | Behavior | Test file & test name | Decision |
|---|---|---|---|
| `af-mmry`, `af-wiki`, `af-rsch` | Role catalog (`ROLE_DEFINITIONS`) + `modelRoles` config + `AF_<SVC>_ROLE_*` env merge (`AF_<SVC>_ROLE_WRITER_FAST` alias) | `af-rsch`: `tests/phase7-deep.test.ts` — `Phase 7: effort mode normalization, profiles, and deep role definitions` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | `parseRoleTargetsEnv` (`providerId::modelKey`) | `af-rsch`: `tests/phase3.test.ts` — `parseRoleTargetsEnv parses comma-separated fallback chains with optional provider prefix` | **keep** (already in `models`) |
| `af-mmry`, `af-wiki`, `af-rsch` | Circuit breaker (`CooldownTracker` + `RoleCircuitBreaker`): 429/503 5s transient + `Retry-After` `[500ms, 180s]`, 3-strike 180s hard cooldown, 400 = 0ms | `af-wiki`: `tests/task-8.5-ui-icons-core.test.cjs` — `CooldownTracker drives streak-based hard-cooldown promotion in roles.ts`; `tests/slice-1-core-alignment.test.cjs` — `RoleCircuitBreaker is shared across roles, specialists, and piiGuard`; `tests/task-adbd1b4c-reranker.test.cjs` — `the shared breaker reports the remaining cooldown`; `af-mmry`: `tests/rerank-queue.test.ts` — `connection errors and 5xx keep 180s; 429 and 503 keep 5s` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | Per-target timeout streak backoff (`recordTargetTimeout`: 5s doubling to 180s; reset on success) | `af-mmry`: `tests/rerank-queue.test.ts` — `timeouts in a row cool 5s, doubling to 180s; a success resets`; `af-wiki`: `tests/task-9a5f7bce-rerank-queue.test.cjs` — `timeouts in a row double the cooldown up to 180 s; a success resets it`; `af-rsch`: `tests/rerank-queue.test.ts` — `timeouts in a row back off from 5 s to 180 s and any success resets them` | **keep** (promote into `RoleCircuitBreaker`) |
| `af-mmry`, `af-wiki`, `af-rsch` | Gateway endpoint resolution (`resolveGatewayEndpoint`, 35s default timeout) | `af-mmry`: `src/lib/models/reranker.test.cjs` — `gateway default timeout is 35000ms and explicit defaults and target overrides win` | **keep** (already in `models`) |
| `af-mmry`, `af-wiki`, `af-rsch` | Per-role call timeouts (`computeRoleCallTimeoutMs`: 25s–240s, `disableTimeouts`: 1,800,000ms) | `af-rsch`: `tests/phase8-a2a-genui.test.ts` — `Phase 8: computeRoleCallTimeoutMs gives generous writerQuality defaults and honors disableTimeouts` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | `resolveRoleLLM`, `resolveRoleLLMChain`, `getWriterRoleForMode` | `af-rsch`: `tests/phase7-deep.test.ts` — `Phase 7: effort mode normalization, profiles, and deep role definitions` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | `ChatModel` bridge (`toAgentChatModel`, `toCoreChatModel`, `toChatModel`) | `af-wiki`: `tests/task-8.5-ui-icons-core.test.cjs` — `toCoreChatModel adapts the wiki BaseLLM to the core ChatModel contract`, `createAgentRunner + toCoreChatModel + core tools produce a parseable config proposal end-to-end` | **keep** (unify on `core/ai` contract; drop zeroed `usage`) |
| `af-mmry`, `af-wiki`, `af-rsch` | `ModelSlotRunner` delegation (`ocr`, `stt`, `tts`, `piiGuard`) | `af-wiki`: `tests/slice-1-core-alignment.test.cjs` — `RoleCircuitBreaker is shared across roles, specialists, and piiGuard`; `af-rsch`: `tests/phase3.test.ts` — `scrubPii fails open by default when piiGuard target is unreachable` | **keep** |

### 4.3 `reranker.ts` Time Budget, Concurrency, and Fallback Behaviors

| Service(s) | Behavior | Test file & test name | Decision |
|---|---|---|---|
| `af-mmry`, `af-wiki`, `af-rsch` | Skip threshold (`<= 3` docs), doc/char caps (`16` or `8` x `450` chars), preserve unscored tail order | `af-mmry`: `src/lib/models/reranker.test.cjs` (`rerankDocuments skips...`, `rerankDocuments caps...`, `rerankItems preserves...`), `rerankBudget.test.cjs` (`a limit above 16...`); `af-wiki`: `tests/task-2.5a.test.cjs` (`rerankDocuments: caps...`, `rerankItems: three or fewer...`, `rerankItems: huge item list...`), `tests/task-adbd1b4c-rerank-window.test.cjs` (`with more than 16 candidates...`); `af-rsch`: `tests/reranker.test.ts`, `tests/rerank-callers.test.ts` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | Per-target FIFO concurrency=1 queue | `af-mmry`: `tests/rerank-queue.test.ts` (`four recalls at once...`); `af-wiki`: `tests/task-9a5f7bce-rerank-queue.test.cjs` (`4 calls at once...`, `waiting calls are served first come, first served`); `af-rsch`: `tests/rerank-queue.test.ts` (`four calls at once...`) | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | Dual time limits (per-target `limitMs` starting on acquire + total `budgetMs` incl. wait; `busy` without cooldown on total expiry) | `af-mmry`: `src/lib/models/rerankBudget.test.cjs`, `tests/rerank-queue.test.ts`; `af-wiki`: `tests/task-9a5f7bce-rerank-queue.test.cjs`, `tests/task-adbd1b4c-reranker.test.cjs`; `af-rsch`: `tests/rerank-budget.test.ts`, `tests/rerank-queue.test.ts` | **keep** |
| `af-wiki`, `af-rsch` vs `af-mmry` | Parallel target racing (`Promise.any`) on free healthy targets vs sequential | `af-wiki`: `tests/task-adbd1b4c-reranker.test.cjs`, `tests/task-9a5f7bce-rerank-queue.test.cjs`; `af-rsch`: `tests/rerank-queue.test.ts` (`one hung target...`) | **keep** (`Promise.any`) |
| `af-mmry`, `af-wiki`, `af-rsch` | Fail-open with skip reason | `af-mmry`: `src/lib/memory/rerankSkipped.test.cjs`; `af-wiki`: `tests/task-2.3.test.cjs`; `af-rsch`: `tests/rerank-budget.test.ts` | **keep** |

### 4.4 `af-wiki` Test Files Matching `fallbackLLM` / `models/roles` (Setup Only)

The following 38 `af-wiki` test files import/wire `models/roles` or `fallbackLLM` for test-fixture setup only (not testing fallback, role choice, timeouts, or reranking):
`tests/slice-2-local-users-tenancy.test.cjs`, `tests/task-10.1-optimistic-concurrency.test.cjs`, `tests/task-11-forgejo-move-version.test.cjs`, `tests/task-1b3386ea-skills-space.test.cjs`, `tests/task-1ef5431a-code-index-runner.test.cjs`, `tests/task-2.4.test.cjs`, `tests/task-2.5.test.cjs`, `tests/task-3.5-acl.test.cjs`, `tests/task-4445733d-background-embeddings.test.cjs`, `tests/task-593c6dc2-code-bind-pg.test.cjs`, `tests/task-593c6dc2-code-bind.test.cjs`, `tests/task-6.1.test.cjs`, `tests/task-6.2.test.cjs`, `tests/task-8.3-core-auth.test.cjs`, `tests/task-8.4-mcp.test.cjs`, `tests/task-8edb79bd-index-stage.test.cjs`, `tests/task-8fcc84cf-stale-dep-scope.test.cjs`, `tests/task-9.1-afkeys-scopes.test.cjs`, `tests/task-a1-diff.test.cjs`, `tests/task-a1-extract-rust.test.cjs`, `tests/task-a1-extract-ts.test.cjs`, `tests/task-a1-fts.test.cjs`, `tests/task-a1-gate1.test.cjs`, `tests/task-a1-impact.test.cjs`, `tests/task-a1-ingest.test.cjs`, `tests/task-a1-lint.test.cjs`, `tests/task-a1-publish.test.cjs`, `tests/task-a1-readers.test.cjs`, `tests/task-adbd1b4c-noop-save.test.cjs`, `tests/task-adbd1b4c-rest-auth-parity.test.cjs`, `tests/task-audit-fixes.test.cjs`, `tests/task-audit-remediation.test.cjs`, `tests/task-c3-token-host-change.test.cjs`, `tests/task-de93e97a-paging-guard.test.cjs`, `tests/task-ed3efe5f-expected-version-zero.test.cjs`, `tests/task-h1-admin-space-create.test.cjs`, `tests/task-self-doc-import.test.cjs`, `tests/task-wiki1-fail-closed-auth.test.cjs`.
