# Unified Model Interface (`core/ai` + `models`)

**Status:** Design specification for `core-401` (coordinator direction approved; updated with decisions 1–8).

## 1. Decision

Keep `@agent-fabric/core/ai`'s client interface (`ChatModel`, `EmbeddingModel`, `AiClient`, `FallbackLLM`, `Reranker`) as the single consumer-facing contract. `@agent-fabric/models` providers (`BaseLLM`, `BaseEmbedding`, `ModelRegistry`, `ModelSlotRunner`, `RerankerClient`, `SystemOneClient`, specialists, PII guard) sit **behind** this interface so services do not maintain separate `fallbackLLM.ts` / `chatModel.ts` / `roles.ts` bridges.

Bridge entry points (`core-402`):
- `toChatModel(provider: BaseModelProvider | ActiveModelProvider, modelId: string, options?: { timeoutMs?: number; signal?: AbortSignal }): ChatModel`
- `toEmbedder(provider: BaseModelProvider | ActiveModelProvider, modelId: string, options?: { timeoutMs?: number; signal?: AbortSignal }): EmbeddingModel`

---

## 2. Core Contract (`@agent-fabric/core/ai`)

### 2.1 Request and Reply Types

- **Chat (`ChatModel`)**:
  - `ChatRequest`: `{ model?: string; messages: ChatMessage[]; tools?: ChatToolDefinition[]; toolChoice?: 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } }; responseFormat?: { type: 'text' | 'json_object' } | { type: 'json_schema'; name: string; schema: Record<string, unknown>; strict?: boolean }; temperature?: number; maxTokens?: number; timeoutMs?: number; signal?: AbortSignal }`
  - `ChatMessage`: `{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string | null; name?: string; toolCallId?: string; toolCalls?: ChatToolCall[] }`
  - `ChatToolCall`: `{ id: string; name: string; arguments: string }` (raw JSON string; malformed tool arguments throw `InvalidToolArgumentsError` (`core-403`) rather than silently becoming `{}`)
  - `ChatCompletionResult`: `{ content: string | null; toolCalls: ChatToolCall[]; finishReason: string | null; usage?: TokenUsage; servedBy?: { target: string; model?: string }; raw?: unknown }`
- **Structured Output (`generateObject`, `core-403`+)**:
  - `generateObject<T>(model: ChatModel, input: { messages: ChatMessage[]; schema: z.ZodType<T>; name?: string; strict?: boolean; temperature?: number; maxTokens?: number; timeoutMs?: number; signal?: AbortSignal }): Promise<{ object: T; usage?: TokenUsage; servedBy?: { target: string; model?: string } }>`
  - Sends `ChatRequest.responseFormat = { type: 'json_schema', name, schema: zodToJsonSchema(schema), strict }`, parses & validates the reply with `schema` (Zod), and throws a named `StructuredOutputError` when the reply is not valid JSON or fails Zod validation. `FallbackLLM` treats `StructuredOutputError` as a target failure and tries the next target.
  - `streamObject`: **drop** (confirmed 0 real callers outside `src/lib/models/fallbackLLM.ts` and unconfigured/test stubs in `af-mmry`, `af-wiki`, `af-rsch`).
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

### 2.2 Tool Schema as JSON Schema (No JSON Schema -> Zod Conversion)

- `ChatToolDefinition`: `{ name: string; description?: string; parameters: Record<string, unknown> }` — **`parameters` is plain JSON Schema** (not a Zod instance).
- **No JSON Schema -> Zod conversion:** converting JSON Schema to Zod loses constraints (`format`, `pattern`, `additionalProperties`, refinements). Providers take JSON Schema directly; where a `@agent-fabric/models` type still accepts Zod (`Tool.schema`, `GenerateObjectInput.schema`), widen the type to `z.ZodTypeAny | Record<string, unknown>` (`JsonSchema`) rather than converting JSON Schema back to Zod.

### 2.3 Cancellation (`signal`) vs Timeout

- `signal?: AbortSignal` is first-class on `ChatRequest`, `EmbeddingRequest`, `EmbedOptions`, `RerankOptions`, and `generateObject`.
- **Distinguishing caller cancellation from timeout:**
  - Before calling a target and on any caught error, check `request.signal?.aborted` (or `error === request.signal?.reason`).
  - **Caller abort (`request.signal?.aborted === true`)**: rethrow immediately, try **no** other fallback target, and **do not** record a failure or cooldown.
  - **Timeout** (e.g., internal per-call `AbortSignal.timeout(timeoutMs)` or `TimeoutError` while `request.signal?.aborted` is `false`): counts as a target failure, records cooldown/timeout-streak backoff, and fails over to the next target.

