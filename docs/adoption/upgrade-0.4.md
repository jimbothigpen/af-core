# Upgrading from 0.3 to 0.4

This page lists every breaking change in `0.4.0`, grouped in the order a service developer hits them from install through runtime.

---

## 1. Install and types

| What changes | How you notice it | What to do |
| --- | --- | --- |
| `ChatCompletionResult.usage` and `TokenUsage` fields (`promptTokens`, `completionTokens`, `totalTokens`) are optional (`undefined` when unknown, never `0`). | Compile error when reading usage fields as `number`, or missing counts at runtime. | Guard for `undefined` (for example `usage?.totalTokens ?? 0`) instead of assuming numbers. |
| Agent audit token fields are optional (`undefined` when unknown). | Compile error or `NaN` in audit readers expecting numbers. | Handle missing token fields in audit consumers and reports. |
| Test helpers: `fakeAfKeys` treats expired keys as inactive (accepts optional `now` clock); `fakeOidcProvider` requires PKCE `S256` on `issueCode`/`/authorize`, verifies `code_verifier`, `redirect_uri`, and single-use codes on `/token`, and supports `clientSecret`. | Tests using `fakeAfKeys` or `fakeOidcProvider` fail. | Send valid PKCE `S256` challenges, matching `redirect_uri`, and single-use codes in OIDC tests; use non-expired keys or pass `now` in `fakeAfKeys`. |

---

## 2. Start and settings

| What changes | How you notice it | What to do |
| --- | --- | --- |
| `OPENAI_TIMEOUT_MS` values below `1` (including `0` and negative values) are rejected at startup by `assertCoreEnv`. | Start stops with `Invalid integer for OPENAI_TIMEOUT_MS: expected at least 1`. | Remove `OPENAI_TIMEOUT_MS=0` or set a positive integer in milliseconds (default `60000` when unset). |
| `getEnvBool` and `getEnvInt` reject malformed non-empty values with setting-named, value-redacted errors; `LOCAL_LOGIN_RPM`, `LOCAL_LOGIN_WINDOW_MS`, and `LOCAL_LOGIN_GLOBAL_RPM` use `getEnvInt` so `0` disables the limit instead of meaning the default. | Start stops with `Invalid boolean for <NAME>` or `Invalid integer for <NAME>`, or `0` disables throttling. | Fix malformed env values or leave them unset for defaults; omit or set positive numbers if throttling should stay enabled. |
| `createSecretStore()` without configuration throws `SecretStoreError` (`invalid_config`) instead of returning an in-memory store. | Start stops with `SecretStoreError`. | Pass `backend: 'memory'` (or `SECRETS_BACKEND=memory`) for ephemeral storage, pass `client` (`DbClient`) for SQL storage, or set `OPENBAO_ADDR` for OpenBao. |
| `OpenBaoSecretStore` validates KV v2 envelopes (`SecretStoreProtocolError`), merges scalar `set` with CAS, requires `replace: true` in `setRecord`, soft-deletes in `delete`, adds `getRecordWithVersion` / `deleteVersions` / `destroyAll`, and lists sorted recursive full keys. | `SecretStoreProtocolError` on malformed envelopes, record overwrite rejected without `replace: true`, or relative keys expected from `list()`. | Pass `{ replace: true }` to overwrite records in `setRecord`, handle full key paths from `list()`, and use `destroy`/`destroyAll` for permanent deletion. |
| `resolveRedisConfig`, `parseSentinelHosts`, and `buildRedisOptions` add `REDIS_BACKEND` (`memory \| standalone \| sentinel`), `REDIS_CA_FILE`, and standalone `host`/`port` (rejecting `url` + `host`); sentinel parsing rejects empty lists/hosts and invalid ports and strips IPv6 brackets (`[::1]:26379` -> `::1`). | Start stops with Redis config or sentinel validation error. | Set `REDIS_BACKEND` consistently with `REDIS_URL`/`REDIS_SENTINELS`, do not pass both `url` and `host`, and provide valid `host:port` sentinel entries. |
| `createBlobStorage` throws naming missing `S3_ENDPOINT` / `S3_BUCKET` when `S3_ENABLED=true`. | Start stops with `S3 storage is enabled (S3_ENABLED=true) but missing required settings: ...`. | Set `S3_ENDPOINT` and `S3_BUCKET`, disable `S3_ENABLED`, or pass `onIncompleteS3: 'local'`. |
| `resolveBackend` throws on conflicting `DATABASE_URL` and `DB_BACKEND=sqlite` or unknown backends and lets `options.backend` override env; `resolveSqlitePath` preserves `':memory:'`; `assertHaTopology` checks `haMode` / `replicas > 1` after options are applied. | Start stops with `Unknown DB_BACKEND`, conflict error, or `HaTopologyError`. | Remove `DATABASE_URL` / `DB_*` parts when using `sqlite`, and provide PostgreSQL + Redis when `HA_MODE=true` or `REPLICAS > 1`. |
| `resolveBackend` rejects unknown `DB_BACKEND` values and accepts `pg` and `postgresql` aliases. | Start stops with `Unknown DB_BACKEND: ...`. | Use `sqlite`, `postgres`, `pg`, or `postgresql` for `DB_BACKEND`. |

