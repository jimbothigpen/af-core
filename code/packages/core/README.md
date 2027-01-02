# `@agent-fabric/core`

Shared TypeScript runtime primitives, security/auth middleware, dual-backend database helpers, MCP handlers, and Suite Chrome UI components for Agent Fabric (`af-*`) services.

## Local auth service wiring

`createLocalAuthHelpers` from `@agent-fabric/core/auth` binds existing session, logout, capability, and local-users primitives:

```ts
const auth = createLocalAuthHelpers({
  service: 'wiki',
  beforeOpenStore: async (env) => {
    await runMigrations();
    await bootstrapAdmin(env);
  },
  resolveStore: (env) => resolveLocalUserStore({ client, env }),
  getOidcConfig: (env) => readServiceOidcConfig(env),
  apiKey: {
    authenticate: authenticateServiceApiKey,
    adminScope: 'wiki:admin',
  },
});
```

- `beforeOpenStore(env)` runs before `resolveStore(env)`: services own migrations and first-admin bootstrap policy, including `BOOTSTRAP_ADMIN_USERNAME` / `BOOTSTRAP_ADMIN_PASSWORD`. Neither runs implicitly. Omit `resolveStore` for the existing env-backed resolver.
- `getLocalUserStore()` shares initialization only for `env === process.env`, including concurrent callers. Failed initialization is evicted for retry. Explicit alternate env objects are never cached. `resetStoreCache()` invalidates future calls without cancelling an in-flight initialization.
- `getOidcConfig(env)` returns `{ enabled, publicUrl, sessionTtlSeconds }`, read on each helper call rather than cached. `getSessionManager()` uses its URL and TTL; `getLoginCapabilities()` uses its enabled flag and live local-login policy; `handleLogoutRequest()` clears the current cookie and revokes local sessions; `handleLocalUsersRequest()` uses the current public URL for CSRF. Without the callback, session options and env policy apply. `session` forwards existing session options, including stateful stores and secret rotation.
- `apiKey.authenticate(request)` adapts a service's API-key result to `Actor | null`. By default, Bearer or `x-api-key` requests select this path; override `isApiKeyRequest` for another credential format. Selected key requests never fall back to cookies. Only `actor.scopes` covering `adminScope` grant admin access (`<service>:*` and `*` are supported); incoming roles and grants cannot elevate a key. CSRF is disabled only for this separately authenticated path, even when a cookie is also present.
- Other requests use `createLocalSessionAuthenticator` and cookie-first CSRF. `localUsers` forwards existing router options (including a custom session authenticator for OIDC), limits, audit store, and base path. Explicit `localUsers.csrf: false` retains the existing opt-out; otherwise the helper supplies the session cookie name and dynamic public URL. No changes to standalone `createLocalUsersRouter` behavior.

## Install

```bash
npm install @agent-fabric/core
```

Requires Node.js `>=22.18.0`. React 18 or 19 (`react`, `react-dom`) is an optional peer dependency required only when using `@agent-fabric/core/ui`; tested with React 18.3.1 and 19.3.1.