### 2.4 Token Usage (`usage`)

- `TokenUsage`: `{ promptTokens?: number; completionTokens?: number; totalTokens?: number }`
- **Invariant:** `usage` (and its fields) MUST be **`undefined` when unknown — never `0`**. Fabricating `0` masks missing telemetry and breaks token-budget accounting.

### 2.5 Stream Events & `servedBy`

- `ChatModel.stream?(request: ChatRequest): AsyncIterable<ChatStreamChunk>`
- `ChatStreamChunk`: `{ contentDelta?: string; toolCallDeltas?: Array<{ index: number; id?: string; name?: string; argumentsDelta?: string }>; finishReason?: string | null; usage?: TokenUsage; servedBy?: { target: string; model?: string } }`
- **Failover rule:** `FallbackLLM.stream()` may fail over to the next target **only before any chunk has been yielded** (`!emittedAny`). Once a chunk is emitted to the caller, any subsequent error MUST be rethrown immediately (never splice two model outputs).
- **`servedBy` replacement for `getLastUsedLabel`:** `FallbackLLM` sets `servedBy: { target: target.name, model }` on `ChatCompletionResult` and on the final `ChatStreamChunk` (replacing `getLastUsedLabel()` used in `af-rsch/src/lib/agents/search/index.ts:20,213`).

### 2.6 Roles with Ordered Fallback (`defineRoleCatalogue`, `core-407`)