See [Settings, Secrets, Database, Migrations, and Audit](./settings-data.md) for current wiring.

---

## 3. Sign-in and keys

| What changes | How you notice it | What to do |
| --- | --- | --- |
| `TRUST_PROXY` accepts a non-negative integer hop count or comma-separated IPv4/IPv6 addresses and CIDR networks (invalid entries throw naming the offending entry instead of falling back to `0`), strips ports/brackets, rejects non-IPs, and exports `resolveClientAddress` and `assertTrustProxy` (called in `af-template` `instrumentation.ts`). | Start stops on invalid `TRUST_PROXY` entry. | Set `TRUST_PROXY` to a valid hop count or IP/CIDR list, and call `assertTrustProxy()` at startup. |
| Removed `unknownIpRpm`, `resolveUnknownIpRpm`, `LOCAL_LOGIN_UNKNOWN_IP_RPM`, `DEFAULT_LOCAL_LOGIN_UNKNOWN_IP_RPM`, and `NO_IP_GLOBAL_BUCKET_KEY`; requests without a trusted client IP are throttled per username only (`u:<username>`). | Compile error on removed exports, or `LOCAL_LOGIN_UNKNOWN_IP_RPM` ignored. | Remove references to `unknownIpRpm` and `LOCAL_LOGIN_UNKNOWN_IP_RPM`; rely on per-username throttling (`u:<username>`). |
| Added `throttleLocalLoginAsync` and `AsyncRateLimiter` support in `authenticateApiKey` (sign-in fails closed, API keys fail open by default), and removed the unknown-IP common login bucket. | Other answer (`429` / `503`) if login rate-limiter store fails, or removed unknown-IP bucket behavior. | Use `throttleLocalLoginAsync` with a shared `AsyncRateLimiter` and handle fail-closed login throttling. |
| `authenticateApiKey` defaults `grantMode` to `'intersect'`, adds `localKeyPrefixes`, `hashers`, `ApiKeyStore.findByHash`, `expiresAt`/`ownerActive` enforcement, `acceptWildcardGrants` (default `false`), and per-configuration caching in `getEnvAfKeysClient`. | Keys receive fewer grants (`intersect`), wildcard `*` grants are dropped, or expired/inactive-owner keys are rejected. | Pass `grantMode: 'additive'` or `acceptWildcardGrants: true` only if required, implement `findByHash` on custom `ApiKeyStore`s, and ensure keys have valid `expiresAt` and active owners. |
| `assertCsrf` checks every request carrying the session cookie, even with `Authorization: Bearer` or an API key header (`prefersBearer` defaults to `false`). Without the cookie, Bearer and `apiKeyHeaders` (default `['x-api-key']`) skip the check. | Other answer (`403`) on cookie-bearing API requests that also send Bearer/API key headers. | Drop the session cookie on API clients or pass `prefersBearer: true` in `CsrfConfig` only when Bearer auth takes precedence over cookies. |
| `assertCsrf` rejects `Sec-Fetch-Site: same-site` without an `Origin` header by default. | Other answer (`403`) on cross-subdomain requests without `Origin`. | Send an allowed `Origin` header or pass `allowSameSite: true` in `CsrfConfig`. |
| `af-template` enables shared OIDC sign-in (`createOidcHandlers`), opaque revocable SQL sessions (`createSqlSessionStore`), `createDbApiKeyStore`, and `includeCoreRoutes: true`. | Existing signed template session cookies are rejected after upgrade. | Users must sign in again; run database migrations before serving traffic. |
| `createOidcClient({ defaultRole: '' })` now means role `'user'`; in 0.3.1 an empty string meant no role. | People without a mapped group are signed in instead of refused. | Pass `defaultRole: null` (or set `OIDC_DEFAULT_ROLE=none`) to give no role. |

