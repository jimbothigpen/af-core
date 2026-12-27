# `@agent-fabric/core`

Shared TypeScript runtime primitives, security/auth middleware, dual-backend database helpers, MCP handlers, and Suite Chrome UI components for Agent Fabric (`af-*`) services.

## Install

```bash
npm install @agent-fabric/core
```

Requires Node.js `>=22.18.0`. React 18 or 19 (`react`, `react-dom`) is an optional peer dependency required only when using `@agent-fabric/core/ui`; tested with React 18.3.1 and 19.3.1.

`@agent-fabric/core` depends on `better-sqlite3` for its optional standalone SQLite fallback (`@agent-fabric/core/db`). Minimal/slim Debian or Alpine Docker builds installing from npm or source must include `python3`, `make`, and `g++` (for `node-gyp`) in the build/deps image stage.

## Subpath Exports

- `@agent-fabric/core/db` — `createDbClient` (PostgreSQL primary with standalone SQLite fallback), `runAdvisoryMigrations`, `pendingMigrations`, `checkTableShape` / `TableShapeError`, `convertTable` / `revertTable`, `writeAudit` / `listAudit`, optional `auditAppendOnly`, `coreMigrations` (`0001_core_tables`, `0002_local_users`, `0003_local_user_revocation`, `0004_tenant_app_config`, `0005_user_sessions_text_user_id`, `0006_idempotency`, `0007_events`, `0008_event_webhooks`, `0009_event_cursors`), opt-in `usersMigrations` / `apiKeysMigrations` / `auditMigrations`, `assertHaTopology`, and tenant helpers.
- `@agent-fabric/core/config` — `getEnvOrFile` (`*_FILE` Docker/Swarm secret support), AES-256-GCM `enc:v1:` secret helpers (`requireEncryptionKey`, `encryptSecret`, `decryptSecret`), `ConfigManager`, and `createDbConfigStore`.
- `@agent-fabric/core/config/schema` — browser-safe settings schema helpers (`defineSettings`, `UnknownSettingError`, and schema types).
- `@agent-fabric/core/auth` — OIDC (PKCE + JWKS), local user authentication (`authenticateLocalUser`, `resolveLocalUserStore`, `createDbLocalUserStore`, `createCompositeLocalUserStore`, `createLocalUsersHandlers`, `createLocalUsersRouter`, `createLocalSessionAuthenticator`), purpose-bound `v2` and server-side opaque sessions (`createSessionManager`, `createLogoutHandler`, `createSqlSessionStore`, `createRedisSessionStore` with `cookieName`, `idleTimeoutSeconds`, `secrets: [current, previous?]`, `assertSecrets`, and `Secure` default `true` unless `publicUrl` starts with `http://`), login rate limiting (`throttleLocalLogin`, `throttleLocalLoginAsync`), scoped API keys (`authenticateApiKey`), CSRF (`assertCsrf`), and audit logging.
- `@agent-fabric/core/mcp` — Streamable HTTP MCP handlers (`createMcpHandler`, `createLazyMcpGatewayHandler`, `createScopeMatcher`), Streamable HTTP MCP client (`createMcpClient`, `McpToolError`), RFC 9728 OAuth Protected Resource Metadata (`createProtectedResourceMetadataHandler`, `formatBearerWwwAuthenticate`), output budgets (`applyOutputBudget`, `assertOutputBudget`), cursor pagination (`paginate`), and `SEP-2640` skill resources. `createMcpHandler` takes an optional `toolPrefix` (every tool name must start with `<prefix>_`) and per-tool `formerNames` (old names stay callable but unlisted).
- `@agent-fabric/core/ops` — `/api/health` (`createHealthHandler`, `resolveVersion`, `CORE_VERSION` reporting service `version`, `build`, and `commit` from `SERVICE_VERSION`, `BUILD_ID`, and `GIT_COMMIT` respectively, then `package.json`, then `'unknown'`; `coreVersion` comes from core's own package version) and `/api/ready` (`createReadyHandler` with per-check `AbortSignal` timeouts and `critical?: boolean` supporting `200` `status: 'degraded'` on optional check failure), redacting logger (`createLogger`), `UI_ENABLED` gate (`createUiGate`, `isUiEnabled`), baseline security headers (`buildSecurityHeaders`, `applySecurityHeaders`), bounded body readers (`readJsonWithLimit`), idempotency / repeat protection (`@agent-fabric/core/ops`), `/api/capabilities` (`createCapabilitiesHandler`, `buildCapabilitiesPayload`, with optional `events` (`{ name, description?, scopes? }`) and `mcpProtocolVersions` fields), and OpenAPI 3.1 (`createOpenApiDocument`, `createOpenApiHandler` with `includeCoreRoutes` / `coreRoutes`, `zodToOpenApi`).
- `@agent-fabric/core/ai` — OpenAI-compatible role clients, `FallbackLLM`, and text/similarity utilities (`OPENAI_TIMEOUT_MS` must be a positive whole number of milliseconds `>= 1`, defaulting to `60000`, and invalid values such as `30s` are rejected by `assertCoreEnv()` and `resolveProviderConfig()`).
- `@agent-fabric/core/agent` — single-agent execution loop (`run()` / `stream()`) with tool and MCP integration, plus Web Standard SSE helpers (`formatSseEvent`, `encodeSseEvent`, `createSseResponse`, `toSseResponse`, `parseSse`, `readAgentSse`).
- `@agent-fabric/core/ui` — `'use client'` React Suite Chrome (`SuiteShell`, `useSuiteSession`, `ThemeProvider`, `LoginScreen`, `LocalUsersPanel`, `AuthenticationSection`, `SettingsPage`, `Dialog`, `SecretOnceDialog`, `ConfirmDialog`, `Button`, `Input`, `Select`, `Textarea`, `Switch`, `Tabs`, `RequestState`, `Card`, `DataTable`, `EmptyState`, `FormField`, `PageHeader`, `PageLayout`, `Section`, `Toolbar`, `AssistantChat`, `SplitWorkspace`, `GenerativeWidgetView`).
- `@agent-fabric/core/tailwind` and `@agent-fabric/core/styles.css` — design tokens (`afPreset`) and base theme styles.
- `@agent-fabric/core/icons` — server/build-time SVG and PNG icon/manifest generators.
- `@agent-fabric/core/net` — SSRF-safe `safeFetch`, `createGuardedFetch` (`GuardedFetchOptions`), `sendWebhook` / `isDeliverableUrl`, URL validation (`assertPublicUrl`), and response size caps.
- `@agent-fabric/core/cache` — Redis/Sentinel config and fail-open `createCache` / pub-sub helpers.
- `@agent-fabric/core/storage` — `BlobStorageProvider` (`createBlobStorage`, `LocalStorageProvider`, `S3StorageProvider`). Only a missing file or key (`ENOENT`, `NoSuchKey`) reads as `null`; a missing bucket or an unreadable folder throws.
- `@agent-fabric/core/otel` — fail-open OTLP HTTP JSON tracing helpers.
- `@agent-fabric/core/testing` — opt-in `fakeOidcProvider`, `fakeAfKeys`, and `temporaryDb` service-test helpers.
- `@agent-fabric/core/secrets` — `SecretStore` (`createSecretStore`, `LocalSecretStore`, `OpenBaoSecretStore` with KV v2 CAS and AppRole support).

## Database

`@agent-fabric/core/db` exposes `createDbClient({ pool, onPoolError })`.
`pool` accepts `max`, `connectTimeoutMs`, `idleTimeoutMs`, `statementTimeoutMs`,
and `ssl`; environment equivalents are `DB_POOL_MAX`, `DB_CONNECT_TIMEOUT_MS`,
`DB_IDLE_TIMEOUT_MS`, `DB_STATEMENT_TIMEOUT_MS`, and `DB_SSL`
(`disable | require | verify-full`). Use `DB_SSL_CA_FILE` for a custom CA (with `DB_SSL=require`, verifies the certificate against that CA without a hostname check; setting `DB_SSL` or `pool.ssl` alongside `sslmode`, `ssl`, `sslrootcert`, `sslcert`, or `sslkey` in the primary or read address throws at startup).
Configure connection parts with `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, and
`DB_PASSWORD` (also supported through their `*_FILE` variants).
`resolveBackend` accepts `pg` / `postgresql` aliases and `DB_BACKEND_FILE`.
`onPoolError(error, role)` handles pool errors for the `primary` or `read` pool.

`withTransaction` supports PostgreSQL and SQLite, isolation levels, and nested
savepoints. On PostgreSQL, `withTransaction` (as well as `runAdvisoryMigrations`
and PostgreSQL advisory locks) acquires pool clients through
`connectWithErrorGuard`, attaching an `'error'` listener so dropped connections
do not crash the process and passing recorded or rollback errors to
`client.release(err)` so broken connections are destroyed instead of returned to
the pool. On SQLite, `withTransaction` and core stores share a write lock for
each underlying connection, including across built package entry points (`db`,
`auth`, `config`, `mcp`, `ops`, and `secrets`). Independent store writes wait
until an open transaction finishes, so its rollback cannot discard them. Route
standalone writes through `withWriteLock`; raw writes that bypass the lock can
still become part of another request's open transaction. Work left running
after a transaction ends must use the root client (opening its own transaction
or lock) instead of `tx` or `tx.db`; passing an ended `tx` handle to
`withTransaction` or `withWriteLock` throws `'The transaction has already ended'`. Use `encodeCursor` / `decodeCursor` for
pagination cursors; invalid cursors throw `InvalidCursorError`.

`pendingMigrations(client, migrations)` returns unapplied migration IDs without
creating a ledger or applying migrations. `runAdvisoryMigrations(client, {
dryRun: true, migrations })` returns `{ applied: [], skipped, pending }` without
applying migrations; `migrations` defaults to `coreMigrations` in this runner.
Use these results to report pending migrations before rollout.

### Opt-in Shared Table Migrations & Shape Validation

`@agent-fabric/core/db` exports opt-in migrations to extend core tables with
shared columns, alongside matching Drizzle definitions (`usersExtendedPg` /
`usersExtendedSqlite`, `apiKeysExtendedPg` / `apiKeysExtendedSqlite`,
`auditLogsExtendedPg` / `auditLogsExtendedSqlite`, also available on
`corePgTables` and `coreSqliteTables`):

- `usersMigrations` (`0004_users_shared_columns`, `sqliteForeignKeysOff: true`):
  adds `issuer`, `oidc_subject`, `groups`, `session_version`, `preferences`, and
  `last_login_at`, makes `email` nullable, and replaces `users_email_key` with
  `users_tenant_email_key` on `(tenant_id, email)`.
- `apiKeysMigrations` (`0005_api_keys_shared_columns`): adds `scopes`,
  `expires_at`, `created_by`, and `hash_kind`. A service without `coreMigrations` also needs
  `localUsersMigrations`: `findByHash` reads `local_users`.
- `auditMigrations` (`0006_audit_logs_shared_columns`, `0007_audit_logs_tenant_created_id_idx`): adds `ip`,
  `user_agent`, and `detail_json`, plus `audit_logs_tenant_created_id_idx` on `(tenant_id, created_at, id)`.

`checkTableShape(client, table)` inspects an existing `users`, `api_keys`, or
`audit_logs` table against core's expected columns and types, returning
`{ table, exists, matches, differences }`. Migrations with `targetTable` set
automatically run this check before executing and throw `TableShapeError` if the
table shape does not match.

### Table Conversion

`convertTable(tx, { table, columns, backupName, batchSize, rewireForeignKeys })`
converts an existing table to its core schema inside a migration transaction on
PostgreSQL or SQLite. `columns` maps core column names to old column names or
row converter functions. The original table is kept as `<table>_before_core`
unless `backupName` is supplied; copying defaults to batches of `500` and verifies
row counts. Incoming foreign keys cause an error unless
`rewireForeignKeys: true` is set. On SQLite, when referencing tables exist,
set `sqliteForeignKeysOff: true` on the `Migration` so `runAdvisoryMigrations`
disables `PRAGMA foreign_keys` outside the transaction, verifies
`PRAGMA foreign_key_check` before `COMMIT`, and restores `PRAGMA foreign_keys`
in `finally` (while `convertTable` / `revertTable` use `PRAGMA legacy_alter_table = ON`
so `REFERENCES <table>` clauses remain intact). Supported tables are `app_config`, `users`,
`user_sessions`, `api_keys`, `audit_logs`, and `local_users`.

`revertTable(tx, table, { backupName, coreBackupName, extended })` restores the original
backup and retains the converted table as `<table>_core` by default; pass
`extended: true` when reverting an extended table (`convertTable(..., { extended: true })`)
to restore original index names on PostgreSQL and SQLite. Ready-made
value converters exported from `@agent-fabric/core/db` are `uuidToText`,
`isoTextToTimestamp`, `toJsonText`, `toBoolean`, `booleanToInt`, and `intToBoolean`;
call them from row converter functions for the source fields being mapped.

### Audit Persistence and Queries

`writeAudit(target, input, { onAuditError, ...options })` accepts an `AuditStore`,
`DbClient`, or Drizzle handle. Input supports an actor string or actor object
(`subject`, `tenantId`, `authMethod`), `ip`, `userAgent`, and `detail`. Audit detail
is cleaned with `redactText`; sensitive structured fields are redacted too. When
`auditMigrations` columns (`ip`, `user_agent`, `detail_json`) exist (checked once
per database), `writeAudit` populates them while keeping `detail` populated.
The writer returns the audit row on success or `null` on failure, never throws,
and calls `onAuditError(error, input)` on failure; errors from this callback are
also contained.

`listAudit(target, { tenantId, filter, cursor, limit }, { maxLimit, backend })`
returns `{ items, nextCursor }` from a `DbClient` or Drizzle handle. Queries are
scoped to one tenant (`default` when omitted), ordered by `createdAt DESC, id DESC`,
and use keyset cursor pagination. Filters support `actor`, `authMethod`,
`resourceType`, `resourceId`, `action`, `ip` (when `auditMigrations` columns exist),
and inclusive `from` / `to` dates.
The default limit is `50`, capped at `200` unless `maxLimit` overrides it.
Pass the authenticated tenant explicitly in multi-tenant services.

`auditAppendOnly` is an optional migration, not part of `coreMigrations`. Include
it after the core migrations in `runAdvisoryMigrations(client, {
migrations: [...coreMigrations, auditAppendOnly] })` to install PostgreSQL or
SQLite triggers that reject row updates and deletes on `audit_logs`.

### Transactional Event Log (`createEventLog`, `toCheck`)

`createEventLog({ client, retentionDays: 7 })` stores events in `af_events` (and pruning watermarks in `af_event_marks`, created by `coreMigrations` `0007_events`) for both PostgreSQL and SQLite:

- `append({ tenantId, name, subject, data }, { tx })` writes inside the caller's transaction (`pg_advisory_xact_lock(hashtextextended('af_events:' || $1, 0))` per tenant on PostgreSQL) so business state and events commit or roll back together in strict per-scope `id` order. Call `append()` as the **last statement** of the transaction, because the advisory lock is held until commit and row locks taken after it can block each other. `data` is limited to `maxDataBytes` (default 64 KB, `EventDataTooLargeError`).
- `read({ tenantId, name, subject?, cursor, limit })` returns `{ events, cursor, hasMore, truncated }`. `cursor: null` starts from now; cursors are opaque (`{ v: 1, k, id }`) and throw `EventCursorError` (`status: 400`, `code: 'invalid_event_cursor'`) if malformed or used for another `tenantId` or `name`.
- `prune()` deletes rows older than `retentionDays` in batches of 1000 at most once per hour per process, updating `af_event_marks` so `read()` sets `truncated: true` when events after the cursor were pruned.
- `toCheck(log, { name, subjectOf })` builds an MCP event check callback (`core-337`). If `subjectOf` is provided and returns `null`, `undefined`, or `''`, it throws instead of falling back to all events.
- **Payload rule:** `data` must **not** contain secrets. Put the relevant IDs and a short summary text in `data` so readers do not need to query again.

## Config and Crypto

`ConfigManager.set()` preserves existing `isSecret` when `secret` is omitted.
Declassification requires `{ secret: false, declassify: true }`; the masked value
`'********'` is ignored. Injected `env` is also used by encryption helpers.

`createDbConfigStore(client, { tenantId = 'default' })` (`DbConfigStoreOptions`)
in `@agent-fabric/core/config` returns a `ConfigStore` backed by `app_config`
with rows scoped to `tenantId` (matching `coreMigrations` `0004_tenant_app_config`,
which sets the `app_config` primary key to `(tenant_id, key)`).

`decryptSecret` supports legacy codecs `msgs-v1` and `task-columns` through its
`codec` option. For `enc:v2:` key-id rotation, configure `keys: [{ id, key }]`;
`writeFormat` defaults to `'enc:v1'`, so opt into `'enc:v2'` for new writes.

`defineSettings({ key: { type, secret?, secretPaths?, default?, env? } })`
declares known configuration keys for `ConfigManager({ schema })` so unknown
keys are refused with `UnknownSettingError` and `env`/`default` fallbacks apply
automatically. `ConfigManager.getDocument(key)` and `setDocument(key, doc, { secretPaths? })`
store nested JSON documents as one row while encrypting secret fields
individually. `invalidate()` reloads from the backing store without clearing
readable cached values during the reload, `getFresh(key)` / `getFreshDocument(key)`
wait for any in-flight reload, and `invalidationChannel` overrides `'config:invalidate'`.
Use `createConfigInvalidation(redis, subscriber)` from `@agent-fabric/core/cache`
to wire `ConfigManager` pub/sub invalidation over real `ioredis` clients, and
`ConfigManager.unsubscribe()` to detach the listener. `subscribe()` returns
immediately even if Redis is unavailable, retries in the background on `ready`,
logs once per outage, and emits `{"reconnect":true}` when a late subscription
succeeds so caches reload.

### Startup secret checks

Call `assertSecrets` from `@agent-fabric/core/config` before starting your service:

```ts
import { assertSecrets } from '@agent-fabric/core/config';

assertSecrets([
  { name: 'SESSION_SECRET', value: process.env.SESSION_SECRET },
  { name: 'WEBHOOK_SECRET', value: process.env.WEBHOOK_SECRET, optional: true, minLength: 48 },
], {
  extraPlaceholders: { prefixes: ['service-dev-'], contains: ['demo-only'] },
});
```

Each entry supplies a setting name and its resolved value. Required values must be non-blank, must not match core placeholders, and must meet `minLength` (default `32`). `optional: true` skips only missing or blank values; provided values still undergo all checks. Additional placeholder prefixes and substrings are additive and compared case-insensitively after trimming. Options accept `env` (default `process.env`) and `mode` (`'enforce'` or `'warn'`); `env.SECRET_CHECK_MODE` (`enforce` or `warn`) overrides explicit mode, and `NODE_ENV === 'production'` defaults to `'enforce'`. Enforcement throws `SecretValidationError` naming all invalid entries; warning mode logs via `console.warn` without secret values. Existing `validateSecret`, `requireValidSecretEnv`, and `MIN_SECRET_CHARS` retain their existing behavior and 16-character default.

### Strict environment parsing

`getEnvIntStrict(name, { fallback, min, max }, env)` and `getEnvBoolStrict(name, { fallback }, env)` from `@agent-fabric/core/config` stop startup on a mistyped setting instead of silently using a default. Integers must be digits only, a safe integer, and inside the optional inclusive `min`/`max` bounds; booleans accept `1`/`0`, `true`/`false`, `yes`/`no`, or `on`/`off` (case-insensitive, surrounding whitespace ignored). An unset variable (or unset `_FILE`) returns `fallback`; a set-but-empty value, any other value, or an unreadable `_FILE` throws an error naming the setting. `getEnvBool` accepts `1`/`0`, `true`/`false`, `yes`/`no`, or `on`/`off` (case-insensitive, surrounding whitespace ignored) and `getEnvInt` accepts signed whole numbers; malformed non-empty values throw errors naming the setting without its value, while unset/empty values keep their `fallback`.

`assertCoreEnv(env = process.env)` (along with `CORE_BOOL_ENV_VARS` and `CORE_INT_ENV_VARS`) validates every boolean and integer environment variable read by `@agent-fabric/core` at startup and throws a single `Error` naming all mistyped settings. Call it first at startup (in Next.js: first in `register()`), before importing modules that read settings themselves; otherwise the message names only one.

## Secrets

**Breaking (`core-212`):** `createSecretStore()` without configuration now throws
instead of silently returning an in-memory store. Pass explicit
`createSecretStore({ backend: 'memory' })` (or `SECRETS_BACKEND=memory`) for
ephemeral storage, pass a `DbClient` (`createSecretStore({ client })`) for
SQLite/PostgreSQL storage, or configure `OPENBAO_ADDR` (OpenBao, with its
authentication settings) for a persistent backend; setting only `DATA_DIR` or
`DATABASE_URL` in the environment without `client` still throws.

`LocalSecretStore` and `SqlSecretStore` expose `list(prefix)` with literal prefix
matching (not SQL wildcard matching) and sorted full keys, including nested
paths. Local listing covers mutable backing-store keys, not environment fallback
values. `SqlSecretStore` accepts `keepVersions` (default `10`; `0` keeps all
versions) and exposes `destroy(name)` to permanently delete a secret and all of
its versions; `destroyAll` is an `OpenBaoSecretStore` method, not a local/SQL
method or part of the shared `SecretStore` interface.

`OpenBaoSecretStore` validates KV v2 login, renewal, read, write, list, and delete
responses. Malformed success envelopes throw the exported
`SecretStoreProtocolError` rather than being treated as valid or missing data.
`getRecordWithVersion(path)` returns `{ data, version }` or `null` for a `404`;
`getRecord` / `getJson` return just the record data.

Scalar `set(key, value)` reads the current record and merges the selected
`#field` (or configured default field) using compare-and-set (CAS), preserving
other fields and retrying CAS conflicts. Whole-record replacement is explicit:
`setRecord(path, data, { replace: true })`; omitting `replace: true` throws.
This replacement write is not a scalar CAS merge.

**Deletion migration:** `delete(path)` now soft-deletes the latest version via
the KV v2 data endpoint instead of permanently deleting metadata.
`deleteVersions(path, versions)` soft-deletes a nonempty array of positive
version numbers. `destroyAll(path)` permanently removes metadata and all
versions of that record. Delete operations target records, not `#field` refs.

`list(prefix)` recursively returns sorted full keys relative to the mount root,
not names relative to the supplied prefix. Prefix matching is literal; `%` and
`_` are not wildcards. A `bao:<mount>/<path>` prefix selects a mount, but returned
keys do not include the `bao:` prefix or mount. Deleted/missing records are
excluded; listing also requires read access to candidate records. Traversal starts
at the deepest folder in the prefix (`svc/me/` for both `svc/me/` and `svc/me/a`),
so service-scoped policies need no mount-root list permission. `OpenBaoSecretStore.list`
reads records in batches of at most 8 and skips malformed record envelopes with
a name-only warning.

## Agent Streaming

Use `runner.stream(input, { signal, detached, maxQueuedEvents })` to control
cancellation and buffering. Closing/cancelling the reader aborts active model
and tool execution unless `detached: true` is set. `maxQueuedEvents` defaults to
`1000`. `createAgentRunner` checks `maxTotalTokens` after each model reply,
before tool calls, and ends an over-budget run with `finishReason: 'budget'`.
Model, tool, and stream errors apply the `publicError` rule (`PublicError` keeps
its text; other errors become `Internal error` with a `requestId` while the
cause goes to `logger` and `onError`). Tools that want to report an error to
the model should throw a `PublicError`. `loadMcpTools` does so with
the error text of a remote tool. `onAudit` is not awaited; its errors or
rejections are logged without failing the run. A model stream that ends without
finish reason and `[DONE]` throws an error with `code: 'stream_incomplete'`, and `maxToolResultChars` caps tool error strings
with the same output budget as tool results.

`@agent-fabric/core/agent` exports Web Standard SSE helpers (no Node built-ins):
`formatSseEvent` and `createSseResponse(source, { heartbeatMs, signal, headers, logger, onError })`
(with `encodeSseEvent` and `toSseResponse` routed through them), plus `parseSse`
and `readAgentSse` (in `agent/sse.ts`, also re-exported from `@agent-fabric/core/ui`).

`@agent-fabric/core/agent` also exports `RUN_FILES`, `BriefLimitsSchema`,
`BriefFileSchema`, `ProxyFileSchema`, `TokenFileSchema`, and
`runFilesJsonSchema()` for run-file validation and JSON Schema generation.

### MCP Client

`createMcpClient` (`@agent-fabric/core/mcp`) uses `@modelcontextprotocol/client`
with automatic protocol negotiation and `safeFetch` outbound safeguards. Each
client lazily discovers its server's supported protocol and reuses the
negotiated connection; an unsupported-version error triggers fresh negotiation
and one retry. A session `404` after a server restart or a protocol-rollback
refusal (`400`, JSON-RPC `-32000`) also triggers fresh negotiation and one retry.
Legacy `1.x` and modern `2.x` (`2026-07-28`) servers are
supported.

- `timeoutMs`, `maxResultBytes`, egress checks, authentication headers (`token`
  may be a string or a sync/async function evaluated per request, retrying once
  after `401` if the function returns a new key), pagination bounds, and
  method-specific retry rules remain in force for both protocol versions. Caller
  cancellation closes its outstanding HTTP connection without canceling unrelated
  calls.
- A modern `resultType: 'input_required'` response throws `McpProtocolError`:
  this noninteractive client cannot request user input. Public tool results
  retain their existing shape and do not expose the protocol's added
  `resultType` field.

- `listTools` pagination is bounded by `maxPages` (default `100`) and `maxTools`
  (default `1000`). Exceeding either limit, a duplicate cursor, or a non-array
  `tools` result throws `McpProtocolError`.
- `callTool` retries `tools/call` only when the request surely did not arrive
  (`ECONNREFUSED`, DNS failures) or on HTTP `429`/`503`. It never retries after
  a timeout, `502`, or `504`, because the tool may already have executed.
  `tools/list` retains transient transport, timeout, `429`, `502`, `503`, and
  `504` retries.
- `McpProtocolError` (exported from `@agent-fabric/core/mcp`) signals malformed
  MCP responses: non-object JSON, mismatched response `id`, missing/invalid
  JSON-RPC fields, non-JSON or HTML bodies with HTTP 200, invalid SSE, and
  `isError` results with non-array `content`. Its message never embeds raw
  response body text.

### MCP Events Client (`subscribeMcpEvents`)

Use `subscribeMcpEvents({ url, headers, event, args, cursorStore, onEvent, onGap, onError, signal })` from `@agent-fabric/core/mcp` to subscribe to another service's SEP-3415 MCP events with one call. It prefers push delivery and falls back to poll, awaits `onEvent` before saving the cursor via `cursorStore` (defaulting to `createInMemoryCursorStore()`), skips the last 1000 seen `eventId`s across reconnects, invokes `headers()` per request so renewed keys take effect, reconnects with exponential backoff up to 60 s, and stops cleanly when `signal` aborts.

- Persistent cursor stores for `subscribeMcpEvents`: `createFileCursorStore({ path, onError? })` writes atomically with mode `0600` (damaged/unparseable files report to `onError` and return `null`, while unreadable files other than `ENOENT` reject), and `createSqlCursorStore({ client, name, tenantId? })` stores cursors in `af_event_cursors` (`coreMigrations` `0009_event_cursors`) keyed by `(tenantId, name)`.

### `af-mcp-events` CLI

`@agent-fabric/core` ships an `af-mcp-events` binary so non-TypeScript programs can subscribe to MCP events:

```bash
AF_MCP_KEY=your-key af-mcp-events \
  --url https://service.example.com/api/mcp \
  --event ops.incident \
  --args '{"channel":"prod"}' \
  --cursor-file /var/lib/my-app/cursor.json
```

- Prints one JSON line per event on `stdout`; all diagnostics, gaps, and errors go to `stderr`.
- Supply the Bearer key via `--key-file <path>` or `AF_MCP_KEY` (fallback `AF_MCP_TOKEN`); passing a key as a CLI argument is rejected.
- Exits `0` on `SIGTERM` (and `SIGINT`) after persisting the latest cursor.
- Ends with a non-zero exit code on permanent refusals or bad usage: HTTP `401`, HTTP `403`, unknown event (or other non-internal JSON-RPC protocol errors), and wrong arguments (invalid CLI flags/options exit `2`; rejected subscription arguments exit `1`). Temporary failures such as HTTP `404`, `5xx`, network outages, or `EventsError('resourceExhausted')` are retried without exiting.

## MCP Handlers and Output Budgets

`createMcpHandler` and `createLazyMcpGatewayHandler` in `@agent-fabric/core/mcp`
serve MCP protocol `2026-07-28` and older MCP protocol versions at the same address without a setting, and
support:

- `enabled` (`boolean | () => boolean`, defaulting to `MCP_ENABLED`, `true` when unset)
- `scopeMatcher` (`McpScopeMatcher | McpScopeMatcherOptions`, defaulting to exact match plus `admin`/`*` wildcard; `createScopeMatcher({ aliases, adminScopes })` adds scope aliases)
- `rateLimit` (`{ limiter?, limit, windowMs, key? }`, enforced after authentication)
- `maxBodyBytes` (default 4 MiB; `0` or `Infinity` disables; `413` on overflow) and `allowedOrigins` (default `PUBLIC_URL` origin or request origin; `'any'` disables; `403` when `Origin` is present and unlisted)
- `listTtlMs` (non-negative integer `tools/list` private cache hint TTL in ms, defaulting to `60000`)
- `maxSubscriptions` (non-negative integer maximum number of open subscriptions/listen streams of one handler in one process, counted over all callers — not per session; defaults to `@modelcontextprotocol/server`'s default)
- `events` (optional array of `defineMcpEvent({ name, description, inputSchema, payloadSchema, scopes, check })` definitions for SEP-3415 events on protocol `2026-07-28`, with `[tenantId, subject]` principal binding, scope-filtered `events/list`, and audited `forbidden` refusals)
- `eventOptions` (`McpEventOptions`: `{ checkIntervalMs? (default 2000), heartbeatMs? (default 30000), pollSubscriptionTtlMs?, maxSubscriptions?, recheckAuthMs? (default 60000), webhooks?: { store, isStillAllowed, ttlMs? (default 3600000), trustedOrigins?, resume? (default true) } }`, forwarded to `EventsExtension`; unexpected `check()` errors are logged via `logger` and retried at the next interval — clients get a neutral error)
- **MCP Events & Webhooks (`eventOptions.webhooks`)**: When `eventOptions.webhooks` is configured, `isStillAllowed({ tenantId, subject, keyId, event })` is required (`createMcpHandler` throws if omitted). Services using key-based authentication should populate `McpAuthContext.keyId` in `authenticate`, which is persisted on subscription writes and preserved across library-initiated refreshes. Before each webhook delivery, `isStillAllowed` is called with the saved `tenantId`, `subject`, `keyId`, and `event`: returning `false` deletes the subscription, audits the denial, and stops further deliveries; throwing aborts the attempt without sending so the SDK retries later.
- `errorMapper` (defaults to `publicError` instead of leaking internal error details)
- resilient `onAudit` (audit hook failures are logged without failing the tool response)
- `maxOutputChars` (default `24_000`, minimum `MIN_OUTPUT_BUDGET_CHARS = 200`) applied to tool results, error messages, and descriptions

`createMcpHandler` and `createLazyMcpGatewayHandler` apply the `publicError` rule when
`authenticate` throws: a `PublicError` keeps its status; other errors are logged
and return `503 authentication_unavailable` with `Retry-After: 5`. Returning `null`
still answers `401`. Lazy gateways skip downstream tools or `formerNames` with
empty, reserved (`mcp_describe_tool`, `mcp_call_tool`), or duplicate names, logging
once per name per handler while keeping other tools working. Eager
`createMcpHandler` tool-name validation remains strict.

**Breaking (`0.4.0`)**: Both handler constructors throw a `TypeError` naming the
invalid option when these supplied values fail validation:

- `maxOutputChars`: integer >= `200`.
- `maxBodyBytes`: positive integer; `0` or `Infinity` disables the body limit.
- `rateLimit.limit` / `rateLimit.windowMs`: positive integers. Omit `rateLimit` to disable it; do not pass zero fields.
- `allowedOrigins`: `'any'` or an array whose entries are `'*'` or origin URLs with scheme and host (non-opaque origins). Use `['*']`, not a bare `'*'`.

`maxBodyBytes` defaults to 4 MiB (`4 * 1024 * 1024`) across the handler and protocol
body checks. By default, requests carrying `Origin` must match the origin of
`PUBLIC_URL` when configured, otherwise the request URL's origin. Requests without
`Origin` are unaffected. `allowedOrigins: 'any'` disables this check, while `['*']`
allows any valid origin and `[]` rejects every supplied origin.

`af-template` `/api/mcp` explicitly sets `allowedOrigins` from the `PUBLIC_URL`
origin (falling back to configured public URL) and limits authenticated callers to
120 requests/minute by default. Set `MCP_RATE_LIMIT_RPM` to change that limit or
`0` to disable it. The core handler has no rate limit unless `rateLimit` is set.

`applyOutputBudget` and `paginate(items, { cursor, maxChars })` throw `RangeError`
when `maxChars` is below `200`, and `applyOutputBudget` guarantees valid JSON
when truncating structured results.

### Skills (`createSkillProvider`)

`SkillProvider` filters the skill index, catalog, and resource listings and authorizes
reads using the handler's `scopeMatcher`. Direct `index(scopes?, scopeMatcher?)`,
`list(scopes?, scopeMatcher?)`, and `get(uriOrName, scopes?, scopeMatcher?)` calls
accept a matcher too; the default is `defaultScopeMatcher` (exact match plus
`admin` / `*`). `SkillRegisterContext` carries `scopes`, `scopeMatcher`, `auth`,
`tenantId`, and `onAudit`. Unauthorized `skills/get` and `resources/read` requests
return `Unknown skill "<name>"`; registered handlers audit the missing scopes
without exposing them to the caller.

Directory-backed manifests compute exact `size` / `sha256` from raw bytes.
Resource reads return UTF-8 `text` for text MIME types and base64 `blob` for
non-text types. `skills/list` omits unreadable skills with skill-named warnings
rather than failing the entire list. Filesystem read errors sent to clients do
not expose server paths; discovery logs non-`ENOENT` failures on `SKILL.md` and
support directories. See the [MCP adoption guide](../../../docs/adoption/mcp.md)
for custom provider signatures and scope/audit requirements.

The template authenticates central keys with `afKeys: getEnvAfKeysClient()` on
`/api/mcp` alongside local service keys. Its `/api/auth/login` route uses
`throttleLocalLoginAsync` with `createRateLimiter` backed by configured Redis
(shared replica counters), otherwise in-memory counters.

Adoption samples use default `MCP_ENABLED` parsing and Redis-backed rate limiting;
model samples use `defineRoleCatalogue` (saved settings before environment) and
`createGuardedFetch` via `ProviderRuntimeContext.fetchImpl` for discovery and inference.
Do not wrap routes returning new secrets with `withIdempotency`: replay storage
retains response bodies even when the response has `Cache-Control: no-store`.
Internal MCP, config, and ops object checks reuse `isPlainObject` from
`auth/util.js`; no public exports change.


## UI Components

`@agent-fabric/core/ui` exports:

- Primitives: `Button`, `Input`, `Select`, `Textarea`, `Switch`, `Tabs`, and `RequestState` (alongside `Card`, `DataTable`, `EmptyState`, `FormField`, `PageHeader`, `PageLayout`, `Section`, `Toolbar`). `PageLayout` no longer applies a double outer margin.
- Form accessibility: `FormField` links its label to a single child element's `id` (generating one when absent), merges existing `aria-describedby` with the displayed hint or error ID, and sets `aria-invalid` when an error is present; when `htmlFor` is given and the single child has no `id`, `FormField` sets `id={htmlFor}` and the ARIA attributes when the child is a native `input`/`select`/`textarea` or core `Input`/`Select`/`Textarea`, and leaves other wrapper elements untouched so the matching `id` belongs to the nested input. Errors replace hints and retain `role="alert"`; custom child components must forward these props to their control. `ConfigAssistantPanel` announces errors with `role="alert"` and applied results with `role="status"`.
- Dialogs: keyboard-accessible native `<dialog>` `Dialog` and `SecretOnceDialog`; `ConfirmDialog` is built on `Dialog`.
- Settings: `SettingsPage` (`?section=id` query routing, responsive section nav, and read-only locked sections).
- Local users & UI panels: `LocalUsersPanel` requires `localEnabled`, `isAdmin`, and `canChangeOwnPassword`, and distinguishes `no-access`, `error`, and `empty` states; `AuthenticationSection` wraps authentication settings; `ApiKeysPanel` / `apiKeysApi` provide API key listing (`{ items }`, `prefix`), creation (`{ key, ...item }`, once-shown secret), and revocation; `AuditPanel` / `auditApi` provide tenant-scoped audit log listing with actor/action/time filters and cursor pagination; `ProvidersPanel` manages shared model providers and chat/embedding models using `SettingsSchema` fields with unchanged-secret omission; `McpServersPanel` manages external MCP servers, connection tests, tool selection, and write-only auth headers; `ModelRolesPanel({ api, categoryLabels })` provides category-grouped per-role AI model configuration (`provider::model, model`), enabled/fail-open switches, env provenance badges, and per-role tests (`api.save(roles, { changed })` reports only modified role keys and reloads after save); `<AuthGate sessionUrl="/api/auth/session" capabilitiesUrl="/api/auth/capabilities" loginPath="/login">` gates protected pages (`useSession()` exposes `{ user, loading, error, capabilities, refresh }`) and `LoginScreen` reads `return_to` via `safeReturnPath`.
- Assistant chat: `AssistantChat` sends the last 20 messages (`historyLimit`, default `20`), aborts active requests on unmount, and appends `text_delta` parts using `readAgentSse`.
- Schema-driven settings & assistant: `FieldRenderer` renders forms from `defineSettings` (`string`, `number`/`int`, `boolean`, `choice`, `secret`, `json`/`document`, optional `onTest`); clearing a field emits `null` (meaning delete the setting so its default applies). `ConfigManager.setIfUnchanged(key, expectedBefore, nextValue, options?)` uses atomic `ConfigStore.compareAndSet` and throws `ConfigConflictError` (`409`, `'config_conflict'`) when changed (using `updatedAt` marks for secret rows). `ConfigAssistantPanel` validates proposals against `schema`, derives `before` from displayed entries, sends redacted current settings to `runner.stream()`, and shows the hand-over button only when `onEscalate` is provided.
- Page frame & labels: `SuiteShell` owns the single Settings entry (shown by default at `/settings`), provides a small-screen account menu (`Settings`, `ThemeToggleButton`, `Sign out`), matches `'/'` only on `'/'` and other paths by longest `href` prefix, loads optional `version`/`build` from `/api/health` (or `health`), and uses `userLabel(session)`. Next.js services should pass `usePathname()` as `currentPath` to avoid SSR/client hydration mismatches; when omitted, `SuiteShell` reads `window.location.pathname` in an effect. `AppShell` no longer accepts the deprecated `header`, `sidebarHeader`, `sidebarFooter`, or `topbar` slots.
- Generative widgets: `isGenerativeWidget`, `parseGenerativeWidgets`, `GenerativeWidgetRegistry` (`createGenerativeWidgetRegistry`, `getDefaultGenerativeWidgetRegistry`), and `GenerativeWidgetView` validate and render structured `card`, `table`, `chart`, `form`, and `confirm` widgets. `parseGenerativeWidgets` preserves widget order and replaces invalid entries with `{ kind: 'invalid' }` placeholders so `GenerativeWidgetView` renders an `Invalid widget payload.` notice in place alongside valid widgets. Payload limits reject `card` widgets with more than `50` actions, `table` widgets with more than `50` columns or `200` rows, `chart` widgets with more than `200` data points, and `form` widgets with more than `50` fields.

## Auth

`parseCookies(header)`, `getCookie(request, name)`, and `parseBearer(header)` are exported from `@agent-fabric/core/auth`. `parseBearer` accepts the `Bearer` scheme in any case and returns the token only when exactly one token is present, otherwise `null`.

Use `resolveOidcAccess(claims, settings)` (`settings.env` defaults to `process.env`) to evaluate `OIDC_ALLOWED_GROUPS` (comma/whitespace list or JSON array `["group a","b"]`), `OIDC_ROLE_MAPPING` (JSON object or `group=role,...`), `OIDC_DEFAULT_ROLE` (unset/empty defaults to `'user'`; `'none'` in any case or `defaultRole: null` disables the default role so unmapped users get `no_role`), and `OIDC_FIRST_USER_ADMIN` (`true` required for first-user admin promotion) consistently across services; mistyped or empty-result `OIDC_ALLOWED_GROUPS` / `OIDC_ROLE_MAPPING` values throw `OidcError` naming the setting without echoing the value. Use `deriveKeyRole(scopes, service)` to grant `'admin'` only when `<service>:admin` is present in `scopes`.

### Ready-made Auth Route Handlers

`@agent-fabric/core/auth` exports Web-Standard handlers for local sign-in, session info, and login capabilities:
- `createLocalLoginHandler({ sessions, verify, throttle, onSignedIn, mapResponse, onError })`: handles `POST` local sign-in with `LOCAL_LOGIN_ENABLED`, browser CSRF/`Content-Type` checks, throttling (`429` + `Retry-After`), uniform `401` invalid-credentials replies, session cookie issuance (destroying the session if `onSignedIn` fails), and `503` + `onError` on unexpected failures (preserving marked `PublicError`s).
- `createSessionInfoHandler({ authenticate, mapResponse, onError })`: handles `GET` session info (`{ authenticated, user: { id, label, role, authMethod, tenantId } }`, or `{ authenticated: false, user: null }`).
- `createLoginCapabilitiesHandler({ env, store, mapResponse, onError })`: handles `GET` login capabilities (`{ local, oidc, bootstrap }`).

```ts
const login = createLocalLoginHandler({ sessions, verify, onError: (err, { step }) => logger.warn({ step, err }) });
const session = createSessionInfoHandler({ authenticate });
const capabilities = createLoginCapabilitiesHandler({ store });
```

### API Key & Audit Routes (`@agent-fabric/core/auth`)

- `createApiKeyRoutes({ store, authenticate, allowedScopes, canManageAll, audit, mapResponse, onError, userId })`: Web-Standard router (default `basePath: '/api/keys'`) for `GET` (list), `POST` (create `{ name, scopes, expiresInDays?, rateLimitRpm? }`, returning plain `key` once), and `DELETE /:id` (revoke) with tenant isolation (pass `store: (tenantId) => createDbApiKeyStore(db, { tenantId, service })` when serving multiple tenants), own-key vs `canManageAll` visibility, and scope-grant checks. By default (`userId` omitted), `api_keys.user_id` stays `null` (including for `local` users) and `created_by` records `actor.subject`.
- `createAuditRoutes({ client, authenticate, canRead, mapResponse, onError })`: Web-Standard `GET` handler/router (default `basePath: '/api/audit'`) supporting `cursor`, `limit`, `actor`, `action`, `from`, and `to` filters with keyset pagination (`{ items, nextCursor }`).

### Testing services (`@agent-fabric/core/testing`)

Opt-in test helpers (`fakeOidcProvider({ clientSecret?, ... })`, `fakeAfKeys({ now?, ... })`, `temporaryDb('sqlite' | 'postgres', { databaseUrl?, migrations? })`) for service tests without opening a server or loading test code into production exports. `fakeAfKeys` treats expired keys as inactive; `fakeOidcProvider` requires PKCE `S256` on `issueCode`/`/authorize`, verifies `code_verifier`, `redirect_uri`, and single-use codes on `/token`, and checks `clientSecret` when configured.

Use `createOidcHandlers({ client, sessions, paths, tokenAuthMethod, access, isFirstUser, txSecret, env, onError, onUser })` to mount ready-made Web-Standard `login`, `callback`, and `logout` handlers with always-on PKCE (`S256`), `nonce`, `resolveOidcAccess` enforcement, and a short-lived `HttpOnly` `SameSite=Lax` browser-bound state cookie (`tokenAuthMethod` defaults to `'client_secret_basic'` and also supports `'client_secret_post'`). For multi-replica deployments, pass `txSecret` or set `AUTH_SESSION_SECRET` (`env`, required in `NODE_ENV=production`); `onError(error, { step })` observes every caught failure without leaking provider or database messages (`502 provider_unavailable` on `login`, `502 oidc_provider_error` on `callback` provider faults, `503 service_unavailable` on `callback`/`logout`, preserving `PublicError` from `onUser`), and `logout` redirects with `303` when `paths.afterLogout` is set. All redirect targets are sanitized with `safeReturnPath(value)`, which allows only same-site paths, returns the ASCII-encoded form, caps encoded length at `1024` characters, and falls back to `'/'` on `//` or `\\` in the path portion, control characters, or invalid encodings. `createOidcClient` caches one client instance per configuration and caches discovery documents for 1 hour (`DISCOVERY_CACHE_MS`).

```ts
// Provider redirect URI: https://app.example.com/api/auth/oidc/callback
const sessions = createSessionManager({ service: 'my-svc', store: createSqlSessionStore(db, { tenantId: 'default' }) });
const oidc = createOidcHandlers({
  client: { issuer: process.env.OIDC_ISSUER!, clientId: process.env.OIDC_CLIENT_ID!, clientSecret: process.env.OIDC_CLIENT_SECRET, redirectUri: 'https://app.example.com/api/auth/oidc/callback' },
  sessions,
  txSecret: process.env.OIDC_TX_SECRET ?? process.env.AUTH_SESSION_SECRET, // shared across replicas
  paths: { afterLogin: '/', afterLogout: '/login', error: '/login' },
  onError: (err, { step }) => logger.warn({ step, err }, 'oidc handler failed'),
});
// Mount oidc.login on GET /api/auth/oidc/login, oidc.callback on GET /api/auth/oidc/callback, oidc.logout on POST /api/auth/logout
```

### Session stores

`createSessionManager` accepts an optional `store` (`createSqlSessionStore(db, { tenantId })` on `user_sessions` for PostgreSQL/SQLite, or `createRedisSessionStore(redis, { prefix, tenantId })`), `cookieName`, `idleTimeoutSeconds`, `touchIntervalMs` (default `60_000` ms; `0` writes `store.touch()` on every `get()`; inactivity expiry may occur up to `touchIntervalMs` earlier, never later), and `secrets: [current, previous?]` for key rotation (`assertSecrets` validates secrets on creation; cookies default `Secure: true` unless `publicUrl` starts with `'http://'`). `createSqlSessionStore` cleans expired rows on `create()` at most once per minute (best-effort), and `createRedisSessionStore` updates `lastAccessedAt` atomically with `SET ... PX ... XX`. `createLocalUserSession`, `createLocalSessionAuthenticator`, `createLocalUsersRouter`, and `createLogoutHandler` all accept `SessionManager | AsyncSessionManager` (`createLogoutHandler` returns `503` with a clearing cookie and invokes `onError` if the store fails).

### Role catalogue (`defineRoleCatalogue`)

`defineRoleCatalogue(service, definitions, { env, settings, createModel, defaultModel })` declares a service's model roles (`getSlot`, `getAllSlots`, `saveSlot`, `clearSlot`, `invalidate`, `resolveRole`). Saved slots in `settings` (e.g., `ConfigManager`) take precedence over `AF_<SERVICE>_ROLE_<ROLE>` in `env`; `resolveRole(key)` caches the `FallbackLLM` per role until the slot changes (or falls back to `defaultModel` when `failOpen` is enabled). If a saved role setting cannot be read (e.g., damaged JSON or a JSON value that is no object; an empty text means not set), `getSlot(key)` returns `enabled: false` with an `error` message and logs a warning without the raw content instead of falling back to `env` or defaults; plain bare target text (`'provider::model, model'`) continues to work. Call `invalidate(key?)` when providers, their keys/addresses, or the default model change.

`authenticateLocalUser` tries `[taskSaltHash, msgsScrypt]` by default; pass `legacy: []` to disable legacy formats or `rehashOnLogin: false` to disable automatic rehashing. `verifyPassword(..., { legacy: [taskSaltHash, msgsScrypt] })` accepts the same legacy `af-task` and `af-msgs` password formats explicitly.
Local usernames match case-insensitively; collisions raise
`LocalUserConflictError`.

`throttleLocalLoginAsync(req, { username, limiter, onStoreError, ...options })`
accepts an `AsyncRateLimiter` from `@agent-fabric/core/cache` (for example,
`createRateLimiter` with Redis for shared replica counters). It returns a
`Promise<LocalLoginThrottle>` and uses the same response helpers as synchronous
`throttleLocalLogin`. Sign-in limiter errors fail closed by default; set
`onStoreError: 'open'` explicitly to allow attempts on a thrown store error.
`authenticateApiKey` accepts either `RateLimiter` or `AsyncRateLimiter` through
`rateLimiter`; its thrown store errors fail open by default, with
`onStoreError: 'closed'` available to deny instead. Configure the injected
limiter's own `onStoreError` policy too: a limiter that returns a decision rather
than throwing has already applied its policy.

**Unknown-IP migration:** both login throttlers now use only `u:<username>` when
no trusted client IP is available (no common unknown-IP bucket is checked).
With a trusted IP, buckets remain `<ip>:<username>` plus the `g:<ip>`
ceiling across usernames. Await the async helper before authenticating, and use
`localLoginThrottleResponse` to reject missing usernames or denied attempts.

`authenticateApiKey` accepts `localKeyPrefixes` (default `[`${service}_live_`]`),
`hashers` (default `[sha256]`; `hmacSha256(pepper)` is also exported), and stores
implementing `findByHash` and/or `findByPrefix`. Local records with `expiresAt`
in the past or `ownerActive: false` are rejected (`401`). For `af_live_*` keys,
`grantMode` defaults to `'intersect'` so a local row never widens central grants.
`createAfKeysClient` drops wildcard (`'*'`) `serviceGrants` entries with a warning
unless `acceptWildcardGrants: true` is set, and `getEnvAfKeysClient` caches one
client instance per configuration. Use `createDbApiKeyStore(client, { tenantId?, service })`
for Drizzle-backed `api_keys` persistence (`create`, `list`, `revoke`, `findByHash`,
`touchLastUsed`) on PostgreSQL and SQLite after running `apiKeysMigrations` (`service` is required and `'af'` is refused; omitting `tenantId` searches all tenants in `findByHash` and updates the matched row in `touchLastUsed`, while `findByHash` enforces `users.is_active` and, when `user_id` is `null` and the optional `local_users` table exists, `local_users.is_active` by `created_by` in the same tenant). Services without `local_users` can authenticate keys after running only `apiKeysMigrations` on their existing users and API key tables. The store checks the database catalogue until `local_users` exists, then remembers its presence per client; adding `localUsersMigrations` enables local-owner checks on the next lookup without recreating the store. Failed `authenticateApiKey` results include a normalized `reason` (`'introspection_throttled' | 'key_limit' | 'expired' | 'revoked' | 'owner_inactive' | 'unknown' | 'unavailable'`) alongside `status` and `code`, and accepted central (`af_live_*`) results include `role` and `groups` from `af-keys` when present.

## Ops Errors and Body Limits

`@agent-fabric/core/ops` exports `PUBLIC_ERROR_SYMBOL` (`Symbol.for('@agent-fabric/core/public-error')`).
Service errors can opt into safe caller-facing responses with
`readonly [PUBLIC_ERROR_SYMBOL] = true as const`, an integer `status` (400–599),
a string `code`, and a safe error message. Only mark errors whose details may
be exposed to callers. Unmarked errors remain `500 internal_error`, even with
`status` and `code`. `InvalidCursorError` maps to `400 invalid_cursor`;
`ConfigLockedError` maps to `409 config_locked`.

`@agent-fabric/core/ops` exports `PublicError`, `apiError`, `publicError`, and
the public `json()` response helper. `readBodyWithLimit` / `readJsonWithLimit`
accept `timeoutMs` (default `30000`) and `signal`, in addition to byte limits;
stalled body streams are cancelled with `PublicError` status `408`.

`parseJsonBody(request, schema, { maxBytes, timeoutMs })` accepts zod-compatible
schemas with `safeParse`, requires an `application/json` or `+json` media type
(`415 unsupported_media_type`), reuses `readJsonWithLimit` (`413`, `400 invalid_json`),
and maps schema failures to `400 invalid_request` with failing field paths only,
never submitted values.

## Idempotency (`@agent-fabric/core/ops`)

`idempotent`, `createRedisIdempotencyStore`, and `createSqlIdempotencyStore` are exported from `@agent-fabric/core/ops`, not `@agent-fabric/core/ui`. Keys must include tenant and user; replies containing secrets must not be stored in the idempotency cache. `leaseSeconds` (default `30`) renews while the handler runs, required `ttlSeconds` controls stored replies, and `onError` receives `store`/`release`/`renew` failures.

## Browser Security Headers

`buildSecurityHeaders` / `applySecurityHeaders` infer
`Strict-Transport-Security` (HSTS) from an HTTPS `publicUrl` and accept
per-response `formAction` CSP sources. The template forwards `PUBLIC_URL`.

## Networking

`safeFetch` accepts `egress: 'public' | 'private' | 'any'` and always refuses
cloud metadata and link-local addresses. `OUTBOUND_ALLOW_PRIVATE=true` maps
to `'private'`; `SCRAPER_ALLOW_INTERNAL_URLS=true` is a deprecated warn-once
alias. `allowedPorts` is an exact allow-list, defaulting to `[80, 443]`.
`allowedHosts` and `OUTBOUND_ALLOWED_HOSTS` (with `SCRAPER_ALLOWED_INTERNAL_HOSTS`
fallback) accept `host`, `host:port`, and `*.domain` (matching one or more
subdomain labels, never the bare domain); listed hosts may resolve to private
ranges while metadata and link-local addresses remain refused, and 6to4/NAT64
addresses are judged by their embedded IPv4 address.
`@agent-fabric/core/net` also exports `blockedAddressRanges`, `metadataHosts`,
and `parseIpLiteral`.

`createGuardedFetch({ egress, allowedHosts, env, allowedPorts, connectTimeoutMs })` (options type
`GuardedFetchOptions`) returns a `fetch`-compatible function for native
`Request` / `URL` / `Headers` / `FormData` / `Blob` inputs with unbounded
response streaming (unlike buffered `safeFetch`). It defaults to `allowedPorts: [80, 443]`
and resolves `egress` and `allowedHosts` via `resolveTarget` (honoring
`OUTBOUND_ALLOWED_HOSTS` and `OUTBOUND_ALLOW_PRIVATE` from `env`, defaulting to
`process.env`, with explicit `egress` and `allowedHosts` winning over `env`);
`egress: 'private'` and `'any'` still block cloud metadata and link-local
addresses, and passing `allowedPorts` replaces the default ports.
`connectTimeoutMs` bounds connection establishment (throwing `RangeError` for
negative or non-finite values). Redirects (capped at 20) are validated per hop,
keeping only `CROSS_ORIGIN_ALLOWED_HEADERS` (`accept`, `accept-language`,
`accept-encoding`, `content-type`, `content-language`, `user-agent`,
`cache-control`, `range`, `if-none-match`, `if-modified-since`) on cross-origin
redirects while preserving all headers on same-origin redirects,
and requests support `AbortSignal` cancellation. A request body that is a stream
is buffered/kept in memory until the reply arrives because a redirect may need
to replay it.

`isDeliverableUrl(url, settings?)` validates a webhook target URL at save time
using `assertPublicUrl` (`allowedPorts`) and `resolveTarget` (`egress`,
`allowedHosts`, and `env`, honoring `OUTBOUND_ALLOWED_HOSTS` and
`OUTBOUND_ALLOW_PRIVATE` with explicit `egress` and `allowedHosts` winning over
`env`), returning `true` when deliverable or `false` on `SafeFetchError` — except
when DNS lookup fails, in which case it throws `SafeFetchError` with
`code: 'dns_failed'` so callers can treat name-resolution faults as transient
(e.g. `503`) rather than permanent refusals.
`sendWebhook(options)` delivers signed `POST` JSON webhooks via `createGuardedFetch`, setting
`X-AF-Timestamp` (Unix seconds) and `X-AF-Signature` (`sha256=<hex>` HMAC-SHA256
over `${timestamp}.${body}`), with configurable `headerNames` (`signature`,
`timestamp`), `redirect: 'error'` redirect refusal, and `timeoutMs` defaulting to
`10_000` ms (10s) via `AbortSignal.timeout`, sharing the remaining time across
resolved addresses when an earlier address does not answer. An explicit `timeoutMs` overrides
this default. `WebhookSettings` configures `egress`, `allowedHosts`, `env`, and `allowedPorts`.

## OTel

`@agent-fabric/core/otel` applies `redactText` to span string attributes and
error `statusMessage` before OTLP export. Use
`ExportSpansOptions.attributeAllowList` to restrict exported attributes.

## Cache Rate Limiting and Locks

`@agent-fabric/core/cache` exports `createRateLimiter` (`AsyncRateLimiter`)
and `createLock` (`Lock`), with in-memory storage by default, Redis shared
counters/fenced locks, and PostgreSQL advisory locks. Configure store-error
behavior with `onStoreError: 'open' | 'closed'`. In-memory locks remove entries
once released or expired (while preserving monotonic fencing tokens), and Redis
locks apply and renew a 7-day expiry on `:seq` fencing keys. A PostgreSQL
advisory lock holds one pool connection for as long as the lock is held; size
the pool for concurrent locks as well as other database work.

## Redis Configuration and Pub/Sub

`resolveRedisConfig` supports `REDIS_BACKEND` (`memory | standalone | sentinel`)
and `REDIS_CA_FILE` for a custom TLS CA. Standalone connections accept `host` /
`port`; combining `url` + `host` is rejected by `buildRedisOptions`.
`parseSentinelHosts` and the config helpers reject empty sentinel lists, empty
hosts, and non-numeric, empty, or out-of-range ports. IPv6 brackets are stripped:
`[::1]:26379` becomes host `::1`.

Use `subscribeChannel(..., { onHandlerError })` to handle synchronous or
asynchronous `onMessage` failures; otherwise a warning is logged. `onMessage`
runs once, outside the JSON parsing `try/catch`.

## Redis Cache Prefix Ownership

Client key prefix wiring defaults **off**, compatible with 0.2.3. `keyPrefix`
from `RedisConnectionConfig` is passed to ioredis only with
`enableClientKeyPrefix: true`. For `resolveRedisConfig` /
`createRedisClientFromEnv`, enable it with `REDIS_ENABLE_CLIENT_KEY_PREFIX=true`.
`REDIS_KEY_PREFIX` alone does not opt in; the resolver defaults that prefix to
`af:` when absent or empty. Explicit ioredis `overrides.keyPrefix` still wins,
including `''` / `undefined` to disable client prefixing.

Choose one safe pattern:

- **Manual-only (default):** leave client prefix wiring off and ioredis
  `keyPrefix` unwired/undefined, keep manual key prefixes or
  `createCache({ client })` (manual default `af:`), and do not set a client prefix
  override.
- **Client-prefix-only:** opt in, remove manual key prefixes, and construct
  `createCache({ client, keyPrefix: '' })`. Client prefix `af:` then maps `key`
  to `af:key`.

`createCache` is unchanged. Opting in with client prefix `af:` while retaining
its manual default `af:` maps `key` to `af:af:key`; identical prefixes still
compose. Prefixes concatenate verbatim, so inspect existing namespaces before
changing ownership.

Pinned ioredis 6.1.1 does not prefix pub/sub channels. Keep explicit channel
names for `publishChannel` / `subscribeChannel` in both patterns. `SCAN` match
patterns and returned keys also require explicit handling.

## af-keys Introspection Availability

`createAfKeysClient().introspect()` returns a status-discriminated result: `active`, `inactive` (revoked, expired, unknown or kill-switched) or `unavailable` (timeout, network error, af-keys `5xx`, af-keys `429` (mapped to `503`, not `429`), unparseable body, client throttle, or `introspect_auth_failed` when af-keys rejects `AF_KEYS_INTROSPECT_TOKEN`). `unavailable` never authorizes and keeps `active: false`. Map results with `afKeysIntrospectionFailure()`: `401` inactive, `403` kill-switch, `429` throttled, `503` unavailable, with `Retry-After`. Never answer `401` for `unavailable`: `401` signals a bad credential. OpenCode was observed to mark a server needs-auth after `401` and not reconnect for the session; other clients' behavior is unverified.

**Malformed replies:** a 200 body that is not an object with a boolean `active`, or that carries a denial flag (`revoked`, `revocation`, `kill_switch`, `killSwitch`, `disabled`) with a non-boolean value, is `unavailable` (`invalid_response`, 503), never revoked (401); only an explicit `active: false` is a revocation.

**Retry-After default:** when af-keys answers a non-2xx status without a usable `Retry-After` header (for example `500` or `503`), or when the request times out or fails at the transport level, `unavailable.retryAfter` is `5` seconds (`DEFAULT_INTROSPECTION_UNAVAILABLE_RETRY_AFTER_SECONDS`). A numeric `Retry-After` header from af-keys is honored, clamped to `[1, 60]` seconds. The client-side throttle reports the seconds until its window reopens. MCP rejections that carry no `retryAfter` send `Retry-After: 1`.

**Revocation latency:** with the defaults (`ttlMs` 30s, `staleIfErrorMs` 30s) a revoked key is accepted for at most 30s while af-keys is reachable and **up to 60s during an af-keys outage**, measured from the start of the last successful introspection request. `ttlMs` above `MAX_INTROSPECTION_STALENESS_MS` (60s, the af-keys revocation contract bound) is reduced to 60s with one warning, and `staleIfErrorMs` is clamped so `ttlMs + staleIfErrorMs` never exceeds 60s. A stale answer is served only for a key whose last answer was active, never past its `expiresAt` (none at all when `expires_at` is neither an exact `toISOString()` value nor `null`), never for `force: true`, and any definitive inactive or kill-switch answer evicts it at once. Set `staleIfErrorMs: 0` to disable stale serving. Numeric options are normalized before use: NaN or non-number `ttlMs` uses the 30s default, NaN or non-number `staleIfErrorMs` becomes 0, Infinity is clamped, and each replacement logs one warning naming the option, so these bounds hold for every option value.

**Wire contract:** af-keys sends `expires_at` exactly as `Date.prototype.toISOString()` produces it (`YYYY-MM-DDTHH:mm:ss.sssZ`: uppercase `T` and `Z`, exactly three fractional digits, no offset) or `null`. A string is valid only if `new Date(Date.parse(raw)).toISOString() === raw`, so impossible dates such as `2030-02-30T00:00:00.000Z` are invalid. `null` or absent means no expiry. The client enforces expiry itself on every answer and cache hit: an active answer whose `expires_at` is at or before now is denied as `inactive` with `inactiveReason: 'expired'` (`401 expired`); any other present value (number, boolean, object, empty, number-like, date-only, offset, lowercase or non-3-digit-fraction string, or an impossible date) is denied as `inactive` with `inactiveReason: 'invalid_expiry'` (`401 invalid_expiry`) and is not exposed as `expiresAt`. Cache entries, fresh or stale, never outlive the key's expiry. Expiry is judged with the clock read after the upstream call (inject `clock` to control it; a per-call `now` pins one call's time), and callers that join an in-flight introspection re-check the shared answer at their own time.

## Reverse Proxy & Login Throttling

When deploying behind a reverse proxy (such as Traefik or Nginx), set `TRUST_PROXY=1` (or the exact trusted proxy hop count) or a comma-separated list of trusted proxy IPv4/IPv6 addresses and CIDR networks (for example `TRUST_PROXY=127.0.0.1,192.0.2.0/24,fd00::/8`) so `resolveClientAddress()`, `clientIp()`, `throttleLocalLogin()`, and `throttleLocalLoginAsync()` resolve the real client IP from `X-Forwarded-For` and enforce per-IP limits across usernames. In list mode, the client address is the first entry from the right (starting with `peerAddress`, if provided) that is not in the trusted list; any invalid entry throws naming the entry, and services should call `assertTrustProxy()` at startup. Without a trusted IP, only per-username limits apply; there is no shared unknown-IP ceiling. Leave `TRUST_PROXY=0` (default) when directly exposed so client-supplied `X-Forwarded-For` headers are ignored.

### Account-wide login throttling and failed-attempt limiting

- `throttleLocalLoginAsync(req, { accountRpm })`: optional per-username limit across all client addresses (`accountRpm` unset or `<= 0` disables it).
- `createFailedAttemptLimiter({ limiter, perCredential, perAddress, windowMs, onStoreError })`: tracks failed authentication attempts via `recordFailure(request, credential)` (storing only the SHA-256 hex digest of `credential`, never the plaintext secret) and checks blocks via `isBlocked(request, credential)` (using `limiter.peek()` when available so blocks share across replicas/restarts without counting successful sign-ins). Setting `perCredential` or `perAddress` to `0` disables that limit.

## License

MIT — see [LICENSE](LICENSE).
