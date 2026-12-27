# `af-core` Architecture

> Describes the current source and public package surface of `@agent-fabric/core`, `@agent-fabric/models`, `af-template`, and `af-verify`.

---

## 1. Packaging & Distribution (`@agent-fabric/core`)

- **Repository Layout (`code/`):**
  - `code/package.json`: npm workspaces root (`packages/*`, `template`).
  - `code/packages/core`: `@agent-fabric/core` TypeScript library compiled with `tsup` (ESM + `.d.ts`) exposing CLI binary `af-mcp-events` (`dist/mcp/eventCli.js`) and subpath exports:
    - `@agent-fabric/core/db`
    - `@agent-fabric/core/config`
    - `@agent-fabric/core/config/schema`
    - `@agent-fabric/core/secrets`
    - `@agent-fabric/core/auth`
    - `@agent-fabric/core/ops`
    - `@agent-fabric/core/net`
    - `@agent-fabric/core/cache`
    - `@agent-fabric/core/storage`
    - `@agent-fabric/core/otel`
    - `@agent-fabric/core/mcp`
    - `@agent-fabric/core/ai`
    - `@agent-fabric/core/agent`
    - `@agent-fabric/core/ui`
    - `@agent-fabric/core/icons`
    - `@agent-fabric/core/tailwind`
    - `@agent-fabric/core/testing`
    - `@agent-fabric/core/styles.css`
   - Core has no root (`@agent-fabric/core`) export; use its subpaths. The Tailwind subpath also provides CommonJS output.
  - `code/packages/models`: `@agent-fabric/models` TypeScript library compiled with `tsup` (ESM + `.d.ts`) exposing:
    - `@agent-fabric/models` (`.`)
    - `@agent-fabric/models/providers` (`./providers`)
    - `@agent-fabric/models/registry` (`./registry`)
    - `@agent-fabric/models/specialists` (`./specialists`)
    - `@agent-fabric/models/pii-guard` (`./pii-guard`)
  - `code/packages/verify`: `@agent-fabric/verify` (`af-verify` CLI pre-release verification gate).
  - `code/template`: `af-template` reference Next.js service (`node:26.14.0-slim`, `PORT=3000`, `USER node`, `entrypoint.sh`, `instrumentation.ts`).
- **Distribution Strategy (Zero Private Estate References):**
  1. **Registry Package (Public `npmjs.org` & Self-Hosted Registry):** Published as a versioned ESM + `.d.ts` npm package. Because public downstream GitHub repos (e.g. `af-rsch`) must `npm install` and `docker build` cleanly without private `.npmrc` credentials, the public release targets **`npmjs.org`** (`npm publish --access public` under the public `@agent-fabric` npm scope; packages are published on `npmjs.org`). Self-hosted registry builds remain supported via optional BuildKit secret (`--mount=type=secret,id=npmrc,target=/root/.npmrc`) so no private registry URLs or tokens are ever committed to `code/` or `docs/`.
  2. **Public / Offline Fallback:** `npm pack` release tarballs or local `file:` workspace linking / `npm link` for development.
  3. **Package Manager:** All `af-*` Node/Next.js services standardize on `npm` (`package-lock.json` + `npm ci`).

---

## 2. Module Boundaries & APIs

### 2.1 `@agent-fabric/core/db`
- **Dual-Backend Drizzle Client (`createDbClient`):**
  - Primary: PostgreSQL (`pg.Pool` + optional read replica `DATABASE_READ_URL`, `drizzle-orm/node-postgres`).
  - Standalone fallback: SQLite (`better-sqlite3` at `${DATA_DIR}/data/db.sqlite`, WAL mode, `foreign_keys = ON`, `busy_timeout = 5000`). Never initialized when `DB_BACKEND=postgres` or `DATABASE_URL` is set.
- **Advisory-Locked Boot Migrations (`runAdvisoryMigrations`):**
  - Invoked from Next.js `src/instrumentation.ts` (`register()` when `NEXT_RUNTIME === 'nodejs'`).
  - Uses `pg_advisory_lock(hashtext(lockKey))` on PostgreSQL and a `ran_migrations` table on SQLite.
- **Shared Core Tables (`corePgTables` / `coreSqliteTables`):**
  - `app_config`, `users`, `user_sessions`, `api_keys`, `audit_logs` — each includes `tenant_id TEXT NOT NULL DEFAULT 'default'`. `withTenant(db, actor)` pairs the handle with a resolved tenant and provides `apply`/`match` object helpers; services must explicitly use tenant predicates in queries. `setLocalTenant(executor, actor)` sets transaction-local PostgreSQL `app.tenant_id` for service-defined RLS policies. Neither helper installs policies nor automatically scopes queries.
  - `local_users` (migrations `0002_local_users`, `0003_local_user_revocation`) stores service-owned local users with `password_changed_at` and `session_version` columns; revocation uses `session_version` to invalidate existing sessions on password reset/rotate.
