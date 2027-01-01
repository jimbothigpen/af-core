# Adoption Guide: Outgoing Requests, Redis, Fallback Engine, and Models

This guide shows how to move a service's outbound HTTP calls, Redis clients/caching/locking/rate-limiting, and LLM fallback and model bindings onto `@agent-fabric/core` and `@agent-fabric/models`.

All symbol names, options, and defaults below match `main` of `af-core` (`@agent-fabric/core` 0.4.0, `@agent-fabric/models` 0.4.0).

---

## 1. Outgoing Requests

### Old code pattern in our services

Services called global `fetch(...)` directly for user-supplied URLs, third-party APIs, and webhook deliveries without DNS pinning, private/metadata IP blocking, response size caps, or cross-origin credential stripping, or maintained partial local `isPrivateIp` / `assertSafeUrl` helpers.

### Core call that replaces it

Use `safeFetch`, `createGuardedFetch`, `sendWebhook`, and `isDeliverableUrl` from `@agent-fabric/core/net`:

```ts
import {
  createGuardedFetch,
  isDeliverableUrl,
  safeFetch,
  SafeFetchError,
  sendWebhook,
} from '@agent-fabric/core/net';

export async function fetchAndDeliver(
  targetUrl: string,
  webhookUrl: string,
  webhookSecret: string,
) {
  try {
    // 1. Buffered, SSRF-guarded request with DNS pinning and body/time caps
    const response = await safeFetch(targetUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      maxRedirects: 5,
      maxBytes: 512 * 1024,
      timeoutMs: 15_000,
    });
    const payload = await response.json();

    // 2. Standard `fetch`-compatible wrapper for SDKs or streaming responses
    const guardedFetch = createGuardedFetch({
      egress: 'public',
      allowedPorts: [80, 443],
      connectTimeoutMs: 5_000,
    });
    const streamRes = await guardedFetch(targetUrl, { method: 'HEAD' });

    // 3. Signed webhook delivery (HMAC-SHA256)
    const deliverable = await isDeliverableUrl(webhookUrl, { egress: 'public' });
    if (deliverable) {
      await sendWebhook({
        url: webhookUrl,
        body: JSON.stringify({ status: streamRes.status, data: payload }),
        secret: webhookSecret,
        timeoutMs: 10_000,
      });
    } else {
      throw new Error('Webhook target address was refused');
    }

    return payload;
  } catch (error) {
    if (error instanceof SafeFetchError) {
      if (error.code === 'dns_failed') {
        return new Response('try again', { status: 503 });
      }
      throw new Error(`Blocked outbound request (${error.code}): ${error.message}`);
    }
    throw error;
  }
}
```

### Settings and defaults

| Symbol / Env | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `safeFetch` | `method` | `'GET'` | HTTP/HTTPS only; no URL credentials |
| `safeFetch` | `maxRedirects` (`DEFAULT_MAX_REDIRECTS`) | `5` | Rejects `https` to `http` downgrades; keeps only `CROSS_ORIGIN_ALLOWED_HEADERS` cross-origin |
| `safeFetch` | `maxBytes` (`DEFAULT_MAX_BYTES`) | `524_288` (`512 * 1024`) | Aborts response if body exceeds 512 KiB |
| `safeFetch` | `timeoutMs` (`DEFAULT_TIMEOUT_MS`) | `15_000` | Total request deadline in ms, shared by all addresses of the name: when one refuses or does not answer, the next is tried, never after the request was sent |
| `safeFetch` | `egress` | `'private'` | `'public'`, `'private'`, or `'any'`; unset, the saved `outbound.allowPrivate`, else `OUTBOUND_ALLOW_PRIVATE` (default `true`), picks `'private'` or `'public'` |
| `safeFetch` | `allowLoopback` | `egress !== 'public'` | Pass `allowLoopback: false` with `egress: 'private'` to allow LAN addresses while refusing loopback (`127.0.0.0/8`, `::1`, and IPv6-mapped loopback) |
| `safeFetch` | `allowedHosts` | `outbound.allowedHosts`, else `OUTBOUND_ALLOWED_HOSTS` | Also reads deprecated `SCRAPER_ALLOWED_INTERNAL_HOSTS`; metadata/link-local remain blocked |
| `safeFetch` | `allowedPorts` | `[80, 443]` | Standard HTTP/HTTPS ports only unless overridden |
| `createGuardedFetch` | `egress` / `allowLoopback` / `allowedPorts` / `connectTimeoutMs` | as `safeFetch` / `egress !== 'public'` / `[80, 443]` / `undefined` | `typeof fetch` compatible (streamed); internal redirect cap is `20`; accepts `resolve` hook |
| `sendWebhook` | `timeoutMs` | `10_000` | Uses `createGuardedFetch` with `redirect: 'error'` |
| `sendWebhook` | `headerNames` | `X-AF-Signature`, `X-AF-Timestamp` | `sha256=<hex>` HMAC over `${timestamp}.${body}` |