See [Sessions, Local Users, Single Sign-On, Roles, and Keys](./sign-in.md) for current wiring.

---

## 4. Requests

| What changes | How you notice it | What to do |
| --- | --- | --- |
| `readBodyWithLimit` and `readJsonWithLimit` bound body reads to `timeoutMs` (default `30000`) and accept `signal`. | Other answer (`PublicError` `408`) on stalled request bodies. | Pass a larger `timeoutMs` or `signal` on routes expecting slow uploads. |
| `safeFetch` adds `egress: 'public' \| 'private' \| 'any'` (always refusing metadata and link-local addresses), maps `OUTBOUND_ALLOW_PRIVATE=true` and `SCRAPER_ALLOW_INTERNAL_URLS=true` (deprecated warn-once alias) to `'private'`, treats `allowedPorts` as an exact allow-list (default `[80, 443]`), and exports `blockedAddressRanges`, `metadataHosts`, and `parseIpLiteral`. | Outbound requests to non-80/443 ports or private hosts are blocked, or deprecation warning on `SCRAPER_ALLOW_INTERNAL_URLS`. | Pass `allowedPorts` when non-standard ports are needed, use `OUTBOUND_ALLOW_PRIVATE=true` instead of `SCRAPER_ALLOW_INTERNAL_URLS`, and configure `egress` / `allowedHosts`. |
| `isDeliverableUrl` throws `SafeFetchError` (`code: 'dns_failed'`) when DNS lookup fails instead of returning `false`. | Uncaught `SafeFetchError` where a boolean `false` was expected. | Catch `SafeFetchError` around `isDeliverableUrl` calls when validating webhook URLs. |
| Cross-origin redirects in `safeFetch` and `createGuardedFetch` keep only `CROSS_ORIGIN_ALLOWED_HEADERS` (`accept`, `accept-language`, `accept-encoding`, `content-type`, `content-language`, `user-agent`, `cache-control`, `range`, `if-none-match`, `if-modified-since`), replacing `CROSS_ORIGIN_SECRET_HEADERS`. | Compile error if importing `CROSS_ORIGIN_SECRET_HEADERS`, or non-allow-listed headers stripped on cross-origin redirects. | Replace `CROSS_ORIGIN_SECRET_HEADERS` references with `CROSS_ORIGIN_ALLOWED_HEADERS`. |

See [Request Bodies, Errors, and Limits](./requests.md) and [Outgoing Requests, Redis, Fallback Engine, and Models](./outgoing-models.md) for current wiring.

---

## 5. MCP tools and events