- **HA Topology Guard (`assertHaTopology` / `resolveHaTopology` / `HaTopologyError`):**
  - `resolveHaTopology(env)` derives `haMode` and `replicas` from `HA_MODE`/`REPLICAS`; `assertHaTopology({ backend, env })` throws `HaTopologyError` when HA is requested but the store is per-process (SQLite) or misconfigured, preventing split-brain.

### 2.2 `@agent-fabric/core/config` & `@agent-fabric/core/config/schema`
- **Settings Schema (`@agent-fabric/core/config/schema`):**
  - `defineSettings(definition)` declares typed service settings (`string`, `boolean`, `number`, `int`, `json`, `document`, `choice`) with `secret`, `secretPaths`, `options`, `default`, and `env` metadata; unknown keys throw `UnknownSettingError` (`400 unknown_setting`). Also re-exported from `@agent-fabric/core/config`.
- **Secret-File Env Loader:**
  - `getEnvOrFile(name)`, `getEnvBool(name, fallback)`, `getEnvInt(name, fallback)` (plus `getEnvBoolStrict`, `getEnvIntStrict`, `requireEnvOrFile`, `assertCoreEnv`): `<NAME>_FILE` takes precedence over `process.env[name]`, trimming trailing newlines. `getEnvBool` and `getEnvInt` throw on malformed non-empty values (naming the setting and expected form, never its value), while unset or empty values retain their `fallback`.
- **Secret Validation:** `validateSecret`, `requireValidSecretEnv`, `assertSecrets`, `isPlaceholderSecret` enforce minimum length (`MIN_SECRET_CHARS`) and reject placeholder secrets.
- **AES-256-GCM Encryption:**
  - `encryptSecret` / `decryptSecret` / `encryptSecretsInObject` / `decryptSecretsInObject`.
  - Default wire format: `enc:v1:<iv_b64>:<tag_b64>:<cipher_b64>` (12-byte random IV, 16-byte auth tag). Optional `writeFormat: 'enc:v2'` includes a key id and supports an ordered `keys` ring; decryption also supports explicit legacy codecs.
  - Key derived from `APP_ENCRYPTION_KEY` (64-char hex raw key or SHA-256 of passphrase). Missing keys fail closed by default; a fixed development key requires explicit `requireKey: false` or non-production `allowInsecureDevKey: true`.
- **Runtime Config Manager (`ConfigManager`):**
  - Hydrates `app_config` from DB, supports secret redaction (`********`) for UI/API responses, optional Redis pub/sub invalidation (`config:invalidate`), and `INFRA_CONFIG_LOCKED` enforcement.
  - **Self-Describing API (`@agent-fabric/core/ops`):** `zodToOpenApi` converts Zod schemas to JSON Schema; `createOpenApiDocument` / `createOpenApiHandler` build and serve OpenAPI 3.1 documents from supplied route definitions. `createUiGate` returns `null` for allowed paths or a blocking response for disabled UI paths; `/api/*` and `/.well-known/*` remain active when `UI_ENABLED=false`. `createCapabilitiesHandler` serves service/version, runtime flags, scopes, MCP tools, optional events/protocol versions, and caller-supplied `config.schema` + `config.uiHints`. It converts supplied Zod schemas, but does not discover a `ConfigManager` schema; omitted config yields an empty object schema and empty hints.

### 2.3 `@agent-fabric/core/auth`
- **OIDC (`oidc.ts`):**
  - Discovery (`/.well-known/openid-configuration`), PKCE (`S256`), `nonce`, JWKS signature verification (`RS256..512`, `ES256..512`), `OIDC_GROUPS_CLAIM`, `OIDC_ROLE_MAPPING` (JSON object or `group=role,...`), `OIDC_ALLOWED_GROUPS` (comma/whitespace list or JSON array `["..."]`), `OIDC_DEFAULT_ROLE` (defaults to `'user'` when unset/empty; `'none'` disables fallback), and `resolveOidcAccess` (`OIDC_FIRST_USER_ADMIN`). Mistyped or empty-result `OIDC_ALLOWED_GROUPS` / `OIDC_ROLE_MAPPING` values throw `OidcError` naming the setting without leaking the value. Requires `OIDC_ISSUER`, `OIDC_CLIENT_ID`, and `OIDC_REDIRECT_URI` (throws `missing_issuer` / `missing_client_id` / `missing_redirect_uri` when unset).
  - `exchangeAndVerify` merges UserInfo into the ID-token claims before building the identity (logging UserInfo failures, throwing `PublicError` `503 oidc_unavailable` with `retryAfter: 5` when `roleMapping` or `allowedGroups` is set and the ID token lacks the groups claim, and otherwise failing soft); UserInfo is **discarded** when `userinfo.sub` is missing or does not match the ID-token `sub` (OIDC Core 1.0 §5.3.2). Issuer comparison normalizes a trailing slash; discovery must carry `issuer` and `https` endpoints (`jwks_uri`/`token_endpoint`/`userinfo_endpoint`; loopback allowed for tests). Discovery documents are cached for 1 h (`DISCOVERY_CACHE_MS = 3_600_000`) and `createOidcClient` caches one client per configuration; `tokenAuthMethod` supports `'client_secret_basic'` (default) and `'client_secret_post'`. JWKS is refetched once on an unknown `kid` (rate-limited by `jwksRefreshIntervalMs`, default 30 s). `clockSkewSeconds` defaults to `60` (pass `0` for strict `exp`/`iat`); `requestTimeoutMs` (default `10000`) bounds discovery, JWKS and token requests.
  - `createOidcHandlers` (`login`, `callback`, `logout`) + `safeReturnPath` provide ready-made Web-Standard OIDC sign-in routes with PKCE (`S256`), `nonce`, HMAC-signed browser-bound transaction cookie (`txSecret` or `AUTH_SESSION_SECRET`, required in production), `resolveOidcAccess` enforcement, `onError` hook, and `303` POST logout redirects.