### What changes for users

- Loopback and private (RFC1918, CGNAT, unique local) addresses are **allowed by default**. Metadata and link-local destinations remain forbidden in every mode, and other reserved ranges (documentation, benchmarking, multicast) stay refused unless the host is listed. Pass `allowLoopback: false` with `egress: 'private'` to permit private ranges while still refusing loopback (including on redirects).
- **To block private addresses**, set `OUTBOUND_ALLOW_PRIVATE=false`, or turn off `outbound.allowPrivate` in Settings; calls then fail with `SafeFetchError`. `OUTBOUND_ALLOWED_HOSTS` or `outbound.allowedHosts` (comma-separated `host`, `host:port`, `*.domain`) lists the hosts that may still be called. A saved setting wins over the variable; a variable set with nothing saved locks the setting. A caller's explicit `egress`, `allowPrivate` or `allowedHosts` wins over both.
- For user-supplied URLs that must never reach your network, pass `egress: 'public'`.
- **Runtime settings** need the schema and the provider, as in the template: spread `outboundSettingsDefinition` into `defineSettings`, and at start call `setOutboundSettingsProvider` with `configManagerOutboundSettings(manager)` after `manager.load()`. If the provider fails, the call is refused.
- `createGuardedFetch` and `sendWebhook` try the validated addresses of each target in resolver order. Another address is tried only if the connection could not be established; requests are never retried after a connection is established, and `POST` bodies are preserved across connection failures. For `createGuardedFetch`, `connectTimeoutMs` applies separately to each address (unset by default); the caller's abort signal stops the entire address loop, while `sendWebhook`'s `timeoutMs` limits the whole delivery.
- Redirects from `https://` to `http://` are rejected, cross-origin redirects strip credential headers (`authorization`, `cookie`, `proxy-authorization`, `x-api-key`, `x-auth-token`), and responses larger than `maxBytes` abort.
- Webhook endpoints receive `X-AF-Signature` and `X-AF-Timestamp` headers for verification.

### How to go back

- Replace `safeFetch` or `createGuardedFetch(...)` with global `fetch` (plus an `AbortSignal.timeout(...)`) if a non-standard outbound transport is temporarily required, and replace `sendWebhook` with a direct `fetch` `POST`.

---

## 2. Redis

### Old code pattern in our services

Services instantiated `new Redis(process.env.REDIS_URL)` directly with custom retry/timeout options, omitted `enableReadyCheck: false` (breaking restricted ACL users), duplicated publisher/subscriber setup without `REDIS_SUBSCRIBER_OVERRIDES`, or implemented ad-hoc JSON caches, distributed locks, and rate limiters that failed when Redis was not configured.

### Core call that replaces it

Use `resolveRedisConfig`, `createRedisClients`, `createCache`, `createConfigInvalidation`, `createRateLimiter`, `createLock`, and `probeRedis` from `@agent-fabric/core/cache`:

```ts
import {
  createCache,
  createConfigInvalidation,
  createLock,
  createRateLimiter,
  createRedisClients,
  probeRedis,
  resolveRedisConfig,
} from '@agent-fabric/core/cache';

export async function createRedisServices(env: NodeJS.ProcessEnv = process.env) {
  const cfg = resolveRedisConfig(env);
  const clients = createRedisClients(cfg);
  const publisher = clients?.publisher ?? null;
  const subscriber = clients?.subscriber ?? null;

  const cache = createCache({ client: publisher, keyPrefix: cfg.keyPrefix });
  const invalidation = createConfigInvalidation(publisher, subscriber);
  const rateLimiter = createRateLimiter({
    client: publisher,
    onStoreError: 'open',
  });
  const lock = createLock({
    client: publisher,
    onStoreError: 'closed',
  });

  const cached = await cache.getOrSet('example:item:1', 60, async () => ({ ok: true }));
  const decision = await rateLimiter.check('tenant:default:ip:127.0.0.1', {
    limit: 60,
    windowMs: 60_000,
  });
  const handle = await lock.acquire('example:job:sync', 30_000);
  if (handle) {
    try {
      await handle.renew(30_000);
    } finally {
      await handle.release();
    }
  }
  const health = await probeRedis(publisher);

  return { publisher, subscriber, cache, invalidation, rateLimiter, lock, cached, decision, health };
}
```

### Settings and defaults