`@agent-fabric/core` depends on `better-sqlite3` for its SQLite backend (`@agent-fabric/core/db`), supported alongside local blob storage even with `NODE_ENV=production`. No volume is required; optionally mount `${DATA_DIR}/data` (or the working directory's `data` directory when `DATA_DIR` is unset) to keep local files across container replacement. PostgreSQL and Redis are optional for a single replica; HA requires both. S3 is optional. Services upgrading to 0.4.28 must remove their own production SQLite guards and imports/calls of the removed `assertProductionDatabase()` API. `AF_TEST_ALLOW_LOCAL_STATE` is ignored; readiness no longer reports `testLocalStateAllowed`. The verify `local-state` check rejects Dockerfile `VOLUME` declarations only, not optional deployment mounts or the old flag. See the [upgrade checklist](../../../docs/adoption/upgrade-no-persistent-disk.md). Minimal/slim Debian or Alpine Docker builds installing from npm or source must include `python3`, `make`, and `g++` (for `node-gyp`) in the build/deps image stage.

## Adoption and Upgrade Guides

The published package carries the adoption and upgrade guides of its own version in `node_modules/@agent-fabric/core/docs/adoption/`. Start with the `upgrade-*.md` files when you raise the version.

To replace a hand-written pair of PostgreSQL and SQLite drizzle tables with one `defineTable` declaration, see [Declare a table once](../../../docs/adoption/define-table.md).

## Subpath Exports

- `@agent-fabric/core/db` — `createDbClient` (PostgreSQL or SQLite, including production), `createDbSingleton`, `runAdvisoryMigrations`, `pendingMigrations`, `checkTableShape` / `TableShapeError`, `convertTable` / `revertTable`, `writeAudit` / `listAudit`, optional `auditAppendOnly`, `coreMigrations`, opt-in `usersMigrations` / `apiKeysMigrations` / `auditMigrations`, `assertHaTopology`, and tenant helpers.
- `@agent-fabric/core/config` — `getEnvOrFile` (`*_FILE` Docker/Swarm secret support), AES-256-GCM `enc:v1:` secret helpers (`requireEncryptionKey`, `encryptSecret`, `decryptSecret`), `ConfigManager`, and `createDbConfigStore`.
- `@agent-fabric/core/config/env` — the env readers (`getEnvOrFile`, `requireEnvOrFile`, `getEnvBool`, `getEnvInt` and the strict variants) with Node built-ins as their only imports, so a standalone helper can bundle them without the database stack. `@agent-fabric/core/config` exports the same functions.
- `@agent-fabric/core/config/schema` — browser-safe settings schema helpers (`defineSettings`, `UnknownSettingError`, and schema types).
- `@agent-fabric/core/auth` — OIDC (PKCE + JWKS), local user authentication (`authenticateLocalUser`, `resolveLocalUserStore`, `createDbLocalUserStore`, `createCompositeLocalUserStore`, `createLocalUsersHandlers`, `createLocalUsersRouter`, `createLocalSessionAuthenticator`), purpose-bound `v2` and server-side opaque sessions (`createSessionManager`, `createLogoutHandler`, `createSqlSessionStore`, `createRedisSessionStore` with `cookieName`, `idleTimeoutSeconds`, `secrets: [current, previous?]`, validation via `assertSecrets` from `/config`, `assertProductionAuthSecrets`, `resolveSessionSecret`, and `Secure` default `true` unless `publicUrl` starts with `http://`), login rate limiting (`throttleLocalLogin`, `throttleLocalLoginAsync`), scoped API keys (`authenticateApiKey`, `authenticateActor`, `authenticateCoreRouteActor`), CSRF (`assertCsrf`), and audit logging.
- `@agent-fabric/core/mcp` — Streamable HTTP MCP handlers (`createMcpHandler`, `createLazyMcpGatewayHandler`, `createScopeMatcher`), Streamable HTTP MCP client (`createMcpClient`, `McpToolError`), RFC 9728 OAuth Protected Resource Metadata (`createProtectedResourceMetadataHandler`, `formatBearerWwwAuthenticate`), output budgets (`applyOutputBudget`, `assertOutputBudget`), cursor pagination (`paginate`), and `SEP-2640` skill resources. `createMcpHandler` takes an optional `toolPrefix` (every tool name must start with `<prefix>_`).
- `@agent-fabric/core/ops` — `/api/health` (`createHealthHandler`, `resolveVersion`, `CORE_VERSION` reporting service `version`, `build`, and `commit` from `SERVICE_VERSION`, `BUILD_ID`, and `GIT_COMMIT` respectively, then `package.json`, then `'unknown'`; `coreVersion` comes from core's own package version) and `/api/ready` (`createReadyHandler` with per-check `AbortSignal` timeouts and `critical?: boolean` supporting `200` `status: 'degraded'` on optional check failure; while OIDC is enabled without a role mapping it adds the non-critical check `oidc_role_mapping`, and a service that passes its own mapping to sign-in gives it as `oidcRoleMapping`), redacting logger (`createLogger`), `UI_ENABLED` gate (`createUiGate`, `isUiEnabled`), baseline security headers (`buildSecurityHeaders`, `applySecurityHeaders`), bounded body readers (`readJsonWithLimit`), idempotency / repeat protection (`@agent-fabric/core/ops`), `/api/capabilities` (`createCapabilitiesHandler`, `buildCapabilitiesPayload`, with optional `events` (`{ name, description?, scopes? }`) and `mcpProtocolVersions` fields), and OpenAPI 3.1 (`createOpenApiDocument`, `createOpenApiHandler` with `includeCoreRoutes` / `coreRoutes`, `zodToOpenApi`), and SIGTERM HTTP connection draining (`installDrain`).
- `@agent-fabric/core/ai` — OpenAI-compatible role clients, `FallbackLLM`, and text/similarity utilities (`OPENAI_TIMEOUT_MS` must be a positive whole number of milliseconds `>= 1`, defaulting to `60000`, and invalid values such as `30s` are rejected by `assertCoreEnv()` and `resolveProviderConfig()`).
- `@agent-fabric/core/agent` — single-agent execution loop (`run()` / `stream()`) with tool and MCP integration, plus Web Standard SSE helpers (`formatSseEvent`, `encodeSseEvent`, `createSseResponse`, `toSseResponse`, `parseSse`).
- `@agent-fabric/core/protocol` — handlers for the core-owned addresses `/api/v1/chat/completions`, `/api/v1/models`, `/api/ag-ui` and `/api/ag-ui/{mode}` (see [Protocol Handlers](#protocol-handlers)).
- `@agent-fabric/core/ui` — `'use client'` React Suite Chrome (`SuiteShell`, `useSuiteSession`, `ThemeProvider`, `LoginScreen`, `LocalUsersPanel`, `AuthenticationSection`, `SettingsPage`, `Dialog`, `SecretOnceDialog`, `ConfirmDialog`, `Button`, `Input`, `Select`, `Textarea`, `Switch`, `Tabs`, `RequestState`, `Card`, `DataTable`, `EmptyState`, `FormField`, `PageHeader`, `PageLayout`, `Section`, `Toolbar`, `AssistantChat`, `SplitWorkspace`, `GenerativeWidgetView`).
- `@agent-fabric/core/tailwind` and `@agent-fabric/core/styles.css` — design tokens (`afPreset`), base theme styles, and the Montserrat font files.
- `@agent-fabric/core/icons` — server/build-time SVG and PNG icon/manifest generators.
- `@agent-fabric/core/net` — SSRF-safe `safeFetch`, `createGuardedFetch` (`GuardedFetchOptions`), `sendWebhook` / `isDeliverableUrl`, URL validation (`assertPublicUrl`), and response size caps.
- `@agent-fabric/core/cache` — Redis/Sentinel config, fail-open `createCache`, `createGuardedCache` (per-operation deadline, independent cache/counter circuit breakers, `countInWindow`, `probe`, outage-safe `invalidate` / `subscribe` via `keysFor`), `createRateLimiter` (Redis or in-memory with `onCapacity`), and pub-sub helpers.
- `@agent-fabric/core/storage` — `BlobStorageProvider` (`createBlobStorage`, `LocalStorageProvider`, `S3StorageProvider`), with [streaming methods for large objects](#blob-storage-streaming). Missing files/keys (`ENOENT`, `NoSuchKey`) and S3 responses without a body read as `null`; other storage errors propagate.
- `@agent-fabric/core/otel` — fail-open OTLP HTTP JSON tracing helpers.
- `@agent-fabric/core/testing` — opt-in `fakeOidcProvider`, `listenFakeOidcProvider`, `fakeAfKeys`, and `temporaryDb` service-test helpers.
- `@agent-fabric/core/secrets` — `SecretStore` (`createSecretStore`, `LocalSecretStore`, `OpenBaoSecretStore` with KV v2 CAS and AppRole support).
- `@agent-fabric/core/secrets/token` — zero-dependency (`node:crypto` only) HMAC token signing and constant-time verification (`signHmacToken`, `verifyHmacToken`, `signPayload`, `verifyPayload`, `timingSafeEqualString`); the module can be bundled without core's dependencies.

Audit helpers given a raw Drizzle handle (not a `DbClient`, which carries its own `backend`) detect SQLite when the handle has an `all()` method, then fall back to a `dialect` constructor name containing `sqlite`; anything else is PostgreSQL. The `all()` check keeps detection working when a production build minifies the dialect class name. The optional `backendOverride` argument (`'postgres' | 'sqlite'`) forces a backend.

## Blob Storage Streaming

Both built-in providers implement `putObjectStream(key, stream, contentType?, options?)`
and `getObjectStream(key)` with Node `Readable` streams (convert a web stream with
`Readable.fromWeb`). They are optional on `BlobStorageProvider`, so custom providers
stay valid; check that the method exists when holding the interface type.

```ts
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createBlobStorage } from '@agent-fabric/core/storage';

const storage = createBlobStorage();
await storage.putObjectStream!('models/v1/weights.bin', fs.createReadStream(stagedPath));

const stream = await storage.getObjectStream!('models/v1/weights.bin');
if (stream) await pipeline(stream, fs.createWriteStream(outPath));
```

- `putObjectStream` consumes the source and destroys it on failure. To retry, open a new stream.
- `getObjectStream` resolves `null` for a missing object. Consume or destroy the stream
  you get, or its file handle or connection stays open. Later read errors arrive on the stream.
- Local: the data goes to a temp file beside the target and is renamed over it, so readers
  see the old or the new object, never a partial one. Nothing is `fsync`ed, and a killed
  process can leave a `.tmp-*` file behind. `contentType` and `options` are ignored.
- S3: one `PutObject` request. Pass `options.contentLength` unless the source is a
  whole-file `fs.ReadStream` (do not use `start`/`end` without `contentLength`). Objects
  over 5 GiB exceed the S3 single-request limit, and core does not do multipart uploads.

### Files staged by another process (Python) and symlink switching

These stay in the service. Storage keys are not filesystem paths the service may link to:
S3 has no symlinks, and `BlobStorageProvider` exposes no local path, rename or link
operation. A Python worker cannot call these TypeScript methods, and streaming a
multi-GB staged file through them copies it.

- If the worker's files are served from disk, the service owns the whole layout: stage
  into a new versioned directory, verify size and checksum, then switch by creating a
  temporary symlink and renaming it over the live one (`os.replace` in Python) on the
  same filesystem.
- If they belong in blob storage, let the worker hand over the finished file path and
  have the service upload it with `putObjectStream` under a new versioned key, then
  record the current key in its database. S3 objects over 5 GiB need the service's own
  multipart upload.

### Metadata for stored credentials

`SecretStore` maps a key to a value. Keep domain fields such as `kind`, `name`, `creator`
and `listing` in a service table with a column holding the secret's key (or `bao:`
reference), never the value. Write the secret before the row and delete the row before
the secret, so a failure leaves an unused secret rather than a row that points at nothing.

## Database

`createDbClient` supports PostgreSQL/SQLite, pool configuration (including `PgPoolOptions.allowExitOnIdle` to let Node exit while pool clients are idle), TLS, read replicas, and environment/file settings; see the [database adoption guide](../../../docs/adoption/settings-data.md#3-database).

`createDbSingleton({ globalKey, open?, ...clientOptions })` (`CreateDbSingletonOptions` -> `DbSingleton`) shares one `DbClient` per process on `globalThis` via `Symbol.for(globalKey)` across Next.js hot reloads and separate route bundles (`connectDb`, `closeDbConnections`, `getCoreDbClient`, `getSqliteInstance`, `getSqliteDb`, `getPgPool`, `getPgReadPool`, `getPgDb`, `getPgReadDb`, `getTxPgDb`, `getTxSqliteDb`, `withDbTransaction`). A failed `connectDb()` retries on the next call, and accessors throw before `connectDb()` resolves.

Pass `borrowDbClient(client)` to code that closes the client it is given: it has the same handles, and its `close()` does nothing. The owner still closes the original.

`createDbClient` refuses a database URL that carries SSL parameters together with `pool.ssl` or `DB_SSL`. A service with its own default SSL mode can leave `pool.ssl` unset when `findSslAddressParams(url)` returns any name (`sslmode`, `ssl`, `sslrootcert`, `sslcert`, `sslkey`); check the read-replica URL too.

`assertHaTopology` accepts `cache: 'standalone'`, the `RedisBackend` name for a single Redis server, as a shared cache like `'redis'`, so the value needs no mapping.

Use `withTransaction` for PostgreSQL/SQLite transactions and nested savepoints, and `withWriteLock` for standalone SQLite writes; see the [database adoption guide](../../../docs/adoption/settings-data.md#3-database).

To serialize a critical section, such as a check followed by a write, use `withAdvisoryLock(clientOrTx, key, fn)`, or `acquireAdvisoryLock(tx, key)` inside `withTransaction`, instead of `pg_advisory_lock` SQL:

```ts
await withAdvisoryLock(client, `task-dag:${tenantId}:${projectId}`, async (tx) => {
  // check for a cycle, then write, all through tx
});
```

The lock lasts until the outermost transaction ends. On PostgreSQL it is `pg_advisory_xact_lock(hashtext(key))`; on SQLite, transactions on one client already run one at a time. Keys must be non-empty and share their PostgreSQL lock space with `withKeyedWriteLock` and `withMigrationLock`, so prefix them per use: taking a key in a new transaction while the same call chain holds it through either of those deadlocks on PostgreSQL. Waiting has no timeout, callers sharing one transaction do not exclude each other, and the default `read committed` isolation is the one to use.

Isolation levels apply only on PostgreSQL. Pool-client error guards destroy broken connections. SQLite core stores share a write lock across built package entry points; raw writes bypassing it can join another request's transaction. After a transaction ends, use the root client rather than `tx` or `tx.db`; passing an ended `tx` to `withTransaction` or `withWriteLock` throws `'The transaction has already ended'`.

Use `encodeCursor` / `decodeCursor` for pagination cursors; invalid cursors throw `InvalidCursorError`.

Inspect pending migrations without applying them with `pendingMigrations` or `runAdvisoryMigrations(client, { dryRun: true })`; see the [migration adoption guide](../../../docs/adoption/settings-data.md#4-migrations).

A migration step that fails is rolled back and `runAdvisoryMigrations` throws `MigrationError` with `migrationId`, the database's `code` and the original error as `cause`. It also logs one error line with the id, the code and, when the database names them, the table and constraint. `TableShapeError` and errors outside a step (lock, connection) are thrown unchanged. The error message repeats the database's message, which can quote a value.

### Opt-in Shared Table Migrations & Shape Validation

Opt-in `usersMigrations`, `apiKeysMigrations`, and `auditMigrations` extend shared tables and validate existing shapes with `checkTableShape`; see the [migration adoption guide](../../../docs/adoption/settings-data.md#4-migrations).

Matching Drizzle definitions are `usersExtendedPg` / `usersExtendedSqlite`, `apiKeysExtendedPg` / `apiKeysExtendedSqlite`, and `auditLogsExtendedPg` / `auditLogsExtendedSqlite`, also available on `corePgTables` and `coreSqliteTables`. `localUsersMigrations` is optional for API key lookup; when `local_users` exists, `findByHash` checks local-owner activity.

### Table Conversion

Use `convertTable` and `revertTable` inside migrations to adopt or restore core table schemas; see the [migration adoption guide](../../../docs/adoption/settings-data.md#4-migrations).

On SQLite, when referencing tables exist, set `sqliteForeignKeysOff: true` on the migration so the runner disables `PRAGMA foreign_keys` outside the transaction, checks foreign keys before commit, and restores the setting in `finally`. Conversion and reversion use `PRAGMA legacy_alter_table = ON` to preserve references. Pass `extended: true` when reverting a table converted with that option to restore original index names.

Exported value converters are `uuidToText`, `isoTextToTimestamp`, `toJsonText`, `toBoolean`, `booleanToInt`, and `intToBoolean`; call them from row converter functions for the source fields being mapped.

### Audit Persistence and Queries

`writeAudit`, `listAudit`, and optional `auditAppendOnly` provide redacted audit persistence, tenant-scoped cursor queries, and append-only enforcement; see the [audit adoption guide](../../../docs/adoption/settings-data.md#5-audit).

`writeAudit` accepts an actor string or object (`subject`, `tenantId`, `authMethod`) and detects extended audit columns once per database, populating them alongside `detail`. Pass the authenticated tenant explicitly to `listAudit` in multi-tenant services.

### Transactional Event Log (`createEventLog`, `toCheck`)

`createEventLog` persists transactional events on PostgreSQL/SQLite, and `toCheck` connects replay to MCP events; see the [MCP events adoption guide](../../../docs/adoption/mcp-events.md#1-offering-events-createeventlog-definemcpevent-events-and-examplecreated).

Cursors are opaque and throw `EventCursorError` (`status: 400`, `code: 'invalid_event_cursor'`) when malformed or used for another tenant or event name. Pruning is throttled to once per hour per `DbClient` instance. Event `data` must not contain secrets; use relevant IDs and a short summary.

## Config and Crypto

Use `defineSettings`, `ConfigManager`, `createDbConfigStore`, and `createConfigInvalidation` for tenant-scoped settings and Redis invalidation; see the [settings adoption guide](../../../docs/adoption/settings-data.md#1-settings).

`invalidate()` reloads from the backing store without clearing readable cached values during the reload; `getFresh(key)` / `getFreshDocument(key)` wait for any in-flight reload. `ConfigManager.unsubscribe()` detaches the listener. The Redis adapter retries subscriptions on `ready`, logs once per outage, and emits `{"reconnect":true}` after a late subscription so caches reload.

For encryption codecs and `enc:v2:` key rotation, see the [secrets adoption guide](../../../docs/adoption/settings-data.md#2-secrets).

### Startup secret checks

Call `assertSecrets` from `@agent-fabric/core/config` before starting your service; see the [secrets adoption guide](../../../docs/adoption/settings-data.md#2-secrets) for requirements, placeholder checks, and enforcement options. A value that only contains a placeholder fragment such as `change-me`, `changeme`, or `replace-me` is refused too, so a service that used one may no longer start.

### Strict environment parsing

`getEnvIntStrict` and `getEnvBoolStrict` reject empty or malformed settings and support `_FILE`; see the [settings adoption guide](../../../docs/adoption/settings-data.md#1-settings).

`getEnvBool` accepts `1`/`0`, `true`/`false`, `yes`/`no`, or `on`/`off` (case-insensitive, surrounding whitespace ignored) and `getEnvInt` accepts signed whole numbers; malformed non-empty values throw errors naming the setting without its value, while unset/empty values keep their `fallback`.

`assertCoreEnv(env = process.env)` validates settings listed in `CORE_BOOL_ENV_VARS` and `CORE_INT_ENV_VARS` and throws a single `Error` naming all mistyped entries. Call it first at startup (in Next.js: first in `register()`), before importing modules that read settings themselves; otherwise an import may throw for only one setting.

## Secrets

`createSecretStore` selects configured OpenBao, SQL via `client`, or an explicit memory/custom local store and throws when none is configured; see the [secrets adoption guide](../../../docs/adoption/settings-data.md#2-secrets).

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

OpenBao scalar `set` uses CAS to preserve sibling fields, `setRecord` requires explicit replacement, and `delete` soft-deletes a record; see the [secrets adoption guide](../../../docs/adoption/settings-data.md#2-secrets).

`deleteVersions(path, versions)` soft-deletes a nonempty array of positive version numbers. `destroy(path)` (alias `destroyAll`) permanently removes metadata and all versions. Delete operations target records, not `#field` refs.

`list(prefix)` recursively returns sorted full keys relative to the mount root,
not names relative to the supplied prefix. Prefix matching is literal; `%` and
`_` are not wildcards. A `bao:<mount>/<path>` prefix selects a mount, but returned
keys do not include the `bao:` prefix or mount. Deleted/missing records are
excluded; listing also requires read access to candidate records. Traversal starts
at the deepest folder in the prefix (`svc/me/` for both `svc/me/` and `svc/me/a`),
so service-scoped policies need no mount-root list permission. `OpenBaoSecretStore.list`
reads records in batches of at most 8 and skips malformed record envelopes with
a name-only warning.

### Zero-dependency HMAC tokens (`@agent-fabric/core/secrets/token`)

`@agent-fabric/core/secrets/token` imports only `node:crypto`, so a bundler can
inline it without core's dependencies (all symbols are also re-exported from
`@agent-fabric/core/secrets`):

- `signHmacToken(payload, secret, { algorithm? })` / `verifyHmacToken(token, secret, { algorithm? })`: sign and constant-time verify `<base64url(payload)>.<base64url(hmac)>` tokens (default `sha256`; also `sha384` / `sha512`).
- `signPayload(payload, secret, { algorithm?, ttlSeconds?, nowMs? })` / `verifyPayload(token, secret, { algorithm?, nowMs?, clockSkewSeconds?, requireExp? })`: sign JSON object payloads (setting epoch-second `exp` when `ttlSeconds` is provided) and return `{ valid: true, payload }` or `{ valid: false, reason: 'malformed' | 'invalid_signature' | 'expired' }`.
- `timingSafeEqualString(a, b)`: constant-time UTF-8 string comparison without length-leak early returns.

#### Proxies in images without `node_modules`

An unbundled process in such an image cannot import this subpath, because the
package is not there. This applies to the proxies of `af-agnt` and `af-orch`:

- **Proxy declared in `processes` of `af-verify.json`:** do not import the
  subpath. `af-verify` reads the source and allows only Node built-ins and files
  of the service, so it refuses the import even if the build bundles it. The
  proxy keeps its own `node:crypto` code. If that code is why the service has the
  `secret-encryption` exception, keep the exception.
- **Bundled proxy:** to use the subpath, bundle the proxy at build time (for
  example `esbuild <entry> --bundle --platform=node --format=esm`) so the image
  needs no `node_modules`, and remove its `processes` entry. `af-verify` then
  checks it like any other service code, including the environment rules for its
  env reader. The env reader itself can come from `@agent-fabric/core/config/env`,
  which bundles the same way.

`secret-encryption` covers the whole service. Drop the exception only when no
file of the service, the proxy included, has its own `timingSafeEqual` or
`createCipheriv`/`createDecipheriv` code. These helpers do not encrypt.

## Reranking

`createReranker` from `@agent-fabric/core/ai` takes one `/rerank` model (`RerankEndpoint`, for example `RerankerClient` from `@agent-fabric/models`). Reranking uses rerank models only: a chat model is never asked to rank, so the `reranker` role names a rerank model.

```ts
const reranker = createReranker(new RerankerClient({ baseUrl, apiKey, model }));
const { results, failOpen, reason } = await reranker.rerank({ query, documents });
```

Reranking is fail-open: when the model fails or cannot rerank, `results` keep the input order, `failOpen` is `true` and `reason` says why (`unsupported_model` for an object without `rerank`). Check `failOpen` and log or report it. Scores are those of the server and can lie outside `[0, 1]`.

## Agent Streaming

Use `runner.stream(input, { signal, detached, maxQueuedEvents })` to control
cancellation and buffering. Closing/cancelling the reader aborts active model
and tool signals unless `detached: true` is set; tools must honor the signal.
`loadMcpTools` forwards the run's `AbortSignal` to `client.callTool(..., { signal })`. `maxQueuedEvents` defaults to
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

`@agent-fabric/core/agent` exports Web Standard SSE helpers:
`formatSseEvent` and `createSseResponse(source, { heartbeatMs, signal, headers, logger, onError })`
(with `encodeSseEvent` and `toSseResponse` routed through them), plus `parseSse`.
`readAgentSse` is exported from `@agent-fabric/core/ui`, not `/agent`; `parseSse` is not exported from `/ui`. The implementation uses `node:crypto`.

`@agent-fabric/core/agent` also exports `RUN_FILES`, `BriefLimitsSchema`,
`BriefFileSchema`, `ProxyFileSchema`, `TokenFileSchema`, and
`runFilesJsonSchema()` for run-file validation and JSON Schema generation.

### Data agent

`createDataAgent({ service, tools, knowledge?, actor, modelRoles, ... })` gives a
service a built-in data agent that works with its own tools, only as far as the
signed-in `actor` may, and asks before deleting. `tools` are ordinary
`AgentTool`s with a `right` (`<service>:<area>:<verb>`) and optional
`destructive` flag. A tool with no `right` throws `DataAgentToolError` at
construction, as does a tool whose right is in the settings (`config`), `keys`
or `rights`/`admin` area, a tool named like a settings-agent tool
(`list_settings`, `read_setting`, `propose_config_diff`), and a write or delete
tool marked `readOnly`. For af-keys (`service: 'keys'`) no tool that creates
keys or changes rights is accepted. `knowledge` is a list of `AgentSkill`
injected into the system prompt. `modelRoles` needs `resolveRole` and `getSlot`,
which says whether the role `pii_guard` has a model.

Tools the actor's rights do not cover are not sent to the model; a call to one
is refused as an unknown tool. A tool that deletes (right verb `delete` or
`destructive: true`) is not executed on the model's call: `run()` returns
`pendingActions` (and `pendingAction`) with the tool name and validated args,
and the tool runs only when the same actor calls
`runner.confirmPendingAction(actionId)` (passing another actor is refused with
`DataAgentForbiddenError`, an unknown or already run action with
`DataAgentPendingActionError`). `DATA_AGENT_DEFINITION` holds the built-in
definition and `dataAgentDefinition({ service, tools })` builds a per-service
one for `validateBuiltInAgents`.

### Data agent HTTP routes

`createDataAgentRoutes({ db, service, tools, modelRoles, authorize, audit })` and
`createDataAgentHandlers` expose `POST /api/data-agent/chat` (JSON `{ input }`,
SSE), `POST /api/data-agent/actions/{id}/confirm`, and
`POST /api/data-agent/actions/{id}/reject`. `basePath` changes the prefix;
`buildDataAgentOpenApiRoutes` describes these endpoints. Run core migrations first.
`modelRoles` also needs `resolveReranker`, the `/rerank` model of the role
`reranker` or `undefined`.

Chat requires `<service>:data:read` (`requiredRight` overrides it). Authentication
must return the current actor on every request. Delete and `destructive` tools
produce `pending_action` SSE events with `id`, `tool`, validated `args`, and
`expiresAt`. Ordinary non-destructive writes still run directly, as in
`createDataAgent`; mark writes `destructive: true` when they need confirmation.
Pending actions live in `af_agent_decisions` on PostgreSQL or SQLite, survive
route recreation, belong to the requesting subject and tenant, and expire after
15 minutes (`actionTtlMs` overrides it).

Confirmation rechecks current actor rights, tool right, and input schema before
atomically consuming the decision. Concurrent or later confirmations cannot run
it again. Consumption precedes execution: failed or interrupted executions cannot
be retried with the same id; `applied` means confirmation was consumed, not proof
that external effects succeeded. Confirmation returns `{ actionId, tool, args,
ok, output?, error? }`. Rejection never runs the tool. Both decisions emit audit
entries (`data_agent_action.confirm` / `.reject`); audit failures call `onError`
without reopening consumed actions. CSRF checks apply by default; configure
`csrf` consistently with service authentication. Decisions use the same 90-day
retention default as the settings assistant (`retentionDays` overrides it).

### One Assistant

`createAssistantEntryRoutes({ settings, data, basePath? })` puts one address
(default `/api/assistant`) in front of both agents; `settings` and `data` take the
options of `createAssistantRoutes` and `createDataAgentRoutes`. It serves
`POST /chat`, `POST /proposals/{id}/apply|reject` and
`POST /actions/{id}/confirm|reject`. `AssistantPage` uses these addresses, so a
service that shows the page mounts this router.

The agent is chosen once per message from the person's own `input`, never from
history, stored values or tool results. A message goes to the settings agent when
it contains "setting(s)", "config", "configure" or "configuration", or names a
setting by its full key, and `settings.authorize` returns a person who may
configure the service. Every other message, including a settings question from
someone who may not configure, goes to the data agent, which has no settings
tool. The words are English; a settings request phrased without them goes to the
data agent, so the person has to name the settings.

For OpenAPI, combine `buildAssistantOpenApiRoutes()` with the `actions` routes of
`buildDataAgentOpenApiRoutes({ basePath: '/api/assistant' })`.

### Both agents in one call

Upgrading a service: [from 0.4.27 to 0.4.28](../../../docs/adoption/upgrade-0.4.27-to-0.4.28.md).

`createServiceAgents` wires the settings agent and the data agent. Beyond its db,
settings, auth and audit objects a service declares only `tools` and `knowledge`:

```ts
const { assistant, agents, chatCompletions, models, agui, a2a, agentCard } = createServiceAgents({
  service: 'af-wiki', // tool rights use the short name, `wiki:data:read`
  tools,
  knowledge,
  db,
  settings: { schema: settingsSchema, manager },
  auth: { authorize, csrf },
  audit: createDbAuditStore(db),
});
```

`assistant` serves `/api/assistant/*` (see One Assistant) and `agents` serves
`GET /api/agents` and `PATCH /api/agents/{key}` for the agents `settings` and
`data`. Run core migrations first. A tool the data agent may not have throws
`DataAgentToolError` here. For af-keys core accepts only read tools, and every
service is refused a right in the `config`, `settings`, `keys`, `rights` or
`admin` area. The check rests on what the tool declares (`right`, `destructive`),
so a tool declared as a read must change nothing.

Turning the data agent off in Settings > Agents refuses its chat and confirm
(`409 agent_disabled`); rejecting a pending action still works. Its saved
additional instructions are used.

Without `modelRoles`, the role `agent` is read from the saved settings or
`AF_<SERVICE>_ROLE_AGENT` (saved settings in `db` first), and the model is reached with `OPENAI_BASE_URL` and
`OPENAI_API_KEY` (`env`). A saved target that names a provider is skipped, so a
service with saved providers (`@agent-fabric/models`) passes `modelRoles`.

The agent card names `version`; without it the service's own version (`SERVICE_VERSION`,
`BUILD_VERSION`, else `package.json`), else `1.0.0`.

The same call returns the protocol and A2A handlers, answered by the Assistant:

| Handler | Address |
| --- | --- |
| `chatCompletions` | `POST /api/v1/chat/completions` |
| `models` | `GET /api/v1/models` (one model, `<service>-assistant`) |
| `agui` | `GET`, `POST /api/ag-ui` (no presets) |
| `a2a` | `POST /api/a2a` (the skill `assistant`, and the service's own, see below) |
| `agentCard` | `GET /.well-known/agent-card.json` (public) |

- `authorize` is called with the action `chat` and the caller's rights apply.
  Apart from the service's own A2A skills and methods (each needs its own `right`),
  without `<service>:data:read` or the right to configure, the answer is `403`.
  A browser request is checked for CSRF as at the Assistant.
- A delete or a settings change is not run. The answer names it and the Assistant
  address that confirms it (`POST /api/assistant/actions/{id}/confirm`, or
  `/proposals/{id}/apply`), for the same person. AG-UI also sends it as a `CUSTOM`
  event `pending_action`, A2A as a data part `{ pendingActions }`.
- Chat completions and AG-UI give the data agent the earlier user and assistant
  turns; the agent is chosen from the last user message. The settings agent and
  A2A get only the one message. System messages and client tools are ignored.
- The agent card names `publicUrl`, else `PUBLIC_URL`, else the origin of the
  request (then sent with `no-store`).

A service with its own A2A API (skills, `GetTask`, `ListTasks`, `CancelTask`,
older method names) passes them in `a2a: { skills, methods }`. Core lists them
in the agent card, checks each one's `right` before its handler, hands it the
`actor` (`subject`, `tenantId`, `rights`) and answers `Internal error` for
anything but an `A2aError`. See
[step 5 of the upgrade guide](../../../docs/adoption/upgrade-0.4.27-to-0.4.28.md#a-service-with-its-own-a2a-api).

Messages that reach a model are limited per actor (tenant and subject): 30 a
minute, counted together over the Assistant chat, chat completions, AG-UI and
A2A. Over the limit the answer is `429` (`rate_limited`) with `Retry-After`.
Confirming or rejecting, `models` and the agent card are not counted. Change it
with `rateLimit: { limit, windowMs, limiter }`, or turn it off with
`rateLimit: false`. The default limiter counts in one process; with several
instances pass `createRateLimiter({ client: redis })`. Routes mounted directly
(`createAssistantRoutes`, `createDataAgentRoutes`) have no limit unless given
`beforeModelCall`.
- These handlers take no rate limit or audit hook of their own. A service that
  needs them builds the handlers of `/protocol` and `/a2a` itself.

### MCP Client

`createMcpClient` negotiates legacy and modern MCP protocols with outbound safeguards; see the [MCP client adoption guide](../../../docs/adoption/mcp.md#2-mcp-client) for setup, defaults, retries, pagination, and errors.

- `resolve` gives the addresses of a name in place of DNS, with or without a given `fetch`; the `egress` rules apply to what it returns. A given `fetch` still resolves the name itself to connect.
- `clientInfo: { name, version }` is what the server is told (default `@agent-fabric/core`). With `session: 'stateless'` there is no handshake, so a server on an older protocol is not told it.
- `client.request(method, params?, { signal })` sends a method that has no function of its own, such as `skills/get`, with the same limits, timeout, session and errors. It returns the result unchecked (`unknown`). With `retries`, every method but `tools/call` is retried as a read is, so keep `retries: 0` for a method that must not run twice.

### MCP Events Client (`subscribeMcpEvents`)

`subscribeMcpEvents` receives events with push/poll fallback and optional persistent cursors; see the [receiving events guide](../../../docs/adoption/mcp-events.md#2-receiving-events-subscribemcpevents-cursor-stores-and-af-mcp-events).

### `af-mcp-events` CLI

`af-mcp-events` streams events as JSON lines for non-TypeScript callers; see the [receiving events guide](../../../docs/adoption/mcp-events.md#2-receiving-events-subscribemcpevents-cursor-stores-and-af-mcp-events) for flags, credentials, and exit codes.

`SIGTERM` and `SIGINT` exit `0`, but can interrupt an in-flight event handler before its cursor is saved.

## Protocol Handlers

`@agent-fabric/core/protocol` provides `createChatCompletionsHandler`, `createModelsHandler` and `createAgUiHandler` for the core-owned addresses `/api/v1/chat/completions`, `/api/v1/models`, `/api/ag-ui` and `/api/ag-ui/{mode}`: authentication, optional rate limit, audit, safe errors and SSE framing, around the service's model or agent callback. See `docs/adoption/protocol.md`.

## MCP Handlers and Output Budgets

`createMcpHandler` and `createLazyMcpGatewayHandler` in `@agent-fabric/core/mcp`
serve MCP protocol `2026-07-28` and older MCP protocol versions at the same address without a setting, and
support:

- `enabled` (`boolean | () => boolean`, defaulting to `MCP_ENABLED`, `true` when unset)
- `scopeMatcher` (`McpScopeMatcher | McpScopeMatcherOptions`, defaulting to exact match plus `admin`/`*` wildcard; `createScopeMatcher({ service: 'keys' })` covers `keys:*`, `keys:admin` and `*` instead, see [rights](https://github.com/jimbothigpen/af-core/blob/main/docs/adoption/service-standard.md#6-rights); `aliases` adds scope aliases)
- `rateLimit` (`{ limiter?, limit, windowMs, key? }`, enforced after authentication)
- `maxBodyBytes` (default 4 MiB; `0` or `Infinity` disables; `413` on overflow) and `allowedOrigins` (default `PUBLIC_URL` origin or request origin; `'any'` disables; `403` when `Origin` is present and unlisted)
- `listTtlMs` (non-negative integer `tools/list` private cache hint TTL in ms, defaulting to `60000`)
- `maxSubscriptions` (non-negative integer maximum number of open subscriptions/listen streams of one handler in one process, counted over all callers — not per session; defaults to `@modelcontextprotocol/server`'s default)
- `events` (optional array of `defineMcpEvent({ name, description, inputSchema, payloadSchema, scopes, check })` definitions for SEP-3415 events on protocol `2026-07-28`, with `[tenantId, subject]` principal binding, scope-filtered `events/list`, and audited `forbidden` refusals)
- `eventOptions` (`McpEventOptions`: `{ checkIntervalMs? (default 2000), heartbeatMs? (default 30000), pollSubscriptionTtlMs?, maxSubscriptions?, recheckAuthMs? (default 60000), webhooks?: { store, isStillAllowed, ttlMs? (default 3600000), trustedOrigins?, resume? (default true) } }`, forwarded to `EventsExtension`; unexpected `check()` errors are logged via `logger` and retried at the next interval — clients get a neutral error)
- **MCP Events & Webhooks (`eventOptions.webhooks`)**: When `eventOptions.webhooks` is configured, `isStillAllowed({ tenantId, subject, keyId, event })` is required (`createMcpHandler` throws if omitted). Services using key-based authentication should populate `McpAuthContext.keyId` in `authenticate`, which is persisted on subscription writes and preserved across library-initiated refreshes. Before each webhook delivery, `isStillAllowed` is called with the saved `tenantId`, `subject`, `keyId`, and `event`: returning `false` deletes the subscription, audits the denial, and stops further deliveries; throwing aborts the attempt without sending so the SDK retries later.
- `errorMapper` (defaults to `publicError` instead of leaking internal error details)
- `protectedResourceMetadata` (optional RFC 9728 Protected Resource Metadata options for `401` `WWW-Authenticate` challenges; `false` emits plain `Bearer`)
- `toolPrefix` (`createMcpHandler` only: requires every tool name to start with `<toolPrefix>_`)
- resilient `onAudit` (audit hook failures are logged without failing the tool response)
- `maxOutputChars` (default `24_000`, minimum `MIN_OUTPUT_BUDGET_CHARS = 200`) applied to tool results, error messages, and descriptions

`createMcpHandler` and `createLazyMcpGatewayHandler` return an `McpHandler`: `(request) => Promise<Response>` plus `close(): Promise<void>`. `close()` clears the webhook resume timers (no new round starts) and resolves when a running resume round has ended; call it before closing the database. It is idempotent, the handler still serves requests afterwards, and it resolves immediately without `eventOptions.webhooks` (or with `resume: false`). It has no timeout of its own: each subscription resume is limited to 30 s, but a round over many subscriptions can take longer. Resume-round failures are logged, not thrown, so `close()` does not reject on them.

`createMcpHandler` and `createLazyMcpGatewayHandler` apply the `publicError` rule when
`authenticate` throws: a `PublicError` keeps its status; other errors are logged
and return `503 authentication_unavailable` with `Retry-After: 5`. Returning `null`
still answers `401`. Lazy gateways skip downstream tools with
empty, reserved (`mcp_describe_tool`, `mcp_call_tool`), or duplicate names, logging
once per name per handler while keeping other tools working. Eager
`createMcpHandler` tool-name validation remains strict.

Option validation: Both handler constructors throw a `TypeError` naming the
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
For per-caller or database-backed catalogs, pass `source: { load, readFile, onRead? }`
(`LazySkillSource`) to `createSkillProvider`: `load(context)` resolves caller-scoped
skill entries (with optional `frontmatter`, `size`, and `sha256` metadata so
`skills/list` and `skills/get` avoid loading bodies up front), `readFile(skillName, path, context)`
reads `SKILL.md` or support files lazily on `resources/read`, and `onRead`
receives `SkillReadEvent` (`skillName`, `path`, `uri`, `mimeType`, `size`, `context`)
after authorized reads.
Resource reads return UTF-8 `text` for text MIME types and base64 `blob` for
non-text types. `skills/list` omits unreadable skills with skill-named warnings
rather than failing the entire list. Filesystem read errors sent to clients do
not expose server paths; discovery logs non-`ENOENT` failures on `SKILL.md` and
support directories. Skill names may be namespaced `<svc>/<name>` (in `LazySkillEntry`,
`buildLazySkill`, `getCatalogEntry`, and `createSkillProvider`); they are served at
`skill://<svc>/<name>/SKILL.md` while the SEP-2640 frontmatter `name` stays `<name>`.
See the [MCP adoption guide](../../../docs/adoption/mcp.md)
for custom provider signatures and scope/audit requirements.

The template authenticates central keys with `afKeys: getEnvAfKeysClient()` on
`/api/mcp` alongside local service keys. Its `/api/auth/login` route uses
`throttleLocalLoginAsync` with `createRateLimiter` backed by configured Redis
(shared replica counters), otherwise in-memory counters.


## UI Components

`@agent-fabric/core/ui` exports:

- Primitives: `Button`, `Input`, `Select`, `Textarea`, `Switch`, `Tabs`, and `RequestState` (alongside `Card`, `DataTable`, `EmptyState`, `FormField`, `PageHeader`, `PageLayout`, `Section`, `Toolbar`).
- Form accessibility: `FormField` links its label to a single child element's `id` (generating one when absent), merges existing `aria-describedby` with the displayed hint or error ID, and sets `aria-invalid` when an error is present; when `htmlFor` is given and the single child has no `id`, `FormField` sets `id={htmlFor}` and the ARIA attributes when the child is a native `input`/`select`/`textarea` or core `Input`/`Select`/`Textarea`, and leaves other wrapper elements untouched so the matching `id` belongs to the nested input. Errors replace hints and retain `role="alert"`; custom child components must forward these props to their control. `ConfigAssistantPanel` announces errors with `role="alert"` and applied results with `role="status"`.
- Dialogs: keyboard-accessible native `<dialog>` `Dialog` and `SecretOnceDialog`; `ConfirmDialog` is built on `Dialog`.
- Settings: `SettingsPage` (`?section=id` query routing, responsive section nav, and read-only locked sections). `standardSettingsSections` builds the fixed order: `general`, `auth`, `preferences`, `api-keys`, `providers`, `models`, `agents`, `mcp-servers`, `infrastructure`, `own`, `audit`. `own` expands to service-specific sections in the supplied order, not a literal section ID. Every standard part (`authentication`, `general`, `preferences`, `apiKeys`, `providers`, `modelRoles`, `agents`, `mcpServers`, `infrastructure`, `audit`) is required; a missing one is a type error and throws. Pass `{ unavailable: 'reason' }` for a visible locked placeholder. Only `{ exception: { reason, approvedBy } }` (an approved exception) leaves a section out; `authentication` cannot be left out. `general` (only with nonempty schema keys), `providers`, `models`, `agents`, `infrastructure`, and `audit` require `authentication.isAdmin === true`.
- Infrastructure: `InfrastructurePanel({ api?, className? })` displays database, Redis and object storage health, edits the returned `config.database`, `config.redis` and `config.s3` fields, and tests `postgres`, `redis` and `s3` independently. `infraSettingsApi(basePath = '/api/infra-settings')` supplies `get()`, `update(patch)` and `test(target, config?)` over `GET`, `PATCH` and `POST /test` from `createInfraSettingsRoutes`. Unchanged masked secrets stay `********` in save and test payloads; the server must interpret them as “keep stored secret”. The database card is left out when the server answers `hidden: ['database']`, and is read-only with its test for `readOnly: ['database']`. Saves show the restart notice and are disabled when `locked` or `infra_config_locked` / `INFRA_CONFIG_LOCKED` is reported; connection tests remain available. Enable the admin-only standard section with `standardSettingsSections({ authentication, infrastructure: true })`, or pass `{ infrastructure: { api } }` for a custom client.
- Local users & UI panels: `LocalUsersPanel` requires `localEnabled`, `isAdmin`, and `canChangeOwnPassword`, and distinguishes `no-access`, `error`, and `empty` states; `AuthenticationSection` wraps authentication settings; `ApiKeysPanel` / `apiKeysApi` provide API key listing (`{ items }`, `prefix`), creation (`{ key, ...item }`, once-shown secret), and revocation; `AuditPanel` / `auditApi` provide tenant-scoped audit log listing with actor/action/time filters and cursor pagination; `ProvidersPanel` manages shared model providers and chat/embedding models using `SettingsSchema` fields with unchanged-secret omission; `McpServersPanel` manages external MCP servers, connection tests, tool selection, and write-only auth headers (`mcpServersApi` over `createMcpServerRoutes`, see `docs/adoption/mcp.md`); `ModelRolesPanel({ api, categoryLabels })` provides category-grouped per-role AI model configuration (`provider::model, model`), enabled/fail-open switches, env provenance badges, and per-role tests (`api.save(roles, { changed })` reports only modified role keys and reloads after save); `<AuthGate sessionUrl="/api/auth/session" capabilitiesUrl="/api/auth/capabilities" loginPath="/login">` gates protected pages (`useSession()` exposes `{ user, loading, error, capabilities, refresh }`) and `LoginScreen` reads `return_to` via `safeReturnPath`.
- Assistant chat: `AssistantChat` sends the last 20 messages (`historyLimit`, default `20`), aborts active requests on unmount, and appends `text_delta` parts using `readAgentSse`.
- Schema-driven settings & assistant: `FieldRenderer` renders forms from `defineSettings` (`string`, `number`/`int`, `boolean`, `choice`, `secret`, `json`/`document`, optional `onTest`); clearing a field emits `null` (meaning delete the setting so its default applies). `ConfigManager.setIfUnchanged(key, expectedBefore, nextValue, options?)` uses atomic `ConfigStore.compareAndSet` and throws `ConfigConflictError` (`409`, `'config_conflict'`) when changed (using `updatedAt` marks for secret rows). `AssistantPage` (`/assistant`) shows one chat over `createAssistantEntryRoutes`, with settings proposals (Apply/Reject) and pending data actions (Confirm/Reject) as cards; `AgentsPanel` / `agentsApi` are the Agents settings section over `createAgentDefinitionRoutes`.
- Page frame & labels: `SuiteShell` owns the single Settings entry (shown by default at `/settings`), provides a small-screen account menu (`Settings`, `ThemeToggleButton`, `Sign out`), matches `'/'` only on `'/'` and other paths by longest `href` prefix, loads optional `version`/`build` from `/api/health` (or `health`), and uses `userLabel(session)`. Next.js services should pass `usePathname()` as `currentPath` to avoid SSR/client hydration mismatches; when omitted, `SuiteShell` reads `window.location.pathname` in an effect. `AppShell` no longer accepts the deprecated `header`, `sidebarHeader`, `sidebarFooter`, or `topbar` slots.
- Generative widgets: `isGenerativeWidget`, `parseGenerativeWidgets`, `GenerativeWidgetRegistry` (`createGenerativeWidgetRegistry`, `getDefaultGenerativeWidgetRegistry`), and `GenerativeWidgetView` validate and render structured `card`, `table`, `chart`, `form`, and `confirm` widgets. `parseGenerativeWidgets` preserves widget order and replaces invalid entries with `{ kind: 'invalid' }` placeholders so `GenerativeWidgetView` renders an `Invalid widget payload.` notice in place alongside valid widgets. Payload limits reject `card` widgets with more than `50` actions, `table` widgets with more than `50` columns or `200` rows, `chart` widgets with more than `200` data points, and `form` widgets with more than `50` fields.

## Auth

`parseCookies(header)`, `getCookie(request, name)`, and `parseBearer(header)` are exported from `@agent-fabric/core/auth`. `parseBearer` accepts the `Bearer` scheme in any case and returns the token only when exactly one token is present, otherwise `null`.

Use `resolveOidcAccess(claims, settings)` (`settings.env` defaults to `process.env`) to evaluate `OIDC_ALLOWED_GROUPS` (comma/whitespace list or JSON array `["group a","b"]`), `OIDC_ROLE_MAPPING` (JSON object or `group=role,...`), `OIDC_DEFAULT_ROLE` (unset/empty defaults to `'user'`; `'none'` in any case or `defaultRole: null` disables the default role so unmapped users get `no_role`), and `OIDC_FIRST_USER_ADMIN` (`true` required for first-user admin promotion) consistently across services; mistyped or empty-result `OIDC_ALLOWED_GROUPS` / `OIDC_ROLE_MAPPING` values throw `OidcError` naming the setting without echoing the value. Use `deriveKeyRole(scopes, service)` to grant `'admin'` only when `<service>:admin` is present in `scopes`.

### Ready-made Auth Route Handlers

`@agent-fabric/core/auth` exports Web-Standard handlers for local sign-in, session info, and login capabilities:
- `createLocalLoginHandler({ sessions, verify, throttle, onSignedIn, onError })`: handles `POST` local sign-in with `LOCAL_LOGIN_ENABLED`, browser CSRF/`Content-Type` checks, throttling (`429` + `Retry-After`), uniform `401` invalid-credentials replies, session cookie issuance (destroying the session if `onSignedIn` fails), and `503` + `onError` on unexpected failures (preserving marked `PublicError`s).
- `createSessionInfoHandler({ authenticate, onError })`: handles `GET` session info (`{ authenticated, user: { id, label, role, authMethod, tenantId } }`, or `{ authenticated: false, user: null }`).
- `createLoginCapabilitiesHandler({ env, store, onError })`: handles `GET` login capabilities (`{ local, oidc, bootstrap }`).

```ts
const login = createLocalLoginHandler({ sessions, verify, onError: (err, { step }) => logger.warn({ step, err }) });
const session = createSessionInfoHandler({ authenticate });
const capabilities = createLoginCapabilitiesHandler({ store });
```

### Runtime setup routes (OIDC test, infrastructure settings)

`setupComplete` and the runtime OIDC settings are ordinary settings: declare them in your `defineSettings` schema and serve them with `createSettingsRoutes` (`/api/settings`). There is no separate setup-complete route.

`createOidcTestHandler({ authorize })` (`@agent-fabric/core/auth`) serves `POST /api/oidc-tests` (option `path`) with `{ "issuer": "https://..." }`. It runs discovery through `safeFetch` (private addresses refused, 8 s timeout) and answers `200 { ok: true, latencyMs, issuer, authorizationEndpoint, tokenEndpoint }` or `200 { ok: false, latencyMs, error }`; a missing issuer is `400 invalid_request`.

`createInfraSettingsRoutes(options)` (`@agent-fabric/core/config`) serves, under `basePath` (default `/api/infra-settings`):

| Request | Answer |
| --- | --- |
| `GET` | `{ config, status, locked }`; `status` is `healthCheck()` (`{ database, redis, storage }`) |
| `PATCH` or `POST` | `saveConfig(body)`, audit `infra_config.update`, `{ config, restartRequired: true }` |
| `POST /test` with `{ target: 'postgres' \| 'redis' \| 's3', config? }` | `testTarget(target, config)` as `{ ok, latencyMs, ... }` |

```ts
const infra = createInfraSettingsRoutes({
  authorize: (request) => authenticate(request),
  audit: auditStore,
  csrf,
  // Saved values live in the database, encrypted with APP_ENCRYPTION_KEY.
  store: createDbInfraStore({
    database: () => getDb(),
    environment: () => fromEnv(),   // { dbBackend, postgres, redis, s3 }; leave unused sections out
  }),
  database: () => getDb(),          // health check and test of the database
});
```

With a `store`, core validates saves, applies the secret rules, runs health checks and connection tests and lets only their outcome leave. See the [infrastructure settings guide](../../../docs/adoption/infra-settings.md). Instead of a `store` a service may pass all of `getConfig`, `saveConfig`, `healthCheck` and `testTarget`; its `saveConfig` and `testTarget` **must treat `********` as "keep the stored secret"**.

Both routes are admin only (role `admin` or `*`) and check CSRF on writes (`csrf`, `false` to disable). Secrets are returned as `********`: fields with secret-like names, `secretPaths`, encrypted values and text carrying credentials. Saving answers `403 infra_config_locked` when `INFRA_CONFIG_LOCKED` is true (`true`, `1`, `yes`, `on`); testing stays available.

Database settings (`database`, `postgres`, `dbBackend`) come from the environment and are never saved. With `NODE_ENV=production` they are not returned or tested either (`hidden: ['database']`, no card); otherwise they are read-only (`readOnly: ['database']`) and the configured connection can be tested.

### API Key & Audit Routes (`@agent-fabric/core/auth`)

- `createApiKeyRoutes({ store, authenticate, allowedScopes, scopeRules, defaultScopes, canManageAll, audit, onError, userId, service })`: Web-Standard router (default `basePath: '/api/keys'`) for `GET` (list: 50 keys by default, `limit` up to 200, `cursor`, `q` searches name and prefix; revoked and expired keys only with `include=inactive`), `POST` (create `{ name, scopes?, expiresInDays?, rateLimitRpm? }`, returning plain `key` once), and `DELETE /:id` (revoke) with tenant isolation (pass `store: (tenantId) => createDbApiKeyStore(db, { tenantId, service })` when serving multiple tenants), own-key vs `canManageAll` visibility, and scope-grant checks. When `service` is given, `<service>:admin` (or `*`) counts as admin (`canManageAll`) and may grant `<service>:*` scopes. By default (`userId` omitted), `api_keys.user_id` stays `null` (including for `local` users) and `created_by` records `actor.subject`.
  - `scopeRules: [{ match, canGrant }]` covers dynamic scopes such as `scope:<key>`, e.g. `{ match: /scope:[a-z0-9-]+/, canGrant: (scope, actor) => ownsKey(actor, scope.slice(6)) }`. `match` is a `RegExp` that must cover the whole scope, or a predicate. For a matching scope, `canGrant` alone decides who may grant it (`allowedScopes`, held scopes, `*` and `canManageAll` are not consulted); every matching rule must return `true`. Rules never apply to `*`. Keep `match` narrow.
  - `defaultScopes` (array, or `(actor) => scopes`; default none) applies when a create request omits `scopes`. Entries the caller may not grant are left out; an explicit `scopes`, including `[]`, is used as sent.
- `createAuditRoutes({ client, authenticate, canRead, onError, service })`: Web-Standard `GET` handler/router (default `basePath: '/api/audit'`) supporting `cursor`, `limit`, `actor`, `action`, `from`, `to`, and `q` (text filter) with keyset pagination (`{ items, nextCursor }`), and `search` (ranked full-text search, which needs a `fullTextMigrations` index on `audit_logs`; no cursor). `actor` may be widened with the `actorIds` option. When `service` is given, `<service>:admin` (or `*`) may read the audit log.

### Testing services (`@agent-fabric/core/testing`)

Opt-in test helpers (`fakeOidcProvider({ clientSecret?, ... })`, `fakeAfKeys({ now?, ... })`, `temporaryDb('sqlite' | 'postgres', { databaseUrl?, migrations?, file?, dataDir? })`) for service tests without loading test code into production exports. Only `listenFakeOidcProvider({ host?, handle?, ... })` opens a server: it serves the fake OIDC provider on a local socket until `close()`. `fakeAfKeys` treats expired keys as inactive; `fakeOidcProvider` requires PKCE `S256` on `issueCode`/`/authorize`, verifies `code_verifier`, `redirect_uri`, and single-use codes on `/token`, and checks `clientSecret` when configured.

Use `createOidcHandlers({ client, sessions, paths, tokenAuthMethod, access, isFirstUser, txSecret, txData, maxInvalidStateRestarts, onInvalidState, env, onError, onUser })` to mount ready-made Web-Standard `login`, `callback`, and `logout` handlers with always-on PKCE (`S256`), `nonce`, `resolveOidcAccess` enforcement, and a short-lived `HttpOnly` `SameSite=Lax` browser-bound state cookie (`tokenAuthMethod` defaults to `'client_secret_basic'` and also supports `'client_secret_post'`). `txData(request)` attaches small JSON-serializable metadata signed (not encrypted) into the transaction cookie and preserved across restarts; `maxInvalidStateRestarts` (default `0`) bounds automatic sign-in restarts when the signed transaction cookie is `expired` or has a `state_mismatch` (`missing` and `invalid_signature` never restart); `onInvalidState({ reason, tx, request })` runs before the default `400 invalid_state` response and can return a custom `Response` (without clearing the transaction cookie automatically). For multi-replica deployments, pass `txSecret` or set `AUTH_SESSION_SECRET` (`env`, required in `NODE_ENV=production`); `onError(error, { step })` observes every caught failure without leaking provider or database messages (`502 provider_unavailable` on `login`, `502 oidc_provider_error` on `callback` provider faults, `503 service_unavailable` on `callback`/`logout`, preserving `PublicError` from `onUser`), and `logout` redirects with `303` when `paths.afterLogout` is set. All redirect targets are sanitized with `safeReturnPath(value)`, which allows only same-site paths, returns the ASCII-encoded form, caps encoded length at `1024` characters, and falls back to `'/'` on `//` or `\\` in the path portion, control characters, or invalid encodings. `createOidcClient` caches one client instance per configuration and caches discovery documents for 1 hour (`DISCOVERY_CACHE_MS`).

Pass `db` (a `DbClient` with `coreMigrations` applied) to record every accepted sign-in in `users` with `upsertOidcUser(db, { issuer, subject, email, displayName, groups, tenantId, role })`, or `upsertUser(input, request)` to store it yourself. The upsert is one statement keyed on `(issuer, oidc_subject)`: it sets `email`, `display_name`, `groups` and `last_login_at` (a blank `email` or `displayName` keeps the stored one), while `role` and `tenant_id` are set only when the row is created. Rows are never matched by email or without an issuer: an email that another row of the tenant holds is not stored and the result says `emailConflict: true`. A user with `is_active = false` keeps its `last_login_at` and gets `403 access_denied`. The session, including its `sub` (the OIDC subject, not `users.id`), is unchanged. In `onUser`, the row is not yet written.

`logout` refuses cross-origin POSTs; `providerLogout: true` also ends the provider session. `createOidcRoutes(() => handlers, { enabled, errorUrl, onError })` keeps route files one-line adapters, and `<LoginPage service localEnabled oidcEnabled errorCode>` from `@agent-fabric/core/ui` is the whole sign-in page.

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

`createSessionManager` accepts an optional `store` (`createSqlSessionStore(db, { tenantId })` on `user_sessions` for PostgreSQL/SQLite, or `createRedisSessionStore(redis, { prefix, tenantId })`), `cookieName`, `idleTimeoutSeconds`, `touchIntervalMs` (default `60_000` ms; `0` writes `store.touch()` on every `get()`; inactivity expiry may occur up to `touchIntervalMs` earlier, never later), and `secrets: [current, previous?]` for key rotation (`assertSecrets` validates secrets on creation; cookies default `Secure: true` unless `publicUrl` starts with `'http://'`). `assertProductionAuthSecrets(env?)` throws when `NODE_ENV === 'production'` and `AUTH_SESSION_SECRET` (or `AUTH_SESSION_SECRET_FILE`) is missing, blank, or a placeholder (`isPlaceholderSecret`); `resolveSessionSecret({ env?, devKey? })` (`ResolveSessionSecretOptions`) runs `assertProductionAuthSecrets(env)` and outside production falls back to a process-lifetime random hex secret cached on `globalThis` under `Symbol.for(devKey ?? 'af/core/dev-session-secret')`. `createSqlSessionStore` cleans expired rows on `create()` at most once per minute (best-effort), and `createRedisSessionStore` updates `lastAccessedAt` atomically with `SET ... PX ... XX`. `createLocalUserSession`, `createLocalSessionAuthenticator`, `createLocalUsersRouter`, and `createLogoutHandler` all accept `SessionManager | AsyncSessionManager` (`createLogoutHandler` returns `503` with `storeRevocationErrorCode`, defaulting to `'service_unavailable'`, plus a clearing cookie and invokes `onError` if the store fails). `readSession(request, { cookieName, sessionManager, localUserStore?, mapUser? })` reads and validates the active session (enforcing `localUserStore` when `authMethod === 'local'` and `sessionVersion` is set) and allows `mapUser(payload, actor)` to return `T | null | Promise<T | null>` (`null` rejects the session).

### Role catalogue (`defineRoleCatalogue`, `@agent-fabric/core/ai`)

`defineRoleCatalogue(service, definitions, { env, settings, createModel, defaultModel })` declares a service's model roles (`getSlot`, `getAllSlots`, `saveSlot`, `clearSlot`, `invalidate`, `resolveRole`). Saved slots in `settings` (e.g., `ConfigManager`) take precedence over `AF_<SVC>_ROLE_<ROLE>` in `env` (`<SVC>` is the uppercased `service` name with any leading `af-`/`af_` stripped); `resolveRole(key)` caches the `FallbackLLM` per role until the slot changes (or falls back to `defaultModel` when `failOpen` is enabled). If a saved role setting cannot be read (e.g., damaged JSON or a JSON value that is no object; an empty text means not set), `getSlot(key)` returns `enabled: false` with an `error` message and logs a warning without the raw content instead of falling back to `env` or defaults; plain bare target text (`'provider::model, model'`) continues to work. Call `invalidate(key?)` when providers, their keys/addresses, or the default model change.

### Local authentication and API keys

`ApiKeysPanel` includes `Created` and sortable `Last used` columns (`Never` when unused), plus a Requests per minute number field (empty uses the service default) and a limit column. A revoked key offers Delete with confirmation when `api.delete` is available. Custom clients omit that optional function when unsupported. The default `apiKeysApi` reads `X-Api-Key-Permanent-Delete` from the list response and hides Delete when the store lacks support.

`ApiKeysPanel` also accepts `createFields?: readonly ApiKeyCreateField[]` (type exported from `@agent-fabric/core/ui`) for service-specific fields in the create-key form. A field has `name` (the key in the values record; also the input `name`), `label`, optional `defaultValue` (initial value, restored after each create or form reopen), `required`, `placeholder`, and either `type: 'text'` or `type: 'select'` with `options: readonly SelectOption[]` (a leading empty choice shows `placeholder`, default `Select…`). A `required` field that is empty after trimming blocks creation with the error `<label> is required.` and nothing is sent. `onCreated?(created, extraValues)` runs after a successful `api.create`, receiving the `CreateApiKeyResult` (including the one-time `key`) and a `Record<string, string>` with one string per field (untrimmed; unset fields give `defaultValue` or `''`). The values are not sent to `api.create`; the service must store them itself. When `onCreated` runs, the panel has already shown the secret and listed the key. If the callback throws or rejects, the panel shows the fixed text `Key created, but follow-up failed.` and neither shows nor logs the callback error. The key, secret and list entry remain, so make the callback safe to retry and report its errors inside the callback if you need them.

`DELETE <basePath>/:id?permanent=true` permanently removes an already revoked key with the same tenant/ownership, `canManageAll`, and CSRF checks as revoke. Active keys return 409; missing optional `store.delete` returns 404. Success returns `{ id, deleted: true }` and emits `api_key.delete`. `createDbApiKeyStore` implements `delete(id)` with an atomic revoked-only, tenant-scoped delete; custom stores may omit it.

**Automatic purge.** Keys revoked or expired more than 7 days ago (`DEAD_API_KEY_RETENTION_DAYS`) are deleted for good, in every tenant. The first `createDbApiKeyStore` for a database starts it: one run after a minute, then hourly; a process that never creates a store does not purge, and may call `purgeDeadApiKeys(client)` itself. Each deletion and its `api_key.purge` audit entry (`resourceId` and `detail.keyId` = key id, plus `name`, `prefix`, `userId`, `createdBy`) are one transaction, so the `audit_logs` table is required: if the entry cannot be written, the key stays.

Rows whose `key_prefix` starts with `af_live_` are never purged. Such a row holds local state of a central key (`authenticateApiKey` rejects a central key whose local row is revoked or expired), so deleting it would let that key in again.

Audit entries written by the process that authenticated a local key, with the key id as `actor`, carry `detail.keyHolder` (`name`, `owner`). Older entries keep only the id; look it up in the `api_key.purge` entry.

`createCatchAllRoute` mounts a request router in one Next.js route file:

```ts
// app/api/auth/local-users/[[...path]]/route.ts
export const { GET, POST, PUT, PATCH, DELETE } = createCatchAllRoute(createLocalUsersRouter(options));
```

Passwords are read only as `scrypt$N$r$p$salt$hash`, with the N, r and p of the stored hash; any other form is refused like a wrong password. `authenticateLocalUser` renews a hash below today's parameters at sign-in; pass `rehashOnLogin: false` to disable that.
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
`touchLastUsed`) on PostgreSQL and SQLite after running `apiKeysMigrations` (`service` is required and `'af'` is refused; omitting `tenantId` searches all tenants in `findByHash` and updates the matched row in `touchLastUsed`, while `findByHash` enforces `users.is_active` and, when `user_id` is `null` and the optional `local_users` table exists, `local_users.is_active` by `created_by` in the same tenant). Services without `local_users` can authenticate keys after running only `apiKeysMigrations` on their existing users and API key tables. The store checks the database catalogue until `local_users` exists, then remembers its presence per client; adding `localUsersMigrations` enables local-owner checks on the next lookup without recreating the store. Failed `authenticateApiKey` results include a normalized `reason` (`'introspection_throttled' | 'key_limit' | 'expired' | 'revoked' | 'owner_inactive' | 'insufficient_scope' | 'unknown' | 'unavailable'`) alongside `status` and `code`, and accepted central (`af_live_*`) results include `role` and `groups` from `af-keys` when present. `authenticateApiKey` also accepts `requiredScopes` (returning `403` `insufficient_scope` before rate-limit increments and `touchLastUsed`), `scopeMatcher` (`McpScopeMatcher | McpScopeMatcherOptions`, how `requiredScopes` are matched; defaults to exact match plus `admin`/`*`, and e.g. `{ aliases: { editor: ['rsch:write'] } }` adds scope aliases; it does not change how `grantMode` combines grants), `extraLocalGrants` (unioned with local grants before `grantMode` combination for `af_live_*` keys or with `record.grants` for local keys), and `mapResult` (transforming `{ ok: true }` results before returning).

`authenticateActor(request, { service, store?, afKeys?, resolveAfKey?, session })` resolves a request carrying `Authorization` or `X-API-Key` through `authenticateApiKey` (never falling back to session cookies) and delegates requests without a key header to `session(request)`. Both `authenticateActor` and `authenticateApiKey` accept `resolveAfKey?: AfKeyResolver` (`(key, { service }) => Promise<AfKeysIntrospection | null>`) for in-process `af_live_*` lookup by the key authority itself without HTTP self-introspection; when set, `afKeys` is not called.

For custom key/session callbacks, `authenticateCoreRouteActor(request, { authenticateApiKey, authenticateSession, isApiKeyHeader? })` (`AuthenticateCoreRouteActorOptions`) routes requests with `Authorization` or `X-API-Key` (or matching `isApiKeyHeader`) exclusively to `authenticateApiKey(request)` without session fallback, and all other requests to `authenticateSession(request)`.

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
They also accept:

- `referrerPolicy` — overrides `Referrer-Policy` (defaults to `'no-referrer'`).
- `pathname` and `pathOverrides` (`Record<string, SecurityHeadersPathOverride>`, where `SecurityHeadersPathOverride` is `Omit<SecurityHeadersOptions, 'pathname' | 'pathOverrides'>`) — applies per-path header overrides keyed by exact pathname (e.g. `'/oauth/authorize'`) or `'/*'` prefix (e.g. `'/oauth/*'`, longest matching prefix wins; exact matches win over wildcards).

## Networking

`safeFetch` accepts `egress: 'public' | 'private' | 'any'` and always refuses
cloud metadata and link-local addresses. With `egress` unset, private and
loopback addresses are allowed (`'private'`) unless the saved setting
`outbound.allowPrivate`, else `OUTBOUND_ALLOW_PRIVATE=false`, blocks them
(`'public'`); `SCRAPER_ALLOW_INTERNAL_URLS` is a deprecated warn-once alias.
`setOutboundSettingsProvider` (from `@agent-fabric/core/config`) supplies the
saved settings. `allowedPorts` is an exact allow-list, defaulting to `[80, 443]`.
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
behavior with `onStoreError: 'open' | 'closed'`. In memory mode (and Redis
`onStoreError: 'local'` fallback), `CreateRateLimiterOptions.onCapacity`
(`'evict' | 'deny'`, default `'evict'`) controls capacity behavior at `maxKeys`:
`'deny'` sweeps expired windows and rejects new unseen keys with `allowed: false`
and `retryAfter` instead of evicting live request windows. In-memory locks remove entries
once released or expired (while preserving monotonic fencing tokens), and Redis
locks apply and renew a 7-day expiry on `:seq` fencing keys. Pass
`CreateLockOptions.allowWhenNoClient: true` (default `false`) to grant a no-op
`LockHandle` instead of `null` when neither `pg` nor `client` is configured. A PostgreSQL
advisory lock holds one pool connection for as long as the lock is held; size
the pool for concurrent locks as well as other database work.

Use `checkRateLimit(limiter, key, options)` to call `limiter.check` and normalize
its decision into `{ allowed, remaining, resetAtMs, degraded }` in one step.
`CheckRateLimitOptions` extends `AsyncRateLimitOptions` (`limit`, `windowMs`,
optional `now` and `onStoreError`) with optional `hasStore`. The same options
are passed to the limiter and `mapRateLimitDecision`; `now` overrides the clock
in memory mode or store-error fallback, and sets the fallback reset time.

Use `mapRateLimitDecision(decision, { limit, windowMs, now, hasStore })` to
normalize an existing `AsyncRateLimitDecision` into the same summary
(marking open failovers with `hasStore: true` and `limit > 0` as `degraded: true`).

## Redis Configuration and Pub/Sub

`resolveRedisConfig` supports `REDIS_BACKEND` (`memory | standalone | sentinel`)
and `REDIS_CA_FILE` for a custom TLS CA. Standalone connections accept `host` /
`port`; combining `url` + `host` is rejected by `buildRedisOptions`.
`parseSentinelHosts` and the config helpers reject empty sentinel lists, empty
hosts, and non-numeric, empty, or out-of-range ports. IPv6 brackets are stripped:
`[::1]:26379` becomes host `::1`.

Use `subscribeChannel(..., { onHandlerError, disconnectOnUnsubscribe })` to
handle synchronous or asynchronous `onMessage` failures (otherwise a warning is
logged) and optionally disconnect the subscriber client when unsubscribing
(`disconnectOnUnsubscribe` defaults to `false`). `onMessage` runs once, outside
the JSON parsing `try/catch`.

`createCache({ client, keyPrefix, log })` accepts static values or dynamic
getter functions for `client` and `keyPrefix`; `createMemoizedCache(options)`
returns a `() => Cache` accessor that recreates the cache only when the resolved
`client` or `keyPrefix` changes.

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

`createGuardedCache` requires `keyPrefix` (throws at once when empty after trim
or `'af:'`): use one prefix per service and purpose (for example
`af:keys:cache:`). Counters (`countInWindow`) below the same prefix are cleared
by a full sweep as well, so counters get a cache of their own prefix. `del` is
best effort; what must be gone after an outage goes through `invalidate`.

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
- `createFailedAttemptLimiter({ limiter, perCredential, perAddressCredential, perAddress, countUnknownAddress, windowMs, onStoreError, probe })` (`checkBlocked` and `recordFailureDetailed` add `retryAfter`; `recordSuccess` exempts a signed-in credential from `perAddress`; see the sign-in adoption guide): tracks failed authentication attempts via `recordFailure(request, credential)` (storing only the SHA-256 hex digest of `credential`, never the plaintext secret) and checks blocks via `isBlocked(request, credential)` (using `limiter.peek()` when available so blocks share across replicas/restarts without counting successful sign-ins). Setting `perCredential` or `perAddress` to `0` disables that limit.

## License

MIT — see [LICENSE](LICENSE).