- **Local Admin (`local.ts`):**
  - Env-bootstrapped (`LOCAL_ADMIN_USERNAME` + `LOCAL_ADMIN_PASSWORD_HASH`) or interactive first-run bootstrap using `scrypt` + `timingSafeEqual`. `LOCAL_ADMIN_ENABLED=false` disables the env break-glass path.
  - New passwords hash at scrypt `N = 2^17, r = 8` (~128 MiB, ~0.3–1 s) with the memory ceiling plumbed via `scryptMaxmem`; existing hashes verify with their stored params and rehash on next change.
  - `authenticateLocalUser(store, credentials, options)` verifies local accounts with a constant-time username compare and dummy `scrypt` work for unknown/inactive users. `dummyParams` controls dummy-work parameters; this mitigates timing differences rather than guaranteeing identical response times.
  - `LocalUserStore` in `local.ts` defines lookup/create and optional management, candidate-lookup, and compare-and-set password methods. `createEnvLocalAdminStore()` is the read-only, database-free break-glass implementation; `createDbLocalUserStore` / `resolveLocalUserStore` in `localDb.ts` provide database-backed storage/resolution, and `createCompositeLocalUserStore` combines sources.
- **Local-Login Policy (`login.ts`):**
  - `isLocalLoginEnabled(env)` is the single server-side gate for `LOCAL_LOGIN_ENABLED` (default `true`); `getLoginCapabilities(oidcEnabled, env)` is the shared `GET /api/auth/capabilities` body. A hardened profile (SSO-only, local break-glass off) is a pure config change.
  - `throttleLocalLogin(req, options)` checks a per-`<ip>:<username>` bucket (`rpm`), then a per-IP `g:<ip>` ceiling (`globalRpm`) only if the first check passed. Without a trusted address, only `u:<username>` applies; no common unknown-IP bucket is checked. Missing usernames return `reason: 'missing_username'`; `localLoginThrottleResponse` maps this to `400` and denied attempts to `429` with `Retry-After`. The synchronous limiter is per process; `throttleLocalLoginAsync` accepts an `AsyncRateLimiter`, defaults store errors to fail-closed, and optionally adds an across-address `accountRpm` bucket (`a:<username>`). `clientIp` accepts a runtime `socketAddress`; `TRUST_PROXY` supports an integer hop count or comma-separated IP/CIDR list. `0`/unset ignores proxy headers, and `X-Real-IP` is never used.