| What changes | How you notice it | What to do |
| --- | --- | --- |
| A service's own MCP tool name must have 1 to 128 letters, digits, `_`, `-`, or `.`. | Start stops when registering an invalid tool name. | Rename tools to match `[A-Za-z0-9_.-]{1,128}`. |
| `createMcpHandler` and `createLazyMcpGatewayHandler` validate `maxOutputChars` (integer `>= 200`), `maxBodyBytes` (positive integer; `0` or `Infinity` disables), `rateLimit.limit` / `rateLimit.windowMs` (positive integers), and `allowedOrigins` (`'any'` or array of `'*'` / origin URLs with scheme and host) at construction. | Start stops with `TypeError` naming the invalid option. | Fix invalid option values passed to `createMcpHandler` or `createLazyMcpGatewayHandler`. |
| MCP handlers default `maxBodyBytes` to 4 MiB (`0` or `Infinity` disables) and `allowedOrigins` to the `PUBLIC_URL` origin or request origin (`'any'` disables); `af-template` `/api/mcp` sets origins from `PUBLIC_URL` and rate limits to 120 requests/minute (`MCP_RATE_LIMIT_RPM`, `0` disables). | Other answer (`413`, `403`, or `429`) on large MCP payloads, cross-origin browser calls, or >120 rpm. | Set `PUBLIC_URL` (or `allowedOrigins`), adjust `maxBodyBytes`, and configure `MCP_RATE_LIMIT_RPM` as needed. |
| `createMcpHandler` and `createLazyMcpGatewayHandler` add `enabled` (`MCP_ENABLED`), `scopeMatcher` (default exact scopes plus `admin`/`*` bypasses), `rateLimit`, `maxBodyBytes`, `allowedOrigins`, resilient `onAudit`, `errorMapper` (default `publicError`), and `maxOutputChars` on errors/descriptions. | Other answer (internal error details masked by `publicError`, or `404` when `MCP_ENABLED=false`). | Throw `PublicError` for caller-facing tool errors or pass a custom `errorMapper`. |
| `paginate` and `applyOutputBudget` throw `RangeError` for `maxChars < 200`, and guarantee valid JSON when truncating structured results. | Runtime `RangeError` if `maxChars < 200`. | Pass `maxChars >= 200` to `paginate` and `applyOutputBudget`. |
| `SkillProvider.register(server)` receives `McpServer` from `@modelcontextprotocol/server` 2.6; custom providers calling `server.server.setRequestHandler(<zod schema>, ...)` return `500`. Malformed requests answer `-32602` instead of `-32603`, unknown resource URIs answer `"Resource not found: <uri>"` with `data.uri`, and `task` in `tools/call` is ignored. | Other answer (`500` on every MCP request in custom providers, or `-32602` instead of `-32603`). | Update custom `SkillProvider`s to `setRequestHandler('skills/list', { params: schema }, handler)` and import `ResourceTemplate` and errors from `@modelcontextprotocol/server` (providers using `createSkillProvider` need no change). |
| `SKILL.md` with invalid YAML or non-mapping frontmatter throws at load time (`createSkillProvider`, `loadSkillsFromDirectory`); YAML block-list `scopes` / `requiredScopes` are enforced and combined with code scopes. | Start stops when loading malformed `SKILL.md`, or callers need YAML-declared scopes. | Fix invalid `SKILL.md` frontmatter and grant required scopes. |
| `eventOptions.webhooks.isStillAllowed({ tenantId, subject, keyId, event })` is required when webhooks are enabled, and `McpAuthContext.keyId` is added. | Start stops with `TypeError: eventOptions.webhooks.isStillAllowed is required when webhooks are enabled`. | Implement `isStillAllowed` on `eventOptions.webhooks` (failing closed when `keyId` is missing or revoked). |

See [MCP Server, MCP Client, and Own Skill Provider](./mcp.md) and [MCP Events](./mcp-events.md) for current wiring.

---

## 6. Database

| What changes | How you notice it | What to do |
| --- | --- | --- |
| `0004_tenant_app_config` migration in `coreMigrations` changes `app_config` primary key to `(tenant_id, key)`; `createDbConfigStore(client, { tenantId })` scopes settings rows by tenant. | Migration error or duplicate/missing settings if querying `app_config` without `tenant_id`. | Run `coreMigrations` and pass `{ tenantId }` to `createDbConfigStore`; include `tenant_id` in any direct `app_config` queries. |

---

## 7. UI

