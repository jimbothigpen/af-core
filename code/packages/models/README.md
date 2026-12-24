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
- `@agent-fabric/models/http` — the model settings API as Web-Standard route handlers.
- `@agent-fabric/models/ui` — the shared React settings page.

## Model settings

```ts
// lib/model-settings.ts
import { createModelSettingsHandlers, createSecretsPort, modelRegistryPort } from '@agent-fabric/models/http';

export const settings = createModelSettingsHandlers({
  registry: modelRegistryPort(modelRegistry),
  secrets: createSecretsPort(),
  auth: async (req) => requireSettingsAccess(req), // session and CSRF checks; may return a Response
  audit: (event) => writeAudit(event),
});

// app/api/providers/route.ts
export const { GET, POST } = settings.providers;
// app/api/providers/[id]/route.ts          -> settings.provider        (PATCH, DELETE)
// app/api/providers/[id]/models/route.ts   -> settings.providerModels  (GET, POST, DELETE)
// app/api/providers/[id]/test/route.ts     -> settings.providerTest    (POST)
```

```tsx
'use client';
import { ModelSettingsPage, createModelSettingsClient } from '@agent-fabric/models/ui';

const client = createModelSettingsClient({ headers: () => ({ 'x-csrf-token': readCsrfToken() }) });
export default () => <ModelSettingsPage client={client} />;
```

The page needs `react`/`react-dom` 18 or 19, and Tailwind must scan
`node_modules/@agent-fabric/models/dist/ui/**/*.js` besides core's UI.

### Ports

- `registry` — `getActiveProviders()` returns `{ id, name, type, config, chatModels, embeddingModels }`
  with the unredacted `config`, then `addProvider`, `updateProvider`, `removeProvider`,
  `addProviderModel`, `removeProviderModel`. A service with its own store implements these;
  `modelRegistryPort()` adapts `ModelRegistry`.
- `secrets` — `redact(config, fields)` and `merge(stored, incoming, fields)`. A field of type
  `password` is a secret; its `key` may be a dot path. Config keys ending in `apiKey`, `secret`,
  `password` or `token` are treated as secrets even when undeclared.
- `auth` — `{ ok, isAdmin, operator, userId, tenantId }` or a `Response`. Writes and `/test`
  need `operator` when it is a boolean, otherwise `isAdmin`. Reads by others carry no config.
- `audit` — receives the action, ids, outcome and field names, never config values.
- `extra(provider, type, ctx)` — service fields. `ctx.roles` comes from the `roles` option
  (or `auth`'s `roles`), in the order given, on every request.
- `validateExtra(provider, mergedConfig)` — field errors; `field` may name a whole map.
- `runtime(provider)` — `{ sessions, maxSessions }`, shown and never stored.
- `test(provider, { signal })` — replaces the connection probe.
- Also: `testTimeoutMs` (default 15 s), `fetchImpl` (guarded fetch for the probe),
  `providers` (provider types offered).

### Rules the handlers enforce

- `********` means "keep the stored secret".
- A stored secret is bound to its address: changing the scheme, host or port of a
  `baseURL`, `base_url` or `endpoint` key requires the secret to be entered again.
- Only an operator may change `allowHttp`.
- `/test` reads nothing from the request. It lists the models with the stored configuration
  and asks for one short completion. The key is removed from any error text.

`customHeaders` is a plain field: do not put credentials in it.

## License

MIT — see [LICENSE](LICENSE).