- **API Keys & `af-keys` Introspection (`apiKeys.ts`):**
  - Service-local keys (`<svc>_live_<random>`, SHA-256 hashed, prefix-indexed, per-key `rateLimitRpm` with `429` + `Retry-After`).
  - `authenticateApiKey(request, { service, headers? })` accepts `Authorization: Bearer` by default; pass `headers: ['bearer', 'x-api-key']` to also accept `X-API-Key` (first header carrying a credential wins).
  - Optional `af-keys` (`af_live_*`) HTTP introspection (`AF_KEYS_URL`, `AF_KEYS_INTROSPECT_TOKEN`) with short TTL cache. `authenticateApiKey` defaults `grantMode` to `'intersect'`, so local rows cannot widen central grants; `'additive'` requires explicit opt-in. Central revocation/kill-switch always wins.
  - Introspection is tri-state (`status: 'active' | 'inactive' | 'unavailable'`). Timeouts, transport errors, non-2xx answers (`401`/`403` from the introspect endpoint as `introspect_auth_failed`, logged at most once per minute per client instance, without secrets), unparseable bodies and the client per-key throttle yield `unavailable` with `unavailable.reason` and `retryAfter`; `active` stays `false` (fail closed) and the result is never cached. Retryable failures (timeout, network, `408`, `429`, `5xx`) are retried once after `50-250ms` jitter; concurrent misses per key and service share one upstream call.
  - Stale-while-error: while af-keys is unavailable or throttled, the last definitive active answer is served (`stale: true`) for `staleIfErrorMs` (default `30_000`) past the `30s` TTL, never past the key's `expiresAt`, never for `force: true`. Any definitive inactive or kill-switch answer evicts it. Staleness is measured from the start of the last successful introspection request. `ttlMs` is reduced to `MAX_INTROSPECTION_STALENESS_MS` (`60s`, the af-keys revocation contract bound; one warning at construction) and `staleIfErrorMs` is clamped so `ttlMs + staleIfErrorMs` never exceeds it. `expires_at` must be exactly a `toISOString()` value (`YYYY-MM-DDTHH:mm:ss.sssZ`, round-trip checked) or `null`/absent (no expiry). Expiry is enforced on every answer and cache hit: at or before now -> `inactive` (`inactiveReason: 'expired'`, `401 expired`); any other present value -> `inactive` (`invalid_expiry`, `401 invalid_expiry`), not exposed as `expiresAt`. Cache entries never outlive the key expiry. Expiry and stale eligibility are judged with the post-fetch clock (`clock` option), single-flight joiners re-check at their own time, and TTL counts from the request start. Cache layers (`cacheEntryWindow`, `freshCacheHit`, `staleCacheAnswer`) are internal helpers with their own unit tests; `timeoutMs` is capped at 30s. Numeric options are normalized before use (NaN or non-number `ttlMs` -> default, `staleIfErrorMs` -> 0, `timeoutMs`/`maxEntries`/`maxRetries`/`introspectionRpm`/`negativeTtlMs`/`retryJitterMs` -> default or clamped, each with one warning naming the option); a non-finite per-call `now` uses the current time. `createAfKeysClient` returns `AfKeysTriStateClient` whose results are the status-discriminated `AfKeysIntrospectionResult`.
  - Map results with `afKeysIntrospectionFailure(result)`: `null` when active, else `401 revoked`, `403 kill_switch`, `429 rate_limited` (throttled) or `503 introspection_unavailable`, with `retryAfter` on `429`/`503`. `authenticateApiKey` does this; `apiKeyAuthHeaders` emits `Retry-After` for `429` and `503`. `unavailable.retryAfter` defaults to `5s` for upstream non-2xx without a usable `Retry-After` header, timeouts and transport errors; a numeric upstream `Retry-After` is honored, clamped to `[1, 60]`. Never answer `401` for `unavailable`: `401` signals a bad credential (OpenCode was observed to mark the server needs-auth and not reconnect; other clients unverified). An af-keys `429` maps to `unavailable` (`503`); only the client-side throttle maps to `429`.
  - MCP `authenticate` may return `{ reject: { status, code?, message?, retryAfter? } }`; `403`, `429` and `503` are answered as-is (with `Retry-After`), anything else as the standard `401` Bearer challenge. `429`/`503` without `retryAfter` send `Retry-After: 1`. `apiKeyAuthToMcp(result)` adapts an `ApiKeyAuthResult`.
- **Session Cookies, Stores & CSRF (`session.ts`, `sessionStore.ts`, `csrf.ts`):**
  - Service-prefixed cookie `af_<svc>_session` (`httpOnly: true`, `sameSite: 'lax'`, `secure: true` unless `publicUrl` starts with `'http://'`, `path: '/'`), supporting both stateless `v2` tokens (`secrets: [current, previous?]`) and server-side `SessionStore` (`createSqlSessionStore` on `user_sessions` with `text` `user_id` via `0005_user_sessions_text_user_id`, and `createRedisSessionStore` with atomic `SET ... PX ... XX` touch).
  - `assertCsrf(req)` validates `Origin` / `Sec-Fetch-Site` on cookie-authenticated mutations (`Sec-Fetch-Site: same-site` without `Origin` is rejected unless `allowSameSite: true` is set); `POST`-only logout (`createLogoutHandler` clears the cookie and returns `503 session_revocation_failed` if server-side revocation throws).
- **Tenant Context (`Actor.tenantId`):** Every authenticated `Actor` (OIDC, local admin, `<svc>_live_*` key, and `af-keys` `af_live_*` introspection response) carries `tenantId` (default `'default'`), propagated into `audit_logs` and `@agent-fabric/core/mcp` tool contexts.
- **Unified Audit Writer (`audit.ts`):**
  - `writeAuditLog({ actor, authMethod, resourceType, resourceId, action, summary, detail })` persisting to `audit_logs` with automatic sensitive-key redaction.

### 2.4 `@agent-fabric/core/ops`
- **`/api/health` (`createHealthHandler`):** Returns `200 { status: 'ok', service, version, build, commit, coreVersion, uptimeSeconds, timestamp }`.
- **`/api/ready` (`createReadyHandler`):** Runs supplied checks concurrently with per-check abort/timeouts. Returns `200` with `status: 'ready'` when all pass, `200` with `'degraded'` when only optional (`critical: false`) checks fail, or `503` with `'not_ready'` when any critical check fails. Payload includes `service`, `checks`, and `timestamp`; error details are redacted by default.
- **Structured Logger (`createLogger`):** JSON logger (`ts`, `level`, `service`, `msg`, fields) with automatic secret redaction.
- **`createUiGate`:** Returns `null` for enabled UI, `/api/*`, `/.well-known/*`, or configured `allowPaths`; otherwise returns a blocking JSON response when `UI_ENABLED=false` (`404` by default, overridable with `status`/`body`). It does not authenticate requests or wrap route handlers.
- **`buildSecurityHeaders`:** Builds the default `Content-Security-Policy` / security headers for service responses, overridable per service.
- **`readJsonWithLimit`:** Bounded JSON body reader that raises `BodyTooLargeError`/`InvalidJsonError` when a request body exceeds the configured byte limit.

