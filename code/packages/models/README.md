# `@agent-fabric/models`

Shared model providers, role-based registry and circuit breaker, multimodal specialists, and PII guard for Agent Fabric (`af-*`) services.

## Install

```bash
npm install @agent-fabric/models @agent-fabric/core
```

Requires Node.js `>=22.18.0`. `@huggingface/transformers` is an optional peer dependency required only for local Transformers embeddings.

## Subpath Exports

- `@agent-fabric/models` — Full package surface including `ModelSlotRunner`, `RoleCircuitBreaker`, `resolveSlotRunner`, `toChatModel`, `toEmbedder` (`CoreAdapterOptions`), providers, registry, specialists, `scrubPii`, `SystemOneClient` (`POST /v1/systemone`), and the fail-open `RerankerClient` (`POST /rerank`).
- `createModelRoleRoutes({ roles, registry, authorize, audit, service })` (from `@agent-fabric/models`) — request handler for `GET`, `PUT /api/model-roles` and `POST /api/model-roles/test`. Needs the `admin` role or an API key with `<service>:admin` or `core:admin` (or, when `service` is set, `admin`, `*`, or a right covering `<service>:config:write`). A role set by `AF_<SERVICE>_ROLE_<ROLE>` is locked. `buildModelRoleOpenApiRoutes()` describes the addresses.
- `@agent-fabric/models/providers` — Provider adapters (`OpenAIProvider`, `AnthropicProvider`, `GeminiProvider`, `GroqProvider`, `OllamaProvider`, `LMStudioProvider`, `LemonadeProvider`, `TransformersProvider`), `createProviderInstance`, and `getModelProvidersUIConfigSection`.
- `@agent-fabric/models/registry` — `ModelRegistry` and `createInMemoryRegistryCache` for provider management and model discovery.
- `@agent-fabric/models/specialists` — `extractTextWithOcr`, `synthesizeSpeech`, `transcribeAudio`, `transcribeAudioWithStt`, and `sanitizeSpeechText`.
- `@agent-fabric/models/pii-guard` — `scrubPii` outbound query redaction with strict response validation (`hadPii` boolean; when `hadPii` is true, a non-empty `redactedText` that differs from the input). The `pii_guard` role is optional: a disabled slot, or a slot with no targets, returns the input unchanged. A configured guard fails closed by default: when every target fails or has no usable endpoint, it throws `PiiUnavailableError`. A saved role setting that cannot be read (`slot.error`) throws too. Set `failOpen: true` on the slot to return the input unredacted with `degraded: true` instead.

## Core AI Adapters

- A `RerankerClient` can be passed to `createReranker` of `@agent-fabric/core/ai` as its one model, a `/rerank` model. A failed rerank keeps the input order; no other model is asked.
- `toChatModel(provider, modelId, options?: CoreAdapterOptions): ChatModel` — Adapts a `BaseModelProvider` or `ActiveModelProvider` to the `@agent-fabric/core/ai` `ChatModel` interface (`complete` and `stream`), forwarding `options?.timeoutMs` and `options?.signal` alongside per-request `AbortSignal`s.
- `toEmbedder(provider, modelId, options?: CoreAdapterOptions): EmbeddingModel` — Adapts a `BaseModelProvider` or `ActiveModelProvider` to the `@agent-fabric/core/ai` `EmbeddingModel` interface (`embed`), composing `options?.timeoutMs` and `options?.signal` with per-request cancellation.

## `OllamaLLM`

- `OllamaLLM.generateObject` and `OllamaLLM.streamObject` share request preparation with `generateText` and `streamText`, honouring `signal`, `options.timeoutMs`, `options.model`, and `numCtx` (default `32000`).

## Provider Discovery & Error Reporting

- `provider.discover({ timeoutMs = 8000, signal })` bounds model discovery requests and supports `AbortSignal` cancellation.
- In `ModelRegistry`, failed or timed-out discovery returns the provider's configured custom models (or empty `chatModels` / `embeddingModels` lists when none are configured) with `status: 'error'` and `error` set to the redacted failure message (truncated to 200 chars, never a synthetic model entry), and `addProvider` / `updateProvider` run `Provider.parseAndValidate` before persisting settings.

See [docs/MODELS.md](../../../docs/MODELS.md) for the shared `@agent-fabric/core/ai` contract and exported type inventory.

## License

MIT — see [LICENSE](LICENSE).