| What changes | How you notice it | What to do |
| --- | --- | --- |
| Removed `SettingsDialogue` (`settings-dialogue.tsx`) and its exports (`SettingsDialogue`, `SettingsDialogueProps`, `SettingsTab`, `defaultSettingsTabs`, `BUILT_IN_SETTINGS_TAB_IDS`) from `@agent-fabric/core/ui`. | Compile error importing `SettingsDialogue` or related types. | Replace `SettingsDialogue` with `SettingsPage`. |
| Added `SettingsPage` (`?section=id` query routing, responsive nav, read-only locked sections); removed the placeholder `apiKeys`, `auditLog`, and `models` tabs. | Missing placeholder tabs. | Migrate to `SettingsPage` with real `ApiKeysPanel`, `AuditPanel`, and `ModelRolesPanel` sections. |
| Removed deprecated `AppShell` slots (`header`, `sidebarHeader`, `sidebarFooter`, `topbar`) and enabled `SuiteShell` Settings link by default (`settingsHref = '/settings'`). | Compile error passing removed `AppShell` props, or `/settings` link appearing in `SuiteShell`. | Remove deprecated `AppShell` slot props and ensure `/settings` route exists (or override `settingsHref`). |
| `LocalUsersPanel` requires `localEnabled`, `isAdmin`, and `canChangeOwnPassword` props (and adds `no-access`/`error`/`empty` states). | Compile error on `<LocalUsersPanel />` missing required props. | Pass `localEnabled`, `isAdmin`, and `canChangeOwnPassword` props to `LocalUsersPanel`. |
| `parseGenerativeWidgets` returns `ParsedGenerativeWidget[]` with `'invalid'` entries (`InvalidGenerativeWidget` and `GenerativeWidgetViewProps.widget: unknown`); `isGenerativeWidget` enforces `200`-row, `200`-chart-data, `50`-action, `50`-form-field, and `50`-table-column limits. | Compile error expecting only valid widgets from `parseGenerativeWidgets`, or oversized widgets rejected. | Handle `{ kind: 'invalid' }` entries from `parseGenerativeWidgets` and keep generated widgets within the element limits. |
| Assistant-generated forms reject `password` fields with `"Field type password is not allowed."`, and built-in forms display `"This form was made by the assistant. Do not enter passwords or keys."`. | Other answer (form rejected with `"Field type password is not allowed."`). | Do not emit `password` fields in assistant-generated forms. |

See [Interface](./interface.md) for current UI wiring.

---

## 8. Models

| What changes | How you notice it | What to do |
| --- | --- | --- |
| `createAgentRunner` checks `maxTotalTokens` after each model reply before executing tool calls, ending the run with `finishReason: 'budget'`. | Agent run stops early with `finishReason: 'budget'`. | Handle `finishReason: 'budget'` or raise `maxTotalTokens` if runs need more tokens. |
| `createAgentRunner.stream()` closing/cancelling the stream reader aborts active model/tool execution unless `detached: true` is set; queued events are bounded by `maxQueuedEvents` (default `1000`). | Active agent work aborts when client disconnects, or stream drops/bounds events above `1000`. | Pass `detached: true` if background completion is desired after stream close, and size `maxQueuedEvents` if needed. |
| `provider.discover({ timeoutMs = 8000, signal })` added; Gemini discovery API key moved to `x-goog-api-key` header; `Provider.parseAndValidate` runs before persisting in `addProvider`/`updateProvider`; discovery failures report `status: 'error'` and `error` instead of a synthetic model entry. | Invalid provider config rejected before save, or discovery errors reported via `status: 'error'` instead of fake models. | Check `status === 'error'` / `error` on discovery results and validate provider configs before saving. |
| `OllamaLLM` supports `AbortSignal`, reports `usage` from `prompt_eval_count`/`eval_count` and `finishReason` from `done_reason`, generates random tool call IDs, and rejects explicit `toolChoice` values other than `'auto'`. | Error thrown when passing `toolChoice` other than `'auto'` to `OllamaLLM`. | Omit `toolChoice` or pass `'auto'` when calling `OllamaLLM`. |
| `OpenAILLM` forwards `signal?: AbortSignal` on `GenerateTextInput`/`GenerateObjectInput`/`GenerateOptions`, reads token `usage` from replies/streams (`stream_options: { include_usage: true }`, omitting unknown fields instead of `0`), throws `InvalidToolArgumentsError` on non-JSON tool arguments, and `OpenAIProvider` throws on invalid `customHeaders` at creation. | `InvalidToolArgumentsError` on malformed tool JSON, or start/creation error on invalid `customHeaders`. | Catch `InvalidToolArgumentsError` on tool calls and validate `customHeaders` passed to `OpenAIProvider`. |
| Enabled `piiGuard` (`scrubPii`) fails closed by default with `PiiUnavailableError` when no usable targets remain (later changed for a slot with no targets: see [0.4.27 to the next release](./upgrade-0.4.27-to-next.md)). | `PiiUnavailableError` thrown when `piiGuard` targets are unavailable. | Catch `PiiUnavailableError` or set `failOpen: true` on the `piiGuard` role slot if degraded unredacted output is acceptable. |

See [Outgoing Requests, Redis, Fallback Engine, and Models](./outgoing-models.md) for current model wiring.