### 2.5 `@agent-fabric/core/mcp`
- **Streamable HTTP Wrapper (`createMcpHandler`):**
  - Wraps `@modelcontextprotocol/server` (`McpServer` + `WebStandardStreamableHTTPServerTransport`, stateless JSON-response mode, `POST` handled, `405` on `GET`/`DELETE`, `WWW-Authenticate: Bearer` on `401`).
  - Supports `enabled` (`MCP_ENABLED`), `scopeMatcher` (`admin`/`*` + aliases via `createScopeMatcher`), `rateLimit`, `maxBodyBytes`, `allowedOrigins`, resilient `onAudit`, and `errorMapper` (defaulting to `publicError`).
  - Enforces Zod `.strict()` tool input schemas, `readOnlyHint`/`destructiveHint` annotations, compact JSON responses, `maxOutputChars` output budgets (minimum `200`, throwing `RangeError` below `200` and guaranteeing valid JSON on structured truncation), and cursor pagination via `paginate(items, { cursor, maxChars })`.
  - **Lazy catalog mode:** Opt in per POST with `?mode=lazy` or `X-MCP-Mode: lazy`. It lists only `mcp_describe_tool` and `mcp_call_tool`; descriptions carry a compact authorized `name:summary` index. `?tools=a,b` and `X-MCP-Tools: a,b` are intersected when both are present (one source alone is used); this allow-list applies to eager lists and direct calls as well as lazy index/describe/call. Without lazy mode or an allow-list, eager listing returns all registered tools exactly as before. Schema responses recursively omit only validation `pattern` strings over 32 characters; original Zod validation remains unchanged. `createLazyMcpGatewayHandler` exports the same wrapper for serialized dynamic downstream catalogs and dispatch callbacks without converting downstream schemas back to Zod.
- **`SEP-2640` (`io.modelcontextprotocol/skills`) Support:**
  - Registers `skill://index.json` + `skill://<name>/SKILL.md` (and optional `scripts/`/`references/`) via `registerResource` for progressive disclosure.
- **`SEP-3415` Webhook Subscription Store (`createSqlWebhookSubscriptionStore`):**
  - SQL-backed `WebhookSubscriptionStore` (`af_event_webhooks` via `coreMigrations` `0008_event_webhooks`) for PostgreSQL and SQLite. Stores `tenant_id`, `subject`, and `key_id` per subscription and encrypts signing secrets via `SecretStore`. One store serves all tenants of a service, deriving each subscription's tenant and subject from `record.principal` and returning them on reads.
- **`SEP-3415` Open Stream Auth Recheck (`eventOptions.recheckAuthMs`):**
  - Open MCP event streams re-authenticate at `eventOptions.recheckAuthMs` (default `60000` ms) using the original request headers. If authentication is refused, the subject or tenant changes, or required event scopes are missing, the subscription terminates with `EventsError('forbidden')` and an audit record is emitted; if `authenticate` throws or returns a `429`/`5xx` rejection, the error is logged and the stream remains open until the next interval.
- **`SEP-3415` Webhook Event Delivery (`eventOptions.webhooks`):**
  - Webhook delivery is off by default and requires `eventOptions.webhooks: { store, isStillAllowed, ttlMs?, trustedOrigins? }` on `createMcpHandler` or `createLazyMcpGatewayHandler`; enabling webhooks without `isStillAllowed` throws `TypeError`. Before each delivery, `isStillAllowed({ tenantId, subject, keyId, event })` rechecks authorization: `false` deletes the subscription and audits denial; throwing prevents sending and leaves delivery for a later retry. Key-based authentication should populate `McpAuthContext.keyId`, persisted with the subscription. `store` is a shared `WebhookSubscriptionStore` (e.g. `createSqlWebhookSubscriptionStore`) serving all tenants with `tenantId` and `subject` derived from the principal. `ttlMs` defaults to `3600000` (1 hour). Delivery uses `nodeWebhookSender()` which blocks private network addresses unless explicitly listed in `trustedOrigins`. Expired subscriptions are pruned via `store.pruneExpired(now - 3600000)` at most once per hour on delivery (never at startup), with any pruning error logged.

### 2.6 `@agent-fabric/core/ai`
- **Provider-Agnostic OpenAI-Compatible Client:**
  - Wraps `openai` SDK with `/models` discovery, encrypted provider keys, and `FallbackLLM` target lists.
- **Service Role Subsets (`defineServiceRoles`):**
  - Services declare only the model roles they use (e.g., `assistant`, `writerBalanced`, `embedding`, `reranker`), bound via `AF_<SVC>_ROLE_<ROLE>` or `app_config`.
