# `@agent-fabric/models`

Shared model providers, role-based registry and circuit breaker, multimodal specialists, and PII guard for Agent Fabric (`af-*`) services.

## Install

```bash
npm install @agent-fabric/models @agent-fabric/core
```

Requires Node.js `>=22.18.0`. `@huggingface/transformers` is an optional peer dependency required only for local Transformers embeddings.

## Subpath Exports

- `@agent-fabric/models` — Full package surface including `ModelSlotRunner`, `RoleCircuitBreaker`, `resolveSlotRunner`, providers, registry, specialists, `scrubPii`, `SystemOneClient` (`POST /v1/systemone`), and the fail-open `RerankerClient` (`POST /rerank`).
- `@agent-fabric/models/providers` — Provider adapters (`OpenAIProvider`, `AnthropicProvider`, `GeminiProvider`, `GroqProvider`, `OllamaProvider`, `LMStudioProvider`, `LemonadeProvider`, `TransformersProvider`), `createProviderInstance`, and `getModelProvidersUIConfigSection`.
- `@agent-fabric/models/registry` — `ModelRegistry` and `createInMemoryRegistryCache` for model discovery and role routing.
- `@agent-fabric/models/specialists` — `extractTextWithOcr`, `synthesizeSpeech`, `transcribeAudio`, `transcribeAudioWithStt`, and `sanitizeSpeechText`.
- `@agent-fabric/models/pii-guard` — `scrubPii` outbound query redaction with strict response validation (`hadPii` boolean; when `hadPii` is true, a non-empty `redactedText` that differs from the input). It fails open by default: if every target fails, it returns the input unredacted with `degraded: true`. Set `failOpen: false` on the `piiGuard` role slot to throw instead. A disabled or empty slot returns the input unchanged.

## License

MIT — see [LICENSE](LICENSE).
