# `@agent-fabric/models`

Shared model providers, role-based registry and circuit breaker, multimodal specialists, and fail-closed PII guard for Agent Fabric (`af-*`) services.

## Install

```bash
npm install @agent-fabric/models @agent-fabric/core
```

Requires Node.js `>=22.18.0`. `@huggingface/transformers` is an optional peer dependency required only for local Transformers embeddings.

## Subpath Exports

- `@agent-fabric/models` — Full package surface including `ModelSlotRunner`, `RoleCircuitBreaker`, `resolveSlotRunner`, providers, registry, specialists, and `scrubPii`.
- `@agent-fabric/models/providers` — Provider adapters (`OpenAIProvider`, `AnthropicProvider`, `GeminiProvider`, `GroqProvider`, `OllamaProvider`, `LMStudioProvider`, `LemonadeProvider`, `TransformersProvider`), `createProviderInstance`, and `getModelProvidersUIConfigSection`.
- `@agent-fabric/models/registry` — `ModelRegistry` and `createInMemoryRegistryCache` for model discovery and role routing.
- `@agent-fabric/models/specialists` — `extractTextWithOcr`, `synthesizeSpeech`, `transcribeAudio`, `transcribeAudioWithStt`, and `sanitizeSpeechText`.
- `@agent-fabric/models/pii-guard` — `scrubPii` outbound query redaction with strict response validation (`hadPii` boolean + non-empty `redactedText` when `hadPii` is true) and configurable `failOpen` behavior.

## License

MIT — see [LICENSE](LICENSE).