- **Role Catalogue & Saved Slots (`defineRoleCatalogue`, `parseTargets`, `formatTargets`):**
  - Declares service role catalogues with `AF_<SERVICE>_ROLE_<ROLE>` env fallbacks, saved slot overrides (`{ enabled, targets, failOpen }`) from the settings manager, and `resolveRole(key)` backed by `FallbackLLM` (with `failOpen` falling back to the service default model).
- **Shared-GPU Operational Guardrails:**
  - `Retry-After` parsing (`5s` transient busy cooldown / `180s` circuit cooldown on `429`/`503`).
  - Reranker defaults: `MAX_RERANK_DOCS = 16`, `MAX_RERANK_DOC_CHARS = 450`, `RERANK_TIMEOUT_MS = 35_000`, strictly fail-open, skip when candidates `<= 3`.
  - Embedding defaults: `EMBED_BATCH_SIZE = 16`, `EMBED_TIMEOUT_MS = 90_000`, strictly fail-open.

### 2.7 `@agent-fabric/core/agent`
- **Single-Agent / Subagent Loop Primitive:**
  - Standard runner config: `modelRole` (resolved via `@agent-fabric/core/ai`), `systemPrompt` (+ optional `SEP-2640` skill loader), Zod-validated local tools + optional external MCP client tools, and guardrails (`maxSteps`, `timeoutMs`, token/output budget, `AbortSignal`, `Retry-After` backoff).
  - Uniform execution modes:
    - `run(input)` for background tasks (returns structured result + step trace + audit summary).
    - `stream(input)` for human-facing chat UIs (emits a consistent SSE/event envelope: `text_delta`, `tool_call`, `tool_result`, `status`, `done`, `error`).
  - Scoped strictly to single-agent / subagent execution loops (cross-service orchestration belongs to `af-orch`).
  - External MCP tools are preloaded with `loadMcpTools(client, options)` and supplied through `AgentRunnerConfig.mcpTools`; the runner uses the configured tool list.

### 2.8 `@agent-fabric/core/ui`, `@agent-fabric/core/tailwind`, `@agent-fabric/core/icons` & `@agent-fabric/core/styles.css`
- **Design Tokens (`@agent-fabric/core/tailwind`):**
  - Light: `light.primary` (`#fcfcf9`), `light.secondary` (`#f3f3ee`), `light.200` (`#e4e4dc`), `light.300` (`#d3d3c8`).
  - Dark: `dark.primary` (`#0a0a0a`), `dark.secondary` (`#111111`), `dark.200` (`#232323`), `dark.300` (`#333333`).
  - Accent: `sky-500` / `sky-600`; status: `emerald-500`, `amber-500`, `red-500`, `violet-500`; typography: `Montserrat` (loaded via `next/font` as `--font-montserrat`, with a plain `Montserrat` fallback) + `ui-monospace`.
- **LoginScreen contract:** `service`, `localEnabled`, `oidcEnabled`, `onLocalLogin`, and `onOidcLogin` control one shared login screen. Omitted `localEnabled` preserves callback-based availability; explicit `false` hides local login even when a callback exists. Enabled methods require their corresponding handler. SSO is primary (`Sign in with SSO`); combined mode places `Local admin sign in` behind a collapsed disclosure that opens on errors. Local-only mode shows the form directly (`Sign in`). All controls disable while `busy`. Descriptions are shared for combined, SSO-only, local-only, and unconfigured modes; consumers should not duplicate this copy.
- **Base stylesheet (`@agent-fabric/core/styles.css`):** Theme-aware `--af-*` surface/text tokens (`[data-theme]` / `.dark` / `prefers-color-scheme`), smooth scrolling, and thin token-matched scrollbars. Import it once from the app's `globals.css` before the Tailwind layers.
- **Suite Shell & Session (`SuiteShell` + `useSuiteSession`):**
  - `SuiteShell` + `useSuiteSession` provide the suite layout/session wiring (suite user, service meta, theme, settings trigger) for every `af-*` service; `AppShell` free-layout slots have been removed; use its built-in `userLabel`, `onLogout`, `logoutLabel`, and `onOpenSettings` controls, or `SuiteShell` layout slots.
- **Shared Components:**
  - `ThemeProvider`, `ThemeToggleButton`, `SuiteShell`, collapsible `Sidebar` (`240px` / `72px`, mobile bottom nav, user badge, settings trigger), `LoginScreen`, `LocalUsersPanel` (requiring `localEnabled`, `isAdmin`, `canChangeOwnPassword` with distinct `no-access`/`error`/`empty` states), `AuthenticationSection`, native `<dialog>` `Dialog`, `SecretOnceDialog`, `ConfirmDialog`, `StatusPill`, and `SettingsPage` (`?section=id` query routing, responsive section nav, read-only locked sections).
  - **Content Primitives:** `Button`, `Input`, `Select`, `Textarea`, `Switch`, `Tabs`, `RequestState`, `Card`, `DataTable`, `EmptyState`, `FormField`, `PageHeader`, `PageLayout` (single outer margin), `Section`, and `Toolbar` (from `primitives.tsx`) form the shared content primitive surface exported from `@agent-fabric/core/ui`.
  - **`ConfigAssistantPanel`:** Uses a caller-supplied runner, redacted config snapshot, and setting schema to display `propose_config_diff` proposals for confirmation. Applies confirmed diffs through supplied config methods or `applyDiff`; feature requests (`request_feature`) require a service-supplied `onEscalate` hook. Core does not submit maintainer PRs or connect automatically to `af-task` / `af-agnt`.
  - **Assistant UI:** `AssistantChat` consumes agent SSE events; `GenerativeWidgetRegistry` renders typed cards, tables, charts, forms, and confirmation actions. `SplitWorkspace` provides chat/canvas layout; `code/template/src/app/assistant` supplies the template assistant page.