- **Breaking change — settings precedence:** **Saved settings (`RoleConfigSource.getConfig`) win over environment variables (`AF_<SVC>_ROLE_<ROLE>`)**. (`core/ai/roles.ts`'s `defineServiceRoles` currently gives env precedence over saved config; `defineRoleCatalogue` reverses this so runtime admin UI edits take effect without restarting/clearing env.)
- `defineRoleCatalogue` is the successor to `defineServiceRoles`:
  - Supports multi-target ordered fallback (`RoleTarget[]`, `providerId::modelKey`), per-role `timeoutMs`, and `failOpen?: boolean` (**when all configured targets fail, `failOpen: true` falls back to the service's default model**; `failOpen: false` throws `AllTargetsFailedError`).
  - Integrates `CooldownTracker` / `RoleCircuitBreaker` (`CooldownKind`: `'transient' | 'hard'`, `CooldownDecision`, `CooldownTrackerOptions`, `ComputeCooldownInput`, `TRANSIENT_COOLDOWN_MS = 5_000`, `HARD_COOLDOWN_MS = 180_000`, `HARD_FAILURE_THRESHOLD = 3`), timeout streak backoff (5s doubling to 180s, reset on success), all-open fallback (try all targets when all circuits are open), and `FallbackFailureEvent` (`onFallback`).
- `@agent-fabric/models` (`slotRunner.ts`) types retained behind `defineRoleCatalogue` / `FallbackLLM`: `RoleTarget`, `RoleSlotConfig`, `RoleCircuitBreaker`, `ModelSlotRunner`, `EndpointResolver` -> `ResolvedGatewayEndpoint`, `GatewayEndpointResolverOptions`, `ModelSlotRunnerContext`, `LlamaSlotLoad`.

### 2.7 Rerank Time Budget

- `@agent-fabric/core/ai` (`Reranker`, `RerankOptions`, `RerankItem`, `RerankResult`):
  - `MAX_RERANK_DOCS = 16`, `MAX_RERANK_DOC_CHARS = 450`, `RERANK_SKIP_THRESHOLD = 3`, `RERANK_TIMEOUT_MS = 35_000`.
  - Fail-open contract: never throws; returns original order with `reranked: false` and `reason` (e.g. `'busy'` when the time budget is spent, `'timeout'`, `'circuit_open'`, `'failed'`, `'no_targets'`). **No `degraded` field** on `RerankResult`.
- `@agent-fabric/models` (`RerankerClient`, `RerankerClientOptions`, `RerankRequest`, `RerankCallOptions`):
  - Calls `POST /rerank` with the same document caps and fail-open contract. An answer without a single valid score counts as failed; documents without a score come last, in input order.
- **Time-budget & queue contract:**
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

*(Planned additions in `core-403`–`core-407`: `StructuredOutputError`, `InvalidToolArgumentsError`, `defineRoleCatalogue`, `RoleCatalogueOptions`, `RoleCatalogue`, `RoleDefinition`.)*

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

## 4. Text / Chunking / Token Helpers (`core-406`)

`@agent-fabric/core/ai/text.ts` already exports `getTokenCount(text: string): number` and `splitText(text: string, maxTokens = 512, overlapTokens = 64): string[]`.

| Service | File | Function(s) | Test(s) | Decision | In `core/ai/text.ts`? |
|---|---|---|---|---|---|
| `af-mmry` | `src/lib/utils/splitText.ts` | `getTokenCount`, `splitText` | `no test` (unimported) | **drop** | Yes |
| `af-wiki` | `src/lib/utils/splitText.ts` | Re-export shim (`splitText`, `getTokenCount`) | `no test` (unimported) | **drop** | Yes |
| `af-wiki` | `src/lib/wiki/markdown.ts` | `chunkWikiMarkdown(title, bodyMarkdown, maxChars = 1400)` | `no test` for `chunkWikiMarkdown` | **keep in service** (one user; stays in `af-wiki`, do not move to `@agent-fabric/core`) | No |
| `af-rsch` | `src/lib/utils/splitText.ts` | `getTokenCount`, `splitText` | `tests/phase0.test.ts` — `splitText handles oversized segments without infinite looping` | **drop** (use `@agent-fabric/core/ai`) | Yes |
| `af-rsch` | `src/lib/rag/chunker.ts` | `chunkMarkdown(markdown, opts)` | `tests/phase4.test.ts` | **keep in service** (one user; stays in `af-rsch`, do not move to `@agent-fabric/core`) | No |

---

## 5. Service `fallbackLLM`, `roles`, and `reranker` Behavior & Test Matrix

Audited at commits: `af-mmry` `abf369fb`, `af-wiki` `8eb6b0c4`, `af-rsch` `87bcd102`.

### 5.1 `FallbackLLM` Behaviors

| Service(s) | Behavior | Test file & test name | Decision |
|---|---|---|---|
| `af-mmry`, `af-wiki`, `af-rsch` | Ordered candidate failover (`generateText`, `generateObject`) with fallback to `fallbackLlm` (unwrapping nested `FallbackLLM`) | `af-rsch`: `tests/phase3.test.ts` — `FallbackLLM fails over across targets and falls back to defaultLlm when all targets fail`; `af-wiki`: `tests/task-8.5-ui-icons-core.test.cjs` — `FallbackLLM failover emits FallbackFailureEvent with status/cooldown and records cooldown`; `af-mmry`: `no test` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | Pre-chunk streaming failover (`streamText`): fail over only if `!emittedAny`; rethrow after any chunk | `no test` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | `streamObject` streaming structured output | `no test` (0 callers outside `src/lib/models` and stubs) | **drop** |
| `af-mmry`, `af-wiki`, `af-rsch` | Circuit-filtered ordering + all-open fallback (tries all candidates if every circuit is open) | `no test` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | `llama-server` `/slots` idle-first prioritization (flag-gated, 10-min 4xx cache) | `af-mmry`: `src/lib/models/rerankBudget.test.cjs` — `slot probes are inside the budget` (none on `FallbackLLM` directly) | **keep** (flag-gated) |
| `af-wiki` | `FallbackFailureEvent` emission (`onFallback`) & `status()` snapshot | `af-wiki`: `tests/task-8.5-ui-icons-core.test.cjs` — `fallbackLLM.ts emits core-shaped FallbackFailureEvent and exposes status()`, `FallbackLLM failover emits FallbackFailureEvent with status/cooldown and records cooldown` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | Last-used target display label (`getLastUsedLabel()`) | `no test` | **drop** (replaced by `servedBy?: { target, model }`) |
| `af-mmry` | Failure status/retry-after formatting (`describeTargetFailure`) | `no test` | **drop** (covered by `FallbackFailureEvent`) |

### 5.2 `roles.ts` & Bridge Behaviors

| Service(s) | Behavior | Test file & test name | Decision |
|---|---|---|---|
| `af-mmry`, `af-wiki`, `af-rsch` | Role catalog (`ROLE_DEFINITIONS`) + `modelRoles` config + `AF_<SVC>_ROLE_*` env merge (`AF_<SVC>_ROLE_WRITER_FAST` alias; saved wins over env) | `af-rsch`: `tests/phase7-deep.test.ts` — `Phase 7: effort mode normalization, profiles, and deep role definitions`; `tests/remediation.test.ts` — `admin roles test route passes >= 4 docs to reranker` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | `parseRoleTargetsEnv` (`providerId::modelKey`) | `af-rsch`: `tests/phase3.test.ts` — `parseRoleTargetsEnv parses comma-separated fallback chains with optional provider prefix` | **keep** (already in `models`) |
| `af-mmry`, `af-wiki`, `af-rsch` | Circuit breaker (`CooldownTracker` + `RoleCircuitBreaker`): 429/503 5s transient + `Retry-After` `[500ms, 180s]`, 3-strike 180s hard cooldown, 400/404 = 0ms | `af-wiki`: `tests/task-8.5-ui-icons-core.test.cjs` — `CooldownTracker drives streak-based hard-cooldown promotion in roles.ts`; `tests/slice-1-core-alignment.test.cjs` — `RoleCircuitBreaker is shared across roles, specialists, and piiGuard`; `tests/task-adbd1b4c-reranker.test.cjs` — `the shared breaker reports the remaining cooldown`; `af-mmry`: `tests/rerank-queue.test.ts` — `connection errors and 5xx keep 180s; 429 and 503 keep 5s`; `af-rsch`: `tests/phase6.test.ts` — `Phase 6: System-1 /v1/systemone classifier parses noul probabilities and falls back on 404` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | Per-target timeout streak backoff (`recordTargetTimeout`: 5s doubling to 180s; reset on success) | `af-mmry`: `tests/rerank-queue.test.ts` — `timeouts in a row cool 5s, doubling to 180s; a success resets`; `af-wiki`: `tests/task-9a5f7bce-rerank-queue.test.cjs` — `timeouts in a row double the cooldown up to 180 s; a success resets it`; `af-rsch`: `tests/rerank-queue.test.ts` — `timeouts in a row back off from 5 s to 180 s and any success resets them` | **keep** (promote into `RoleCircuitBreaker`) |
| `af-mmry`, `af-wiki`, `af-rsch` | Gateway endpoint resolution (`resolveGatewayEndpoint`, 35s default timeout) | `af-mmry`: `src/lib/models/reranker.test.cjs` — `gateway default timeout is 35000ms and explicit defaults and target overrides win` | **keep** (already in `models`) |
| `af-mmry`, `af-wiki`, `af-rsch` | Per-role call timeouts (`computeRoleCallTimeoutMs`: 25s–240s, `disableTimeouts`: 1,800,000ms) | `af-rsch`: `tests/phase8-a2a-genui.test.ts` — `Phase 8: computeRoleCallTimeoutMs gives generous writerQuality defaults and honors disableTimeouts`; `tests/remediation.test.ts` — `embeddings: batch size 16 and 90s default timeout fallback` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | `resolveRoleLLM`, `resolveRoleLLMChain`, `getWriterRoleForMode` | `af-rsch`: `tests/phase7-deep.test.ts` — `Phase 7: effort mode normalization, profiles, and deep role definitions` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | `ChatModel` bridge (`toAgentChatModel`, `toCoreChatModel`, `toChatModel`) | `af-wiki`: `tests/task-8.5-ui-icons-core.test.cjs` — `toCoreChatModel adapts the wiki BaseLLM to the core ChatModel contract`, `createAgentRunner + toCoreChatModel + core tools produce a parseable config proposal end-to-end` | **keep** (unify on `toChatModel`; drop zeroed `usage`) |
| `af-mmry`, `af-wiki`, `af-rsch` | `ModelSlotRunner` delegation (`ocr`, `stt`, `tts`, `piiGuard`) | `af-wiki`: `tests/slice-1-core-alignment.test.cjs` — `RoleCircuitBreaker is shared across roles, specialists, and piiGuard`; `af-rsch`: `tests/phase3.test.ts` — `scrubPii fails open by default when piiGuard target is unreachable` | **keep** |
| `af-mmry` | Embedding batching & fail-open alignment | `af-mmry`: `src/lib/memory/service.test.cjs` — `embedding failure is fail-open but ACL is not`, `embedTextsFailOpen sends serial batches of at most 8 with 90000ms default timeout`, `embedTextsFailOpen is fail-open per batch and keeps result alignment` | **keep** |

### 5.3 `reranker.ts` Time Budget, Concurrency, and Fallback Behaviors

| Service(s) | Behavior | Test file & test name | Decision |
|---|---|---|---|
| `af-mmry`, `af-wiki`, `af-rsch` | Skip threshold (`<= 3` docs), doc/char caps (`16` or `8` x `450` chars), preserve unscored tail order | `af-mmry`: `src/lib/models/reranker.test.cjs` (`rerankDocuments skips...`, `rerankDocuments caps...`, `rerankItems preserves...`), `rerankBudget.test.cjs` (`a limit above 16...`), `src/lib/memory/service.test.cjs` (`recall drops hits moved or revoked while reranking`, `recall skips rerank for three or fewer candidates and direct id or path lookups`); `af-wiki`: `tests/task-0.2.1-adoption.test.cjs` (`rerankDocuments runs on the shared RerankerClient and keeps af-wiki response tolerance`, `rerankDocuments fails open on malformed payloads and falls through targets`, `rerankDocuments honours the target timeout and caps documents through the shared client`), `tests/task-2.5a.test.cjs`, `tests/task-adbd1b4c-rerank-window.test.cjs`; `af-rsch`: `tests/reranker.test.ts`, `tests/rerank-callers.test.ts` | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | Per-target FIFO concurrency=1 queue | `af-mmry`: `tests/rerank-queue.test.ts` (`four recalls at once...`); `af-wiki`: `tests/task-9a5f7bce-rerank-queue.test.cjs` (`4 calls at once...`, `waiting calls are served first come, first served`); `af-rsch`: `tests/rerank-queue.test.ts` (`four calls at once...`) | **keep** |
| `af-mmry`, `af-wiki`, `af-rsch` | Dual time limits (per-target `limitMs` starting on acquire + total `budgetMs` incl. wait; `busy` without cooldown on total expiry) | `af-mmry`: `src/lib/models/rerankBudget.test.cjs`, `tests/rerank-queue.test.ts`; `af-wiki`: `tests/task-9a5f7bce-rerank-queue.test.cjs`, `tests/task-adbd1b4c-reranker.test.cjs`; `af-rsch`: `tests/rerank-budget.test.ts`, `tests/rerank-queue.test.ts` | **keep** |
| `af-wiki`, `af-rsch` vs `af-mmry` | Parallel target racing (`Promise.any`) on free healthy targets vs sequential | `af-wiki`: `tests/task-adbd1b4c-reranker.test.cjs`, `tests/task-9a5f7bce-rerank-queue.test.cjs`; `af-rsch`: `tests/rerank-queue.test.ts` (`one hung target...`) | **keep** (`Promise.any`) |
| `af-mmry`, `af-wiki`, `af-rsch` | Fail-open with skip reason (no `degraded` field) | `af-mmry`: `src/lib/memory/rerankSkipped.test.cjs`; `af-wiki`: `tests/task-2.3.test.cjs`; `af-rsch`: `tests/rerank-budget.test.ts` | **keep** |
| `af-wiki` | Rerank quality release check (`rerank-measure.mjs`) | `af-wiki`: `tests/task-adbd1b4c-rerank-check.test.cjs` (`the release check holds the five queries and fails on a changed top 3`, `the check passes on the same first result and 2 of the top 3 in the recorded top 3`, `the check fails on another first result or fewer than 2 recorded results`, `the check prints every difference, also for a passing query`, `the measurement covers the matrix and each target separately`) | **keep** |

### 5.4 Test Files Matching `fallbackLLM` / `models/roles` (Setup Only)

- **`af-mmry` (1 file)**: `src/lib/memory/e2e.test.cjs`.
- **`af-rsch` (3 files)**: `tests/mcp-refinements.test.ts`, `tests/mcp-rename.test.ts`, `tests/phase9-agui.test.ts`.
- **`af-wiki` (37 files)**:
  `tests/slice-2-local-users-tenancy.test.cjs`, `tests/task-10.1-optimistic-concurrency.test.cjs`, `tests/task-11-forgejo-move-version.test.cjs`, `tests/task-1b3386ea-skills-space.test.cjs`, `tests/task-1ef5431a-code-index-runner.test.cjs`, `tests/task-2.4.test.cjs`, `tests/task-2.5.test.cjs`, `tests/task-3.5-acl.test.cjs`, `tests/task-4445733d-background-embeddings.test.cjs`, `tests/task-593c6dc2-code-bind-pg.test.cjs`, `tests/task-593c6dc2-code-bind.test.cjs`, `tests/task-6.1.test.cjs`, `tests/task-6.2.test.cjs`, `tests/task-8.3-core-auth.test.cjs`, `tests/task-8.4-mcp.test.cjs`, `tests/task-8edb79bd-index-stage.test.cjs`, `tests/task-8fcc84cf-stale-dep-scope.test.cjs`, `tests/task-9.1-afkeys-scopes.test.cjs`, `tests/task-a1-diff.test.cjs`, `tests/task-a1-extract-rust.test.cjs`, `tests/task-a1-extract-ts.test.cjs`, `tests/task-a1-fts.test.cjs`, `tests/task-a1-gate1.test.cjs`, `tests/task-a1-impact.test.cjs`, `tests/task-a1-ingest.test.cjs`, `tests/task-a1-lint.test.cjs`, `tests/task-a1-publish.test.cjs`, `tests/task-a1-readers.test.cjs`, `tests/task-adbd1b4c-noop-save.test.cjs`, `tests/task-adbd1b4c-rest-auth-parity.test.cjs`, `tests/task-audit-fixes.test.cjs`, `tests/task-audit-remediation.test.cjs`, `tests/task-c3-token-host-change.test.cjs`, `tests/task-de93e97a-paging-guard.test.cjs`, `tests/task-ed3efe5f-expected-version-zero.test.cjs`, `tests/task-h1-admin-space-create.test.cjs`, `tests/task-self-doc-import.test.cjs`, `tests/task-wiki1-fail-closed-auth.test.cjs`.


---

## 6. Unified Fallback Engine (`core-405`)

### 6.1 Stream Events & `servedBy`

`FallbackLLM` accepts ordered targets plus optional `fallbackLlm`; nested fallback chains are flattened. Healthy targets retain configured order; when every circuit is open, all targets are tried. `complete()` returns `servedBy: { target, model }`; `stream()` emits a final metadata-only chunk containing `servedBy` after successful completion, including empty streams. Any chunk already emitted prevents streaming failover. Timeout failures back off from 5 seconds, doubling to 180 seconds; success resets the streak. Caller cancellation stops immediately without recording failure or cooldown. `status()` returns detached per-target cooldown snapshots and `onFallback` receives `FallbackFailureEvent`.

### 6.2 Roles with Ordered Fallback

`defineServiceRoles().resolveTargets(role)` parses comma-separated `providerId::modelKey` or `modelKey` chains in order; `resolve()`, `tryResolve()`, `resolveAll()`, `has()`, and environment-over-config precedence remain unchanged. Missing non-strict chains resolve to `[]`. `ModelSlotRunner` retains its public functions and flag-gated `/slots` probing with a 10-minute unsupported-endpoint cache while delegating failover and cooldowns to `@agent-fabric/core/ai`.

---

## 7. Rerank Time Budget (`core-406`)

- `@agent-fabric/core/ai` (`Reranker`, `RerankOptions`, `RerankItem`, `RerankResult`):
  - `MAX_RERANK_DOCS = 16`, `MAX_RERANK_DOC_CHARS = 450`, `RERANK_SKIP_THRESHOLD = 3`, `RERANK_TIMEOUT_MS = 35_000`.
  - `RerankOptions.budgetMs?: number` bounds the total call. When the budget is spent, the reranker returns the input documents in original order with `reranked: false`, `reason: 'busy'`, and `failOpen: true` (no `degraded` field), and aborts the in-flight model signal.
  - `RerankResult.reranked?: boolean` is `true` when the model reordered the documents and `false` when skipped, failed open, or out of budget. The field stays optional on the shared type so `@agent-fabric/models` client results remain compatible.
  - Fail-open on model errors, timeouts, and budget expiry: returns the original order with `reranked: false` and `reason` (`'busy'`, `'timeout'`, `'circuit_open'`, `'failed'`, `'no_targets'`). **No `degraded` field** on `RerankResult`. Caller `AbortSignal` cancellation still rejects.