| Symbol / Env | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `resolveRedisConfig` | `REDIS_BACKEND` | Auto (`sentinel`, `standalone`, or `memory`) | Picks `sentinel` if `REDIS_SENTINELS` set, `standalone` if `REDIS_URL` set, else `memory` |
| `resolveRedisConfig` | `REDIS_DB` | `0` | Redis logical database index |
| `resolveRedisConfig` | `REDIS_TLS` / `REDIS_CA_FILE` | `false` / `undefined` | Enables TLS and optional CA file |
| `resolveRedisConfig` | `REDIS_MASTER_NAME` | `'mymaster'` | Sentinel master set name |
| `resolveRedisConfig` | `REDIS_KEY_PREFIX` / `REDIS_ENABLE_CLIENT_KEY_PREFIX` | `'af:'` / `false` | `ioredis` client-level `keyPrefix` is off by default |
| `buildRedisOptions` | `connectTimeout` / `commandTimeout` | `4000` ms / `3000` ms | `maxRetriesPerRequest: 1`, `enableReadyCheck: false`, backoff `Math.min(times * 250, 5000)` |
| `REDIS_SUBSCRIBER_OVERRIDES` | `role: 'subscriber'` | `maxRetriesPerRequest: null`, `commandTimeout: undefined` | Applied automatically by `createRedisClients` |
| `createCache` | `keyPrefix` | `'af:'` | Fails open (`null`) when `client` is `null` or Redis errors |
| `createRateLimiter` | — | — | See [Requests guide](requests.md#3-limits) for options and defaults |
| `createLock` | `keyPrefix` / `onStoreError` | `'af:lock:'` / `'closed'` | Supports Redis Lua locks (`client`), Postgres advisory locks (`pg`), or in-memory fallback |

### What changes for users

- Services start cleanly in `memory` mode when `REDIS_URL` and `REDIS_SENTINELS` are unset: `createCache` bypasses Redis, and `createRateLimiter` uses an in-memory map capped at `10_000` keys.
- Restricted Redis ACL users work out of the box because `enableReadyCheck` is `false`.
- `createLock` defaults `onStoreError` to `'closed'` (fail-closed) unless `'open'` is explicitly passed (see [Requests guide](requests.md#3-limits) for `createRateLimiter`).

### How to go back

- Instantiate `new Redis(process.env.REDIS_URL)` directly from `ioredis` instead of `createRedisClients` / `createRedisClientFromEnv`, and call `redis.get` / `redis.set` directly in place of `createCache`.

---

## 3. Fallback Engine and Models

### Old code pattern in our services

Services constructed `new OpenAI(...)` directly from raw `process.env.OPENAI_*` values, wrote custom retry loops on `429`/`503` without `Retry-After` or per-target circuit breaking, hardcoded model IDs instead of role bindings, or sent unbounded batches to shared-GPU embedding and reranker endpoints.

### Core call that replaces it

Use `createAiClient`, `defineRoleCatalogue`, `createEmbedder`, and `createReranker` from `@agent-fabric/core/ai` (and `ModelRegistry` / `ModelSlotRunner` / `toChatModel` from `@agent-fabric/models` when using multi-provider configs or llama-server `/slots` probing):

```ts
import {
  createAiClient,
  createEmbedder,
  createReranker,
  defineRoleCatalogue,
  type RoleSettingsStore,
} from '@agent-fabric/core/ai';

export async function runModelPipeline(
  settings: RoleSettingsStore,
  embeddingModelId: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const ai = createAiClient({ env, maxRetries: 0 });
  const roles = defineRoleCatalogue('af-example', [
    { key: 'assistant', name: 'Assistant', category: 'chat', description: 'Status summaries' },
    { key: 'reranker', name: 'Reranker', category: 'chat', description: 'Document relevance' },
  ], {
    env,
    settings,
    createModel: (target) => target.providerId ? undefined : ai.chat(target.modelKey),
    fallbackOptions: { saturationStatuses: [429, 503], maxWaitMs: 0 },
  });

  const llm = roles.resolveRole('assistant');
  const rerankModel = roles.resolveRole('reranker');
  if (!llm || !rerankModel) {
    throw new Error('Required assistant or reranker role is disabled or unconfigured');
  }

  const completion = await llm.complete({
    messages: [{ role: 'user', content: 'Summarize the latest status.' }],
  });

  const embedder = createEmbedder(ai.embedding(embeddingModelId));
  const embedResult = await embedder.embed(['Document A', 'Document B'], {
    batchSize: 16,
    timeoutMs: 90_000,
  });

  const reranker = createReranker(rerankModel);
  const rerankResult = await reranker.rerank({
    query: 'status',
    documents: ['Doc 1', 'Doc 2', 'Doc 3', 'Doc 4'],
    timeoutMs: 35_000,
  });

  return { completion, embedResult, rerankResult };
}
```

Saved settings win over environment variables with `defineRoleCatalogue`; the older `defineServiceRoles` gives the environment precedence. Pass your service's settings manager as `settings`: saved JSON slots at `ai.roles.<role>` override `AF_<SVC>_ROLE_<ROLE>`. Each chat role has ordered targets, so put primary and fallback models in the same slot. This single-provider sample accepts unqualified model keys only; a multi-provider service must resolve `target.providerId` through its own provider registry instead of silently using the default provider. Embeddings use a separate explicit model ID because `resolveRole` returns a chat model.

#### Standard model roles

Every service has the same nine roles and can add its own. Declare them with `defineModelRoles` instead of a list of your own:

| Role | Category | Fail open by default | Use |
| --- | --- | --- | --- |
| `agent` | `chat` | no | The model of the agents inside the service |
| `utility` | `chat` | no | Short side tasks |
| `embedding` | `retrieval` | no | Vectors for search |
| `reranker` | `retrieval` | yes | Order of search results |
| `decision` | `decision` | yes | Small, quick yes/no and choice questions (`SystemOneClient`) |
| `stt` | `speech` | no | Speech to text |
| `tts` | `speech` | no | Text to speech |
| `ocr` | `document` | no | Text from images and scans |
| `pii_guard` | `document` | no | Check for personal data. Optional: with no model, text passes through unchecked; a configured guard that fails blocks it |

```ts
import {
  MODEL_ROLE_CATEGORY_LABELS,
  defineModelRoles,
  type RoleSettingsStore,
} from '@agent-fabric/core/ai';

export function serviceModelRoles(settings: RoleSettingsStore) {
  const roles = defineModelRoles('af-example', {
    settings,
    own: [{ key: 'writer', name: 'Writer', category: 'chat', description: 'Writes pages' }],
  });
  const agentIsSet = roles.getSlot('agent').targets.length > 0;
  return { roles, agentIsSet, categoryLabels: MODEL_ROLE_CATEGORY_LABELS };
}
```

A role without a model is allowed: the service starts, and the role counts as not set (no targets). An own role with a standard key, or a key used twice, throws at start. A saved value wins over `AF_<SVC>_ROLE_<ROLE>`.

Model providers in `@agent-fabric/models` use plain global `fetch` unless the service supplies `ProviderRuntimeContext.fetchImpl`. Give each provider a guarded fetch for discovery and inference:

```ts
import { createGuardedFetch } from '@agent-fabric/core/net';
import { createProviderInstance, OpenAIProvider } from '@agent-fabric/models';

export function createGuardedModelProvider(apiKey: string) {
  return createProviderInstance(
    OpenAIProvider,
    'openai',
    'OpenAI',
    { apiKey, baseURL: 'https://api.openai.com/v1' },
    { fetchImpl: createGuardedFetch({ egress: 'public', allowedPorts: [443], connectTimeoutMs: 5_000 }) },
  );
}
```

Private model gateways need an explicit outbound host policy; do not switch to unrestricted global `fetch` to reach them.

`SystemOneClient` and `askSystemOne` (`@agent-fabric/models`) take `state` as a string or an object. Answers are typed by `type`:

```ts
import { askSystemOne } from '@agent-fabric/models';

const { answers } = await askSystemOne(
  {
    state: { ticket: { priority: 'high', open: true } },
    questions: {
      urgent: { type: 'noul', instructions: 'Is the ticket urgent?' },
      team: { type: 'choice', instructions: 'Which team owns it?' },
      risk: { type: 'score', instructions: 'How risky is it?' },
    },
  },
  { baseUrl: process.env.SYSTEMONE_URL ?? '' },
);

answers.urgent; // noul: score = probability the answer is true
answers.team; // choice: choice (best option), probabilities (per option), confidence
answers.risk; // score: score (expected level index), probabilities, legend (level descriptions), confidence
```

The fields are typed as the server documents them and are not checked at runtime. An invalid `state` (neither string nor object) throws `Invalid SystemOne request`.

### Settings and defaults

| Symbol / Env | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `resolveProviderConfig` | `OPENAI_BASE_URL` / `OPENAI_API_KEY` | `undefined` | Decrypts `enc:v1:...` keys automatically via `resolveProviderKey` |
| `resolveProviderConfig` | `OPENAI_CUSTOM_HEADERS` | `{}` | JSON object of string header values |
| `resolveProviderConfig` | `OPENAI_TIMEOUT_MS` (`DEFAULT_REQUEST_TIMEOUT_MS`) | `60_000` | Request timeout in ms |
| `createOpenAiClient` | `maxRetries` | `0` | Disables SDK retries so `FallbackLLM` owns `Retry-After` backoff |
| `defineRoleCatalogue` | `settings` / `AF_<SVC>_ROLE_<ROLE>` | Saved `ai.roles.<role>` slot, then environment, then empty targets | `resolveRole` returns `undefined` when disabled or unconfigured unless fail-open supplies a default model |
| `FallbackLLM` | `saturationStatuses` / `maxWaitMs` | `[429, 503]` / `0` | Cooldowns: `TRANSIENT_COOLDOWN_MS` (`5_000` ms), `HARD_COOLDOWN_MS` (`180_000` ms) after `HARD_FAILURE_THRESHOLD` (`3`) |
| `createEmbedder` | `batchSize` (`EMBED_BATCH_SIZE`) / `timeoutMs` (`EMBED_TIMEOUT_MS`) | `16` / `90_000` | Fail-open: returns `null` vectors and `degraded: true` on batch failure |
| `createReranker` | `maxDocs` (`MAX_RERANK_DOCS`) / `maxDocChars` (`MAX_RERANK_DOC_CHARS`) | `16` / `450` | `RERANK_TIMEOUT_MS` (`35_000` ms); skips when `<= RERANK_SKIP_THRESHOLD` (`3`) docs; fail-open |
| `ModelSlotRunner` (`@agent-fabric/models`) | `enableSlotProbing` | `true` | Probes llama-server `/slots` and shares `TargetCircuitBreaker` cooldown logic |

### What changes for users

- Saved role slots take precedence over environment bindings; check `resolveRole` for `undefined` before using a required chat role.
- Saturated providers (`429`/`503` or timeouts) automatically fail over to secondary targets and honor `Retry-After` cooldowns instead of retrying against an overloaded GPU.
- Embedding and reranking calls are bounded and fail-open (`degraded: true` or original document order), so a busy shared GPU does not break user requests.

### How to go back

- Call `ai.chat(modelId)` (or `new OpenAI(...)`) directly without `createFallbackLLM`, and replace `defineRoleCatalogue` with direct environment or config lookups.

---

## 5. Reranker Queue, Transactional Repeat Protection, Run Control, Blocked Ranges (`0.4.3`)

### `RerankerClient` queue (`core-914`)

`RerankerClient` from `@agent-fabric/models` limits and bounds calls to a shared GPU:

- `maxConcurrent`: open requests per target; further calls wait in line. No limit when unset.
- `budgetMs`: time one request to one target may take, counted from its start (the shorter of this and `timeoutMs` applies).
- `totalMs`: time the whole call may take, the wait for a free target included. When it is over, the given order comes back with `reason: 'busy'`.
- `raceFreeTargets`: when `true` with `targets`, race every currently free target together and return the first successful response (default `false`).
- `maxQueue`: maximum waiting calls per client; overflow fails open with `reason: 'busy'`. Unset means unlimited.
- `queueMs`: maximum time in ms spent waiting for a free target, per wait; timeout fails open with `reason: 'busy'`. Unset means unlimited.

```ts
import { RerankerClient } from '@agent-fabric/models';

const reranker = new RerankerClient({
  baseUrl: 'http://reranker:8080',
  maxConcurrent: 2,
  budgetMs: 5_000,
  totalMs: 8_000,
});
```

With these options results also carry `reranked`. Targets of a client can set their own `maxConcurrent` and `budgetMs`.

### `idempotentInTransaction` (`core-915`)

`idempotentInTransaction(tx, { key, fingerprint, ttlSeconds, lookup? }, fn)` from `@agent-fabric/core/ops` claims the key inside the caller's transaction, so the record and the writes of `fn` commit or roll back together. It needs a transaction client (inside `withTransaction`); a root client throws `TypeError`. A reused key with another fingerprint answers `409 idempotency_conflict`. `lookup` finds keys the service stored in its own table before.

### `createAgentRunner` `control` (`core-916`)

`control` has the hooks `beforeStep(state)` and `afterStep(state)`, asked between steps. An answer is `'continue'` (or nothing), `{ pause: true }`, `{ addMessages }` (redirect), or `{ stop: true, reason }`. A paused run returns `status: 'paused'` and a `checkpoint`; `runner.resume(checkpoint, extraMessages?)` continues it, and the first `beforeStep` has `state.resumed === true` so a hook does not pause it twice.

```ts
import type { AgentControl } from '@agent-fabric/core/agent';

export const control: AgentControl = {
  beforeStep(state) {
    if (state.resumed) return 'continue';
    if (state.usedMs > 60_000) return { pause: true };
    return undefined;
  },
  afterStep(state) {
    if (state.answered && state.usedTokens > 100_000) return { stop: true, reason: 'token budget' };
    return { addMessages: [] };
  },
};
```

Pass it as `control` in the run options.

### `@agent-fabric/core/net/blocked-address-ranges.json` (`core-917`)

The build writes the SSRF block list of `@agent-fabric/core/net` (`blockedAddressRanges`) to a JSON file, so non-TypeScript tools (proxies, Go or Python services, firewall rules) use the same ranges and reasons.

```bash
node -e "console.log(require('@agent-fabric/core/net/blocked-address-ranges.json'))"
```

### How to go back

- Leave `maxConcurrent`, `budgetMs`, `totalMs` and `control` unset; use `idempotent` for repeat protection outside a transaction.