- **Unified Suite Favicon & App-Icon System (`@agent-fabric/core/icons`):**
  - Server/build-time subpath exporting `createIconSvg`, `createManifest`, `createIconPng`, `createIconPngSet`, `ICON_PNG_SIZES`, `SUITE_SERVICES`, `SERVICE_GLYPHS`, and `DEFAULT_GLYPH` (`createIconSvg` / `createManifest` are also re-exported from `@agent-fabric/core/ui` for client use).
  - Consistent `32x32` rounded-square dark badge (`#0a0a0a`, `#232323` border) + `#38bdf8` (`sky-400`) / `#f8fafc` geometric glyph per service (`af-rsch`, `af-wiki`, `af-mmry`, `af-task`, `af-msgs`, `af-fntn`, `af-schd`, `af-keys`, `af-agnt`, `af-orch`, `af-gtwy`, `af-engn`), with `icon.svg`, `favicon.ico`, PNG icons, and `manifest.json` helpers.

### 2.9 `@agent-fabric/core/secrets`
- `createSecretStore` selects `openbao` (`OpenBaoSecretStore`), `sql` (`SqlSecretStore`), or `memory` (`LocalSecretStore`, explicit opt-in only) via `options.backend` or `SECRETS_BACKEND` (`auto` by default). Includes `bao:` ref helpers (`isBaoRef`, `parseBaoRef`, `BAO_REF_PREFIX`) and `SecretStoreError`.

### 2.10 `@agent-fabric/core/net`
- `safeFetch` / `assertPublicUrl` / `assertRedirectAllowed` / `resolveTarget` block private/loopback/metadata IP ranges and DNS rebinding (`OUTBOUND_ALLOW_PRIVATE` overrides for trusted internal targets). `createGuardedFetch` wraps outbound `fetch` with SSRF checks; `isDeliverableUrl` and `sendWebhook` handle outbound webhook delivery.

### 2.11 `@agent-fabric/core/cache`
- `createCache` (Redis-backed JSON cache with `af:` prefix), Redis client/config (`REDIS_URL`, `REDIS_SENTINELS`, `REDIS_ENABLE_CLIENT_KEY_PREFIX`), distributed locks (`lock.ts`), and `createRateLimiter` (Redis-backed or in-memory fallback).

### 2.12 `@agent-fabric/core/storage`
- `createBlobStorage` selects `S3StorageProvider` when `S3_ENABLED=true` (throwing when `S3_ENDPOINT` or `S3_BUCKET` is missing unless `onIncompleteS3: 'local'`) or `LocalStorageProvider` (`${DATA_DIR}/data/blobs` with path-traversal guards). `resolveS3StorageConfig` and `testS3Config` resolve and probe S3 configuration.

### 2.13 `@agent-fabric/core/otel`
- Fail-open OTLP/HTTP JSON span export (`exportSpansFailOpen`, `withTelemetrySpan`, `getTelemetryConfig`, `newTraceId`, `newSpanId`) configured via `OTEL_ENABLED`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, and `OTEL_SERVICE_NAME`, with automatic sensitive-attribute redaction.

### 2.14 `@agent-fabric/core/testing`
- Test fixtures: `fakeOidcProvider`, `fakeAfKeys`, and `temporaryDb` (isolated OIDC IdP, `af-keys` introspection server, and temporary SQLite database).

### 2.15 `@agent-fabric/models`
- `@agent-fabric/models` (`.`): `BaseModelProvider`, `BaseLLM`, `BaseEmbedding`, `createProviderInstance`, `ModelRegistry`, `ModelSlotRunner`, `RoleCircuitBreaker`, `RerankerClient`, `SystemOneClient`, `toChatModel`, `toEmbedder`, `scrubPii`, and specialist helpers (see [MODELS.md](MODELS.md) for the core/models bridge contract).
- `@agent-fabric/models/providers`: `OpenAIProvider`, `AnthropicProvider`, `GeminiProvider`, `GroqProvider`, `OllamaProvider`, `LMStudioProvider`, `LemonadeProvider`, `TransformersProvider`, and their LLM/embedding classes.
- `@agent-fabric/models/registry`: `ModelRegistry` and `createInMemoryRegistryCache`.
- `@agent-fabric/models/specialists`: `extractTextWithOcr`, `synthesizeSpeech`, `transcribeAudio`, `transcribeAudioWithStt`, `sanitizeSpeechText`.
- `@agent-fabric/models/pii-guard`: `scrubPii` and `PiiUnavailableError`.

---

## 3. Normalized Env Var Contract & `af-template` / `af-verify`

- **Normalized Env Vars:**
  - UI: `UI_ENABLED` (default `true`; `createUiGate` returns `404` for gated UI routes when `false`).
  - HA: `HA_MODE`, `REPLICAS`.
  - Redis: `REDIS_URL`, `REDIS_SENTINELS`, `REDIS_MASTER_NAME`, `REDIS_USERNAME`, `REDIS_PASSWORD`, `REDIS_TLS`, `REDIS_DB`, `REDIS_KEY_PREFIX`, `REDIS_ENABLE_CLIENT_KEY_PREFIX`.
  - Secrets & Storage: `SECRETS_BACKEND`, `OPENBAO_ADDR`, `OPENBAO_ALLOW_INSECURE_HTTP`, `S3_ENABLED`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_FORCE_PATH_STYLE`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`.
  - Network & Telemetry: `OUTBOUND_ALLOW_PRIVATE`, `SCRAPER_ALLOW_INTERNAL_URLS`, `OTEL_ENABLED`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME`.
  - Auth: `AUTH_MODE`, `AUTH_OPEN_DEV_ALLOW_REMOTE`, `SESSION_ALLOW_LEGACY_TOKENS`.
  - Local login: `LOCAL_LOGIN_GLOBAL_RPM` (per trusted address).
  - OAuth: `AF_OAUTH_AUTHORIZATION_SERVER`.
  - Core & DB: `PORT=3000`, `HOSTNAME=0.0.0.0`, `DATA_DIR`, `PUBLIC_URL`, `DB_BACKEND`, `DATABASE_URL` (+ `_FILE`), `DATABASE_READ_URL`, `DB_POOL_MAX`, `DB_CONNECT_TIMEOUT_MS`, `DB_IDLE_TIMEOUT_MS`, `DB_STATEMENT_TIMEOUT_MS`, `APP_ENCRYPTION_KEY` (+ `_FILE`), `AUTH_SESSION_SECRET` (+ `_FILE`), `INFRA_CONFIG_LOCKED`.
  - MCP: `MCP_ENABLED`, `MCP_RATE_LIMIT_RPM`.
  - Auth: `OIDC_ENABLED`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` (+ `_FILE`), `OIDC_REDIRECT_URI` (+ `_FILE`), `OIDC_SCOPES`, `OIDC_GROUPS_CLAIM`, `OIDC_ROLE_MAPPING`, `OIDC_ALLOWED_GROUPS`, `OIDC_DEFAULT_ROLE`, `LOCAL_ADMIN_USERNAME`, `LOCAL_ADMIN_PASSWORD_HASH` (+ `_FILE`), `LOCAL_ADMIN_ENABLED` (default `true`), `LOCAL_LOGIN_ENABLED` (default `true`), `LOCAL_LOGIN_RPM` (default `10`), `LOCAL_LOGIN_WINDOW_MS` (default `60000`), `TRUST_PROXY` (integer hop count or comma-separated IP/CIDR list, default `0`; `N>=1` trusts the Nth `X-Forwarded-For` entry from the right, a list selects the first untrusted entry from the right, `0`/unset ignores proxy headers; `X-Real-IP` is never used), `AF_KEYS_URL`, `AF_KEYS_INTROSPECT_TOKEN` (+ `_FILE`).
  - AI: `OPENAI_BASE_URL`, `OPENAI_API_KEY` (+ `_FILE`), `OPENAI_CUSTOM_HEADERS`, `OPENAI_TIMEOUT_MS`, `AF_<SVC>_ROLE_<ROLE>`.
- **`af-template`:** `node:26.14.0-slim`, `USER node`, `PORT=3000`, `HOSTNAME=0.0.0.0`, `entrypoint.sh` hydrating `*_FILE` secrets (preserving `*_CA_FILE` and `SSL_CERT_FILE` paths), `HEALTHCHECK` on `/api/health`, `instrumentation.ts` boot migrations.
- **`af-verify`:** CLI gate running `tsc --noEmit` when a tsconfig exists, `eslint` when configured, package `test`/`build` scripts when present, public-repo scrub (`--scrub-dir`), and MCP tool-prefix checks. With `--url`, adds HTTP and MCP-events contract checks (`AF_VERIFY_MCP_TOKEN` enables authenticated checks). Opt-in consolidation adapter rule (`--checks adapters`, `--strict-adapters`, `--mode`): adapter-path files must carry `// af-verify-adapter`, have a real `import`/`export … from '@agent-fabric/core'` (or subpath; comments/strings stripped, lookalikes rejected) and stay within the ≤50-line adapter budget. Also supports opt-in `--checks ui` (`--strict-ui-tokens`) and `--timeout`.


