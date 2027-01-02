# Changelog

## Unreleased

### Added

- **Non-breaking** (`@agent-fabric/core`): `compareTables` (`@agent-fabric/core/db`) lists how a `defineTable` declaration differs from hand-written drizzle tables, and `checkDeclaredTable` compares a declaration with the table in the database without writing to it. Both are part of moving a table to `defineTable`.
- **Non-breaking** (`@agent-fabric/core`): `defineTable` and `col` (`@agent-fabric/core/db`) declare a table once and give a drizzle table for PostgreSQL and one for SQLite. The optional third argument declares constraints and indexes, and `col.per` takes raw drizzle builders for columns the kinds do not cover. They run no DDL and convert no data.
- **Non-breaking** (`@agent-fabric/core`): `listAudit` takes `filter.q` (text filter), `search` (ranked full-text search, which needs a `fullTextMigrations` index on `audit_logs`) and a list for `filter.actor`; `createAuditRoutes` serves `q` and `search` and takes `actorIds` to widen `actor`. A `search` over 256 characters is refused, on the route with `400` `invalid_query`.
- **Non-breaking** (`@agent-fabric/core`): `fullTextMigrations` takes `replaces` to adopt a hand-made PostgreSQL `tsvector` column and indexes instead of duplicating them.
- **Non-breaking** (`@agent-fabric/core`): `ServiceShell` takes a `badge` on `nav` items and `liveNav`, which refreshes the items from a same-origin URL while a person is signed in.
- **Non-breaking** (`@agent-fabric/core`): `renderOAuthConsentPage` (`@agent-fabric/core/auth`) renders the OAuth consent page as a form that works without client JavaScript.
- **Non-breaking** (`@agent-fabric/core`): `McpServerRegistry.tenantIds()` lists the tenants with saved MCP servers, for background work only; a hand-written registry object must add it.
- **Non-breaking** (`@agent-fabric/core`): `temporaryDb('sqlite')` (`@agent-fabric/core/testing`) takes `file: true` for a real temporary SQLite file and, with it, `dataDir: true` to place that file in a temporary data directory.
- **Non-breaking** (`@agent-fabric/core`): `listenFakeOidcProvider` (`@agent-fabric/core/testing`) serves the fake OIDC provider on a real local socket, with a `handle` hook for redirects and other routes and a record of requests.

### Changed

- **Breaking** (`@agent-fabric/verify`): `--alignment` also reports a table declared with `pgTable` in one file and `sqliteTable` in another as a hand-written copy. Declare it once with `defineTable`, or add an approved exception.
- **Non-breaking** (`@agent-fabric/core`): `createDbInfraStore` imports a legacy `bootstrap.json` as marked rows, so a server the environment names wins over it; without `APP_ENCRYPTION_KEY` the file is used in memory only. Rows imported by earlier releases keep winning over the environment.

### Fixed

- **Non-breaking** (`@agent-fabric/verify`): `--alignment` no longer reports a bootstrap or settings file name that a service passes to core's `loadBootstrapConfig` or `resolveBootstrapPath` as own saved settings.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` no longer reports `api_keys` SQL in a migration file as an own key table; table builder calls still count.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` no longer reports a file written by a function that runs `git` as an own file upload store, unless such a function is itself named for an upload or a blob.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` no longer reports URL parameter changes that only set or delete fixed, non-search keys as own search state.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` no longer reports a component that renders core's `ActivityList`, and no list or table element of its own, as an own activity feed.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` no longer reports a `/v1/models` path in a map of three or more literal `/api/` routes that the file does not request from as own model discovery.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` no longer reports `brief.json`, `proxy.json` or `token.json` in `summary`, `description` or `returns` prose as an own run-folder schema.
- **Non-breaking** (`@agent-fabric/verify`): `--checks db` treats the SQLite FTS5 tables of core's `fullTextMigrations` as core tables, with no finding or hint.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` no longer reports a same-file wrapper over core's `createMcpClient` that is passed `tools/list` or `tools/call` as an own MCP sender, unless the wrapper builds the request itself.

## 0.4.28 — 2027-01-02

- **Non-breaking** (`@agent-fabric/verify`): `--alignment` now reports `sql`-tag `to_tsquery` and `phraseto_tsquery` full-text search, Next.js `headers().get('authorization')` Bearer checks, and array-form audit inserts.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` now counts a `createMcpHandler` call of `@agent-fabric/core/mcp` as use of `mcp-contract` unless the call has `lint: false`, and still reports an own MCP tool naming or schema check.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` now counts `resolveRole` of core's model roles (`defineModelRoles`) as use of `ai-fallback`.
- **Non-breaking** (`@agent-fabric/core`): `createServiceAgents` now accepts an optional `thinkingLevel` (`'off' | 'low' | 'medium' | 'high'`) for the models it builds itself (retrying once without reasoning parameters on `400`/`422`), and throws a `TypeError` when combined with `modelRoles` (configure `getThinkingLevel` on `ModelRegistry` instead).
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` no longer reports a `LIKE` with a constant pattern written in the SQL, an `audit_logs` read in a migration file, or a function that only builds the context for core's `ModelSlotRunner`.
- **Non-breaking** (`@agent-fabric/core`): `createA2aHandler` now runs `options.authorize` before returning `400` Parse error or Invalid Request on empty, non-JSON, or non-JSON-RPC bodies, so unauthenticated or unauthorized callers receive `401`/`403`.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` no longer reports a delayed click or focus as a debounced search, a `map` of group names passed to core's `mapRoles` as ad-hoc role mapping, or a `Map` of timers as an introspection TTL cache.
- **Non-breaking** (`@agent-fabric/models`): `OpenAILLM.generateText` now honours `thinkingLevel` and `getThinkingLevel()` instead of always sending `'off'`, keeping `'off'` as the default.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` now reports custom PII redactors only when replacing personal data patterns or labels, not secrets, credentials, or file paths.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` now reports pathname matching only for incoming request path dispatch, bootstrap config file I/O only for bootstrap or saved-settings files, and `tsvector` only in SQL or schema definitions.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` now reports debounced search inputs only for non-zero delayed actions driven by a search input, custom scope checks only when granting or refusing a request by a caller's right, and ad-hoc group-to-role mapping only when code turns identity-provider groups into a role itself.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` now reports `LIKE`/`ILIKE` only inside SQL, custom `Bearer` middleware only when reading an incoming `Authorization` header, and `db-errors` only when a pg or SQLite error's `message` or `detail` goes into a response.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` now also detects `redis` v4 `createClient()` and `new IORedis.Cluster()`, arrow-function and method forms of custom role fallback runners and gateway endpoint resolvers, and `.replaceAll()` or non-standard redaction placeholders in custom PII redactors.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` no longer reports a bound `sql` tag `LIKE` or `ILIKE` on an id column cast to text as own `db-text-filter`; bound text searches and concatenated `LIKE`/`ILIKE` queries are still reported.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` reports own idempotency only for an `idempotency_keys` table definition or query; an `idempotency_key` column on another table is no longer reported.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` no longer reports a GIN index on an array or jsonb column as own full-text search; `tsvector`, the `tsquery` functions and trigram (`gin_trgm_ops`) indexes are still reported.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` reports a hand-written MCP call only where the code builds or sends a `tools/list` or `tools/call` request; a server that reads the method of an incoming request is no longer reported.
- **Breaking** (`@agent-fabric/core`, `@agent-fabric/verify`): production now permits standalone SQLite and local blobs without `AF_TEST_ALLOW_LOCAL_STATE`. Local stores warn about ephemeral container data; mount the data directory to retain it. `assertProductionDatabase` is deprecated and only warns: services upgrading to 0.4.28 remove that call, tests that expect it to throw, and their own production SQLite guard. The old test flag is ignored, `/api/ready` no longer reports `testLocalStateAllowed`, and `local-state` now fails only on a Dockerfile `VOLUME`, so it no longer rejects the flag or files and grep guards that only mention its name. Dockerfile `VOLUME` remains prohibited; operator-selected mounts remain supported. HA still requires PostgreSQL and Redis.
- **Non-breaking** (`@agent-fabric/core`, af-template): `SettingsPage.warning` displays a production local-state notice; the template passes the same SQLite warning used in its logs.
- **Non-breaking** (`@agent-fabric/core`): agent action/proposal routes return `404` on malformed percent-encoded IDs instead of throwing `URIError`, and `createServiceProtocols` reports a plain status error without upstream body text when `options.chat` returns an empty or non-JSON error response.

Upgrade steps for a service: [upgrade-0.4.27-to-0.4.28](../docs/adoption/upgrade-0.4.27-to-0.4.28.md).

### Added

- **Non-breaking** (`@agent-fabric/verify`, `@agent-fabric/core`): `af-verify --alignment` now asks for an optional core capability only when the service's own code does that work (state `not-applicable` when absent, needing no `alignment.noPlace` or `alignment.exceptions` entry; stale `noPlace`/`exceptions` entries for absent work are reported as removable). Parts every `af-` service must have remain always required (`everyService: true`), used yet or not: embedded agents, chat, model lists, A2A, and settings for all inference and helper models (including reranker, speech, and OCR). `capability-catalogue` usage in test files now counts, and source parse errors fail `--alignment` closed.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` reports own URL search state, task loops, audit inserts and API key tables only where the code does that work; a bare `new URLSearchParams()`, timer, `.insert()` or the word `api_keys` is no longer a finding.
- **Breaking** (`@agent-fabric/core`): `createDbClient` now refuses HA (`HA_MODE`, or `REPLICAS` above 1) with PostgreSQL until a shared Redis is configured (`REDIS_URL` or `REDIS_SENTINELS`, each also as `_FILE`, and not `REDIS_BACKEND=memory`); before, it refused only SQLite. Configure Redis before upgrading such a deployment (step 1 of the upgrade guide). A single replica still opens PostgreSQL without Redis, and SQLite without either.
- **Non-breaking** (`@agent-fabric/verify`): new opt-in check `standalone` (`af-verify --only standalone <dir>`) starts the built service with no PostgreSQL, Redis or peer settings, as `walk --local` does, and requires `/api/ready` to answer `ready`. See [run a service alone](../docs/adoption/standalone.md).
- **Non-breaking** (`@agent-fabric/core`): the `modelRoles` option of `createServiceAgents` requires `getSlot` and `resolveReranker` besides `resolveRole` (type `ServiceAgentsModelRoles`), and throws a `TypeError` at start without them. With only `resolveRole`, the agents sent personal data to the model although the role `pii_guard` had a model, and did not rank knowledge with the `reranker` model. af-template passes all three. See step 4 of the upgrade guide.
- **Non-breaking** (`@agent-fabric/core`, `@agent-fabric/verify`): when the role `reranker` has a `/rerank` model (from saved settings, `AF_<SERVICE>_ROLE_RERANKER`, or `modelRoles`), the agents of `createServiceAgents`, `createAssistantEntryRoutes` and `createDataAgentRoutes` rank the service's `knowledge` entries against the person's message with `createReranker` before passing them to the model. With no reranker model, fewer than two entries, a chat model on the role, or a failing or slow reranker, the original order is kept and no provider error text reaches the caller. `RerankOptions` takes an optional `skipThreshold`. `af-verify --alignment` counts `createServiceAgents` as a use of `reranking`.
- **Non-breaking** (`@agent-fabric/core`): personal data stays out of the model but reaches tools and the reply. When the role `pii_guard` has a model, the agents of `createServiceAgents`, `createDataAgent` and `createSettingsAgent` show the model placeholders such as `[EMAIL_1]`, and give tool arguments, the reply and the run result the real values. The mapping lives for one run and is not stored or logged; a pending action holds its real arguments, as before. A guard that fails, or changes more than the personal data so the values cannot be put back, fails the run unless the role has `failOpen`. `createAgentRunner` takes `piiGuard` (see `piiGuardFromRoles`). New in `@agent-fabric/core/ai`: `createPiiRestorer` (also for streamed text), `piiRestoreMapping`, `parsePiiGuardReply`, `PII_GUARD_SYSTEM_PROMPT`, `PiiUnavailableError`.
- **Non-breaking** (`@agent-fabric/models`): the result of `scrubPii` has `mapping` (placeholder to real value). It is not enumerable, so logging or storing the result does not write the values. The guard is now asked to use placeholders like `[EMAIL_1]` and to leave other text as it is. See the upgrade guide.
- **Non-breaking** (`@agent-fabric/core`): new option `keepIds` of `redactText`, `redactSensitiveFields`, `createLogger` and the other redaction helpers: every `Bearer` value and HTTP `Basic` credential is removed, whatever its length, also in `x-Bearer abc`, and ids are no longer removed for their length or prefix. A bare key or token that nothing names as a secret stays in this mode. The default does not change. See the upgrade guide.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` no longer reports a regex that only redacts text as own `rbac-actor`.
- **Non-breaking** (`@agent-fabric/core`): a tool's `execute` gets `context.actor` (`subject`, `roles`, `scopes`, `grants`) of the signed-in person, and for a confirmed action of the person confirming it, so a service tool can attribute a write, filter per user and apply finer rights. It is never read from the model's arguments. `createAgentRunner` takes `actor`; new type `AgentToolActor`.
- **Non-breaking** (`@agent-fabric/core`): the Assistant shows a tool call that awaits confirmation as "waiting for confirmation" instead of "ok", and afterwards what was decided. `AssistantToolActivity.status` can be `pending`, and `AssistantChat` takes `decisions`.
- **Non-breaking** (`@agent-fabric/core`): new option `a2a` of `createServiceAgents`: a service's own A2A skills and JSON-RPC methods (for example its task API with `GetTask`, `ListTasks`, `CancelTask` and older method names) are served at `/api/a2a` beside the Assistant and listed in the agent card. Each declares the right it needs, which core checks before the handler. A `SendMessage` without a skill id still goes to the Assistant. `createA2aHandler` takes `methods`. An `A2aError` of `@agent-fabric/core/a2a` keeps its code and message also when another core entry point handles it. See step 5 of the upgrade guide.
- **Non-breaking** (`@agent-fabric/core`): new option `version` of `createServiceAgents` for the agent card. Without it the card names the service's own version (`SERVICE_VERSION`, `BUILD_VERSION`, else `package.json`) instead of always `1.0.0`.
- **Non-breaking** (`@agent-fabric/core`): `/api/v1/chat/completions` `usage` of `createServiceAgents` is the model's own usage summed over the turn's model calls, estimated for a call whose provider reports none. `createChatCompletionsHandler` takes `usage` from `complete`, and without it estimates over all messages of the request, not only the last one.
- **Non-breaking** (`@agent-fabric/core`): in the Assistant, AG-UI and chat completions, text written after a tool call starts after a blank line. `createAgentRunner` streams the model's text unchanged.
- **Non-breaking** (`@agent-fabric/core`): new option `mcpServers` of `createAssistantRoutes` (in `createAssistantEntryRoutes`: `settings.mcpServers`). The Assistant offers the read-only tools of the MCP servers the signed-in person may use and has on; tools not declared read-only are not offered. `createServiceAgents` takes the same option, and af-template passes its registry. `McpClient` has an optional `close()`, and its `listTools` takes an `AbortSignal`.
- **Non-breaking** (`@agent-fabric/verify`): `--alignment` counts an Assistant mounted with `mcpServers` (also through `createServiceAgents`) as a use of `mcp-client`.
- **Non-breaking** (`@agent-fabric/core`): new type `RerankEndpoint`, a `/rerank` model; `RerankerClient` of `@agent-fabric/models` is one.
- **Non-breaking** (`@agent-fabric/verify`): `af-verify --repo-root <dir>` lets a mixed-language repository keep repository files and CI at the repository root while the Node service and its code rules live in a subfolder such as `web/`. Single-root services behave as before.
- **Non-breaking** (`@agent-fabric/verify`): with `--repo-root`, a non-Node component at the repository root is judged by what applies to it: a root Dockerfile without `package.json` is not held to the Node image layout (`FROM`, `USER node`, `EXPOSE 3000`, `HEALTHCHECK` on `/api/health`) and still needs the OCI labels, and a root `ci.yml` without a root `package.json` may differ from the template. Node services keep the Node image and CI checks, including for a wrong `FROM`, `EXPOSE` or `ci.yml`.
- **Non-breaking** (`@agent-fabric/core`): the published package contains the adoption and upgrade guides; read them in `node_modules/@agent-fabric/core/docs/adoption/`.
- **Non-breaking** (`@agent-fabric/core`): `createServiceAgents` also returns `chatCompletions`, `models`, `agui`, `a2a` and `agentCard`, answered by the Assistant with the caller's rights. A delete or settings change comes back pending and is confirmed only at the Assistant. New option `publicUrl` for the agent card.
- **Non-breaking** (`@agent-fabric/core`): `createServiceAgents({ service, tools, knowledge, db, settings, auth, audit })` mounts `/api/assistant` and `/api/agents` with the settings and data agents in one call. `createDataAgentRoutes` takes `agentSettings`, so a data agent turned off in Settings > Agents refuses chat and confirm and uses its saved additional instructions.
- **Non-breaking** (`@agent-fabric/core`): `createAssistantEntryRoutes` serves one Assistant: a message about settings from a person who may configure goes to the settings agent, every other message to the data agent. The choice uses the person's own message only (English settings words or a full setting key).
- **Non-breaking** (`@agent-fabric/core`): data agent HTTP handlers and router (`createDataAgentHandlers`, `createDataAgentRoutes`) stream chat over SSE and confirm/reject database-backed pending delete or destructive-write actions. Actions belong to the requesting actor and tenant, expire after 15 minutes, and require current rights again at confirmation. Atomic decision consumption prevents duplicate execution, including concurrent confirmations; failed executions remain consumed. Includes CSRF checks, decision audit entries, PostgreSQL/SQLite support using `af_agent_decisions`, and `buildDataAgentOpenApiRoutes`.
- **Non-breaking** (`@agent-fabric/core`): `@agent-fabric/core/agent` exports the built-in data agent (`createDataAgent`, `DATA_AGENT_DEFINITION`, `dataAgentDefinition`, `actorCoversRight`, `DataAgentToolError`, `DataAgentForbiddenError`, `DataAgentPendingActionError`). Each tool declares the `<service>:<area>:<verb>` right it needs; tools the actor's rights do not cover are not offered to the model and are refused if called. Tools whose right is in the settings (`config`), `keys` or `rights`/`admin` area, or that use a settings-agent tool name, are rejected at construction; for af-keys (`keys`) no tool that creates keys or changes rights is accepted. A tool that deletes (right verb `delete` or marked `destructive`) is not run on the model's call: the run returns a pending action whose validated args run only after `confirmPendingAction` by the same actor. A write or delete tool cannot be marked `readOnly`. `knowledge` takes a list of `AgentSkill`.
- **Non-breaking** (`@agent-fabric/verify`): with `--repo-root`, `scrub` and `local-state` scan both the repository root and service directory (including a nested Git repository or submodule), and rule 11 accepts the CI workflow only at the repository root.
- **Non-breaking** (`@agent-fabric/core`): `createServiceAgents` limits the messages that reach a model to 30 a minute per actor, over the Assistant, chat completions, AG-UI and A2A together, and answers `429` with `Retry-After` over it. New option `rateLimit` (`{ limit, windowMs, limiter }`, or `false`).

### Changed

- **Breaking** (`@agent-fabric/core`): the `modelRoles` option of `createDataAgent`, `createSettingsAgent`, `createAssistantRoutes` and `createAssistantHandlers` requires `getSlot`; that of `createDataAgentRoutes`, `createDataAgentHandlers` and `createAssistantEntryRoutes` (`settings` and `data`) requires `getSlot` and `resolveReranker` (type `AgentRoutesModelRoles`). They throw a `TypeError` at start without them, and so does `piiGuardFromRoles` without `getSlot`; the type `AgentModelRoles` requires it. With only `resolveRole`, there was no PII guard although the role `pii_guard` had a model. Roles from `defineModelRoles` / `defineRoleCatalogue` have `getSlot`; add `resolveReranker` (returning `undefined` without a reranker) for the data agent routes. A `/rerank` model returned by `resolveRole('reranker')` is no longer used: return it from `resolveReranker`. See step 4 of the upgrade guide.
- **Non-breaking** (`@agent-fabric/verify`): `agent-surfaces` and repository rule 9 follow agents cached in a lazily assigned variable. Alignment accepts tuple-based method/path documentation mapped into route objects, while still reporting custom model requests.
- **Non-breaking** (`@agent-fabric/verify`): `af-verify --alignment` counts `createServiceAgents` as a use of `ai-fallback`: its agents call the model of the role `agent` through `createFallbackLLM`, over the saved targets a model can be built for. Remove an `alignment.noPlace` entry for `ai-fallback`.
- **Breaking** (`@agent-fabric/verify`): `af-verify --alignment` counts an import as a use only when the file reads the imported name; an import the file never reads is dead code and answers nothing.
- **Non-breaking** (`@agent-fabric/verify`, `@agent-fabric/core`): `af-verify --alignment` counts `db-pagination` as used when a service mounts core's API key or audit routes, and `webhook-delivery` as used when a service configures `createMcpHandler` event webhooks (`eventOptions.webhooks`). Neither needs an import or a sender of its own.
- **Non-breaking** (`@agent-fabric/core`): catalogue entry `includedIn` names now also match imports from `@agent-fabric/models`. `in-memory-rate-limiter`, `bootstrap-config` and `reranking` are answered as used by a service that reads `createRateLimiter`, `createDbInfraStore` or `rerankDocuments`.
- **Breaking** (`@agent-fabric/verify`): `af-verify --alignment` refuses every `alignment.noPlace` entry unless its id is on core's reviewed allow-list and the id's condition holds. The list has two ids: `af-keys-introspection`, only for the service `af-keys`, and `ui-oauth-consent`, only for a service that is not an OAuth authorization server (it serves no authorization server metadata, `/oauth/authorize` or `/oauth/token`). Every other entry has a place in every `af-` service (chat, model lists, agents, A2A, reranker, speech, OCR), so a service uses core's part for the entry or adds an approved exception (`id`, `reason`, `coreLacks`, `approvedBy`, `files`) in `alignment.exceptions` in `af-verify.json` instead. See step 8 of the upgrade guide.
- **Breaking** (`@agent-fabric/core`): `confirmPendingAction` of `createDataAgent` needs the confirming actor, with a `subject` and the tool's right, and refuses a pending action older than 15 minutes. It runs an action once: a second call is refused, also while the first is still running or after the tool failed. Pass the signed-in actor as the second argument; to retry a failed action, ask the agent again.
- **Breaking** (`@agent-fabric/core`): the data agent of af-keys accepts only read tools, and the data agent of every service refuses a right in the `settings` area (for example `wiki:settings:write`). Such a tool now throws `DataAgentToolError` (`createServiceAgents` and `createDataAgent` at start). Remove it from the tools given to the data agent.
- **Breaking** (`@agent-fabric/core`): reranking uses rerank models only. `createReranker` takes one `/rerank` model (`RerankEndpoint`) and no longer ranks with a chat model; a chat model gives the input order with `failOpen: true` and `reason: 'unsupported_model'`. `Reranker.model` is removed. The test of the `reranker` role calls `/rerank` whatever category the service gave the role.
- **Breaking** (`@agent-fabric/models`): `pii_guard` is optional. `scrubPii` returns the text unchanged (`redacted: false`, `degraded: false`) when the slot has no targets; before, it threw `PiiUnavailableError` (or returned `degraded: true` with `failOpen: true`). Configured targets that fail or have no usable endpoint still fail closed unless `failOpen`. A saved role setting that cannot be read now fails closed; before, the text passed unchecked. A service that relied on the error while no model is chosen checks the slot's targets itself.
- **Breaking** (`@agent-fabric/verify`): the new default check `model-roles` fails every service that depends on `@agent-fabric/core` (including `peerDependencies`), web interface or not, when a standard model role (`agent`, `utility`, `embedding`, `reranker`, `decision`, `stt`, `tts`, `ocr`, `pii_guard`) is not declared in its settings; `unused` is never a reason. `defineModelRoles` always includes them; a `defineRoleCatalogue` list must name every standard role or spread `[...STANDARD_MODEL_ROLES]`, and a `defineServiceRoles` list must name every standard role or pass `STANDARD_MODEL_ROLES.map((r) => r.key)`. Add the roles, or an approved exception (`modelRoles.exceptions`: `id`, `reason`, `approvedBy`) in `af-verify.json`.
- **Breaking** (`@agent-fabric/verify`): the new default check `agent-surfaces` fails a service with a web interface on core that does not serve the Assistant with the settings and data agents, `/api/v1/chat/completions`, `/api/v1/models`, `/api/ag-ui`, `/api/a2a` and the agent card with core's handlers (`createServiceAgents`, or the same handlers taken from core directly). Mount them, or add an operator-approved exception to `agentSurfaces.exceptions` in `af-verify.json`.
- **Breaking** (`@agent-fabric/verify`): rule 9 accepts `/api/v1/chat/completions`, `/api/v1/models` and `/api/ag-ui` served by `createServiceAgents`, directly or through a local module. A protocol route that imports a core handler without using it, or answers one of its request methods itself, is now reported.
- **Non-breaking** (`@agent-fabric/core`): in the capability catalogue, `createServiceAgents` counts as a use of `a2a-server`, `protocol-handlers`, `agent-runner` and `agent-sse`, so `af-verify --alignment` no longer asks for an answer to them.
- **Non-breaking** (`@agent-fabric/core`): `ServiceShell` shows the Assistant link to every signed-in person, no longer only to administrators. A service without `createAssistantEntryRoutes` or `createServiceAgents` behind `/assistant` then shows people who may not configure a page that refuses their messages.
- **Breaking** (af-template): the agents are mounted with `createServiceAgents`, with `/api/v1/chat/completions`, `/api/v1/models`, `/api/ag-ui`, `/api/a2a` and the agent card. Signed-in people may read, create and (after confirming) delete examples. API keys need `template:data:read|write|delete`; a key with only `template:config:write` is answered at the Assistant for settings messages only.
- **Breaking** (`@agent-fabric/core`): `AssistantPage` is the one Assistant for every signed-in person, no longer only for administrators, and shows pending data actions with Confirm and Reject. Mount `createAssistantEntryRoutes` at its `basePath`; with only `createAssistantRoutes`, people who may not configure get a refusal when they send a message.

### Fixed

- **Non-breaking** (`@agent-fabric/verify`): the `db` check knows core's `_af_fulltext_meta` table, so a service that uses core full-text search is no longer reported for its name.
- **Non-breaking** (`@agent-fabric/verify`): `af-verify --only standalone` also clears model provider and per-role settings (`AF_<SERVICE>_ROLE_<ROLE>`, including `_FILE` forms) from the shell and the service's `.env` files, so the check proves a service starts with no S3 and no model configured.
- **Non-breaking** (`@agent-fabric/verify`): `af-verify --only standalone` now empties Redis host and port, Sentinel master, S3, OpenBao, PG* and other peer settings (and their `_FILE` forms) and stops the started service's whole process group, with a kill after 5 s, so neither `.env` values nor child processes leak.
- **Non-breaking** (`@agent-fabric/verify`, `@agent-fabric/core`): `af-verify --only model-roles` now recognizes `STANDARD_MODEL_ROLES` passed directly (or via a local `const`) to `defineRoleCatalogue`, while real omissions (including a local `const` that omits roles) still fail; `af-verify --alignment` now counts `createServiceAgents` as a use of `agent-definitions` and `settings-agent`.
- **Non-breaking** (`@agent-fabric/core`): with a model on the role `pii_guard`, the reranker got the person's message before it was masked. It now gets the message and the knowledge entries with the same placeholders as the model, from the same guard answer. When the guard fails and the role has no `failOpen`, nothing is sent to the reranker.
- **Non-breaking** (`@agent-fabric/core`): `ProvidersPanel` now spaces provider cards, header action buttons, and nested model rows consistently with other core settings lists.
- **Non-breaking** (`@agent-fabric/core`): only in Assistant runs that offer saved MCP tools, every local write (create and update included) now waits for the person's confirmation, like delete. Runs without an offered saved MCP tool keep ordinary writes immediate. Confirmation shows the tool and its arguments/target with secrets redacted; stored arguments remain intact for execution.
- **Non-breaking** (`@agent-fabric/core`): the data agent routes refuse confirmation and rejection by an actor without a `subject` (`403`), answer an `error` event instead of the model's reply when a delete's arguments are cut off, unreadable or too long, and record the redacted tool arguments in the audit entry of a confirmed action. The preparation error no longer claims nothing changed: an earlier ordinary write in the run may already have executed.
- **Non-breaking** (`@agent-fabric/core`): the data agent prunes `af_agent_decisions` by the saved `agent.decisions.retentionDays` instead of always after 90 days, and deletes nothing when that setting cannot be read or is not a positive number. Routes mounted with `createDataAgentRoutes` without `agentSettings` or `retentionDays` no longer prune; pass one of them.
- **Non-breaking** (`@agent-fabric/models`): updating a provider with `PATCH /api/providers/:id` keeps every stored secret field (for example `apiKey`, including a `bao:` secret reference) when `config` omits it or sends `""`; send JSON `null` to clear one explicitly. A stored key is not reused on a new address: an omitted, empty or redacted key answers `400` (`Enter "<key>" again for a new address`) until the key is entered or cleared, while `null` with a new address is allowed and a provider that needs no key still updates. Before, an omitted key was replaced by `not-needed` (or `""`) and the stored key was lost.
- **Non-breaking** (`@agent-fabric/core`, `@agent-fabric/models`): a saved role setting whose `targets` is not a list, or is a non-empty list without a usable entry, now has `error` set on its slot, so `scrubPii` refuses with `PiiUnavailableError` (with the saved `failOpen: true` it returns the text with `degraded: true`); before, the text could pass unchecked as if no model was chosen. A `null` entry in the list is skipped and the valid targets are used; before, it made the whole setting unreadable. Other roles resolve as before apart from that. To repair it, choose the role's models and save.
- **Non-breaking** (`@agent-fabric/core`): a failed database query no longer reaches logs with its SQL and parameters (such as a session token hash). `createLogger`, `publicError` and `redactSensitiveFields` cut text from `Failed query:` on (stack frames after it included) and redact `query` and `params` of any object with a string `query` and an array `params`. Core's own warnings for a configuration reload, logout revocation, database pool or close, advisory lock and MCP skill audit/read hooks now print the fixed `redactDbError` text instead of the raw error.
- **Non-breaking** (`@agent-fabric/core`): a revoked key row with an `af_live_` prefix, which blocks a central key, can no longer be permanently deleted: `DELETE /api/keys/:id?permanent=true` answers `409` `conflict` ("This entry blocks a central key and cannot be deleted") and the database store's `delete` returns `false`. Before, the deletion let the central key work again while af-keys reported it active. Other revoked keys are deleted as before.
- **Non-breaking** (`@agent-fabric/core`): `createReranker` strips server bodies and network error text from endpoint `reason` values and thrown endpoint errors, returning a fixed reason or the HTTP status only.
- **Non-breaking** (`@agent-fabric/core`): an empty `REDIS_PASSWORD` or `REDIS_SENTINEL_PASSWORD` is read as unset, so login keeps denying when that Redis is down instead of counting per process. A standalone Redis setting with only a `port` is accepted as localhost on that port, by the settings save and test and by the guarded cache; clearing a saved host or URL without a replacement address is refused with `400` even if a port remains.
- **Non-breaking** (`@agent-fabric/core`): the `ui-gate` catalogue entry names `UI_ENABLED`, the variable that `createUiGate` and `isUiEnabled` read, instead of `AF_UI_ENABLED`.

## 0.4.27 — 2027-01-01

### Removed

- **Breaking** (`@agent-fabric/core` 0.4.27): local API keys revoked or expired more than 7 days ago are deleted automatically and permanently, including ones that are already that old at upgrade. A process that calls `createDbApiKeyStore` purges a minute later and then hourly; `purgeDeadApiKeys(client)` runs it at once. Each deletion writes an `api_key.purge` audit entry (key id, name, owner) in the same transaction; without it the key is kept. Rows with an `af_live_` prefix are never purged. New audit entries whose actor is a key id carry `detail.keyHolder` (name, owner). Existing audit rows are not changed, and refresh tokens are not affected. A service with a foreign key to `api_keys`: with `ON DELETE CASCADE` its rows are deleted at the purge; with a restricting key the API key row is kept.

### Added

- **Breaking** (`@agent-fabric/core` 0.4.27): `ApiKeysPanel` has a search field, a "Show revoked and expired" control (off by default) and "Load more". `ApiKeysApi.list()` gets `{ q, cursor, includeInactive }` and may return `{ items, nextCursor }`; a `list()` that takes no argument and returns an array works as before, without these controls. Code that calls `list()` on a value typed `ApiKeysApi` must now handle both shapes (`apiKeysApi().list()` without an argument still returns an array).
- **Non-breaking** (`@agent-fabric/core`): `ApiKeysPanel` shows a copyable MCP client configuration (`{ "mcpServers": { "<serverName>": { "url": "<origin>/api/mcp", "headers": { "Authorization": "Bearer <placeholder>" } } } }`) by default; `mcp={{ serverName, keyPlaceholder }}` customizes it (defaults `service` and `YOUR_API_KEY`), and `mcp={false}` hides it. A service with its own snippet removes it, or passes `mcp={false}` without an MCP endpoint.
- **Non-breaking** (`@agent-fabric/core` 0.4.27): opt-in `{ strict: true }` on secret detection, text/field/stream redaction and audit writers refuses incomplete credential markers and opaque 40+ character blobs (including 64-hex), while preserving 40-hex Git SHAs and path segments. Default redaction is unchanged.
- **Non-breaking** (`@agent-fabric/core`): new subpath `@agent-fabric/core/config/env` with the env readers (`getEnvOrFile`, `requireEnvOrFile`, `getEnvBool`, `getEnvInt`, `getEnvBoolStrict`, `getEnvIntStrict`). A bundled helper that imports it no longer pulls in `drizzle-orm`.
- **Non-breaking** (`@agent-fabric/verify`): `af-verify --strict-contract` takes `contract.federatedTools` in `af-verify.json`: a list of `{ prefix, reason }` for MCP tools relayed from other services. Matching tools are not linted and are reported as not checked with their count; misnamed own tools still fail, the service's own prefix is refused, and the unknown-field refusal probe uses an own tool only.
- **Non-breaking** (`@agent-fabric/core`): `createInfraSettingsRoutes` takes a `store` and does the masking, allowed values, secret rules, health checks and connection tests itself, so a service drops its own glue. No disk is needed. See [infra-settings](../docs/adoption/infra-settings.md).
- **Non-breaking** (`@agent-fabric/core`): new subpath `@agent-fabric/core/protocol` with `createChatCompletionsHandler`, `createModelsHandler` and `createAgUiHandler` for `/api/v1/chat/completions`, `/api/v1/models`, `/api/ag-ui` and `/api/ag-ui/{mode}`; the service supplies the model or agent callback. (`49cc6efe`)

### Changed

- **Breaking** (`@agent-fabric/core` 0.4.27): `GET /api/keys` returns 50 keys by default (was all) and at most 200, and leaves out revoked and expired keys unless `include=inactive`; new `q` searches name and prefix. Read further pages with `nextCursor`. `ApiKeysPanel` leaves revoked and expired keys out after a reload unless "Show revoked and expired" is on.
- **Breaking** (`@agent-fabric/core`): with `NODE_ENV=production`, SQLite is refused (`createDbClient` names `DATABASE_URL`) and local blob storage is refused at first use (the error names the S3 setting). SQLite and local blobs stay for development and tests. New `assertProductionDatabase()` in `@agent-fabric/core/db` for the start check. Upgrade checklist per service (`NODE_ENV=production`, PostgreSQL, S3 where it stores blobs): [no persistent disk](../docs/adoption/upgrade-no-persistent-disk.md).
- **Breaking** (`@agent-fabric/verify`): the new check `local-state` runs by default and fails on a `VOLUME` line in a service Dockerfile, and when a Dockerfile, compose file, service spec or env example sets `AF_TEST_ALLOW_LOCAL_STATE`.
- **Non-breaking** (`@agent-fabric/core`, `@agent-fabric/verify`): new test-only setting `AF_TEST_ALLOW_LOCAL_STATE` allows SQLite and local blobs in production mode; the service warns at start and `/api/ready` reports `testLocalStateAllowed`. `af-verify` walks set it.
- **Breaking** (`af-template`): no volume and no `DATA_DIR` default in the image, compose file, env example and configuration (`ServiceConfig.dataDir` is removed); the service does not start on SQLite in production.
- **Breaking** (`@agent-fabric/core`): `saveBootstrapConfig` is removed; nothing writes `bootstrap.json` and no saved setting needs a file or a volume. Keep saved infrastructure settings with `createDbInfraStore` (database, encrypted with `APP_ENCRYPTION_KEY`), which imports an existing `bootstrap.json` once. See [infra-settings](../docs/adoption/infra-settings.md).
- **Non-breaking** (`@agent-fabric/core`): the Redis health of `/api/infra-settings` reads `Not configured` for the `memory` backend.
- **Breaking** (`@agent-fabric/core`): `/api/infra-settings` no longer saves database settings (`database`, `postgres`, `dbBackend`: `400`). With `NODE_ENV=production` it neither returns nor tests them and the settings page shows no database card; otherwise the card is read-only and tests the configured connection. `INFRA_CONFIG_LOCKED` now also locks with `1`, `yes` and `on`, and any other value than a boolean is an error. Set the database in the environment.
- **Breaking** (`@agent-fabric/verify`): the new check `settings-sections` runs by default and fails a service with a web interface that lacks a standard settings section or the API route behind it. A locked `unavailable` placeholder, an exception only in the source and `alignment.noPlace` do not excuse it. Add the section and route, or an approved exception (`settingsSections.exceptions`: `id`, `reason`, `approvedBy`) in `af-verify.json`.
- **Non-breaking** (`@agent-fabric/core`, `af-template`): saving Redis settings that cannot work (`standalone` without an address, `sentinel` without valid `host:port` entries, both URL and host) is refused with `400`. Local login no longer fails on unusable, unreadable or unreachable saved Redis settings, and a password saved as empty is no longer replaced by the environment's password.
- **Non-breaking** (`af-template`): serves `/api/infra-settings` and shows the Infrastructure section; Redis settings are saved in the database and apply after a restart.
- **Breaking** (`@agent-fabric/verify`): rule 9 accepts those four addresses and fails a route there that does not use the matching handler of `@agent-fabric/core/protocol`. A service with its own implementation moves to the handler or declares a `rule-9` exception. (`49cc6efe`)
- **Breaking for `af-verify --alignment`** (`@agent-fabric/verify`, `@agent-fabric/core`): entry `sessions` now requires core's SQL session store. A service that signs, reads or hands out sessions without `createSqlSessionStore` fails, as does a `createSessionManager({ … })` call with no `store`, its own session store, or its own session revocation (revoke/denylist functions and revoked-token lists). Replace them with `createSessionManager({ store: createSqlSessionStore(db) })`, or add an approved `sessions` exception naming the files.
- **Breaking** (`@agent-fabric/core`): `standardSettingsSections` requires every standard part (`authentication`, `general`, `preferences`, `apiKeys`, `providers`, `modelRoles`, `agents`, `mcpServers`, `infrastructure`, `audit`) and throws when one is missing; `agents` no longer defaults to `true`. Only `{ exception: { reason, approvedBy } }` leaves a section out. See [upgrade-0.4.26-to-0.4.27](../docs/adoption/upgrade-0.4.26-to-0.4.27.md).
- **Non-breaking** (`af-template`): the settings page passes `agents: true` and shows Infrastructure as a locked section.
- **Breaking** (`@agent-fabric/verify`): the new check `oidc-roles` runs by default and fails a service that uses OIDC and declares no role mapping. Declare `OIDC_ROLE_MAPPING` in the env example or compose file, or pass `access.roleMapping` to sign-in.
- **Breaking** (`@agent-fabric/core`): while OIDC is enabled without a role mapping, `createReadyHandler` answers `200` with `status: 'degraded'` and the failed check `oidc_role_mapping`, so `af-verify --url` fails. Set `OIDC_ROLE_MAPPING`, or give the handler `oidcRoleMapping` when the service passes its own mapping to sign-in. Roles given at sign-in are unchanged.

### Fixed

- **Non-breaking** (`@agent-fabric/core`): guarded fetch frames `DELETE` and `OPTIONS` request bodies (`Transfer-Encoding: chunked` without a `Content-Length`). Remove any workaround for this.
- (`@agent-fabric/core`): `createDbInfraStore.save()` refuses with a clear error when `bootstrap.json` exists, cannot be read or decrypted, and the section being saved has no database value yet, logging the cause without secrets.
- **Non-breaking** (`@agent-fabric/core` 0.4.27): that refusal also holds while other reads run (such as a health check), and `/api/infra-settings` answers it with `400 invalid_request` naming the cause (for example invalid JSON or a missing `APP_ENCRYPTION_KEY`) instead of `503`.
- Template and verify require `playwright-core` exactly `1.60.0` to match shared Chromium browsers. The supplied check rejects another declared or installed version.
- **Non-breaking** (`@agent-fabric/core` 0.4.27): with `{ strict: true }`, a 40+ character opaque value at the end of a sentence is redacted even when a full stop follows it (`secret leaked: <45 characters>.`); a 40-hex Git SHA before a full stop, a path segment and a file name with an extension (`<50 characters>.txt`) stay accepted. Default redaction is unchanged.

## 0.4.26 — 2026-12-31

### Added

- **Non-breaking** (`@agent-fabric/core`): `ApiKeysPanel` accepts `createFields` (text or select fields, type `ApiKeyCreateField`, exported from `@agent-fabric/core/ui`) and an `onCreated(created, extraValues)` callback that receives the created key and the entered values. (`6b1d8725`)
- **Non-breaking** (`@agent-fabric/core`): `McpHandler` returned by `createMcpHandler` and `createLazyMcpGatewayHandler` has `close()`, which stops the webhook resume timers and waits for a running resume round. (`847fd5c4`)

### Fixed

- **Non-breaking** (`@agent-fabric/verify`): the API key of walk step 3 also holds the service's read scopes (`<service>:…:read`), so services whose MCP tools need them no longer answer `tools/list` with no tools. No write, delete, approve or admin scope is added. The step fails before making the key when a tool's read scope cannot be chosen.
- **Non-breaking** (`@agent-fabric/core`): when `ApiKeysPanel`'s `onCreated` callback throws or rejects, the panel shows `Key created, but follow-up failed.` instead of the callback's error message; the created key, one-time secret and list entry remain.
- **Non-breaking** (`@agent-fabric/verify`): API coverage probes no longer time out on endpoints that return a never-ending `text/event-stream`; the stream is cancelled unread and only status and headers are checked. MCP `POST` probes still read the stream. (`ddd9f1b4`)
- **Non-breaking** (`@agent-fabric/core`): SQLite audit stores detect raw Drizzle handles when a production build minifies the dialect constructor name. (`0eba271a`)

## 0.4.25 — 2026-12-30

### Added

- **Non-breaking** (`@agent-fabric/core`, `af-template`): export `UsersView` from `@agent-fabric/core/ui` (replacing the local `code/template/src/components/users-view.tsx` component) and add `playwright-core` to `code/template/package.json` `devDependencies`.

### Fixed

- **Non-breaking** (`@agent-fabric/verify`): `af-verify --only walk` waits for page content instead of an idle network, so pages that hold an event stream (SSE, e.g. `/api/events`) no longer time out.

## 0.4.24 — 2026-12-30

### Added

- **Non-breaking** (`@agent-fabric/core`): `createOidcTestHandler` in `@agent-fabric/core/auth` serves `POST /api/oidc-tests`, and `createInfraSettingsRoutes` in `@agent-fabric/core/config` serves `GET`/`PATCH`/`POST /api/infra-settings` and `POST /api/infra-settings/test`; the new `infra_config_locked` error code is registered. (`5d2dcdb4`, `8f30d4d7`)
- **Non-breaking** (`@agent-fabric/core`): `@agent-fabric/core/cache` now exports `checkRateLimit` and `CheckRateLimitOptions`, wrapping `limiter.check` + `mapRateLimitDecision`. (`da4c917e`, `ca8786e5`)
- **Non-breaking** (`@agent-fabric/core`): `preferencesRoutes` adds `measurementUnits` (`'metric' | 'imperial'`), and `PreferencesPanel` adds a Personalization fieldset. (`5172a95b`, `c32f12cd`)
- **Non-breaking** (`@agent-fabric/core`): `af-verify --strict-ui` enforces `standardSettingsSections` integrity and Next.js `pageMetadata`. (`abc23f7f`, `c7239917`)
- **Non-breaking** (`@agent-fabric/core`): `loadBootstrapConfig`, `resolveBootstrapPath`, and `saveBootstrapConfig` in `@agent-fabric/core/config`. (`add5b9a3`, `9a1f84c5`)
- **Non-breaking** (`@agent-fabric/core`): `toast` helper and `Toaster` in `@agent-fabric/core/ui`, mounted in `ServiceDocument`. (`e7c54195`, `3acb206e`)
- **Non-breaking** (`@agent-fabric/core`): `containsSecret`, `scanTextForSecrets`, `stripInternalPaths`, and `createRedactingTransform` in `@agent-fabric/core/ops`. (`673bbe53`, `152c1543`)
- **Non-breaking** (`@agent-fabric/core`): `serviceNextConfig` factory at `@agent-fabric/core/next/config`. (`d396b03a`, `220dac80`)
- **Non-breaking** (`@agent-fabric/core`): `sanitizeDbError` and `redactDbError` in `@agent-fabric/core/db`. (`7bdca439`, `a9edf8b5`)
- **Non-breaking** (`@agent-fabric/core`): `OAuthConsentView` in `@agent-fabric/core/ui`. (`df64b3e0`, `c9fd8d45`)
- **Non-breaking** (`@agent-fabric/core`): `createJobRunner` and `createIntervalRunner` in `@agent-fabric/core/ops`. (`472a7571`, `7dc40a2c`)
- **Non-breaking** (`@agent-fabric/core`): `createRouteTable` and `defineRoute` in `@agent-fabric/core/ops`. (`475c7a8c`, `b17aa483`)
- **Non-breaking** (`@agent-fabric/core`): `InfrastructurePanel` and `infraSettingsApi` in `@agent-fabric/core/ui`, plus an admin-only `infrastructure` section in `standardSettingsSections`. (`1a0f9527`, `37387de0`)

### Fixed

- **Non-breaking** (`@agent-fabric/core`): declare `AF_BOOTSTRAP_PATH`, `HOME`, and `XDG_CONFIG_HOME` in `coreEnv` and account for five optional catalogue rights in `code/template/af-verify.json`. (`e0b65dbd`, `f0334fc4`)
- **Non-breaking** (`@agent-fabric/core`): `saveBootstrapConfig` preserves existing parent directory permissions, job/interval runners guard throwing `onError` hooks, and `job.error` sanitizes internal paths and database errors. (`866d2ae8`, `2651c6e0`)
- **Non-breaking** (`@agent-fabric/verify`): `--strict-ui` `pageMetadata` enforcement applies to Next.js subpages (`app/**/page.*`) and exempts the root start page (`app/page.*`). (`abc23f7f`, PM fix)

## 0.4.23 — 2026-12-30

### Added

- **Non-breaking** (`@agent-fabric/core`): `authenticateApiKey` (`ApiKeyAuthOptions`) in `@agent-fabric/core/auth` accepts an optional `scopeMatcher` (`McpScopeMatcher | McpScopeMatcherOptions`) for `requiredScopes` checks (`8ed745ee`).
- **Non-breaking** (`@agent-fabric/core`): `@agent-fabric/core/cache` adds `createMemoizedCache` and dynamic `client`/`keyPrefix` getters in `createCache`, `SubscribeChannelOptions.disconnectOnUnsubscribe`, `AsyncRateLimitDecision.degraded` and `mapRateLimitDecision`, and `CreateLockOptions.allowWhenNoClient` (`25115ed9`).
- **Non-breaking** (`@agent-fabric/core`): `@agent-fabric/core/db` accepts `'standalone'` as a cache backend in `assertHaTopology`, exports `findSslAddressParams`, and adds `borrowDbClient` (`2ddea9a9`).
- **Non-breaking** (`@agent-fabric/core`): `@agent-fabric/core/auth` adds `createLocalAuthHelpers` for service migration/bootstrap hooks, dynamic OIDC config (`getOidcConfig`), and API-key admin-scope gating on local-users routes (`6c00feb4`).

## 0.4.22 — 2026-12-30

### Added

- **Non-breaking** (`@agent-fabric/core`): `createOidcHandlers` (`OidcHandlersOptions`) in `@agent-fabric/core/auth` adds `txData`, `maxInvalidStateRestarts` (default `0`), and `onInvalidState` for signed transaction metadata and bounded restart/handling of expired or mismatched OIDC state. (`497dc725`)
- **Non-breaking** (`@agent-fabric/core`): `authenticateApiKey` (`ApiKeyAuthOptions`) in `@agent-fabric/core/auth` adds `requiredScopes` (returning `403 insufficient_scope` before rate-limit checks and `touchLastUsed`), `extraLocalGrants`, and `mapResult`; `ApiKeyRejectionReason` adds `'insufficient_scope'`, and `grantMode: 'additive'` now also puts local record grants into `scopes`. (`66ebf6d1`, `3b8410b0`)

### Fixed

- **Non-breaking** (`@agent-fabric/core`): `createLogoutHandler` (`LogoutHandlerOptions`) in `@agent-fabric/core/auth` adds `storeRevocationErrorCode` (default `'service_unavailable'`) for `503` store revocation errors, and `ReadSessionOptions<T>.mapUser` in `readSession` widens to `T | null | Promise<T | null>`. (`ae5936a2`)

## 0.4.21 — 2026-12-30

### Added

- **Non-breaking** (`@agent-fabric/core`): `onCapacity: 'evict' | 'deny'` on `CreateRateLimiterOptions` in `@agent-fabric/core/cache` to deny new unseen keys at `maxKeys` capacity without evicting live request windows. (`4a9182d9`)
- **Non-breaking** (`@agent-fabric/core`): `createDbSingleton` (`CreateDbSingletonOptions`, `DbSingleton`) and `PgPoolOptions.allowExitOnIdle` in `@agent-fabric/core/db`. (`9e3f82d7`)
- **Non-breaking** (`@agent-fabric/core`): `authenticateCoreRouteActor` (`AuthenticateCoreRouteActorOptions`) dual-auth helper in `@agent-fabric/core/auth`. (`e13263b2`)
- **Non-breaking** (`@agent-fabric/core`): `assertProductionAuthSecrets` and `resolveSessionSecret` (`ResolveSessionSecretOptions`) in `@agent-fabric/core/auth` so production fails closed on missing, blank, or placeholder `AUTH_SESSION_SECRET`. (`3ba3d57f`)
- **Non-breaking** (`@agent-fabric/core`): `buildAuditRow` and a `listAudit` `allTenants` option in `@agent-fabric/core/db`. (`67376ec9`)
- **Non-breaking** (`@agent-fabric/core`): `SessionActor`, `SYSTEM_ADMIN_ACTOR`, and `actorFromAuth` in `@agent-fabric/core/auth`. (`063ba07c`)
- **Non-breaking** (`@agent-fabric/core`): `readSession` in `core/auth`, an `AuditEntryInput.details` alias in `core/db`, and `McpLiveClient.callToolJson` in `core/mcp`. (`f25ba553`)
- **Non-breaking** (`@agent-fabric/core`): `SecurityHeadersPathOverride` accepts `csp: null` and `referrerPolicy: null` to omit those headers for a path. (`353ed605`)

### Fixed

- **Non-breaking** (`@agent-fabric/verify`): `af-verify` R06 no longer false-positives on route re-exports and env descriptions. (`4b354a18`)

## 0.4.20 — 2026-12-29

### Fixed

- **Non-breaking** (`@agent-fabric/verify`): the `af-verify` source walkers skip `.venv`, `venv`, and `__pycache__` directories. (`b1b7ab81`)
- **Behavior change** (`@agent-fabric/verify`): `af-verify-adapter` validation requires every runtime export to re-export or delegate to `@agent-fabric/core`, and enforces a 20-statement budget (`MAX_ADAPTER_STATEMENTS`) beside the 50-line budget; literal Next.js route segment config is allowed. (`4e8c7234`)
- **Non-breaking** (`@agent-fabric/verify`, `af-template`): repo rule 11 allows extra `.yml`/`.yaml` workflows beside an unchanged `.github/workflows/ci.yml`; the template `eslint.config.mjs` ignores `**/.venv/`. (`60ee588e`)

## 0.4.19 — 2026-12-29

### Added

- **Non-breaking** (`@agent-fabric/core`): `buildSecurityHeaders` and `applySecurityHeaders` in `@agent-fabric/core/ops` accept `referrerPolicy`, `pathname`, and `pathOverrides` (`SecurityHeadersPathOverride`) for exact and `/*` prefix header overrides. (`4e246c4f`)
- **Non-breaking** (`@agent-fabric/core`): `authenticateActor` and `authenticateApiKey` in `@agent-fabric/core/auth` accept `resolveAfKey` (`AfKeyResolver`) for in-process `af_live_*` key resolution without HTTP self-introspection. (`c5b86245`)
- **Non-breaking** (`@agent-fabric/verify`): `af-verify.json` supports a `processes` array (`[{ entry, env }]`) so a package-free second process with its own env reader and `envContract` passes `env-read`, `env-docs`, `env-readers`, and `env-contract`. (`b14233da`)
- **Non-breaking** (`@agent-fabric/core`): add `@agent-fabric/core/secrets/token` subpath (`signHmacToken`, `verifyHmacToken`, `signPayload`, `verifyPayload`, `timingSafeEqualString`) which imports only `node:crypto`, so a proxy bundle can inline it without core's dependencies. An unbundled process without `node_modules` cannot import it, and `af-verify` refuses the import in a process declared in `processes`, so this alone does not let `af-agnt` or `af-orch` drop the `secret-encryption` exception; see the core README. (`98d208f4`)
- **Non-breaking** (`@agent-fabric/core`): `LazySkillEntry`, `buildLazySkill`, `getCatalogEntry`, and `createSkillProvider` in `@agent-fabric/core/mcp` accept namespaced `<svc>/<name>` skill names, served at `skill://<svc>/<name>/SKILL.md`; the SEP-2640 frontmatter `name` remains `<name>`. (`4ef2f809`)
- **Non-breaking** (`@agent-fabric/core`, `@agent-fabric/verify`): `pageMetadata(pageName, { service })` in `@agent-fabric/core/icons` returns `{ title: { absolute: '<Page> - <service>' } }` for the root `page.tsx`; `custom-page-title` accepts it. (`e30bf102`)

### Fixed

- **Non-breaking**: `@agent-fabric/verify` `custom-login-view` no longer flags settings credential forms (e.g. `new-password` / secret hints outside sign-in contexts); added real-shape tests for `af-msgs` and `af-keys`. (`f30421d6`)
- **Non-breaking** (`tests`): widen `roleSettings.test.ts` stream idle-timeout test margins for loaded hosts. (`6a1cf55b`)
- **Non-breaking** (`tests`): use a per-schema `lockKey` in `migrate.test.ts` to avoid PostgreSQL advisory-lock contention. (`1484bbeb`)

## 0.4.18 — 2026-12-29

### Added

- **Non-breaking** (`@agent-fabric/core`): `LocalStorageProvider` and `S3StorageProvider` in `@agent-fabric/core/storage` add `putObjectStream` and `getObjectStream` for large objects (optional on `BlobStorageProvider`). S3 needs `contentLength` for non-file streams and is limited to one 5 GiB `PutObject`.
- **Non-breaking** (`@agent-fabric/core`): `upsertOidcUser(db, input)` in `@agent-fabric/core/auth` creates or updates the `users` row of `(issuer, oidc_subject)` in one statement on PostgreSQL and SQLite, so concurrent first sign-ins make one row; `createOidcHandlers` accepts `db` (or `upsertUser`) to call it on every sign-in. Services can replace their own select-then-insert with it. An email that another row of the tenant holds is not stored (`emailConflict`), and rows are never matched by email or without an issuer.
- **Behavior change** (`af-template`): OIDC sign-in records the user in `users`, and refuses a user whose row has `is_active = false` with `403 access_denied`.
- **Non-breaking** (`@agent-fabric/core`): `withAdvisoryLock` and `acquireAdvisoryLock` in `@agent-fabric/core/db` serialize critical sections with a transaction-scoped lock (`pg_advisory_xact_lock` on PostgreSQL, the client's transaction queue on SQLite), so services need no `pg_advisory_lock` SQL.
- **Non-breaking** (`@agent-fabric/core`, `af-template`): add canonical `resolvePublicUrl` in `@agent-fabric/core/auth` (preferring `PUBLIC_URL`, honouring `X-Forwarded-Host`/`Host`/`X-Forwarded-Proto` only when `TRUST_PROXY` trusts the proxy, and failing closed on untrusted or malformed headers/config); wire `createOidcHandlers` and `af-template` config/auth to use it.
- **Non-breaking** (`@agent-fabric/core`): `authenticateActor` (API key or session to one `Actor`) and `checkCsrf` (403 `Response` or `null`) in `core/auth`, and `createAuditRecorder` (audit writes that never fail the request) in `core/db`. The template uses all three.
- **Non-breaking** (`@agent-fabric/core`): `LoginPage` and `loginErrorMessage` in `@agent-fabric/core/ui` are the canonical sign-in page over `/api/auth/login` and `/api/auth/oidc/login`; `createOidcRoutes` in `@agent-fabric/core/auth` mounts the OIDC routes (`403 oidc_disabled`, error-page redirect on setup failure). (3cc30878)
- **Non-breaking** (`@agent-fabric/core`): `createOidcHandlers` accepts `providerLogout` to also end the provider session (RP-initiated logout); `SuiteShell` follows the `redirectTo` it answers to a `fetch`. (3cc30878)
- **Non-breaking** (`@agent-fabric/verify`): the `adapters` check reports own OIDC discovery or OIDC client libraries (`R26`; error with `--strict-adapters`); the `ui` check reports own sign-in views (`custom-login-view`; warning, error with `--strict-ui`). (3cc30878)
- **Non-breaking** (`@agent-fabric/core`): `createCatchAllRoute` mounts one request router, such as `createLocalUsersRouter`, as `GET`, `POST`, `PUT`, `PATCH` and `DELETE` of a Next.js catch-all route.
- **Non-breaking** (`@agent-fabric/verify`): the `adapters` check warns when a service hashes with `scrypt` itself or defines its own session store, whatever the file is named; `--strict-adapters` fails on them. Exempt a file that uses `scrypt` for another purpose under `adapters.exceptions` in `af-verify.json`.

### Changed

- **Non-breaking** (`@agent-fabric/verify`): `adapters` check now uses path-agnostic AST, import, and behavioural detection for R01-R25 copies, password hashing (`scrypt`, `pbkdf2`, `bcrypt`, `argon2`), and session lifecycle code, and requires `af-verify-adapter` files to re-export or delegate to `@agent-fabric/core` in the AST rather than accepting unused core imports.

- **Non-breaking** (`@agent-fabric/verify`): `ui` Tailwind token checks now inspect JSX `className`/`cx`/`cn` AST instead of raw source lines, `contract` `logging` checks use a browser call-graph to allow client-only helpers without `'use client'`, and `contract` compose/doc checks use YAML structure, all markdown files, and a service-image allowlist instead of filename/image blocklist regexes.
- **Non-breaking** (`@agent-fabric/verify`): `ui` checks now use TypeScript AST/import detection instead of filename-only or literal-string matching for custom login views (`<form>` + password input), strict layout-imported CSS files, `@agent-fabric/core` `Sidebar` imports, and custom `<aside>`/`<nav>` chrome components.
- **Behavior change** (`@agent-fabric/core`, `@agent-fabric/core/testing`): `createAfKeysClient` / `AfKeysTriStateClient` now authenticate introspection with per-service credentials (`introspectToken` or `serviceTokens[service]`) and no longer send a self-declared `service` in `POST /api/keys/introspect` request bodies; `fakeAfKeys` adds `issueIntrospectToken(service)` / `serviceTokens`, enforces caller-service scoping on both token and `keyId` lookups, and rejects self-declared `body.service`.
- **Non-breaking** (`@agent-fabric/core`): `createSkillProvider` (`@agent-fabric/core/mcp`) now accepts `source` (`LazySkillSource`: `load(context)`, `readFile(skillName, filePath, context)`, `onRead?`) and `onRead?` (`SkillReadEvent`) for per-caller lazy skill resolution, `size`/`sha256` catalog metadata without eager body loads, and read hooks.
- **Breaking** (`@agent-fabric/verify`): the opt-in `adapters` check now requires `src/lib/auth/{apiKeyRoutes,csrf,mode,actor,audit,auditRoutes}.ts` and `src/lib/db/audit.ts` to be thin `af-verify-adapter` files, and reports more private copies of API key routes, CSRF guards, auth mode, actor and audit code (warnings, errors with `--strict-adapters`). Upgrade: replace each reported file with core imports or a ≤50-line adapter, or add an `adapters.exceptions` entry with a reason in `af-verify.json`.
- **Breaking** (`@agent-fabric/verify`): `af-verify` now enables `--strict-ui`, `--strict-ui-tokens`, `--strict-adapters`, `--strict-repo`, and `--strict-contract` by default so services only list explicit exceptions in `af-verify.json` (or pass `--skip ui,contract,repo` while migrating). (67fa952c)
- **Behavior change** (`@agent-fabric/core`): `createOidcHandlers().logout` answers `403` to a cross-origin POST. When the app is served from an origin that differs from `publicUrl` and the request host, fix `publicUrl`. (3cc30878)
- **Behavior change** (`@agent-fabric/core`): with `paths.error` set, `createOidcHandlers().login` redirects to it with `error=provider_unavailable` instead of answering `502` JSON. (3cc30878)
- **Non-breaking** (`af-template`): the sign-in page renders core's `LoginPage` (`login-view.tsx` is removed) and the OIDC login/callback routes are one-line adapters over `createOidcRoutes`. To adopt, copy both and drop your own sign-in view. (3cc30878)
- **Non-breaking** (`@agent-fabric/core`, `@agent-fabric/verify`): export `@agent-fabric/core/styles` alongside `./styles.css` with all shared accent, status, typography, and radius CSS variables in `styles.css`, and enforce `invalid-globals-css` and `ring-offset-*` `raw-tailwind-color` checks in `af-verify` `ui`. (`ff82e0e8`)
- **Non-breaking** (`af-template`): the four `/api/auth/local-users` route files are now one, `src/app/api/auth/local-users/[[...path]]/route.ts`. URLs and answers for the documented methods are unchanged; methods the router does not take on `/:id`, `/password` and `/:id/reset-password` still answer `405`. A service that copies the change deletes its four old route files.

### Fixed

- **Non-breaking** (`@agent-fabric/verify`): `scrub` no longer flags `.env[.mode].local` ignore patterns in `.gitignore` and `.dockerignore` as `internal-domain` (`a64f9f49`); `adapters` R10 no longer flags ordinary `drizzle-orm` query helpers (`eq`, `and`) and schema builders as direct DB drivers, and R02 only flags declared session stores/lifecycles (`47fcc88e`); `alignment` excludes OpenAPI `route()` documentation tables from own route handlers and detects Next.js `{ key, value }` security header arrays (`ff3c1868`); `ui` no longer flags non-login secret/token forms as `custom-login-view` or content `<aside>` elements as `custom-chrome-component` (`f3c44124`).

- **Non-breaking** (`@agent-fabric/verify`): replace literal-string `alignment.ts` detectors for DB/SQL (`drizzle-kit migrate`, `pg_advisory_*`, custom migration tables, `BEGIN`/`COMMIT`/`ROLLBACK`), headers/secrets (`x-tenant-id`, `x-forwarded-for`, `change-me`, CSP/HSTS, `x-vault-token`), and endpoints/services (`/introspect`, `/v1/traces`, `/rerank`, `/audio/*`, `presidio`) with AST call-context checks (`db.query`/`execute` + `package.json` scripts, `headers.get`/`req.headers`/header maps + comparisons, and `fetch`/HTTP-client call sites + `!declaresRoute`).
- **Non-breaking** (`@agent-fabric/verify`): replace filename-only and literal-string `alignment.ts` detectors for `ROUTES`, `FILES`, SSE `readsDone`/`ReadableStream`, and webhooks with AST/behavioural checks (Pages Router/Express/Hono route handler + core delegation check, `TEST_PATH_RE` exclusion + OpenAPI JSON schema / UI primitive AST detection, `getReader()`+`TextDecoder`+`data:` SSE parsing, and `createHmac`+`fetch` detection).
- **Non-breaking** (`@agent-fabric/verify`): harden `scrub` against extension-skip, tracked-directory, and ignore-marker/placeholder evasion: scan all non-binary, non-lockfile files; use `git ls-files` inside git repositories so tracked files under `build/`, `out/`, and `work/` are scanned; require a `>=8`-character reason on `af-verify-scrub-ignore` outside test files; and tighten `PLACEHOLDER_RE` so real secrets containing `xxx`, `your-`, or `example` are not exempted.
- **Non-breaking** (`tests`): replace wall-clock elapsed-time assertions in `packages/core/test/ai/text.test.ts` with deterministic `Tiktoken.prototype.encode` piece-length checks, and stub `authenticateLocalUser` in `template/test/auth-routes.test.ts` (`CORE-028`) to avoid 25 real `scrypt` hashes on loaded hosts.
- **Non-breaking** (`@agent-fabric/core`): the alignment check counts `rights-and-audit-contract` as used when a service imports `authenticateActor` or `createAuditRecorder`, so `af-template` passes it again. (57dad204)
- **Non-breaking** (`@agent-fabric/core`): `ActivityList` subscribes to named `activity` SSE frames by default and accepts `eventTypes` to subscribe to custom named SSE events (such as `task.claimed`).
- **Non-breaking** (`tests`): tests no longer time out on a loaded host. The template runs at most 4 vitest workers; `testTimeout` and `hookTimeout` are `60_000` in the template and every package. (7e45f166)
- **Non-breaking** (`@agent-fabric/core`, `@agent-fabric/verify`): remove `everyService: true` from `model-specialists` and `models-rerank` in the contract catalogue so Node services without OCR/speech or TypeScript reranking can answer them with `alignment.noPlace` and a reason. (3285a643)
- **Behavior change** (`@agent-fabric/core`): local sign-in no longer succeeds when the user store fails while re-checking for a concurrent password change or deactivation during a password rehash; `authenticateLocalUser` rejects and `createLocalLoginHandler` answers 503. A failed hash write alone still signs in. (eeb48c1f)
- **Behavior change** (`@agent-fabric/core`): `createRedisSessionStore` `create` rejects, and removes the session, when its Redis transaction is aborted or a command in it fails. Before, it could issue a session that `revokeSubject` did not find. (eeb48c1f)
- **Behavior change** (`@agent-fabric/core`): the `logout` handler of `createOidcHandlers` answers `403 csrf_rejected`, without revoking the session or clearing cookies, to a cross-site POST and to a POST with cookies but no `Origin`, `Sec-Fetch-Site` or `Referer`. Upgrade: a script or other non-browser client that signs out with a session cookie sends `Origin: <public URL>`; a front end on another origin is listed in the new `csrf.allowedOrigins` option.

- **Behavior change** (`@agent-fabric/core`): `ThemeProvider` (and so `ServiceDocument`) asks `GET /api/auth/session` before it reads or saves the theme in the user's preferences, so a signed-out page such as `/login` no longer logs a `401` from `/api/user/preferences`. A service without `/api/auth/session` keeps the theme in the browser only.

## 0.4.17 — 2026-12-29

### Changed

- **Non-breaking** (`@agent-fabric/verify`): `adapters` check now uses path-agnostic AST, import, and behavioural detection for R01-R25 copies, password hashing (`scrypt`, `pbkdf2`, `bcrypt`, `argon2`), and session lifecycle code, and requires `af-verify-adapter` files to re-export or delegate to `@agent-fabric/core` in the AST rather than accepting unused core imports.

- **Breaking** (`@agent-fabric/core`): core supplies the suite font. `styles.css` declares Montserrat from files in `dist/fonts`, and the Tailwind `font-sans` stack no longer reads `--font-montserrat`. Upgrade: remove the `next/font` `Montserrat` load and `fontClassName` from the root layout, and keep `@import '@agent-fabric/core/styles.css'` in `globals.css`.
- **Behavior change** (`@agent-fabric/core`): rendered from a server component, `ServiceShell` shows the version `/api/health` reports (`resolveVersion()`, through the new `react-server` export of `@agent-fabric/core/next`) in place of `service.version`. Upgrade: remove `version` from `ServiceShell` and `createHealthHandler`, and render `ServiceShell` from a server component.
- **Breaking** (`@agent-fabric/verify`): the default gate has a new check, `supplied`. It fails on a service's own font load, on a `version` given to `ServiceShell` or `createHealthHandler`, on a client component that renders `ServiceShell`, and on `@agent-fabric/verify` or `@agent-fabric/models` at another version than `@agent-fabric/core`. A repair on the same core keeps the same versions.
- **Behavior change** (`@agent-fabric/core`, `@agent-fabric/verify`, `af-template`): `serviceMetadata(slug, { description? })` now sets `title: { default: slug, template: '%s - <slug>' }` without custom `title` overrides, adds `pageMetadata(pageName, { description? })` and `formatPageTitle(slug, pageName?)` for canonical `<service>` / `<Page> - <service>` page titles, updates `af-template` sub-pages to use `pageMetadata`, and makes `af-verify` fail on custom `metadata.title` or `<title>` tags. (`86a01edc`)
- **Behavior change** (`@agent-fabric/core`): outgoing calls to private and loopback addresses are now allowed when `OUTBOUND_ALLOW_PRIVATE` is unset, in `safeFetch`, `createGuardedFetch`, `sendWebhook`, `isDeliverableUrl` and the MCP client and registry. Metadata and link-local addresses stay refused. **To keep the old blocking**, set `OUTBOUND_ALLOW_PRIVATE=false` (list exceptions in `OUTBOUND_ALLOWED_HOSTS`), or pass `egress: 'public'` for user-supplied URLs. `SCRAPER_ALLOW_INTERNAL_URLS` and `SCRAPER_ALLOWED_INTERNAL_HOSTS` still work while the `OUTBOUND_` names are unset.

### Added

- **Non-breaking** (`@agent-fabric/core`): runtime settings `outbound.allowPrivate` and `outbound.allowedHosts` (`outboundSettingsDefinition`, `setOutboundSettingsProvider`, `configManagerOutboundSettings`), applied without a restart; settings fields accept `envAliases`. The template shows them in Settings and `/api/settings`. An existing service adds the definition to its settings schema and registers the provider at start, as `template/src/lib/settings.ts` and `boot.ts` do. `createMcpClient` accepts `env`.
- **Non-breaking** (`@agent-fabric/core`): add `introspectByKeyId` on `AfKeysTriStateClient` and `createAfKeysWebhookAllowedCheck` for SEP-3415 webhook `isStillAllowed` rechecks of `af_live_*` subscribers. (`3a8566e2`)

### Fixed

- **Non-breaking** (`@agent-fabric/core`): collapse secondary Local Users columns on narrow viewports in `LocalUsersPanel` (`4aab2bc7`).
- **Non-breaking** (`release`): `release.mjs` `check` now matches the tag against every non-private workspace package version, and both `check` and `publish` fail when no unpublished package remains. (bfb10a0b)

## 0.4.16 — 2026-12-29

### Fixed

- **Behavior change** (`@agent-fabric/core`): `createLocalUsersRouter` answers 409 `last_active_admin` to any update that would disable or demote the tenant's last active admin, including from API-key and OIDC admins and under concurrent requests; an active env break-glass admin counts. Custom stores can implement `updateUserKeepingAdmin` to make the check atomic across processes; without it the check is serialized per process, and a store with no `listUsers` gets 501 for these updates.

## 0.4.15 — 2026-12-29

- 0.4.14 was tagged but never published.

## 0.4.14 — 2026-12-29

### Added

- **Non-breaking** (`@agent-fabric/core`): add unique index `users_issuer_oidc_subject_key` on `users(issuer, oidc_subject)` across SQLite and PostgreSQL via `0024_users_identity_key` and `convertTable`; existing duplicate identity rows are preserved with `#duplicate-user:<id>` appended to `issuer`. (`a63942fc`)
- **Non-breaking** (`@agent-fabric/core`): `createApiKeyRoutes` accepts `scopeRules` (`ApiKeyScopeRule`, for dynamic scopes such as `scope:<key>`) and `defaultScopes` on key creation, failing closed by default. (`a512ce75`)

### Fixed

- **Non-breaking** (`af-template`): increase Docker `HEALTHCHECK --start-period` from `20s` to `120s` so long upgrade migrations can complete before health checks begin failing. (PM fix)

## 0.4.13 — 2026-12-29

### Added

- **Non-breaking** (`@agent-fabric/core`): `fullTextMigrations` accepts an optional SQLite FTS5 `tokenizer` (rebuilding an existing index when it differs), and `searchFullText` accepts `matchMode: 'any' | 'all'` (default `'all'`). (`d422a22b`)
- **Non-breaking** (`@agent-fabric/core`): `A2aTaskOperations.subscribeToTask` supports A2A v1.0.0 `SubscribeToTask` SSE streaming in `createA2aHandler`. (`927440e6`)
- **Non-breaking** (`@agent-fabric/core`): `LintableMcpTool`, `McpToolDefinition`, and `LazyMcpCatalogTool` accept per-tool `lint: { ignore: readonly McpRule[] }` (`McpToolLintOptions`) to suppress specific contract lint rules for that tool. (`0a8491a7`)
- **Non-breaking** (`@agent-fabric/core`): `withMigrationLock(client, lockKey, fn)` in `@agent-fabric/core/db` holds a named PostgreSQL advisory lock across caller schema-upgrade steps, including nested `runAdvisoryMigrations` on the same pool and `lockKey` without deadlock. (`fdea8e77`)
- **Non-breaking** (`@agent-fabric/core`): `withKeyedWriteLock(client, key, fn, { timeoutMs })` in `@agent-fabric/core/db` holds a per-record PostgreSQL advisory lock across processes and replicas (default `timeoutMs` 30000 ms, `0`/`Infinity` unlimited, throws `KeyedWriteLockTimeoutError`; SQLite uses a process-local mutex and ignores `timeoutMs`). (`6430bdf7`)

### Fixed

- **Non-breaking** (`@agent-fabric/verify`): `af-verify --alignment` `ai-client` recognises OpenAPI `route()` declarations in `declaresRoute`. (`9e4b7875`)

## 0.4.12 — 2026-12-29

### Added

- **Non-breaking** (`@agent-fabric/core`): add `LOG_LEVEL`, `PGHOST` (declared-only) and `MCP_MAX_OUTPUT_CHARS` (integer, default `24000`, minimum `200`) to `coreEnv`; `createLogger` defaults `level` to `process.env.LOG_LEVEL` (else `'info'`) and `createMcpHandler` / `createLazyMcpGatewayHandler` default `maxOutputChars` to `MCP_MAX_OUTPUT_CHARS`. (`3192da20`)
- **Non-breaking** (`@agent-fabric/core`): `createDbClient` accepts optional `pgSchema` and `sqliteSchema` service Drizzle schemas, merging them with core's schema on `db`, `readDb`, and `withTransaction` (typed on `DbClient<TPgSchema, TSqliteSchema>`) and throwing if a service schema reuses a core schema key. (`498f2aab`)
- **Non-breaking** (`@agent-fabric/models`): `RerankerClient` adds opt-in `raceFreeTargets` (race all currently free targets, first success wins), `maxQueue` (bounded waiting calls, failing open with `reason: 'busy'`), `queueMs` (per-wait timeout), and prompt caller `AbortSignal` cancellation. (`56d07e8b`)

### Fixed

- **Non-breaking** (`@agent-fabric/verify`): `af-verify --alignment` narrows the `hand-drawn service SVGs` detector to icon-sized `<svg>` elements (literal `viewBox` or `width`/`height` up to `128`) containing a literal `<path d="...">`, ignoring data-drawn SVG charts. (`4ade5dfb`)
- **Non-breaking** (`@agent-fabric/verify`): `af-verify --alignment` `ai-client` flags only client use of `/v1/models` and SSE `[DONE]`, exempting a service's own OpenAI-compatible route declarations and handlers. (`f0119f8d`)
- **Non-breaking** (`@agent-fabric/verify`): `af-verify --only walk --api` dynamically selects a writable, non-locked, non-`adminOnly`, non-secret integer setting from `GET /api/settings` and restores its previous value instead of hardcoding `agent.decisions.retentionDays`. (`cb1d3d38`)

## 0.4.11 — 2026-12-29

### Added

- **Non-breaking** (`@agent-fabric/core`): settings can be marked `adminOnly`: changing or removing them needs the admin role, `*` or `<service>:admin`; the settings right alone gets 403 and nothing in the request is saved. (`core-1010`)

## 0.4.10 — 2026-12-29

### Added

- **Non-breaking** (`@agent-fabric/core`): `ApiKeysPanel` adds `Created` and sortable `Last used` columns to the key list, displaying `Never` when a key has not been used. (`core-1002`)
- **Non-breaking** (`@agent-fabric/core`): add `mayConfigureService` in `contract/rights.ts` and optional `service?: string` to `createSettingsRoutes`, `createAgentDefinitionRoutes`, and `createAssistantRoutes` so rights covering `<service>:config:write` are accepted alongside `admin`. (`core-1007`)
- **Non-breaking** (`@agent-fabric/core`, `@agent-fabric/models`): export `mayConfigureService` from `@agent-fabric/core/contract` and add optional `service?: string` to `createProviderRoutes`, `createModelRoleRoutes`, and `createMcpServerRoutes` so rights covering `<service>:config:write` are accepted. (`core-1008`)
- **Non-breaking** (`@agent-fabric/core`): add optional `service?: string` to `createLocalUsersRouter`, `createApiKeyRoutes`, and `createAuditRoutes` so `<service>:admin` (or `*`) scopes/grants count as admin. (`core-1009`)
- **Non-breaking** (`af-template`): forward `result.scopes` in `authorizeActor` (`src/lib/admin.ts`) and pass `service: config.service.replace(/^af-/, '')` (`'template'`) to all nine route creators. (`f51b38df`)

### Fixed

- **Non-breaking** (`@agent-fabric/verify`): `af-verify --strict-db` (`inspectSqlite`) counts parentheses while skipping single-quoted text to read each `CHECK (...)` expression in full. (`core-1003`)
- **Non-breaking** (`@agent-fabric/verify`): `af-verify --alignment` restricts the `async-mutex around sqlite` detector to files that also have a runtime database import (`better-sqlite3`, `.../db`, `.../db/client`, or `.../db/index`). (`core-1004`)
- **Non-breaking** (`af-template`): gate `/` and `/users` with `AuthGate` and omit `ServiceShell` when signed out. (`core-1005`)
- **Non-breaking** (`@agent-fabric/verify`): `af-verify --strict-repo` rule 9 accepts `/api/a2a` (exact path, with no further segments) as a core-owned route. (`core-1006`)

## 0.4.9 — 2026-12-28

### Added

- **Non-breaking** (`@agent-fabric/core`): `createMcpClient` takes `resolve` (used by every address check, under the `egress` rules) and `clientInfo`, and the client has `request(method, params?, { signal })` for methods without a function of their own, such as `skills/get`. A service with its own class that implements `McpLiveClient` must add `request`. (`core-999`)

### Changed

- **Non-breaking** (`@agent-fabric/verify`): `adapters` check now uses path-agnostic AST, import, and behavioural detection for R01-R25 copies, password hashing (`scrypt`, `pbkdf2`, `bcrypt`, `argon2`), and session lifecycle code, and requires `af-verify-adapter` files to re-export or delegate to `@agent-fabric/core` in the AST rather than accepting unused core imports.

- **Breaking** (`@agent-fabric/core`): `lintTools` now checks tool `scopes` against `rightsContract` instead of `mcpContract.scopeLevels` (removed): `<short>:<level>` (`mcpContract.scopeLevels`) -> `<short>:<thing>:<verb>` with a verb from `rightVerbs` (`read`, `write`, `delete`, `run`, `approve`) or `<short>:admin`. Rule `annotations` now reads the verb from the last segment: `write`, `delete`, `run` and `approve` are not read-only, while only `read` is. (`core-1001`)

### Fixed

- **Non-breaking** (`@agent-fabric/core`): `createMcpClient` reaches an older MCP server that answers 404 to `server/discover`: it goes on to `initialize` instead of failing with the 404. (`core-1000`)

## 0.4.8 — 2026-12-28

### Added

- **Non-breaking** (`@agent-fabric/verify`): `af-verify --alignment` reports a service that uses `createOidcHandlers` and does not answer `/api/auth/oidc/login`, `/api/auth/oidc/callback` or `/api/auth/oidc/logout`, as a route file, a catch-all, or in the source of its own start program (`walk.start`); an approved exception for `oidc-sso` answers it. A service with sign-on under other addresses now fails the check. (`core-997`)
- **Non-breaking** (`@agent-fabric/core`): `ApiKeysPanel` accepts and shows requests-per-minute limits; revoked keys can be permanently deleted after confirmation using `DELETE /api/keys/:id?permanent=true` with optional `store.delete`, the same rights as revoke, and `api_key.delete` audit events. (`core-992`)
- **Non-breaking** (`@agent-fabric/core`): `createGuardedCache` in `@agent-fabric/core/cache` adds `invalidate(event)` and `subscribe(handler)` with `keysFor(event)` (exact keys, prefixes via `SCAN` + `DEL`, or full sweep), queuing pending invalidations across Redis outages and flushing them before any `get`, collapsing > 64 queued events into a single full sweep. (`core-996`)
- **Non-breaking** (`@agent-fabric/core`): `createGuardedCache` in `@agent-fabric/core/cache` provides fail-open `get`, `set`, `del`, `countInWindow`, `probe`, and `close` with per-operation deadlines (default 250 ms), independent cache and counter circuit breakers (default 5 s), and `probe` bypass for readiness recovery. (`core-995`)
- **Non-breaking** (`@agent-fabric/core`, `af-template`): `installDrain` in `@agent-fabric/core/ops` marks HTTP keep-alive responses `Connection: close` from `SIGTERM` on, closes connections that become idle afterwards, and ignores repeat calls; `af-template` installs it in `src/instrumentation.ts`. (`core-993`)

### Changed

- **Non-breaking** (`@agent-fabric/verify`): `adapters` check now uses path-agnostic AST, import, and behavioural detection for R01-R25 copies, password hashing (`scrypt`, `pbkdf2`, `bcrypt`, `argon2`), and session lifecycle code, and requires `af-verify-adapter` files to re-export or delegate to `@agent-fabric/core` in the AST rather than accepting unused core imports.

- **Breaking** (`@agent-fabric/core`): `assertSecrets` and `validateSecret` refuse a secret that merely contains a placeholder fragment (`change-me`, `changeme`, `change_me`, `replace-me`, `replace_me`, `replaceme`, `placeholder`, in any case), so a service that used a value like `my-change-me-secret-123` may now be refused at start; the message names the setting, never the value. (`core-994`)
- **Breaking** (`@agent-fabric/core`): a failed migration step now names itself: `runAdvisoryMigrations` throws `MigrationError` (`migrationId`, `code`, `cause`; message `Migration <id> failed: <original message>`) and logs the id, code, table and constraint. Services that throw their own error in a step and recognise it with `instanceof` (such as `af-rsch` optional steps) now receive `MigrationError` and must read `error.cause`. (`core-998`)

### Fixed

- **Non-breaking** (`@agent-fabric/core`): `createSqliteClient` now sets `busy_timeout` before checking/enabling WAL mode, skips `journal_mode = WAL` when already in WAL mode, and retries `SQLITE_BUSY` every 50 ms for up to 5 s so concurrent process startups on a new SQLite file succeed. (`core-991`)

## 0.4.7 — 2026-12-28

### Added

- **Non-breaking** (`@agent-fabric/verify`): `af-verify --only walk --local` (also with `--api`) starts a service with its own start program, named as `"walk": {"start": ["node", "src/server.ts"]}` in `af-verify.json`, and a service that does not get ready is reported with the last 10 lines of its output. (`core-990`)

- **Non-breaking** (`@agent-fabric/core`, `af-template`): MCP servers names the agents/functions using them through `usedBy` on the routes, list response and panel, or explains that servers are saved for later when none use them. (`core-989`)

- **Non-breaking** (`@agent-fabric/core`): what an MCP gateway needs from `createMcpClient`: `listResources`, `listResourceTemplates`, `readResource`, `signal` for each of these and `listTools`, `session: 'auto' | 'stateless'`, `maxRedirects`, `fetch` (after `safeFetch`'s address check, without DNS pinning) and `maxResultBytes: 0` for no limit. An HTTP refusal is now an `McpProtocolError` with `status`, `retryAfter` and `body`; `body_too_large` carries `status` and `bytesRead`. (`core-980`)
- **Non-breaking** (`@agent-fabric/core`): `safeFetch` and `createGuardedFetch` accept `allowLoopback` (defaulting to the existing behavior per `egress` mode) so services can permit private addresses while still refusing loopback, and `createGuardedFetch` accepts the `resolve` hook. (`core-981`)

### Changed

- **Non-breaking** (`@agent-fabric/verify`): `adapters` check now uses path-agnostic AST, import, and behavioural detection for R01-R25 copies, password hashing (`scrypt`, `pbkdf2`, `bcrypt`, `argon2`), and session lifecycle code, and requires `af-verify-adapter` files to re-export or delegate to `@agent-fabric/core` in the AST rather than accepting unused core imports.

- **Non-breaking** (`@agent-fabric/core`, `@agent-fabric/models`, `@agent-fabric/verify`, `af-template`): Settings > Models now uses one full-width `Model` selection per role (with `"Other model ..."` for unlisted models), an ordered list of chosen models with up/down/remove controls and `"Add a fallback"`, and renames `"Fail open"` to `"Go on without this model if it fails"` with a one-line explanation. Settings > General and `defineSettings` support an optional `label` (humanized from the key when omitted, with the key shown small below the field); template, default provider, and `UIConfigField` settings include labels, and `af-verify --only walk` is updated for the new Models form. (`core-984`)
- **Breaking** (`@agent-fabric/core`): `convertTable` checks every value before its first change and throws `MigrationValueError` with table, column, the primary key of the first ten rows, the number of all of them, and type and length of each value, never the value. Values that converted before now stop it: an upper-case UUID on PostgreSQL, a text time that is not ISO 8601, a `NULL` or empty id on SQLite, and text in a whole-number column on SQLite. A converter function now runs twice for every row. (`core-985`)
- **Breaking** (`@agent-fabric/models`, `af-template`): `scrubPii` now uses `pii_guard` instead of `piiGuard` for slot lookup, target priority, and circuit-breaker events (no alias), `transcribeAudio` no longer falls back to `audioUnderstanding` (`stt` carries its own fallback list), and `af-template` and `modelRoleRoutes` no longer translate `piiGuard` in `getRoleSlot`. (`core-987`)
- **Non-breaking** (`@agent-fabric/core`, `@agent-fabric/verify`): the list contract names the search word of HTTP lists and page addresses, `q` (`listContract.search`: optional, at most 200 characters; MCP tools keep `query`). `af-verify --strict-contract --url` now fails a service whose OpenAPI list has `search`, `query`, `searchQuery`, `search_query` or `text` instead of `q`. (`core-986`)

### Fixed

- **Non-breaking** (`@agent-fabric/verify`): `af-verify --only walk` step 11 now checks `/api/auth/capabilities` and accepts local-only (immediate form), SSO-only (`Sign in with SSO` button without form), and both (`Sign in with SSO` button plus two-field form after clicking `Local admin sign in`). (`core-988`)
- **Non-breaking** (`@agent-fabric/verify`): `--strict-contract --url` checks OpenAPI list pagination (`items`, `nextCursor`, `limit`, `cursor`) and rejects legacy fields/queries; always-complete lists declare `x-complete-list: true`. Rights checks read scope `id` as well as `name` and reject non-core verbs. Document API-backed page search (checked by the walk, not strict-contract). (`core-983`)
- **Non-breaking** (`@agent-fabric/core`): the `listApiKeys` OpenAPI route declares `limit`, `cursor` and `nextCursor`, matching the handler. (`core-983`)
- **Non-breaking** (`@agent-fabric/core`): `McpServersPanel` drops its duplicate `"MCP Servers"` heading while keeping its description. (PM fix)

## 0.4.6 — 2026-12-28

### Added

- **Non-breaking** (`@agent-fabric/verify`): `af-verify --strict-db` knows core's table `af_agent_decisions`; a test runs every migration list of core, so that a new table cannot be missed again. (`core-970`)
- **Non-breaking** (`@agent-fabric/models`): `PATCH /api/providers/{id}` keeps a saved key (`********`) only while the address stays at the same origin; for a new address it answers 400 and asks for the key again, as `/api/mcp-servers` does. (`core-962`)
- **Non-breaking** (docs): document microsecond/millisecond precision in `docs/adoption/database.md` rule 4 and add `docs/adoption/upgrade-0.4.5-to-0.4.6.md`. (`core-967`)

- **Non-breaking** (`@agent-fabric/verify`, `af-template`): `af-verify --only walk --api --local` walks a service over its API alone, and the browser walk checks that every `/api/` address it called is described and accepts an API key. The template's `/api/keys`, `/api/audit` and `/api/auth/local-users` now accept a key with `template:admin` (another key gets 403). (`core-982`)
- **Non-breaking** (`@agent-fabric/verify`): `af-verify --only walk` goes in a real browser through everything a finished service must be able to do, against a built service (`--local`) or a running one (`--url`, `--cookie-file`, `--write`). See `docs/adoption/walk.md`. (`core-973`)
- **Non-breaking** (`@agent-fabric/core`): the Providers and Models pages work against `createProviderRoutes` and `createModelRoleRoutes`: adding a provider, listing it and testing a role failed. `ProvidersPanelApi` gains an optional `types()`; the address field of the default provider type is `baseURL`. (`core-973`)
- **Non-breaking** (`@agent-fabric/core`, `af-template`): applying or rejecting a proposal of the assistant writes `assistant_proposal.approve` or `assistant_proposal.reject` to the audit log (new audit verb `reject`); the template also records sign-in, sign-out, user changes and MCP tool calls, and its sign-in page no longer logs a 401. (`core-973`)
- **Non-breaking** (`@agent-fabric/verify`, docs): add rule 13 ("API first") to `docs/adoption/service-standard.md`, add `server-actions` (`"use server"`) and `api-coverage` (OpenAPI + API-key acceptance via `checkApiRequestsCoverage`) to `af-verify --strict-contract`, and add `walk-api.ts` (`runWalkApi` with `UI_ENABLED=false`, `/api/auth/login`, `POST /api/keys`, and plain API-key requests). (`core-977`)
- **Non-breaking** (`af-template`): every setting works from the first start. The template serves `/api/providers`, `/api/model-roles`, `/api/settings` and `/api/mcp-servers`, shows General, Providers, Models and MCP servers under Settings, saves them in its database, and gives the assistant and `getModelHelpers()` the saved models. New right `template:admin`; `AF_TEMPLATE_ROLE_ASSISTANT` -> `AF_TEMPLATE_ROLE_AGENT`. The template now depends on `@agent-fabric/models`. (`core-965`)
- **Non-breaking** (`@agent-fabric/core`): the error codes `unknown_role` and `role_locked` of the model role addresses are part of `errorCodes`, so `af-verify` accepts them. (`core-965`)
- **Non-breaking** (`@agent-fabric/models`): a Next.js build no longer fails when the optional `@huggingface/transformers` is not installed. (`core-965`)
- **Breaking** (`@agent-fabric/core`, `@agent-fabric/verify`, `af-template`): every service gets the assistant. `ServiceShell` adds the menu entry "Assistant" for admins, `AssistantPage` shows the chat with the proposals as cards, and `standardSettingsSections` adds the section "Agents" for admins (`AgentsPanel`, `agentsApi`). `ConfigAssistantPanel`, its helpers (`applyConfigDiffs`, `buildConfigAssistantSystemPrompt`, `extractConfigProposal`, `extractFeatureEscalation`, `validateConfigProposal`, `CONFIG_DIFF_TOOL`, `CONFIG_ESCALATION_TOOL`) and the `assistant` part of `standardSettingsSections` are removed. A service drops its `assistant:` part, adds the page `/assistant` and serves `createAssistantRoutes` and `createAgentDefinitionRoutes`. The settings agent obeys what is saved under Agents (`agent_disabled`); `ConfigManager` keeps core's `agent.*` keys without a schema entry; an expired proposal on PostgreSQL answers 410, not 503. (`core-976`)
- **Breaking** for `af-verify` HTTP checks (`@agent-fabric/core`, `af-template`): preferences of a user. `createPreferencesRoutes` with `createDbPreferencesStore` in `@agent-fabric/core/auth` serves `GET`, `PATCH /api/user/preferences` (`theme`, `density`, `language`, `voice`, `instructions`, and keys a service adds with a schema; 16 KB in all), with `buildPreferencesOpenApiRoutes` for the OpenAPI description; `PreferencesPanel`, `preferencesApi` and `standardSettingsSections({ preferences: true })` in `@agent-fabric/core/ui`. A new migration adds `local_users.preferences` (part of `coreMigrations` and `localUsersMigrations`). `ServiceDocument` makes the theme switch save to this address (`preferencesPath={false}` turns that off). The address is part of `httpContract`, so a service has to mount it; `af-verify` accepts `/api/user/preferences` under rule 9 and no longer sends a signed-in `PATCH` or `DELETE` to an address without an id. (`core-970`)
- **Non-breaking** (`@agent-fabric/core`, `@agent-fabric/verify`): the server side of `McpServersPanel`. `createMcpServerRegistry` (with `resolveMcpServers(user)`), `createMcpServerRoutes` and `buildMcpServerOpenApiRoutes` in `@agent-fabric/core/mcp` serve `GET`, `POST /api/mcp-servers`, `PATCH`, `DELETE /api/mcp-servers/{id}` and `POST /api/mcp-servers/test`; `mcpServersMigrations` in `@agent-fabric/core/db` creates `mcp_client_servers` and `mcp_client_server_choices` and converts a service's own `mcp_client_servers` table; `mcpServersApi` and `standardSettingsSections({ mcpServers: true })` in `@agent-fabric/core/ui`. New error code `blocked_address`. `af-verify` treats both tables as core's. (`core-969`)
- **Non-breaking** (`@agent-fabric/core`): settings agent (`createSettingsAgent`, `SETTINGS_AGENT_DEFINITION`, `NoModelForRoleError`), assistant HTTP/SSE routes (`createAssistantRoutes`, `createAssistantHandlers`, `buildAssistantOpenApiRoutes`, `pruneAgentDecisions` serving `POST /api/assistant/chat`, `POST /api/assistant/proposals/{id}/apply`, and `/reject`), shared `applySettingsChanges` in `@agent-fabric/core/config`, and `af_agent_decisions` schema + migration (`agentDecisionsMigrations`, `afAgentDecisionsPg`, `afAgentDecisionsSqlite` in `@agent-fabric/core/db`). (`core-975`)
- **Non-breaking** (`@agent-fabric/core`): built-in agent definitions and admin settings routes in `@agent-fabric/core/agent` (`defineBuiltInAgent`, `validateBuiltInAgents`, `createBuiltInAgentRegistry`, `composeAgentInstructions`, `createAgentDefinitionRoutes`, `createAgentDefinitionHandlers`, `buildAgentDefinitionOpenApiRoutes` serving `GET /api/agents` and `PATCH /api/agents/{key}`). (`core-974`)
- **Non-breaking** (`@agent-fabric/core`): a service declares its settings once and gets `GET` / `PATCH /api/settings` (`createSettingsRoutes`, `buildSettingsOpenApiRoutes` in `@agent-fabric/core/config`) and a "General" settings section (`standardSettingsSections({ general: { schema } })`, `GeneralSettingsPanel`, `settingsApi` in `@agent-fabric/core/ui`). Settings can say `restart: true`. (`core-968`)
- **Non-breaking** (`@agent-fabric/core`, `@agent-fabric/verify`): mark model-settings catalogue entries with `everyService: true` (refusing `noPlace` for Node services, allowing Go/Python services to be checked by HTTP addresses only), add the nine `/api/providers` and `/api/model-roles` endpoints to `httpContract`, and check that `/settings` renders the `Providers` and `Models` sections in `af-verify --only shell`. (`core-966`)
- **Non-breaking** (`@agent-fabric/core`): `createScopeMatcher({ service })` in `@agent-fabric/core/mcp` gives a service its matcher for rights: `<service>:*`, `<service>:admin` and `*` cover, the plain word `admin` does not; `rightsContract.serviceWildcards` lists the wildcards. `defaultScopeMatcher` is unchanged. (`core-979`)
- **Breaking** for `--strict-contract` (`@agent-fabric/verify`, `af-template`): the `rights` rule reports a service that uses the default scope matcher, or one without `service`; exception name `rights:scope-matcher`. `af-template` now passes `scopeMatcher: { service: 'template' }`, so a key holding only `admin` no longer calls its MCP tools. (`core-979`)
- **Non-breaking** (`@agent-fabric/core`): limits that keep working when callers share addresses or Redis fails, as in `af-keys`. `onStoreError: 'local'` on `createRateLimiter` and `createFailedAttemptLimiter` counts per process until Redis answers again. `createFailedAttemptLimiter` gains `perAddressCredential`, `countUnknownAddress`, `probe: 'local'`, `warn`, `recordSuccess`, and `checkBlocked` / `recordFailureDetailed` with `retryAfter`; it caps its own entries at 10,000 per kind and logs one line per address window. Address buckets in the store are now keyed by the SHA-256 of the address, so running windows restart once on upgrade. Code that implements `FailedAttemptLimiter` itself needs the three new methods. (`core-978`)
- **Non-breaking** (`@agent-fabric/core`, `af-template`): Add `ActivityList` in `@agent-fabric/core/ui` (day-grouped chronological feed, kind filter, text search, cursor pagination, entry links/actions with error handling, and optional `EventSource` live updates) and showcase it on `/states`. (`core-972`)
- **Non-breaking** (`@agent-fabric/core`): Add `@agent-fabric/core/a2a` (`createAgentCardHandler`, `createA2aHandler`, `buildAgentCard`, `validateAgentCard`, and A2A v1.0.0 types/schemas) and `docs/adoption/a2a.md`. (`core-971`)
- **Non-breaking** (`@agent-fabric/core`, `af-template`): shared `providersApi` and `modelRolesApi` clients, default Providers/Models settings sections, kind-filtered ordered model choices and locked environment roles; template gallery includes both panels. (`core-964`)
- **Non-breaking** (`@agent-fabric/core`): nine standard model roles for every service: `defineModelRoles`, `STANDARD_MODEL_ROLES` and `MODEL_ROLE_CATEGORY_LABELS` in `@agent-fabric/core/ai`. (`core-961`)
- **Non-breaking** (`@agent-fabric/models`): `createModelRoleRoutes` serves `GET`, `PUT /api/model-roles` and `POST /api/model-roles/test` (one small call per role, 15 seconds at most), with `buildModelRoleOpenApiRoutes` for the OpenAPI description. `RoleCatalogue` in `@agent-fabric/core/ai` gains `getSlotSource`. (`core-963`)

## 0.4.5 — 2026-12-28

### Added

- **Non-breaking** (`@agent-fabric/models`): Add Web-Standard HTTP handlers (`createProviderRoutes`, `createProviderHandlers`, `handleListProviders`, `handleCreateProvider`, `handleUpdateProvider`, `handleRemoveProvider`, `handleAddProviderModel`, `handleRemoveProviderModel`), `createConfigManagerProviderStore`, `buildProviderOpenApiRoutes`, and `MODEL_KINDS` (`chat`, `embedding`, `reranker`, `decision`, `stt`, `tts`, `ocr`) for managing model providers with encrypted secrets, `********` preservation, audit logging, and `CONFIG_INVALIDATE_CHANNEL` cross-replica sync. (`core-962`)

### Fixed

- **Non-breaking** (`@agent-fabric/verify`): `af-verify --only shell` treats a password field as a sign-in page only when the page has no shell side bar (`<aside>`), so authenticated settings pages with a password-change form no longer false-positive. (`core-959`)

- **Non-breaking** (`af-template`): the migration `template_0001_examples` itself now creates `template_examples` with `id uuid PRIMARY KEY DEFAULT gen_random_uuid()` on PostgreSQL (SQLite: `text`) and `tenant_id text NOT NULL DEFAULT 'default'`, so a copy whose database already ran it keeps the old table. (`core-958`)
- **Non-breaking** (`@agent-fabric/core`, `@agent-fabric/verify`): `af-verify --alignment` accepts a `WWW-Authenticate` header whose value comes from `formatBearerWwwAuthenticate`, and counts entries as used when `ServiceDocument` or `ServiceShell` brings them along (new catalogue field `includedIn`: `ui-theme`, `suite-icons`; a `noPlace` for one of them is now refused). `createLocalUserSession` sets the session `name` (display name, else username). (`core-957`)

### `@agent-fabric/core`

- **Non-breaking**: Add `docs/adoption/database.md` with normalized PostgreSQL/SQLite schema and migration conventions, linked from `docs/ADOPTION.md`. (`core-941`)
- **Non-breaking**: Add `docs/adoption/service-standard.md` with stable rules 1–12 and link it from `docs/ADOPTION.md`; check the numbered rules and link in `code/packages/core/test/docs/adoption.test.ts`. Renamed names (old -> new): none. (`core-951`)
- **Breaking**: core's tables follow `docs/adoption/database.md`, through new migrations. Stop all instances before the upgrade. The runner checks every value first and throws `MigrationValueError` without changing anything. (`core-942`)
  - PostgreSQL: `api_keys.id` and `local_users.id` are `uuid`; `users.groups`, `users.preferences`, `user_sessions.data` and `api_keys.scopes` are `jsonb`; `af_events.id` is an identity column; delivery times are `timestamptz`. The Drizzle tables return arrays and objects, not JSON text, on both databases.
  - `user_sessions` gets `subject`; `user_id` now references `users` and is null for local-user and OIDC subjects.
  - `coreMigrations` includes the shared columns of `users`, `api_keys` and `audit_logs`; `users.email` is unique per tenant. A table of one of these names with other columns stops with `TableShapeError`.
  - Renamed: `audit_logs.detail_json` to `detail_data` (`detailData`), `app_secrets.value` to `encrypted_value`, the full-text `columns_json` to `columns`, `claimed_until` to `claimed_until_at`, and indexes to `<table>_<columns>_idx` / `_key`.
  - Added: missing `created_at`, `updated_at` and `tenant_id` columns; SQLite `CHECK` on yes/no columns.
  - `convertTable` makes the new forms; `extended` has no effect. On PostgreSQL, ids that are not UUIDs need a column converter.
- **Non-breaking**: Add `normalizeColumns` in `@agent-fabric/core/db` to convert and rename service table columns (`timestamptz`, `uuid`, `jsonb`, `boolean`) in migrations with pre-validation, UTC zoneless dates (including up to six fractional second digits), and foreign key rewiring. (`core-944`, `core-955`, `core-956`)
- (`@agent-fabric/core`, `@agent-fabric/verify`, `af-template`): `af-verify --strict-contract` now checks compose secret names (rule 5), rights (rule 6), audit actions (rule 7), Redis prefixes (rule 8), and server logging (rule 10); added `rightVerbs`/`rightsContract` and `auditVerbs`/`auditContract`/`isAuditExcluded` in `@agent-fabric/core/contract`, and `core/db/audit.ts` excludes reads of health, readiness, and pages, and heartbeats. Renamed template identifiers: `template:read` -> `template:capabilities:read`, `template:mcp:invoke` -> `template:mcp:run`, `template:users:manage` -> `template:users:write`, `af-template:login:rl:` -> `af:template:login:rl:`. (`core-954`)

- **Non-breaking**: `convertTable` keeps the microseconds of a time that is copied as it is (it cut them to milliseconds on PostgreSQL), and reads large tables without `OFFSET`. (`core-942`)

### `@agent-fabric/verify`

- `af-verify --strict-repo` (check `repo`) names each place in a repository that breaks rules 1 to 4, 9 and 11 of the service standard; exceptions in `af-verify.json` under `repo.exceptions`. No name changed. (`core-953`)

### `af-template`

- **Breaking**: The template follows the service standard: digest-pinned image with OCI labels that builds from the service directory alone, `compose.yaml`, `.dockerignore`, `shared-versions.json`, one CI workflow, MIT `LICENSE` and the standard documents. Renamed: `vitest.config.ts` -> `vitest.config.mjs`, script `verify` `node ../packages/verify/dist/cli.js` -> `af-verify`. API keys that hold a scope renamed under `core-954` must be issued again. (`core-952`)

## 0.4.4 — 2026-12-27

### Removed

- **Breaking** (`@agent-fabric/verify`): each entry of `alignment.exceptions` needs `files` (paths or `dir/*`; `[]` for what is not in the source) and covers only those files; a path without a finding is an error. (`core-933`)

- **Breaking** (`@agent-fabric/core`): each setting is read under one name only, and nothing is logged about another name. A setting still given under a removed name counts as unset. Removed names, each with the present one (`_FILE` forms included): (`core-936`)
  - `AUTH_SESSION_TTL_SECONDS`: use `AUTH_SESSION_MAX_AGE_SECONDS`
  - `DATABASE_SSL_MODE`: use `DB_SSL`
  - `OIDC_ISSUER_URL`: use `OIDC_ISSUER`
  - `NEXTAUTH_URL`: use `PUBLIC_URL`
  - `APP_VERSION`: use `BUILD_VERSION`
  - `NEXT_PUBLIC_VERSION`: use `BUILD_VERSION`
  - `COMMIT_SHA`: use `GIT_COMMIT`
  - `GIT_SHA`: use `GIT_COMMIT`
  - `APP_REVISION`: use `GIT_COMMIT`
  - `REDIS_SENTINEL_HOSTS`: use `REDIS_SENTINELS`
  - `REDIS_SENTINEL_NODES`: use `REDIS_SENTINELS`
  - `DATABASE_HOST`: use `DB_HOST`
  - `DATABASE_PORT`: use `DB_PORT`
  - `DATABASE_NAME`: use `DB_NAME`
  - `DATABASE_USER`: use `DB_USER`
  - `DATABASE_PASSWORD`: use `DB_PASSWORD`
  - `DATABASE_POOL_MAX`: use `DB_POOL_MAX`
- **Breaking** (`@agent-fabric/core`): the exports `ENV_OLD_NAMES` and `resetOldNameWarnings`, the `oldNames` field of `EnvSpec`, and the "Old names" column of the `envExample` README table. `@agent-fabric/verify` still names the present name in its findings. (`core-936`)
- **Breaking (`0.4.4`)**: Removed `formerNames` (use `name`) on `McpToolDefinition` / `LazyMcpCatalogTool` and `formerName` (use `tool`) on `McpToolAuditEvent` from `@agent-fabric/core/mcp`. (`core-937`)
- **Breaking (`0.4.4`)** (`@agent-fabric/core`): Remove `v1` session token support, `LEGACY_SESSION_TOKEN_VERSION`, `LEGACY_TOKEN_ENV`, `allowLegacyTokens`, and `SESSION_ALLOW_LEGACY_TOKENS` (use `v2` / `SESSION_TOKEN_VERSION` via `signSessionToken` / `verifySessionToken`); remove `resolveClientIp` (use `clientIp`); remove `users` from `GET /api/auth/local-users` responses (use `items`); remove `mapResponse` from `createLocalLoginHandler`, `createSessionInfoHandler`, `createLoginCapabilitiesHandler`, `createApiKeyRoutes`, and `createAuditRoutes` (use core's standard response shapes). (`core-938`)
- **Breaking (`0.4.4`)** (`@agent-fabric/core`): passwords are read only as `scrypt$N$r$p$salt$hash`. Removed the verifiers `taskSaltHash` and `msgsScrypt`, the type `LegacyPasswordVerifier`, the option `legacy` of `verifyPassword` and `authenticateLocalUser`, and `LEGACY_SCRYPT_PARAMS`. A hash of another form is refused like a wrong password; such an account needs a new password. (`core-939`)

### Fixed

- `@agent-fabric/verify`: names of the operating system (`PATH`, `HOME`, `TMPDIR`, `LC_*` and others) no longer count as settings; JSON-RPC counts as an own MCP client only in a file that also calls `fetch`. (`core-933`)

### `@agent-fabric/verify`

- **Non-breaking**: Add `--strict-db` metadata-only PostgreSQL/SQLite checks, operator-approved table exceptions, and `docs/adoption/database.md` run instructions. (`core-943`)

## 0.4.3 — 2026-12-27

### `@agent-fabric/core`

- **Non-breaking**: Add `createTextFilter` in `@agent-fabric/core/db`: a case-folded, parameterized search filter for PostgreSQL and SQLite. (`core-911`)
- **Non-breaking**: Add `fullTextMigrations` and `searchFullText` in `@agent-fabric/core/db`; use `pg_trgm` `<%` / `word_similarity` and return plain-text `excerpt` + `parts` instead of HTML `<b>`. (`core-912`, `core-932`)
- **Non-breaking**: Add `SearchField` and `useSearchParam` in `@agent-fabric/core/ui`. (`core-913`)
- **Non-breaking**: Add `idempotentInTransaction` in `@agent-fabric/core/ops`. (`core-915`)
- **Non-breaking**: Add the `control` option (`pause`, `redirect`, `stop`, `resume`) to `createAgentRunner`. (`core-916`)
- **Non-breaking**: Add `@agent-fabric/core/net/blocked-address-ranges.json`. (`core-917`)
- **Non-breaking**: `createMcpClient.callTool` streams progress and log messages (`onMessage`, `stream: true`). (`core-918`)
- **Non-breaking**: Add `@agent-fabric/core/contract` with `coreEnv`, `defineServiceEnv`, and `envExample`. (`core-921`)
- **Non-breaking**: Add `httpContract`, `errorCodes`, `defineErrorCodes`, and `createNotFoundRoute`. (`core-922`)
- **Non-breaking**: Add `mcpContract` and `lintTools`. (`core-923`)
- **Non-breaking**: Add the `catalogue` of core and models capabilities, including the `0.4.3` exports. (`core-925`, `core-927`)
- **Non-breaking**: Add `docs/CONTRACT.md`, generated from the contract tables and kept equal by `test/docs/contract.test.ts`; update `docs/ARCHITECTURE.md` and `docs/adoption/{interface,settings-data,outgoing-models,requests,mcp}.md`. (`core-919`)
- **Non-breaking**: Trigger CI on `batch/**` branches (PM fix).

### `@agent-fabric/models`

- **Non-breaking**: `RerankerClient` queue: `maxConcurrent`, `budgetMs`, `totalMs`, and `targets`. (`core-914`)
- **Non-breaking**: Models settings are listed in `coreEnv`. (`core-921`)

### `@agent-fabric/verify`

- **Non-breaking**: Add `--strict-contract` and `--report`. (`core-924`)
- **Non-breaking**: Add `--alignment` (`--report <file>`) against the catalogue, skipping browser-only `fetch()`, `*-test`/`*-tests` directories, and narrowed false-positive detectors. (`core-926`, `core-929`, `core-930`)
- **Non-breaking**: Ignore unknown env names in README docs and test scripts in `*-test`/`*-tests` under `--strict-contract` `env-read`/`env-docs`. (`core-931`)
- **Non-breaking**: Drop duplicate `#HttpOnly_` cookie parsing in `http.ts` (PM fix, `core-924`).

### `af-template`

- **Non-breaking**: The template passes `af-verify --strict-contract` and `--alignment`. (`core-928`)

## 0.4.2 — 2026-12-27

### `@agent-fabric/core`

- **Non-breaking**: OIDC sessions fall back to `preferred_username`, then `email`, when `name` is missing; `email_verified` is read from UserInfo for the matching email. (`core-901`)
- **Non-breaking**: Add `@agent-fabric/core/next` with `ServiceShell` (required canonical `navIcons`, `Assistant` always last, `Settings` excluded from `nav`, canonical content frame with `wide?: boolean`, `PageHeader`, tooltip-only build/commit without `unknown`, browser-persisted sidebar collapse, `userLabel` fallback), and `serviceMetadata`/`serviceViewport` in `@agent-fabric/core/icons`. (`core-902`, `core-908`)
- **Non-breaking**: Add `standardSettingsSections` in `@agent-fabric/core/ui` with fixed ids, titles, and order, `{ unavailable: 'reason' }` locked sections, and admin-only filtering. (`core-903`)
- **Non-breaking**: Add server-safe `@agent-fabric/core/next/document` (`ServiceDocument`), `serviceTailwindConfig({ content? })` with `light`/`dark` scales in `@agent-fabric/core/tailwind`, and mobile 16px input and thin scrollbar rules in `@agent-fabric/core/styles.css`. (`core-909`)
- **Non-breaking**: Externalize `@agent-fabric/core/ui` in `dist/next/index.js` so `ServiceShell` shares the `ThemeProvider` context with `ServiceDocument`. (`35f22bee`)
- **Non-breaking**: A sidebar left collapsed no longer causes a hydration error on every page, and slides only after a click. (`core-908`)
- **Non-breaking**: Align `docs/adoption/{interface,sign-in,settings-data,outgoing-models}.md` with `0.4.2`. (`core-907`)

### `@agent-fabric/models`

- **Non-breaking**: `askSystemOne` accepts a string or object `state`; typed answers for `noul`, `choice` (`choice`, `probabilities`), and `score` (`score`, `legend`). (`core-906`)

### `@agent-fabric/verify`

- **Non-breaking**: Add `--strict-ui` (rules 1-6 and 8-12; with `--strict-adapters` every `ui.exceptions` entry needs `approvedBy`) and `--report-unused`. (`core-905`)
- **Non-breaking**: Add `--checks shell` / `--only shell` (`--cookie-file`, `--shell-shot`), comparing rendered sidebar, frame, and title computed styles against the shipped template reference, plus `af-verify shell-ref`. (`core-910`)
- **Non-breaking**: The `shell` reference is captured from the running template (`src/shellReference.ts`, written by `shell-ref --write`); the check stops motion before it measures, reads `HttpOnly` cookies of a curl cookie file, fails when `/settings` shows the sign-in page, and ignores sizes that follow a service's texts. (`core-910`)

### `af-template`

- **Non-breaking**: Adopt `serviceMetadata`, `serviceViewport`, `ServiceDocument`, `ServiceShell`, `navIcons`, `serviceTailwindConfig`, and `standardSettingsSections`; remove `TemplateShell`. (`core-904`)

## 0.4.1 — 2026-12-27

### `@agent-fabric/core`

- **Non-breaking**: Redact Slack, GitLab, AWS, Google, npm, Hugging Face, Vault, and OpenBao tokens in `redactText`. (`3216df5c`)
- **Non-breaking**: `loadMcpTools` forwards the agent run's `AbortSignal` to `client.callTool(..., { signal })` so stopping a run aborts in-flight MCP tool calls; `createMcpClient.callTool` accepts `{ signal }` as either the 2nd or 3rd argument. (`4ba9ba99`, `49825998`)
- **Non-breaking**: Add `docs/adoption/upgrade-0.4.md` (linked from `docs/ADOPTION.md`) and align `docs/adoption/{settings-data,mcp,mcp-events}.md` with `0.4.0`. (`core-810`, `core-816`, `core-818`, `core-819`)
- **Non-breaking**: Align `docs/{ARCHITECTURE,CHARTER,MODELS}.md`, `code/packages/models/README.md`, and `docs/adoption/{outgoing-models,sign-in,upgrade-0.4}.md` with `0.4.0` (`core-813`, `core-814`, `core-815`, `core-817`, `core-820`).
- **Non-breaking**: Align `README.md`, `CONTRIBUTING.md`, `code/README.md`, `code/packages/core/README.md`, `code/packages/verify/README.md`, `code/template/{README.md,.env.example}`, `docs/adoption/requests.md`, and `code/packages/core/test/docs/adoption.test.ts` with `0.4.0` (`core-811`, `core-812`, `core-821`, `e696b513`).
- **Non-breaking**: Document `createOidcClient({ defaultRole: '' })` role change in `docs/adoption/upgrade-0.4.md` and `ConfigManager.getDocument(key)` in `docs/adoption/settings-data.md` (PM fix).
- **Non-breaking**: Add `::ffff:0:0/96` and `2001::/32` to `blockedAddressRanges`, and throw `Cannot read REDIS_CA_FILE` without path or cause when `REDIS_CA_FILE` cannot be read.

## 0.4.0 — 2026-12-27

### `@agent-fabric/core`

- **Breaking (`0.4.0`)**: `OPENAI_TIMEOUT_MS` values below `1` (including `0` and negative values, which previously meant `60` s) are rejected at startup by `assertCoreEnv` with the same validation message as `resolveProviderConfig`. (`core-807`)
- **Non-breaking**: `withWriteLock` and `createDbAuditStore` reject ended `tx` handles with `'The transaction has already ended'` on both SQLite and PostgreSQL. (`core-805`)
- **Non-breaking**: `sendWebhook` shares remaining `timeoutMs` across resolved target addresses so a silent first address does not consume the whole timeout. (`core-806`)
- **Non-breaking**: `FormField` links `htmlFor` to plain `input`, `select`, `textarea`, and core `Input`, `Select`, `Textarea` without an `id`, while leaving wrapper elements untouched. (`core-808`)
- **Non-breaking**: `SkillProvider` probes unknown-extension support files once (first 64 kB, allowing UTF-8 characters split at the boundary) and reuses the kept MIME type across `resources/list` and `resources/read`. (`core-809`)
- **Non-breaking**: Share transaction context, `txStates`, and SQLite write locks across built core entry points (`@agent-fabric/core/transaction-state.v2`), so independent store writes wait for concurrent transactions instead of being lost on rollback. (`core-784`)
- **Non-breaking**: `withTransaction` and `withWriteLock` treat an ended transaction's async context as inactive, and calling `withTransaction` with an ended `tx` handle throws `'The transaction has already ended'`. (`core-785`)
- **Non-breaking**: A webhook renewal without a cursor that reaches a process which does not watch the subscription takes it over first, so events since the last delivery are not lost; when the takeover fails, the renewal is refused and can be repeated. (`core-786`)
- **Non-breaking**: A webhook renewal with a new key at another process takes the stored subscription over with that key, so waiting events are not lost when the earlier key was revoked. (`core-804`)
- **Non-breaking**: Use `.immediate()` transactions on SQLite read-then-write webhook delivery and idempotency claims to prevent `SQLITE_BUSY` / `SQLITE_BUSY_SNAPSHOT` errors across concurrent processes. (`core-787`)
- **Non-breaking**: Validate `OPENAI_TIMEOUT_MS` with `getEnvInt` (`>= 1`) and `assertCoreEnv` instead of silently parsing `'30s'` as `30` ms. (`core-788`)
- **Non-breaking**: `createGuardedFetch` and `sendWebhook` try each validated address in order on connection failures without replaying requests after connection; `connectTimeoutMs` applies per address. (`core-789`)
- **Non-breaking**: `createDbAuditStore` on SQLite Drizzle handles resolves the `$client` connection and acquires `withWriteLock`, so concurrent foreign transaction rollbacks do not drop audit rows. (`core-791`)
- **Non-breaking**: `createDbApiKeyStore` checks the database catalogue for `local_users` so services with only `apiKeysMigrations` authenticate keys and enforce `local_users.is_active` once `localUsersMigrations` is applied. (`core-790`)
- **Non-breaking**: `SkillProvider` inspects bytes with fatal UTF-8 decoding for unknown file extensions, serving non-UTF-8 files as `application/octet-stream` blobs in both `list` and `read`. (`core-792`)
- **Non-breaking**: `af-template` passes `health={null}` to `SuiteShell` when signed out, preventing `/api/health` requests and version display before sign-in. (`core-793`)
- **Non-breaking**: `SuiteShell` shows `'Signed out in this browser. The server could not end the session; it stays valid until it expires.'` on HTTP `503` `session_revocation_failed` without reloading or offering retry. (`core-794`)
- **Non-breaking**: Implement `SecretStore.destroy(key)` on `OpenBaoSecretStore` (deleting KV v2 metadata, treating `404` as no fault) so ended subscriptions remove their secrets. (`core-795`)
- **Non-breaking**: Redact escaped-quote JSON secrets (`\"...\"`), `session_id`/`session-id`/`sessionid` labelled values, and `signingKey`/`signing_key`/`signing-key` fields and text patterns in `redactText`. (`core-796`)
- **Non-breaking**: `af-verify --scrub` scans `.pem`, `.key`, `.txt`, `.conf`, `.ini`, `.sql`, `.cfg`, `.properties`, and extensionless files, skipping files with a NUL byte in the first 8 kB as binary. (`core-797`)
- **Non-breaking**: MCP handlers log a one-time warning naming `PUBLIC_URL` when the default `Origin` check falls back to the `Host` header because neither `PUBLIC_URL` nor `allowedOrigins` is set. (`core-798`)
- **Non-breaking**: Update `code/template/.env.example`, `docs/adoption/sign-in.md`, and `SECURITY.md` to match current login throttling defaults (`globalRpm: 100`, per-username fallback without `TRUST_PROXY`) and `0.4.x` support policy. (`core-799`)
- **Non-breaking**: `FormField` leaves the child's `id` and ARIA attributes untouched when `htmlFor` is provided and the child has no `id` of its own. (`core-800`)
- **Non-breaking**: Document what `check()` receives in `ctx` after a webhook subscription takeover (`docs/adoption/mcp-events.md`). (`core-801`)
- **Non-breaking**: Widen non-hang timing limits in `cache/client.test.ts` and `agent/runner.test.ts` to 5 s and switch `mcp/events-stream.test.ts` interval test to fake timers. (`core-802`)
- **Non-breaking**: MCP event streams and tool calls stop when the client leaves, also on Node.js 22 after a garbage collection of the request. (`core-781`)
- **Non-breaking**: `SkillProvider` uses the handler's `scopeMatcher` for skill filtering and authorization, defaulting to `defaultScopeMatcher` (exact match plus `admin` / `*`). (`core-736`)
- **Non-breaking**: `SkillProvider` reads file bytes for exact `size` / `sha256` manifests, serves non-text MIME types as base64 `blob`, omits unreadable skills from `skills/list` with skill-named logs, sanitizes filesystem read errors, and logs non-`ENOENT` faults on `SKILL.md` / support directories. (`core-737`)
- **Non-breaking**: `SkillProvider` masks unauthorized `skills/get` and `resources/read` requests as `Unknown skill` while auditing missing scopes via `onAudit`; MCP handlers pass audit and tenant context to `skills.register`. (`core-738`)
- **Non-breaking**: Deduplicated `isRecord` / `isPlainRecord` in `code/packages/core/src/mcp/{client,skills}.ts` by reusing `isPlainObject` from `../auth/util.js`. (`core-777f`)
- **Non-breaking**: `FormField` links child `id`, hint/error `aria-describedby`, and `aria-invalid`; `ConfigAssistantPanel` announces errors with `role="alert"` and applied results with `role="status"`. (`core-770`)
- **Non-breaking**: Deduplicated `isPlainObject` / `isPlainRecord` in `code/packages/core/src/config/{crypto,manager}.ts` and `ops/{logger,openapi}.ts` by reusing `isPlainObject` from `../auth/util.js`. (`core-777e`)
- **Non-breaking**: Updated adoption guides (`mcp.md`, `outgoing-models.md`, `requests.md`) to use default `MCP_ENABLED` parsing, Redis-backed rate limiting, `defineRoleCatalogue`, guarded model-provider fetch, and exclude new-secret replies from `withIdempotency`. (`core-776`)
- **Non-breaking**: `af-template` `/api/mcp` accepts central `af-keys` via `getEnvAfKeysClient()`; `/api/auth/login` uses `throttleLocalLoginAsync` with `createRateLimiter`, backed by Redis when configured. (`core-760`)

- **Non-breaking**: `ApiKeysPanel` / `apiKeysApi().list()` and `LocalUsersPanel` report `Unexpected reply from the API keys list` / `Unexpected reply from the local users list` instead of an empty state when list replies lack the expected array. (`core-767`)
- **Non-breaking**: Deduplicated `isPlainRecord` in `code/packages/core/src/secrets/` (`local.ts`, `openbao.ts`, `sql.ts`) by reusing `isPlainObject` from `../auth/util.js`. (`core-777c`)
- **Non-breaking**: Deduplicated internal `errorMessage` helper into `code/packages/core/src/ops/error-message.ts` across `agent/runner.ts`, `ai/fallback.ts`, `cache/client.ts`, and `ops/health.ts` without changing public exports. (`core-777d`)
- **Non-breaking**: `createMcpHandler` / `createLazyMcpGatewayHandler` apply the `publicError` rule to thrown `authenticate` errors (`PublicError` keeps its status; other errors log and return `503 authentication_unavailable` with `Retry-After: 5`); lazy gateways skip empty, invalid, reserved, or duplicate downstream tool names and `formerNames`, logging once per name while keeping valid tools working. (`core-727`)
- **Breaking (`0.4.0`)**: a service's own MCP tool name must have 1 to 128 letters, digits, `_`, `-` or `.`; any other name stops the start. (`core-727`)
- **Breaking (`0.4.0`)**: `createMcpHandler` / `createLazyMcpGatewayHandler` validate `maxOutputChars` (integer >= `200`), `maxBodyBytes` (positive integer; `0` or `Infinity` disables), `rateLimit.limit` / `rateLimit.windowMs` (positive integers), and `allowedOrigins` (`'any'` or an array of `'*'` / origin URLs with scheme and host) at construction time, throwing a `TypeError` naming the invalid option. (`core-728`)
- **Breaking (`0.4.0`)**: MCP handlers default `maxBodyBytes` to 4 MiB (`0` or `Infinity` disables) and `allowedOrigins` to the `PUBLIC_URL` origin or request origin (`'any'` disables); `af-template` `/api/mcp` sets origins from `PUBLIC_URL` and rate limits to 120 requests/minute (`MCP_RATE_LIMIT_RPM`, `0` disables). (`core-729`)
- **Non-breaking**: `ThemeProvider` catches `localStorage` getter, `getItem`, and `setItem` exceptions, falling back to `defaultMode` on read failure and keeping theme switching working in memory when storage is blocked. (`core-769`)

- **Breaking (`0.4.0`)**: Removed deprecated `SettingsDialogue` (`settings-dialogue.tsx`) and its exports (`SettingsDialogue`, `SettingsDialogueProps`, `SettingsTab`, `defaultSettingsTabs`, `BUILT_IN_SETTINGS_TAB_IDS`) from `@agent-fabric/core/ui`; use `SettingsPage` instead. (`core-766`)
- **Non-breaking**: MCP webhook handlers automatically resume stored unexpired subscriptions on startup and every quarter of `ttlMs` (`webhooks.resume`, default `true`) via internal request identity without extending `expiresAt`. (`core-780`)
- **Non-breaking**: Added `0007_audit_logs_tenant_created_id_idx` migration to `auditMigrations` creating `audit_logs_tenant_created_id_idx` on `(tenant_id, created_at, id)` for PostgreSQL and SQLite. (`core-754`)
- **Non-breaking**: Deduplicated internal `readApiError` helper into `code/packages/core/src/ui/read-api-error.ts` across `api-keys-panel.tsx`, `audit-panel.tsx`, and `local-users-panel.tsx`. (`core-777b`)
- **Non-breaking**: Deduplicated `isPlainObject` and `timingSafeEqualString` in `code/packages/core/src/auth/` by importing from `./util.js`. (`core-777a`)
- **Non-breaking**: `createOidcHandlers` returns `502` `oidc_provider_error` without leaking the provider address on OIDC callback 5xx provider faults. (`core-714`)
- **Non-breaking**: `SqlSecretStore` adds `keepVersions` (default `10`; `0` keeps all versions) to bound stored secret versions and `destroy(name)` to permanently delete a secret and all its versions; `createSqlWebhookSubscriptionStore` calls `destroy()` when removing or pruning expired webhook secrets. (`core-726`)
- **Non-breaking**: `runMigrations` / `runPgMigrations` disables `statement_timeout` (`SET statement_timeout = 0`) on the PostgreSQL migration connection and resets it before releasing. (`core-724`)
- **Non-breaking**: `keyPrefix` and `generateApiKey` include at least 6 random characters after `_live_` for long service names, with legacy prefix lookup fallback in `findLocalRecord`. (`core-773`)

- **Breaking (`0.4.0`)**: Assistant-generated forms no longer support `password` fields; forms containing them are refused with `"Field type password is not allowed."`, and every built-in form displays `"This form was made by the assistant. Do not enter passwords or keys."`. (`core-771`)
- **Non-breaking**: Settings assistant deletion proposals now use the same current-value comparison and `409 Conflict` message as setting proposals. (`core-765`)
- **Non-breaking**: MCP server settings separate **All tools** from **Only selected tools** and reject saving an empty selection, preventing accidental permission widening. (`core-768`)
- **Non-breaking**: Deduplicate MCP event webhook delivery across handlers sharing a claim-capable subscription store (`60s` claim), retry busy claims (`503`), and persist webhook subscription start cursors via `setStartCursor`. (`core-779`)
- **Non-breaking**: Added suite icons for `af-agnt`, `af-orch`, `af-gtwy`, and `af-engn` in `SUITE_SERVICES` and `SERVICE_GLYPHS`. (`core-772`)
- **Non-breaking**: Populate `ip`, `user_agent`, and `detail_json` for every entry written through `createDbAuditStore` (`writeAudit`, `writeAuditLog`, API key and local user routes) via the new optional second argument of `AuditStore.insert`, and support `filter.ip` in `listAudit` when `auditMigrations` columns exist (checked once per database). (`core-753`)
- **Non-breaking**: Fix unbounded lock state growth by removing freed/expired in-memory lock entries (preserving monotonic fencing tokens) and setting/renewing a 7-day TTL on Redis lock `:seq` keys. (`core-774`)
- **Non-breaking**: Added `extended?: boolean` option to `revertTable` so reverting an extended table (`convertTable(..., { extended: true })`) restores original index names on PostgreSQL and SQLite. (`core-775`)

- **Breaking (`0.4.0`)**: `isDeliverableUrl` throws `SafeFetchError` (`code: 'dns_failed'`) when DNS lookup fails instead of returning `false`. (`core-735`)
- **Non-breaking**: added `assertCoreEnv(env)` (`CORE_BOOL_ENV_VARS`, `CORE_INT_ENV_VARS`) to `@agent-fabric/core/config` and wired it first in the `register()` hook of `af-template` so mistyped core boolean or integer settings fail startup with one error naming all invalid variables. (`core-720`)
- **Non-breaking**: completed built-in OpenAPI route descriptions in `buildCoreRoutes` (`events` and `mcpProtocolVersions` on `/api/capabilities`, `400`/`404` on `POST /api/mcp`, `503` on local-user routes, `405` on `DELETE /api/keys/{id}`). (`core-742`)
- **Non-breaking**: a configuration change made while a service starts, before its Redis subscription is confirmed, is no longer missed.
- **Non-breaking**: improve filled primary, danger, and sign-in button text contrast to WCAG AA (`bg-af-accent-filled` `#0369a1` / `bg-af-status-danger` `#b91c1c`) in light and dark themes, preserving link, border, and icon colours. (`core-764`)
- **Non-breaking**: `createLocalUsersRouter` returns `404` (`not_found`) instead of throwing `URIError` on malformed percent-encoded user IDs. (`core-717`)
- **Non-breaking**: `createSessionManager` throttles `store.touch()` writes via `touchIntervalMs` (default `60_000` ms, `0` writes on every `get()`). (`core-716`)
- **Non-breaking**: `loadMcpTools` `extractText` formats non-text MCP tool content parts (`[image mimeType, N bytes]`, `[audio ...]`, `[resource uri]`, `[type]`). (`core-740`)
- **Non-breaking**: `af-mcp-events` exits `0` with empty stderr on stdout `EPIPE`/`ERR_STREAM_DESTROYED` without advancing the cursor for an unwritten event. (`core-741`)
- **Breaking (`0.4.0`)**: `getEnvBool` and `getEnvInt` reject malformed non-empty settings with value-redacted, setting-named errors; local-login throttlers (`LOCAL_LOGIN_RPM`, `LOCAL_LOGIN_WINDOW_MS`, `LOCAL_LOGIN_GLOBAL_RPM`) now use `getEnvInt`, so `0` disables the limit instead of meaning the default. (`core-719`)
- **Non-breaking**: `GuardedFetchOptions` and `WebhookSettings` accept `allowedHosts` and `env` so `createGuardedFetch` and `isDeliverableUrl` honor `OUTBOUND_ALLOWED_HOSTS` and `OUTBOUND_ALLOW_PRIVATE` (explicit `egress` wins over `env`). (`core-734`)
- **Non-breaking**: `SecretOnceDialog` sets `copied` only after `onCopy` or `navigator.clipboard.writeText` succeeds; on failure or missing clipboard, it selects the text and shows a `role="alert"` manual-copy message. (`core-762`)
- **Non-breaking**: `SuiteShell` shows a `role="alert"` message next to Sign out on non-2xx or network fault without changing or reloading the page. (`core-763`)
- **Breaking (test helper)**: `fakeAfKeys` now treats expired keys as inactive (accepting an optional `now` clock), and `fakeOidcProvider` now requires PKCE `S256` on `issueCode`/`/authorize`, verifies `code_verifier`, `redirect_uri`, and single-use codes on `/token`, and supports optional `clientSecret` authentication. (`core-755`)
- **Non-breaking**: `createDbApiKeyStore.findByHash` now searches all tenants and `touchLastUsed` updates the matched row when `tenantId` is omitted, and populates `ownerActive` from `local_users.is_active` (matched by `created_by` in the same tenant) when `user_id` is `null`. (`core-712`)
- **Non-breaking**: added `0010_event_webhook_deliveries` migration (`af_event_webhook_deliveries` table and `af_event_webhooks.start_cursor`) and the methods (`claimDelivery`, `completeDelivery`, `releaseDelivery`, `setStartCursor`, `restartCursor`) of `createSqlWebhookSubscriptionStore`. (`core-778`)
- **Non-breaking**: `S3StorageProvider.getObject` now treats only `NoSuchKey` as missing (`null`) and rethrows `NoSuchBucket` and bare 404s; `LocalStorageProvider.getObject` and `deleteObject` treat only `ENOENT` as missing and rethrow `EACCES`/`ENOTDIR`. (`core-752`)
- **Non-breaking**: `isSensitiveKey` and `redactText` in `@agent-fabric/core/ops` now redact separator-normalized secret field names (`privateKey`, `sessionId`, `passphrase`, `encryptionKey`, `clientSecret`, `accessToken`, `refreshToken`) and additional text secret forms (`api_key=...`, JSON-labelled secrets, `x-api-key:`, `whsec_...`, `af_live_...`, PEM private key blocks) while preserving non-secret IDs and prose. (`core-751`)
- **Non-breaking**: `safeFetch` now tries each validated resolved address in turn on retryable connection faults (`ECONNREFUSED`, `ENETUNREACH`, `EHOSTUNREACH`, `ENETDOWN`, `EHOSTDOWN`, `EADDRNOTAVAIL`, `ETIMEDOUT`) within the shared `timeoutMs` deadline, stopping immediately without retrying once the request is sent. (`core-733`)

- **Non-breaking**: `createAgentRunner` now catches and logs synchronous/async `onAudit` faults without failing completed runs, and applies `maxToolResultChars` output budgeting to tool error strings. (`core-731`)
- **Non-breaking**: wrapped standalone SQLite writes in `withWriteLock` across `createDbApiKeyStore`, `createDbLocalUserStore`, and `createSqlWebhookSubscriptionStore` so writes survive another request's failing transaction. (`core-704`)
- **Non-breaking**: `OpenAiChatModel.stream()` now throws `StreamIncompleteError` (`code: 'stream_incomplete'`) when an SSE stream ends without `finish_reason` or `[DONE]`, and `FallbackLLM` does not fall back once chunks have been emitted. (`core-745`)
- **Non-breaking**: `OpenBaoSecretStore.resolveRef` now routes `enc:v1:`/`enc:v2:` prefixes through `decryptSecret` (failing closed on malformed values), and `list()` reads records in batches of at most 8 while skipping damaged records with a name-only warning. (`core-725`, `core-725-fix`)
- **Non-breaking**: wrapped SQLite writes in `createSqlCursorStore.set()` with `withWriteLock` so stored cursors survive another request's transaction rollback. (`core-705`)

- **Non-breaking**: wrapped standalone SQLite writes in `withWriteLock` across `createDbConfigStore`, `SqlSecretStore.delete`, and `createSqlSessionStore` so writes survive another request's failing transaction. (`core-703`)
- **Non-breaking**: wrapped standalone SQLite writes in `withWriteLock` across `eventLog.prune`, `createDbAuditStore`, and `createSqlIdempotencyStore` so writes survive another request's failing transaction. (`core-702`)
- **Non-breaking**: exported per-part migration lists (`settingsMigrations`, `sessionMigrations`, `idempotencyMigrations`, `eventMigrations`, `eventWebhookMigrations`) from `@agent-fabric/core/db` for services with custom `users` tables. (`core-708`)
- **Non-breaking**: unreadable saved role settings in `defineRoleCatalogue` now disable the role with an `error` message on `RoleSlot.error` and a warning log without the raw content, while keeping plain bare target text working; an empty text still means not set. (`core-744`)
- **Non-breaking**: `createReranker` now sets `maxTokens = Math.max(256, maxDocs * 24)` and reports `reason: 'truncated'` when `finishReason` is `'length'` or JSON output ends early. (`core-743`)

- **Non-breaking**: `createMcpClient` `options.token` now accepts a sync or async function evaluated before each request, and retries once after HTTP `401` when the function returns a new key. (`core-739`)
- **Non-breaking**: `createAgentRunner` and agent SSE helpers apply the `publicError` rule to model, tool, and stream errors (`PublicError` keeps its text; other errors become `Internal error` with a `requestId` while logging the cause and calling `onError`); the error text of a remote MCP tool from `loadMcpTools` still reaches the model. (`core-730`)
- **Breaking (`@agent-fabric/core/net`)**: cross-origin redirects in `safeFetch` and `createGuardedFetch` now keep only `CROSS_ORIGIN_ALLOWED_HEADERS` (`accept`, `accept-language`, `accept-encoding`, `content-type`, `content-language`, `user-agent`, `cache-control`, `range`, `if-none-match`, `if-modified-since`), replacing `CROSS_ORIGIN_SECRET_HEADERS`. (`core-732`)
- **Non-breaking**: `createConfigInvalidation` `subscribe()` now returns immediately with its cleanup function while subscribing in the background, retries on `ready`, logs once per outage, and emits `{"reconnect":true}` on late success. (`core-723`)
- **Non-breaking**: exported `withWriteLock` from `@agent-fabric/core/db` for standalone SQLite writes and switched SQLite `withTransaction` to `BEGIN IMMEDIATE` to prevent cross-request rollback and stale-snapshot write failures; locks of one call chain nest. (`core-701`)

- **Non-breaking**: `ConfigManager` logs failed background reloads after invalidation and retries with exponential backoff (`1s`–`60s`, `.unref()` timers cancelled on `unsubscribe()`), while `getFresh`/`getFreshDocument` load from the store while a reload is owed. (`core-722`)
- **Non-breaking**: `createDbClient` rejects `DB_SSL`/`pool.ssl` combined with `sslmode`, `ssl`, `sslrootcert`, `sslcert`, or `sslkey` in primary or read addresses, and verifies server certificates against `DB_SSL_CA_FILE` (without hostname check) when `DB_SSL=require`. (`core-721`)
- **Non-breaking**: `createOidcClient.exchangeAndVerify` logs UserInfo failures and throws `PublicError` `503 oidc_unavailable` (`retryAfter: 5`) when `roleMapping` or `allowedGroups` is configured and the ID token has no groups claim; `createOidcHandlers` passes this answer on and also regards the group rules of its `access` option. (`core-713`)
- **Breaking (`@agent-fabric/core/auth`, `af-template`)**: removed `unknownIpRpm`, `resolveUnknownIpRpm`, `LOCAL_LOGIN_UNKNOWN_IP_RPM`, `DEFAULT_LOCAL_LOGIN_UNKNOWN_IP_RPM`, and `NO_IP_GLOBAL_BUCKET_KEY`; requests without a trusted client IP are throttled per username only (`u:<username>`). (`core-718`)
- **Non-breaking**: `createLogoutHandler` still clears the session cookie, logs via `onRevokeError` (or `console.error` by default), and returns `503 session_revocation_failed` when server-side revocation throws; the session in `sessionStore`/`sessionManager` is still ended and `onLogout` still runs. (`core-715`)

- **Breaking (`assertCsrf`)**: reject `Sec-Fetch-Site: same-site` without an `Origin` header by default; pass `allowSameSite: true` in `CsrfConfig` to restore the previous behaviour. (`core-710`)
- **Non-breaking**: fix `getTokenCount` and `splitText` blocking on long unbroken strings by cutting only runs of more than 64 letters, signs or blanks; other text keeps its exact count, words stay whole, and no character is lost. (`core-709`)
- **Non-breaking**: `createApiKeyRoutes` now leaves `api_keys.user_id` as `null` by default for `local` users too (recording `actor.subject` in `created_by`), preventing 503 foreign-key failures when `userId` is omitted. (`core-711`)
- **Non-breaking**: narrow central API key `scopes` by the local row in `intersect` mode, return `keyId` from `apiKeyAuthToMcp`, and fail closed on missing `keyId` in the `mcp-events.md` `isStillAllowed` guide sample. (`core-707`)
- **Non-breaking (`af-template`)**: fix `code/template/entrypoint.sh` to preserve `*_CA_FILE` and `SSL_CERT_FILE` path variables instead of hydrating and unsetting them. (`core-706`)

- **Breaking**: `assertCsrf` checks every request that carries the session cookie, also with an `Authorization: Bearer` or API key header (`prefersBearer` defaults to `false`). Without the cookie, Bearer and the headers in `apiKeyHeaders` (default `x-api-key`) skip the check. (`core-303`)
- **Non-breaking (documentation only)**: aligned overview exports, options, file names, and Unreleased default descriptions with implemented code; removed planned dynamic tool APIs. (`core-629`)
- **Non-breaking**: added adoption guide start page `docs/ADOPTION.md`, TypeScript sample compilation test `code/packages/core/test/docs/adoption.test.ts`, and `mcp-events.md` sample corrections (`core-607`).
- **Non-breaking**: `readBodyWithLimit`, `readJsonWithLimit` and `parseJsonBody` throw a `TypeError` when the request body was already read, instead of returning an empty body (`core-626`).
- **Non-breaking**: added adoption guide `docs/adoption/requests.md` covering request body limits, public error handling, and rate limiting (`core-626`).
- **Non-breaking**: fixed template authentication logs (`code/template/src/`) to record `error.name` instead of minified `error.constructor.name` in `errorClass` (`core-630`).
- **Non-breaking**: added adoption guide `docs/adoption/mcp.md` covering MCP server (`createMcpHandler`), MCP client (`createMcpClient`), and own `SkillProvider` migration (`core-628`).
- **Non-breaking**: added adoption guide `docs/adoption/mcp-events.md` covering offering events, `subscribeMcpEvents`/cursor stores/`af-mcp-events` CLI, and webhook delivery (`core-616`).
- **Non-breaking**: added adoption guide `docs/adoption/outgoing-models.md` covering outbound HTTP (`safeFetch`), Redis, and model client usage (`core-627`).
- **BREAKING (`eventOptions.webhooks`)**: require `eventOptions.webhooks.isStillAllowed({ tenantId, subject, keyId, event })` and add optional `McpAuthContext.keyId` so revoked or under-scoped keys stop receiving webhook deliveries (`core-345`).
- **Non-breaking**: added `af-mcp-events` CLI bin to `@agent-fabric/core` for subscribing to MCP events from non-TypeScript programs (`core-347`).
- **Non-breaking**: added `createFileCursorStore` and `createSqlCursorStore` (`af_event_cursors` via `0009_event_cursors` migration) in `@agent-fabric/core/mcp` for persistent `subscribeMcpEvents` cursors (`core-346`).
- **Non-breaking**: added optional SEP-3415 MCP webhook event delivery via `eventOptions.webhooks` (`store`, `ttlMs` default `3600000` ms, `trustedOrigins`) using `nodeWebhookSender` and periodic expired-subscription pruning (`core-344`).
- **Non-breaking**: added `subscribeMcpEvents` and `createInMemoryCursorStore` in `@agent-fabric/core/mcp` for resilient single-call SEP-3415 event subscriptions (default reconnect backoff `1000` ms up to `60000` ms; deduplication window `1000` event IDs). (`core-340`)
- **Non-breaking**: migrated `createMcpClient` (`@agent-fabric/core/mcp`) to `@modelcontextprotocol/client` (`^2.6.0`) with automatic `1.x`/`2026-07-28` protocol negotiation, `-32022` reconnect-and-retry, `safeFetch` outbound safeguards, and explicit `McpProtocolError` on `input_required` (`core-336`, `core-352`).
- **Non-breaking**: MCP event streams now periodically re-authenticate via `eventOptions.recheckAuthMs` (default `60000` ms) and terminate with `EventsError('forbidden')` if the key is revoked or required scopes are removed (`core-343`, `core-355`).
- **Non-breaking**: added optional `events` and `mcpProtocolVersions` fields to `createCapabilitiesHandler` and `buildCapabilitiesPayload` in `@agent-fabric/core/ops` (`core-341`).
- **Non-breaking**: added `eventOptions` (`McpEventOptions`: `checkIntervalMs` default `2000`, `heartbeatMs` default `30000`, `pollSubscriptionTtlMs`, `maxSubscriptions`) for MCP Events and logged unexpected `check()` errors so clients get a neutral error without leaking error text (`core-342`, `core-353`).
- **Non-breaking**: added `createSqlWebhookSubscriptionStore` (`@agent-fabric/core/mcp`) and `0008_event_webhooks` (`af_event_webhooks`) in `@agent-fabric/core/db` for multi-process SEP-3415 webhook subscriptions with `SecretStore`-encrypted signing secrets (`core-339`, `core-354`).
- **Non-breaking**: added SEP-3415 `events` option and `defineMcpEvent` to `createMcpHandler` and `createLazyMcpGatewayHandler` with per-event scope checks, `[tenantId, subject]` principal binding, and audit logging on refusal (`core-337`).
- **Non-breaking**: served MCP protocol `2026-07-28` alongside `2025-11-25` at the same `/api/mcp` address via `@modelcontextprotocol/server`, exporting `DEFAULT_MCP_LIST_TTL_MS` (`listTtlMs` defaults to `60000` ms), with per-request `AsyncLocalStorage` auth isolation, private list cache TTL/bounds, and cancellation signal propagation; malformed requests answer `-32600`/`-32602` in place of `-32700`/`-32000` and an empty batch answers `400` in place of `202` (`core-335`, `core-349`).
- **Non-breaking**: added interface adoption guide `docs/adoption/interface.md` and linked to it from `docs/SUITE_CHROME_MIGRATION.md`. (`core-615`)
- **Non-breaking**: added browser-safe `@agent-fabric/core/config/schema` entrypoint exporting `defineSettings`, `UnknownSettingError`, and schema types (`core-623`).
- **Non-breaking**: widened `Migration.run` return type to `unknown` in `@agent-fabric/core/db` so migrations returning `convertTable` or `revertTable` compile cleanly and are awaited on PostgreSQL. (`core-622`)

- **Non-breaking**: exported `sha256` and `hmacSha256` from `@agent-fabric/core/auth` (`core-617`) and added adoption guides `docs/adoption/settings-data.md` and `docs/adoption/sign-in.md` (`core-614`, `core-618`, `core-619`).
- **BREAKING (own `SkillProvider`)**: migrated MCP server (`@agent-fabric/core/mcp`) to `@modelcontextprotocol/server` 2.6 with unchanged public API, tool/OpenAPI schemas, permissions, and wire replies for all valid requests (`core-334`):
  - `SkillProvider.register(server)` now receives `McpServer` from `@modelcontextprotocol/server`. Custom providers that call `server.server.setRequestHandler(<zod schema>, ...)` in the 1.x form will cause every MCP request to return `500` — use `setRequestHandler('skills/list', { params: schema }, handler)` and import `ResourceTemplate` and errors from `@modelcontextprotocol/server`. Providers created via `createSkillProvider` need no change.
  - Malformed requests (missing or wrongly typed params) now answer JSON-RPC `-32602` instead of `-32603`; unknown resource URIs answer `"Resource not found: <uri>"` with `data.uri`; a `task` field in `tools/call` is ignored instead of refused.
- **Non-breaking**: composed `SettingsPage` (`AuthenticationSection`, `ApiKeysPanel`, `AuditPanel`, `ConfigAssistantPanel`) behind `AuthGate` on `/settings` and `/assistant` with `?section=` deep links and a single Settings nav entry (`core-602`).
- **BREAKING (template sessions)**: enabled shared OIDC sign-in (`createOidcHandlers`), persisted opaque revocable SQL sessions (`createSqlSessionStore`), wired the core DB API key adapter (`createDbApiKeyStore`) and shared OpenAPI descriptors (`includeCoreRoutes: true`) in `code/template/`; existing signed template session cookies require sign-in again. (`core-601`)
- **Non-breaking**: added `createEventLog`, `toCheck`, `EventCursorError`, and `EventDataTooLargeError` in `@agent-fabric/core/db` backed by `0007_events` (`af_events`, `af_event_marks`) for transactional, multi-process event streaming. (`core-338`)
- **Non-breaking**: added `AuditPanel` and `auditApi` (`core-511`), `ProvidersPanel` (`core-513`), and `McpServersPanel` (`core-514`) in `@agent-fabric/core/ui`.
- **Non-breaking**: added `'default'` export condition alongside `'import'` in `@agent-fabric/core` and `@agent-fabric/models` `package.json` `exports` so Node 22+ CommonJS `require()` resolves ESM entrypoints (`core-609`).
- **Non-breaking**: added `coreRoutes` / `buildCoreRoutes` / `buildCoreSecuritySchemes` / `coreErrorSchema` in `@agent-fabric/core/ops`, `includeCoreRoutes` / `coreRouteOptions` on `createOpenApiDocument` / `createOpenApiHandler`, and OpenAPI 3.1 tuple/exclusive-bound normalization (rejecting unsupported legacy keywords). (`core-315`)
- **Non-breaking**: added repeat protection (`idempotency` helper) in `@agent-fabric/core/ops`. (`core-320`)
- **Non-breaking**: added `ApiKeysPanel` and `apiKeysApi` to `@agent-fabric/core/ui` for self-service API key creation, listing, and revocation. (`core-510`)

- **Non-breaking**: added `createApiKeyRoutes`/`createApiKeyHandlers` and `createAuditRoutes`/`handleListAudit` in `@agent-fabric/core/auth` for tenant-scoped API key management and keyset-paginated audit log listing. (`core-329`)
- **Non-breaking**: added opt-in `@agent-fabric/core/testing` helpers (`fakeOidcProvider`, `fakeAfKeys`, `temporaryDb`) for service tests. (`core-603`)
- **Non-breaking**: added `AuthGate` and `useSession` in `@agent-fabric/core/ui`, and updated `LoginScreen` to read `return_to` via `safeReturnPath`. (`core-515`)

- **Non-breaking**: added `resolveVersion()` and `CORE_VERSION` in `@agent-fabric/core/ops`, extended `createHealthHandler` with `build`, `commit`, and `coreVersion`, and added `critical` (default `true`) and `AbortSignal` support with `200` `status: 'degraded'` for failed optional checks in `createReadyHandler`. (`core-316`)
- **Non-breaking**: added `ModelRolesPanel` to `@agent-fabric/core/ui` for category-grouped AI model role configuration, target validation, environment provenance display, and per-role testing. (`core-512`)
- **Non-breaking**: added `createLocalLoginHandler`, `createSessionInfoHandler`, and `createLoginCapabilitiesHandler` to `@agent-fabric/core/auth` for ready-made sign-in, session info, and capability routes. (`core-328`)

- **Non-breaking**: added `createOidcHandlers` (`login`, `callback`, `logout` with PKCE `S256`, `nonce`, browser-bound state cookie, `resolveOidcAccess` enforcement, `onError`, and `303` POST logout redirect), `safeReturnPath` (ASCII-encoded, `<= 1024` chars), `tokenAuthMethod` (`'client_secret_basic' | 'client_secret_post'`), and per-configuration `createOidcClient` caching in `@agent-fabric/core/auth`. (`core-310`)
- **Behavior change** (`@agent-fabric/core/auth`): `DISCOVERY_CACHE_MS` increased from 5 min to 1 hour (`3_600_000` ms). (`core-310`)

- **Non-breaking**: added `resolveOidcAccess` (reading `process.env` when `settings.env` is omitted) and `deriveKeyRole` in `@agent-fabric/core/auth` for unified OIDC group/role/first-user evaluation and `<service>:admin` API-key role derivation. (`core-311`)
- **Behavior change** (`@agent-fabric/core/auth`): `parseAllowedGroups`, `parseRoleMapping`, and `parseDefaultRole` (used by `resolveOidcConfig`, `identityFromClaims`, and `resolveOidcAccess`) now accept JSON array syntax (`["group a","group b"]`) for `OIDC_ALLOWED_GROUPS`, treat `OIDC_DEFAULT_ROLE=none` (any case) or `defaultRole: null` as no default role (while unset/empty remains `'user'`), and throw `OidcError` naming the setting without leaking values on mistyped or empty-result `OIDC_ALLOWED_GROUPS` / `OIDC_ROLE_MAPPING` values. (`core-311`)

- **Non-breaking**: added `parseCookies`, `getCookie`, and `parseBearer` to `@agent-fabric/core/auth` and `parseJsonBody` to `@agent-fabric/core/ops`, enforcing `application/json`/`+json` Content-Type (`415`), bounded reads (`413`), valid JSON (`400 invalid_json`), and schema validation (`400 invalid_request` naming field paths without input values). (`core-327`)

- **Non-breaking**: added optional `accountRpm` to `throttleLocalLoginAsync`, added `peek()` on `AsyncRateLimiter` (in-memory & Redis), and added `createFailedAttemptLimiter` in `@agent-fabric/core/auth` for shared per-credential (SHA-256) and per-address failed-attempt limiting without counting successful sign-ins (store errors fail closed by default). (`core-326`)
- **Breaking** (`@agent-fabric/core/auth`): `TRUST_PROXY` now accepts either a non-negative integer hop count or a comma-separated list of trusted IPv4/IPv6 addresses and CIDR networks (invalid entries throw naming the offending entry instead of falling back to `0`), strips ports/brackets (`[v6]:port`, `[v6]`, `v4:port`), rejects non-IP entries, and exports `resolveClientAddress(request, peerAddress?, env)` and startup `assertTrustProxy(env)` (called in `af-template` `instrumentation.ts`). (`core-333`)
- **Non-breaking**: `@agent-fabric/core/ai` reranker accepts `RerankOptions.budgetMs`, returns original order with `reranked: false` and `reason: 'busy'` (or `'failed'` when no usable scores are parsed, no `degraded` field), reports `reranked` on `RerankResult`, and keeps ported `splitText` oversized-segment test coverage. (`core-406`)

- **Behavior change** (`@agent-fabric/core/auth`): `createSessionManager` now defaults cookie `Secure` to `true` unless `publicUrl` starts with `'http://'` (local HTTP dev/test must pass `publicUrl: 'http://...'` or `secure: false`) and runs `assertSecrets` on creation (throwing on missing, placeholder, or `< 32`-char `AUTH_SESSION_SECRET` when enforced); added server-side `SessionStore` (`createSqlSessionStore` on `user_sessions` for PostgreSQL/SQLite via migration `0005_user_sessions_text_user_id` and `createRedisSessionStore` for Redis), `cookieName`, `idleTimeoutSeconds`, `secrets: [current, previous?]` rotation, and `AsyncSessionManager` support across `createLocalUserSession`, `createLocalSessionAuthenticator`, `createLocalUsersRouter`, and `createLogoutHandler` (with `503` + clearing cookie + `onError` on store failure). (`core-309`)
- **Non-breaking**: added `defineRoleCatalogue`, `parseTargets`, `formatTargets`, and saved role-slot resolution (`resolveRole(key)`) in `@agent-fabric/core/ai` backed by `FallbackLLM` with opt-in `failOpen` fallback to the service default model (`defaultFailOpen` defaults to `false`). (`core-407`)
- **Non-breaking**: added `getEnvIntStrict` and `getEnvBoolStrict` in `@agent-fabric/core/config` to fail startup on mistyped numbers or switches (digits-only safe integers within optional inclusive `min`/`max` bounds; `1`/`0`, `true`/`false`, `yes`/`no`, `on`/`off`), returning `fallback` when unset and throwing an error naming the setting (`*_FILE` included) on empty or invalid values; existing `getEnvInt` / `getEnvBool` unchanged. (`core-324`)

- **Non-breaking**: added `assertSecrets` and exported secret-validation types in `@agent-fabric/core/config` for startup secret checks (default `minLength` 32, production enforcement / non-production warnings, case-insensitive `SECRET_CHECK_MODE` override with validation error on unknown values, `optional` skips only missing/blank values, non-blank `extraPlaceholders` prefixes/substrings, and aggregated `SecretValidationError` naming every invalid setting; existing `validateSecret`, `requireValidSecretEnv`, and `MIN_SECRET_CHARS` unchanged). (`core-214`)
- **Non-breaking** (behavioral fixes): unified model failover and cooldowns in `@agent-fabric/core/ai` (`FallbackLLM` flattens nested `fallbackLlm`, tries all targets when all circuits are open, backs off timeouts 5s -> 180s, treats HTTP `status` as timeout only on `408`/`504`, stops immediately on caller abort including during cooldown waits and mid-stream without recording failures, propagates mid-stream timeouts into the timeout streak, reports `servedBy` on completions and final stream chunks, and adds `defineServiceRoles().resolveTargets(role)` / `parseRoleTargets` for ordered role target chains); `@agent-fabric/models` `ModelSlotRunner` delegates failover, cooldowns, and target parsing to `@agent-fabric/core/ai` while preserving its public API and flag-gated `/slots` probing. (`core-405`)

- **Non-breaking**: added normalized refusal `reason` (`'introspection_throttled' | 'key_limit' | 'expired' | 'revoked' | 'owner_inactive' | 'unknown' | 'unavailable'`) on failed `ApiKeyAuthResult` values and propagated `role` and `groups` from `af-keys` introspection replies on accepted central keys. (`core-331`)
- **Non-breaking**: added `choice` type (with `options`) to `defineSettings`, validated `choice` values in `ConfigManager.set()`, and added `FieldRenderer` to `@agent-fabric/core/ui` for schema-driven settings forms (`string`, `number`/`int`, `boolean` with ConfigManager string parsing, `choice`, `secret`, `json`/`document`, `null` to clear a setting to its default, `role="alert"` save errors, and optional `onTest`). (`core-504`)
- **Breaking** (`@agent-fabric/core/ui`): removed deprecated `AppShell` slots (`header`, `sidebarHeader`, `sidebarFooter`, `topbar`) and enabled `SuiteShell`'s Settings link by default (`settingsHref = '/settings'`); added `userLabel(session)` and updated `SuiteShell` with a small-screen account menu, single Settings entry ownership, exact `'/'` + longest-path active nav matching (reading `window.location.pathname` in an effect when `currentPath` is omitted), active styling on the Settings entry, and optional `/api/health` version/build hydration. (`core-506`)
- Fixed (`af-template`): resolved `@agent-fabric/core/ui` content path in `tailwind.config.mjs` via `import.meta.resolve('@agent-fabric/core/ui')` so Tailwind builds all core UI utility classes in both workspace and standalone installs. (`core-506`)
- **Non-breaking**: added optional `ConfigStore.compareAndSet` (implemented in `createDbConfigStore`), `ConfigConflictError` (`409`), and atomic `ConfigManager.setIfUnchanged()` (using `updatedAt` marks for secrets), and updated `ConfigAssistantPanel` to supply `before` from displayed entries, pre-check all diffs, keep unapplied diffs on mid-apply conflict, validate `choice` proposals, send redacted current settings to `runner.stream()`, and render the hand-over button only with `onEscalate`. (`core-507`)
- **Non-breaking**: added `defineSettings` / `UnknownSettingError` schema enforcement, `getDocument` / `setDocument` / `getFreshDocument` nested JSON documents with per-field secret encryption, non-clearing `invalidate()` reloads with `getFresh()`, and `invalidationChannel` on `ConfigManager`. (`core-209`)
- **Non-breaking**: added `createConfigInvalidation(redis, subscriber)` in `@agent-fabric/core/cache` and `ConfigManager.unsubscribe()` for real `ioredis` pub/sub cache invalidation across replicas. (`core-210`)
- **Breaking** (`@agent-fabric/core/auth`): `authenticateApiKey` defaults `grantMode` to `'intersect'`, adds `localKeyPrefixes`, `hashers` (`sha256`, `hmacSha256(pepper)`), `ApiKeyStore.findByHash`, `expiresAt` / `ownerActive` enforcement, `acceptWildcardGrants` (default `false`), and per-configuration caching in `getEnvAfKeysClient`. (`core-307`)
- **Non-breaking**: added `createDbApiKeyStore(client, { tenantId, service })` in `@agent-fabric/core/auth` for Drizzle-backed `api_keys` persistence on PostgreSQL and SQLite (`service` is required, `'af'` is refused, and `findByHash` joins `users.is_active`). (`core-308`)
- **Non-breaking**: added `sendWebhook` and `isDeliverableUrl` to `@agent-fabric/core/net` for signed POST webhook delivery (`X-AF-Timestamp`, `X-AF-Signature`, configurable `headerNames`, redirect refusal, default timeout of 10 s (`10_000` ms) overridable via `timeoutMs`, and save-time egress/port validation). (`core-319`)
- **Non-breaking**: `safeFetch` `allowedHosts` and `OUTBOUND_ALLOWED_HOSTS` (with `SCRAPER_ALLOWED_INTERNAL_HOSTS` fallback) accept `host`, `host:port`, and `*.domain` (matching one or more subdomain labels, never the bare domain); listed hosts may resolve to private ranges while metadata and link-local addresses remain refused, and 6to4/NAT64 addresses are judged by their embedded IPv4 address. (`core-332`)
- **Breaking** (`@agent-fabric/core/ai`): `ChatCompletionResult.usage` and `TokenUsage` fields are now optional (`undefined` when unknown, never `0`). (`core-402`)
- **Non-breaking** (`@agent-fabric/core/ai`): `ChatRequest` adds optional `model` and `timeoutMs`, `toolChoice: 'required'`, and `responseFormat` with `type: 'json_schema'`. (`core-402`)
- **Breaking** (agent audit readers expecting numbers): agent audit token fields are now optional (`undefined` when unknown); readers must handle missing values instead of assuming numbers. (`core-402`)
- **Non-breaking**: added `createGuardedFetch` to `@agent-fabric/core/net` for SSRF-guarded native `fetch` requests (`Request`, `URL`, `Headers`, `FormData`, `Blob`), streamed replies, per-hop redirect validation with cross-origin credential stripping, and `AbortSignal` cancellation. (`core-318`)
- Fixed: `withTransaction`, `runAdvisoryMigrations` (PostgreSQL), and `PostgresAdvisoryLock` acquire pool clients via `connectWithErrorGuard`, attaching an `'error'` listener so unexpected backend disconnects do not crash the process and releasing errored/poisoned connections via `client.release(err)` so the pool discards them. (`core-204c`)
- **Non-breaking**: added opt-in shared table migrations (`usersMigrations` with `sqliteForeignKeysOff: true`, `apiKeysMigrations`, `auditMigrations`), extended Drizzle schemas (`usersExtended`, `apiKeysExtended`, `auditLogsExtended`), and `checkTableShape` / `TableShapeError` in `@agent-fabric/core/db`. (`core-206`)
- **Breaking** (primary key): added `0004_tenant_app_config` migration in `coreMigrations` changing `app_config` primary key to `(tenant_id, key)`, and exported `createDbConfigStore(client, { tenantId })` (`DbConfigStoreOptions`) from `@agent-fabric/core/config` for tenant-scoped settings rows. (`core-207`)
- **Breaking** (callers relying on valid widgets only): `parseGenerativeWidgets` now returns `ParsedGenerativeWidget[]` with `'invalid'` entries (alongside `InvalidGenerativeWidget` and `GenerativeWidgetViewProps.widget: unknown`), and `isGenerativeWidget` enforces `200`-row, `200`-chart-data, `50`-action, `50`-form-field, and `50`-table-column limits. (`core-509`)
- Added: `createMcpClient` (`McpClient`), `McpToolError`, `McpProtocolError`, `maxPages`, `maxTools`, and default constants in `@agent-fabric/core/mcp` for stateless Streamable HTTP MCP calls backed by SSRF-guarded `safeFetch`, with cursor pagination, SSE/JSON response parsing (skipping server-initiated `method` messages), configurable retries (`0` by default), `timeoutMs` default `30000`, `maxResultBytes` default `1048576`, `maxPages` default `100`, `maxTools` default `1000`, and `AbortSignal` support. (`core-314`)
- **Non-breaking**: added `pendingMigrations` and `runAdvisoryMigrations({ dryRun: true })` in `@agent-fabric/core/db` to inspect unapplied migrations without applying them. (`core-205`)
- **Breaking**: `createSecretStore()` without configuration now throws instead of returning an in-memory store. Pass explicit `backend: 'memory'` (or `SECRETS_BACKEND=memory`) for ephemeral storage, pass a `DbClient` (`client`) for SQLite/PostgreSQL storage, or configure `OPENBAO_ADDR` for OpenBao (setting only `DATA_DIR` or `DATABASE_URL` without `client` still throws). Added `list(prefix)` on `LocalSecretStore` / `SqlSecretStore`, with literal prefix filtering and sorted full keys including nested paths. (`core-212`)
- **Breaking** (implicit replacement, permanent delete, relative list): `OpenBaoSecretStore` validates KV v2 envelopes (`SecretStoreProtocolError`), merges scalar `set` with CAS, requires `replace: true` in `setRecord`, soft-deletes in `delete`, adds `getRecordWithVersion` / `deleteVersions` / `destroyAll`, and lists sorted recursive full keys. (`core-213`)
- **Non-breaking**: added `convertTable` (with `extended` option), `revertTable`, and ready-made column converters (`uuidToText`, `isoTextToTimestamp`, `toJsonText`, `toBoolean`, `booleanToInt`, `intToBoolean`) in `@agent-fabric/core/db`. (`core-215`)
- **Breaking** (unknown-IP common bucket): added `throttleLocalLoginAsync` and `AsyncRateLimiter` support in `authenticateApiKey` (sign-in fails closed, API keys fail open by default), and removed the unknown-IP common login bucket. (`core-305`)
- **Non-breaking**: added `writeAudit` (`ip`, `userAgent`, `redactText` detail cleaning, `onAuditError`, never throws), `listAudit` (tenant-scoped cursor pagination), and optional `auditAppendOnly` migration triggers in `@agent-fabric/core/db`. (`core-321`)
- Added: `Button`, `Input`, `Select`, `Textarea`, `Switch`, `Tabs`, and `RequestState` UI primitives in `@agent-fabric/core/ui`, and removed `PageLayout` double margin. (`core-501`)
- Added: keyboard-accessible native `<dialog>` `Dialog` and `SecretOnceDialog` in `@agent-fabric/core/ui`, and updated `ConfirmDialog` to use `Dialog`. (`core-502`)
- **Breaking**: added `SettingsPage` (`?section=id` query routing, responsive section nav, read-only locked sections) in `@agent-fabric/core/ui`; deprecated `SettingsDialogue` and removed its placeholder `apiKeys`, `auditLog`, and `models` tabs. (`core-503`)
- **Breaking**: required `localEnabled`, `isAdmin`, and `canChangeOwnPassword` props on `LocalUsersPanel` in `@agent-fabric/core/ui`, added distinct `no-access`/`error`/`empty` states, and added `AuthenticationSection`. (`core-505`)
- Added: `formatSseEvent` and `createSseResponse` in `@agent-fabric/core/agent` (no Node built-ins) and routed `encodeSseEvent`/`toSseResponse` through them. (`core-330`)
- Added: moved `readAgentSse` to `agent/sse.ts`, sent last 20 messages (`historyLimit`) in `AssistantChat`, aborted active stream on unmount, and appended `text_delta` parts. (`core-508`)
- **Breaking**: (tool error mapping) added `enabled` (`MCP_ENABLED`), `scopeMatcher` (default exact scopes plus `admin`/`*` bypasses; configurable aliases), `rateLimit`, `maxBodyBytes`, `allowedOrigins`, resilient `onAudit`, `errorMapper` (default `publicError`), and `maxOutputChars` on errors/descriptions to `createMcpHandler` / `createLazyMcpGatewayHandler`. (`core-312`)
- **Breaking**: (for `< 200` char budgets) added `paginate(items, { cursor, maxChars })` in `@agent-fabric/core/mcp`, threw `RangeError` for `maxChars < 200` in `applyOutputBudget`/`paginate`, and guaranteed valid JSON when truncating structured results. (`core-313`)
- Fixed: `withTransaction` releases the PostgreSQL connection with the error after a failed `ROLLBACK`, so the pool discards the broken connection. (`core-204b`)
- Added: `createRateLimiter` (`AsyncRateLimiter`) and `createLock` (`Lock`) in `@agent-fabric/core/cache` supporting in-memory (default), Redis shared counters/fenced locks, PostgreSQL advisory locks, and `onStoreError: 'open' | 'closed'` (shared rate limiters and locks default to `'closed'`). (`core-304`)
- **Behavior change**: `authenticateLocalUser` tries legacy password verifiers `[taskSaltHash, msgsScrypt]` by default (`legacy: []` disables them) and rehashes eligible successful logins unless `rehashOnLogin: false`; explicit `verifyPassword(..., { legacy })` also supports these verifiers. Local usernames now match case-insensitively (`LocalUserConflictError` on collisions). (`core-306`)
- Fixed: OTLP span string attributes and error `statusMessage` pass `redactText` before export, and added `ExportSpansOptions.attributeAllowList`. (`core-322`)
- Added: `buildSecurityHeaders` / `applySecurityHeaders` infer `Strict-Transport-Security` from HTTPS `publicUrl` and support per-response `formAction` CSP sources; template forwards `PUBLIC_URL`. (`core-325`)
- **Breaking**: `safeFetch` adds `egress: 'public' | 'private' | 'any'` (always refusing cloud metadata and link-local addresses), maps `OUTBOUND_ALLOW_PRIVATE=true` and `SCRAPER_ALLOW_INTERNAL_URLS=true` (deprecated warn-once alias) to `'private'`, treats `allowedPorts` as an exact allow-list (default `[80, 443]`), and exports `blockedAddressRanges`, `metadataHosts`, and `parseIpLiteral`. (`core-317`)
- Added: `RUN_FILES`, `BriefLimitsSchema`, `BriefFileSchema`, `ProxyFileSchema`, `TokenFileSchema`, and `runFilesJsonSchema()` in `@agent-fabric/core/agent`. (`core-323`)
- Added: `PUBLIC_ERROR_SYMBOL` common caller-facing error mark in `@agent-fabric/core/ops` and caller-facing mappings for `InvalidCursorError` (`400 invalid_cursor`) and `ConfigLockedError` (`409 config_locked`). (`core-301c`)

- **Breaking**: `createAgentRunner` checks `maxTotalTokens` after each model reply before executing tool calls, ending the run with `finishReason: 'budget'`. (`core-106`)
- **Breaking**: `createAgentRunner.stream()` closing/cancelling the stream reader now aborts active model/tool execution unless `detached: true` is set; queued events are bounded by `maxQueuedEvents` (default `1000`). (`core-107`)
- **Breaking**: `resolveRedisConfig`, `parseSentinelHosts`, and `buildRedisOptions` add `REDIS_BACKEND` (`memory | standalone | sentinel`), `REDIS_CA_FILE`, and standalone `host`/`port` (rejecting `url` + `host`); strict sentinel validation rejects empty lists, empty hosts, and non-numeric/empty/out-of-range ports, and strips IPv6 brackets (`[::1]:26379` -> `::1`). (`core-110`)
- Fixed: `subscribeChannel` runs `onMessage` once outside the `JSON.parse` `try/catch` and routes sync/async errors to `onHandlerError` or a logged warning. (`core-111`)
- Fixed: `LocalStorageProvider.putObject` uses fixed-length `.tmp-${crypto.randomUUID()}` temp files (supporting up to 255-char names) and `apiKeyAuthToMcp` falls back `subject` to `keyId`. (`core-113b`)
- Fixed: `getRetryAfterMs` prefers finite non-negative `error.retryAfterMs` before `Retry-After` headers. (`core-119`)
- Added: `test:pg` PostgreSQL integration suite (`migrate.pg.test.ts`, `localDb.pg.test.ts`) and CI `postgres:18` service when `TEST_DATABASE_URL` is set. (`core-201`)
- Added: `createDbClient` pool settings (`pool.{max,connectTimeoutMs,idleTimeoutMs,statementTimeoutMs,ssl}`, `DB_POOL_MAX`, `DB_CONNECT_TIMEOUT_MS`, `DB_IDLE_TIMEOUT_MS`, `DB_STATEMENT_TIMEOUT_MS`, `DB_SSL`, `DB_SSL_CA_FILE`), connection parts (`DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` + `*_FILE`), `onPoolError` listeners, and `resolveBackend` accepting `pg`/`postgresql` and `DB_BACKEND_FILE`. (`core-203`)
- Added: `withTransaction` (PostgreSQL/SQLite, isolation level, nested savepoints) and `encodeCursor`/`decodeCursor`/`InvalidCursorError`. (`core-204`)
- Fixed: `ConfigManager.set()` preserves existing `isSecret` when `secret` is omitted, requires `{ secret: false, declassify: true }` to declassify, ignores `'********'`, and propagates injected `env` to encryption helpers. (`core-208`)
- Added: `decryptSecret` codecs `'msgs-v1'` and `'task-columns'`, plus `enc:v2:` key-id rotation (`keys: [{ id, key }]`, `writeFormat` default `'enc:v1'`). (`core-211`)
- Added: `PublicError`, `apiError`, `publicError`, and public `json()` helper in `@agent-fabric/core/ops`. (`core-301`)
- **Breaking**: `readBodyWithLimit` and `readJsonWithLimit` bound body reads to `timeoutMs` (default `30000`) and accept `signal`, cancelling stalled streams with `PublicError` `408`. (`core-302`)

- **Breaking**: A skill file (`SKILL.md`) with invalid YAML or non-mapping frontmatter now throws at load time (`createSkillProvider`, `loadSkillsFromDirectory`); YAML block-list `scopes` / `requiredScopes` are enforced and combined with code scopes. (`core-103`)
- **Breaking**: `createBlobStorage` throws an error naming missing `S3_ENDPOINT` / `S3_BUCKET` when `S3_ENABLED=true` unless `onIncompleteS3: 'local'` is passed. (`core-112`)
- Changed: `redactSensitiveFields` marks cyclic objects and cyclic arrays as `'[Circular]'` (was `'[REDACTED]'` for objects) and serializes `BigInt` values as strings. (`core-114`)
- Fixed: logger and `redactText` (exported from `@agent-fabric/core/ops`, with `redactSensitiveText` as an alias) redact URL `user:password`, `dsn` / `connectionString` / `databaseUrl` / `database_url` keys, and labelled/bearer/prefixed tokens while leaving prose unchanged. (`core-114`)
- Fixed: `loadMcpTools` preserves remote MCP `tool.inputSchema` in `AgentTool.parametersJsonSchema` and `toToolDefinition` passes it to the model unchanged. (`core-104`)
- Fixed: `safeFetch` passes `null` as the `Response` body for `204`, `205`, `304`, and `HEAD` responses instead of throwing. (`core-101`)
- Fixed: `createInMemoryApiKeyStore` populates the prefix map via `add()` so multiple seeded keys sharing a prefix are all retained. (`core-108`)
- Fixed: `FallbackLLM` and `CooldownTracker` honour configured `saturationStatuses` exclusively and check `AbortSignal` before trying further targets. (`core-115`)
- Fixed: `createEmbedder` and `createReranker` propagate `AbortSignal` cancellation to providers, remove listeners in `finally`, and reject cancelled calls instead of continuing batches or falling back. (`core-116`)
- Fixed: `clearSessionCookie` shares the same attribute builder (`name`, `path`, `SameSite`, `Secure`) as `serializeSessionCookie` so custom cookie paths are cleared on logout. (`core-121`)
- Fixed: `bootstrapFirstRunAdmin` uses optional `FirstRunStore.createFirstUser` (implemented in `localDb.ts` with PostgreSQL `pg_advisory_xact_lock` and SQLite `immediate` transaction) so concurrent first starts create at most one admin. (`core-124`)
- Fixed: `handleUpdateLocalUser` returns `501 { error: 'unsupported' }` before any write when the store lacks `updateUser` and the request includes fields beyond `isActive`. (`core-123`)
- Fixed: `createOidcClient` merges partial options field-by-field with environment config before validating, and shares form-encoded `encodeBasicClient` between token and revocation requests. (`core-122`)
- **Breaking**: `resolveBackend` throws on conflicting `DATABASE_URL` and `DB_BACKEND=sqlite` or unknown backends and lets `options.backend` override env; `resolveSqlitePath` preserves `':memory:'`; `assertHaTopology` requires HA whenever `haMode` or `replicas > 1` after options are applied. (`core-202`)
- Fixed: `safeFetch` races DNS resolution against `timeoutMs` and the caller abort signal on every hop. (`core-102`)
- Fixed: `createAgentRunner` (`run` and `stream`) races model resolution and tool execution against the run signal so `timeoutMs` and aborts apply to every step. (`core-105`)
- Fixed: `LocalStorageProvider.putObject` writes to a temporary file in the same directory and renames atomically, removing the temporary file on failure. (`core-113`)
- Fixed: `authenticateApiKey` isolates synchronous and asynchronous `touchLastUsed` failures via optional `onTouchError` (defaulting to a secret-safe warning) without failing sign-in. (`core-109`)

### `@agent-fabric/models`

- **Non-breaking**: `BaseModelProvider.ensureChatModelExists` and `ensureEmbeddingModelExists` now call `this.discover()` instead of `this.getModelList()`, enforcing the discovery timeout during `loadChatModel` / `loadEmbeddingModel`. (`core-750`)
- **Non-breaking**: `TransformerEmbedding` clears a rejected `pipelinePromise` so the next `embed` call retries loading the pipeline. (`core-749`)

- **Non-breaking**: `OllamaLLM.generateObject` and `OllamaLLM.streamObject` now honour `signal`, `options.timeoutMs`, `options.model`, and `num_ctx` (`numCtx`) like `generateText`. (`core-747`)
- **Non-breaking**: `OpenAILLM.streamText` now throws `StreamIncompleteError` (`code: 'stream_incomplete'`) when an SSE stream ends without `finish_reason` or `[DONE]`, using public `asResponse()` and `Stream.fromSSEResponse`. (`core-746`)
- **Non-breaking**: `RerankerClient` now fails open when no response entry has a valid index and finite score, sorts unscored documents after scored documents in input order (including with negative scores), and caps HTTP error reasons at 100 characters while omitting HTML error pages. (`core-748`)
- **Breaking**: added bounded `provider.discover({ timeoutMs = 8000, signal })`, moved Gemini discovery API key to `x-goog-api-key` header, ran `Provider.parseAndValidate` before persisting in `addProvider` / `updateProvider`, and reported provider discovery failures via `status: 'error'` and `error` fields instead of a synthetic model entry. (`core-404`)
- **Breaking**: `OllamaLLM` supports cancellation via `AbortSignal`, reports `usage` from `prompt_eval_count` / `eval_count` and `finishReason` from `done_reason`, generates random tool call IDs, and rejects explicit `toolChoice` values other than `'auto'`. (`core-402`)
- **Non-breaking**: `StreamTextOutput` tool calls add optional `index` and `argumentsDelta` fields for streamed tool call assembly. (`core-402`)
- **Breaking**: `OpenAILLM` forwards `signal?: AbortSignal` on `GenerateTextInput` / `GenerateObjectInput` / `GenerateOptions`, reads token `usage` from replies and streams (`stream_options: { include_usage: true }`, omitting unknown fields instead of `0`), throws `InvalidToolArgumentsError` on non-JSON tool arguments (instead of `{}`), and `OpenAIProvider` throws on invalid `customHeaders` at creation. (`core-403`)
- **Non-breaking**: added `toChatModel(provider, modelId, options?)` and `toEmbedder(provider, modelId, options?)` in `@agent-fabric/models` (`coreAdapter.ts`) to adapt model providers to `@agent-fabric/core/ai` `ChatModel` and `EmbeddingModel`. (`core-402`)
- Fixed: `OllamaLLM` unifies `generateText` and `streamText` tool schemas via `toOllamaTools` (full `z.toJSONSchema`) and makes context size configurable via `numCtx` (default `32000`). (`core-117`)
- Fixed: `createGatewayEndpointResolver` throws `unknown provider <id>` without falling back to `OPENAI_*` env vars when `providerId` is unknown (and `ModelSlotRunner` skips those targets with error recording), and `RoleCircuitBreaker` skips cooldown on HTTP 400. (`core-118`)
- **Breaking**: Enabled `piiGuard` (`scrubPii`) now fails closed by default with exported `PiiUnavailableError` when no usable targets remain; set `failOpen: true` to allow degraded unfiltered output. (`core-129`)
- Fixed: `OpenAIEmbedding` sorts responses by `index` and rejects count or index mismatches. (`core-120`)

### `@agent-fabric/verify`

- **Non-breaking**: Deduplicated `isRecord` in `@agent-fabric/verify` (`http.ts` and `mcpEvents.ts`) without changing validation behavior. (`core-777h`)
- **Non-breaking**: `af-verify gallery` throws a clear message naming `AF_STATES_PAGE=true` / `ENABLE_STATES_PAGE=true` and `--routes` when `/states` returns HTTP 404. (`core-758`)
- **Non-breaking**: `scrub` now detects `af_live_` keys, service `<name>_live_` keys, `whsec_` webhook secrets, PEM private key headers, and `user:password@` URL credentials (with placeholder and loopback exemptions), and fails with exit code 1 when a `--scrub-dir` directory is missing or unreadable. (`core-757`)
- **Non-breaking**: added `mcp-events` check to validate `server/discover`, legacy `initialize`, event schemas/names (`thing.happened`), and `capabilities.events` vs `events/list` agreement (`core-348`).
- **Non-breaking**: added the `af-verify gallery` subcommand (defaulting to `/settings`, `/users`, `/states` at `1440px`/`390px` in `light`/`dark`, failing on HTTP `>= 400` or invalid flags), updated `ui` to scan CSS per declaration (ignoring `url(#...)` and `rgb(var(--...))`, flagging multi-line and named colours), and required a non-empty `reason` on `af-verify.json` `ui.exceptions`. (`core-605`)
- **Non-breaking**: added `af-verify --checks adapters` contract checks for `db`, `secrets`, `auth`, `mcp`, `ai`, `logger`, `audit`, `storage`, and `cache` adapters against core contracts. (`core-604`)
- Fixed: `httpCheck` rejects authenticated MCP `initialize`/`tools/list` JSON-RPC error envelopes even on HTTP 200, requires a `tools` array, and verifies advertised `skill://index.json` is readable. (`core-132`)
- Fixed: CLI rejects missing check/flag values and enforces a per-check deadline. (`core-130`)
- Fixed: `scrub` scans `Dockerfile`, `Containerfile`, `.npmrc`, and entrypoint scripts. (`core-131`)
- Fixed: `ui` check resolves `SuiteShell` identity via the TypeScript parser/checker to accept aliases and project wrappers while rejecting unrelated same-name components. (`core-133`)

### `af-template`

- **Non-breaking**: hid service version, database backend, and runtime mode on the template start page (`/`) and shell header when no user session is active, while keeping `/` public. (`core-761`)
- **Non-breaking**: `af-template` now omits the `http://localhost` `PUBLIC_URL` default in production (`NODE_ENV=production`), logs one startup warning when `PUBLIC_URL` is unset, defaults session cookies to `Secure` unless `AUTH_COOKIE_SECURE=false` is set, and returns HTTP `503` on OIDC routes when `PUBLIC_URL` is unset. (`core-759`)
- **Non-breaking**: CI workflow now runs a Node `22`/`26` matrix with `postgres:18` and `redis:7` services for `npm test`, enforces at most 2 skipped tests in `@agent-fabric/core`, and runs workspace-wide `lint`. (`core-756`)
- **Non-breaking**: advertise `example.created` in `/api/capabilities` and document real MCP event subscribers (`af-mcp-events`, `opencode`, Claude Code / `agy`) in `code/template/README.md` (`core-613`).
- **Non-breaking**: added a copyable `template_example_create` MCP tool and tenant-scoped `example.created` event, committed atomically with the example row, with payload, isolation, and rollback tests (`core-612`).
- **Non-breaking**: make copied template tests self-contained (removing repo-source Vitest aliases, adding `jsdom` devDependency, enforcing local relative-import boundaries, and relocating real-handler MCP verification cases to `@agent-fabric/verify`) (`core-625`).
- **Non-breaking**: aligned the `@agent-fabric/verify` devDependency with workspace version `0.3.3`. (`core-606`)
- Fixed: `/api/ready` reports `503` until boot migrations succeed, `boot.ts` exports `migrationState()` (shared via `globalThis`) and retries failed migrations every 30 s, and `server.ts` resets `dbPromise`/`migrationsPromise` on failure. (`core-125`)
- **Breaking**: `config` rejects unknown `DB_BACKEND` values and accepts PostgreSQL aliases (`pg`, `postgresql`). (`core-127`)
- Fixed: `entrypoint.sh` preserves multi-line `*_FILE` secrets (such as PEM keys), trimming only trailing line breaks. (`core-126`)
- Fixed: `/api/mcp` uses `apiKeyAuthToMcp` (returning `429` with `Retry-After` for rate-limited keys), and `server.ts`/`config.ts` read version from `package.json`. (`core-128`)

## 0.3.3 — 2026-12-24 — whole-token redaction

`@agent-fabric/core`, `@agent-fabric/verify` and `@agent-fabric/models` are all
0.3.3.

### `@agent-fabric/core`

- Fixed: `redactSensitiveText` (and so the logger, audit rows and OTel error
  messages) no longer redacts from the middle of a word. `disk-usage-report` and
  `olive_garden_menu` are left as written. A token joined by `-` or `_` is one
  word, so a key glued to other text that way (`x-sk-…`) is no longer redacted.
- Added: `ghp_` and `github_pat_` tokens and PEM private key blocks are redacted
  inside free text. A block with no END line is redacted to the end of the text.

### `@agent-fabric/models`

- Still depends on `@agent-fabric/core` ^0.3.0, as in 0.3.2. The logger redaction
  fix above (89ea495) reaches a consumer only with core >= 0.3.3; upgrading
  models alone does not move a core locked at 0.3.0-0.3.2. No source change.

### `@agent-fabric/verify`

- No code change since 0.3.2. Version bumped with `@agent-fabric/core`.

## 0.3.2 — 2026-12-23 — one copy of core, and React 18

`@agent-fabric/core`, `@agent-fabric/verify` and `@agent-fabric/models` now share
one version number. `models` moves from 0.1.2 to 0.3.2, and the three are
released together from here on.

### `@agent-fabric/core`

- Changed: the optional `react` and `react-dom` peers accept
  `^18.0.0 || ^19.0.0` (was `^19.0.0`). Services on React 18 no longer need
  `--legacy-peer-deps` for this package. No source change.

### `@agent-fabric/models`

- Changed: depends on `@agent-fabric/core` ^0.3.0 (was ^0.2.1). A service on
  core 0.3.x no longer installs a second, older core under models.
- Upgrade: move the service to `@agent-fabric/core` 0.3.x together with models.
  A service that stays on core 0.2.x would get a second copy, 0.3.x, under
  models.

### `@agent-fabric/verify`

- No code change since 0.3.1. Version bumped with `@agent-fabric/core`.

### Release

- Fixed: `npm test` in `models` builds the workspace `core` first. The tests now
  import that build, and the release job runs tests before its build step.

## 0.3.1 — 2026-12-23 — MCP tool names and a smaller `tools/list`

Additive: a service that sets none of the new options keeps its tool names and
call behavior.

### `@agent-fabric/core`

- New: `createMcpHandler({ toolPrefix })`. Every tool name must start with
  `<toolPrefix>_`, or building the handler throws, naming the tool and prefix.
- New: per-tool `formerNames`. Old names still work in `tools/call`,
  `?tools=` / `x-mcp-tools` and lazy mode with the same scopes, validation and
  rate limits, and are never listed. A clash with any current or former name
  throws. Audit events carry `tool` (current name) and `formerName` when used.
- Changed: listed input schemas no longer carry `$schema` or the
  `±9007199254740991` bounds of unbounded integers. `createMcpHandler` now emits
  JSON Schema 2020-12, the MCP default dialect (tuples list as `prefixItems`).
  A lazy gateway catalog schema keeps `$schema` only if it uses keywords that
  2020-12 reads differently. Input validation is unchanged.

### `@agent-fabric/verify`

- New: `tool-prefix` check in the default gate. It notes `createMcpHandler`
  calls without `toolPrefix` and never fails.

### `af-template`

- The example tool `echo` is now `template_echo`, and the template sets
  `toolPrefix` from the service name. It depends on `@agent-fabric/core` ^0.3.1.

## 0.3.0 — 2026-12-23

### `@agent-fabric/core`

- New: `createRedisClientFromEnv`.
- New: `enableClientKeyPrefix` and `REDIS_ENABLE_CLIENT_KEY_PREFIX`, default off.
- Fixed: `subscribeChannel` removes its listener and unsubscribes only after the last handler of a channel.
- Changed: an unreadable `<NAME>_FILE` reports only the variable name. The path and the cause are no longer in the error.
- Fixed: the SQLite handle closes when a pragma fails.

### `@agent-fabric/verify`

- No code change since 0.2.3. Version bumped with `@agent-fabric/core`.


### Upgrade notes

- **Redis key prefix (`@agent-fabric/core/cache`)** — Client prefix wiring is
  explicitly opt-in and defaults **off**, preserving 0.2.3 behavior with no
  consumer code or environment changes. Set `enableClientKeyPrefix: true` in
  `RedisConnectionConfig` passed to `buildRedisOptions` / `createRedisClient`
  / `createRedisClients`, or set `REDIS_ENABLE_CLIENT_KEY_PREFIX=true` when
  using `resolveRedisConfig` / `createRedisClientFromEnv`, to pass the configured
  `keyPrefix` to ioredis. `REDIS_KEY_PREFIX` alone does not enable client
  prefixing. The resolver still defaults `keyPrefix` to `af:` when
  `REDIS_KEY_PREFIX` is absent or empty. Explicit ioredis overrides retain
  precedence, including `keyPrefix: ''` or `keyPrefix: undefined` to disable it.

  Choose one prefix owner before opting in:

  - **Client-prefix-only:** enable `enableClientKeyPrefix` (or its env flag),
    remove manual key prefixes, and use `createCache({ client, keyPrefix: '' })`.
    With client prefix `af:`, `cache.get('key')` sends `GET af:key`.
  - **Manual-only (default):** leave client prefix wiring off and ioredis
    `keyPrefix` unwired/undefined; keep existing manual prefixes or the default
    `createCache({ client })` prefix `af:`. Do not set a client prefix override.

  `createCache` behavior is unchanged: its manual prefix defaults to `af:`.
  Enabling client prefix `af:` as well sends `GET af:af:key` for
  `cache.get('key')`; matching prefixes do not prevent double-prefixing.
  Prefixes concatenate verbatim without adding separators. Inspect existing
  namespaces before changing prefix ownership; a namespace change may require
  migration or cause a cold cache.

  Pinned ioredis 6.1.1 prefixes key arguments (for example `GET`, `SET`, `DEL`),
  not pub/sub channels (`PUBLISH`, `SUBSCRIBE`, `UNSUBSCRIBE`). Channel names
  must remain explicit in either pattern. `SCAN` match patterns and returned
  keys are not automatically prefixed/stripped; handle those explicitly too.

## 0.2.3 — 2026-12-19 — SEP-2640 Final skill wire shape; malformed introspection replies are unavailable

### `@agent-fabric/core`

- **MCP skills (`@agent-fabric/core/mcp`), breaking on the wire**
  - `skills/list` and `skills/get` return `{ uri, frontmatter, resources }` with `resultType: "complete"`. `frontmatter` is the `SKILL.md` YAML frontmatter as a JSON object; `resources` is `[{ uri, digest: "sha256:<64 hex>", size }]`. The previous `name`, `description`, string `frontmatter` and `files[{path,uri,mimeType,size,sha256}]` keys are gone from the wire. Clients that pin the bare hex digest must re-pin.
  - A skill without YAML frontmatter, with invalid YAML (duplicate keys, custom tags, over 65536 bytes), without string `name` and `description`, or whose `name` differs from its URI is left out of `skills/list` (one warning per skill) and rejected by `skills/get` with `-32602`. `resources/read` and `skill://index.json` still serve it.
  - In-process `list()` / `get()` and `SkillCatalogEntry` are unchanged. New exports from `@agent-fabric/core/mcp`: `toSkillWireEntry`, `parseSkillFrontmatter`, `sha256HexToWireDigest`, `wireDigestToSha256Hex`, `MAX_SKILL_FRONTMATTER_BYTES`, `SkillWireEntry`, `SkillWireResource`.
  - A service whose embedded skills have no frontmatter lists nothing in `skills/list` until those skills gain frontmatter (S03). Do that before adopting this release.
  - New runtime dependency: `js-yaml` 4.3.3 (exact).
  - `ttlMs` / `cacheScope` are not sent: the MCP SDK does not expose the negotiated protocol version. Intended release: 0.2.3.

### `@agent-fabric/core`

- **Auth (`@agent-fabric/core/auth`)**
  - A 200 reply from af-keys introspection that is not an object with a boolean `active` (`{}`, `{"active":"yes"}`, `{"active":null}`, `{"x":1}`; arrays, `null` and non-JSON already behaved this way) is now `unavailable` with reason `invalid_response` (503 with `Retry-After: 5`), not `inactive` (401 "invalid or revoked"). The same applies when a denial flag (`revoked`, `revocation`, `kill_switch`, `killSwitch`, `disabled`) is present with a non-boolean value (`"true"`, `1`, `null`, `{}`, `[]`): previously only a strict `true` denied, so `{"active":true,"revoked":"true"}` authenticated. Absent or `false` flags and `true` flags (401 revoked, 403 kill switch) are unchanged. `active:false` stays 401, `active:true` is unchanged. Malformed replies are not cached and are not retried; a bounded stale copy of an earlier active answer is served exactly as for any other outage. Cache TTLs, stale-while-error and exports are unchanged. Intended release: 0.2.3 (adopted in a later wave).

## 0.2.2 — 2026-12-18 — af-keys introspection outages no longer reported as 401

### `@agent-fabric/core`

- **Auth (`@agent-fabric/core/auth`)**
  - `createAfKeysClient().introspect()` returns a tri-state `status` (`active` / `inactive` / `unavailable`). Timeouts, network errors, non-2xx answers, unparseable bodies and the client throttle now yield `unavailable` with `unavailable: { reason, retryAfter, upstreamStatus? }` instead of `{ active: false }`. `active` stays `false` on `unavailable` (fail closed).
  - One retry with `50-250ms` jitter on timeout, network, `408`, `429` and `5xx` (`maxRetries`, `retryJitterMs`). Concurrent misses per key and service share one upstream call.
  - Bounded stale-while-error (`staleIfErrorMs`, default `DEFAULT_INTROSPECTION_STALE_IF_ERROR_MS = 30_000`): the last active answer is served with `stale: true` while af-keys is unavailable or throttled; never after a definitive inactive/kill-switch answer, past `expiresAt`, or for `force: true`.
  - New `afKeysIntrospectionFailure(result)` maps a result to `401`/`403`/`429`/`503` (+ `retryAfter`). `authenticateApiKey` returns `503 introspection_unavailable` and `429 rate_limited` with `retryAfter`; `apiKeyAuthHeaders` emits `Retry-After` for `503`. `ApiKeyAuthResult` failure `status` adds `503`.
  - `401`/`403` from the introspect endpoint report `unavailable` with reason `introspect_auth_failed` (no retry) and a secret-free warning via `warn` (default `console.error`), at most once per minute per client instance.
  - `ttlMs` above `MAX_INTROSPECTION_STALENESS_MS = 60_000` is reduced to it (one `warn` at construction); `staleIfErrorMs` is clamped so `ttlMs + staleIfErrorMs <= 60_000`. Staleness is measured from the start of the last successful introspection request. Revocation latency during an af-keys outage is up to 60s.
  - Wire contract: `expires_at` is an exact `toISOString()` value or `null`/absent (no expiry). The client enforces it on every answer and cache hit: an active answer expiring at or before now becomes `inactive` with `inactiveReason: 'expired'`; any other present value (number, boolean, object, empty, number-like or date-only string) becomes `inactive` with `inactiveReason: 'invalid_expiry'` and is not exposed as `expiresAt`. `afKeysIntrospectionFailure` maps them to `401 expired` / `401 invalid_expiry`. Compile-time note: `AfKeysIntrospectionFailure['code']` gains `'expired' | 'invalid_expiry'`, so exhaustive `switch` statements on `code` must add cases. Cache entries (fresh and stale) are capped at the key expiry. New type `AfKeysInactiveReason`.
  - Expiry, stale eligibility and caching use the clock read after the upstream call (new `clock` option, default `Date.now`); single-flight joiners re-check the shared answer at their own time. Cache TTL still counts from the request start, and an answer whose TTL ended during the fetch is not cached. Only the exact `toISOString()` form of `expires_at` is accepted (`YYYY-MM-DDTHH:mm:ss.sssZ`, round-trip checked so impossible dates such as `2030-02-30` are `invalid_expiry`; offsets, lowercase and other fraction lengths are invalid).
  - `timeoutMs` is capped at 30s (larger values warn and use 30000).
  - Numeric options are normalized: NaN or non-number `ttlMs` -> 30s default; `staleIfErrorMs` -> 0; `timeoutMs` (non-positive or non-finite), `maxEntries`, `maxRetries` (capped at 3), `introspectionRpm` (Infinity disables) and `retryJitterMs` -> defaults; `negativeTtlMs` clamped to `[0, 60_000]`. Each replacement warns once naming the option, without secrets. A non-finite per-call `now` uses `Date.now()`. Cache comparisons fail closed on NaN.
  - An af-keys `429` maps to `unavailable` (`upstream_throttled`) and therefore `503`; only the client-side throttle maps to `429`.
  - `createAfKeysClient` / `getEnvAfKeysClient` return `AfKeysTriStateClient`; results are the status-discriminated `AfKeysIntrospectionResult` (`AfKeysActiveIntrospection` / `AfKeysInactiveIntrospection` / `AfKeysUnavailableIntrospection`). The `AfKeysClient` injection interface still accepts legacy results without `status`.
  - New `apiKeyAuthToMcp(result)` adapter; exported `DEFAULT_INTROSPECTION_TIMEOUT_MS` and `DEFAULT_INTROSPECTION_UNAVAILABLE_RETRY_AFTER_SECONDS`.
- **MCP (`@agent-fabric/core/mcp`)**
  - `429`/`503` rejections without `retryAfter` send `Retry-After: 1`.
  - `unavailable.retryAfter` defaults to `5` seconds (`DEFAULT_INTROSPECTION_UNAVAILABLE_RETRY_AFTER_SECONDS`) when af-keys answers non-2xx (`500`, `503`, ...) without a usable `Retry-After` header, or on timeout and transport errors; a numeric `Retry-After` header is honored, clamped to `[1, 60]`.
  - `McpAuthenticate` may return `McpAuthRejection` (`{ reject: { status, code?, message?, retryAfter? } }`); `403`/`429`/`503` are answered as-is with `Retry-After`, other statuses as the standard `401` challenge.

### Upgrade notes

- Services that call `afKeys.introspect()` directly and test only `active` still answer `401` during an af-keys outage. Replace those checks with `afKeysIntrospectionFailure(result)` and return its `status`, `code` and `Retry-After`.
- MCP routes should return `apiKeyAuthToMcp(result)` (or an equivalent `{ reject }`) from `authenticate` instead of `null` for non-401 failures.
- Code that compared introspection results with `toEqual({ active: false })` must match on `status` instead. Two existing core tests (`test/auth/apiKeys.test.ts` throttle and network-error cases) were loosened from exact `toEqual` to `toMatchObject` on `status`, `active` and `reason` for this reason, and the "does not cache a failed introspection" test now sets `maxRetries: 0` so the retry does not mask the caching assertion.

### Follow-ups

- Verify how MCP clients other than OpenCode react to `401` versus `503`; only OpenCode's needs-auth-without-reconnect on `401` was observed.
- The introspect-auth warning rate limit is per client instance; services that build several clients can log more often.

## `@agent-fabric/models` 0.1.2 — 2026-12-15

### `@agent-fabric/models`

- Added: support for the `{ answers }` response schema of `POST /v1/systemone`.
- Fixed: a `baseUrl` that ends in `/v1` is normalized.

## 0.2.1 — Security hardening, shared auth/db/config/mcp helpers, and `@agent-fabric/models@0.1.1`

### `@agent-fabric/core`

- **Net (`@agent-fabric/core/net`)**
  - Hardened `isBlockedAddress()` to block IPv4-translated addresses (`::ffff:0:0:0/96`), IPv6 site-local addresses (`fec0::/10`), and Teredo (`2001::/32`) addresses whose server or XOR-obfuscated client IPv4 is in a blocked range.
- **DB (`@agent-fabric/core/db`)**
  - Re-exported `writeAuditLog`, `buildAuditLogRow`, `createAuditWriter`, `createInMemoryAuditStore`, and audit types from `@agent-fabric/core/db` (keeping `@agent-fabric/core/auth` exports intact).
  - Added `createDbAuditStore`, `writeMutationAudit`, and `createMutationAuditor` for dual-backend `audit_logs` mutation auditing with automatic redaction and `tenantId` propagation.
- **MCP (`@agent-fabric/core/mcp`)**
  - Added `SEP-2640` (`io.modelcontextprotocol/skills`) extension capability advertisement, `skills/list` and `skills/get` handlers (with file manifest `size` and `sha256` digests), and per-skill `scopes` / `requiredScopes` filtering across `skills/list`, `skills/get`, `resources/list`, `skill://index.json`, and `skill://<name>/...` reads.
- **Config (`@agent-fabric/core/config`)**
  - Added shared placeholder and minimum-length secret validation (`MIN_SECRET_CHARS`, `SecretValidationError`, `isPlaceholderSecret`, `validateSecret`, `requireValidSecretEnv`) and integrated it into `requireEncryptionKey()` (which now also rejects placeholder/dev values in addition to short/empty keys).
- **Auth (`@agent-fabric/core/auth`)**
  - Extracted shared login CSRF + `Content-Type: application/json` (`415`) guards (`buildLoginAllowedOrigins`, `checkLoginCsrfAndMediaType`, `guardLoginRequest`), per-account login throttler helpers (`resolveUnknownIpRpm`, `createLocalLoginThrottler`), and OIDC token revocation helpers (`buildOidcRevocationRequest`, `revokeOidcToken`, `OidcClient.revokeToken`).
  - Updated `af-template` `/api/auth/login` route to use the shared `@agent-fabric/core/auth` helpers.

### `@agent-fabric/models` (`0.1.1`)

- Added `SystemOneClient`, `decideSystemOne`, and `SystemOneError` for `POST /v1/systemone` decision calls.
- Added `RerankerClient` and `rerankDocuments` for `POST /rerank` calls reusing `@agent-fabric/core/ai` guardrails (`MAX_RERANK_DOCS`, `MAX_RERANK_DOC_CHARS`, `RERANK_TIMEOUT_MS`, `RERANK_SKIP_THRESHOLD`) with strict fail-open fallback.

### Documentation

- Updated `docs/ARCHITECTURE.md` (`CORE-036`) to document `throttleLocalLogin` two-stage per-IP and no-IP global ceiling behavior.

## 0.2.0 — Suite chrome, local multi-user management, ops/secrets/storage/otel primitives, and `@agent-fabric/models@0.1.0`

### `@agent-fabric/core`

- **UI (`@agent-fabric/core/ui`)**
  - `SuiteShell` (locked data-only suite chrome replacing free layout slots,
    with `onLogoutComplete` and default page reload on successful logout) and
    `useSuiteSession`.
  - Eight token-backed content primitives: `Card`, `DataTable`, `EmptyState`,
    `FormField`, `PageHeader`, `PageLayout`, `Section`, and `Toolbar`.
  - `<LocalUsersPanel />` (including `onPasswordChanged` callback and explicit
    session-revocation feedback on self-password change) and optional
    `localUsers` slot on `SettingsDialogue`.
  - Deprecated `AppShell` free layout slots (`header`, `sidebarHeader`,
    `sidebarFooter`, `topbar`) with a runtime warning and migration guide
    (`docs/SUITE_CHROME_MIGRATION.md`).
- **DB & Auth (`@agent-fabric/core/db`, `@agent-fabric/core/auth`)**
  - `local_users` PostgreSQL and SQLite Drizzle schema (`corePgTables.localUsers`
    / `coreSqliteTables.localUsers`), `0002_local_users`, and
    `0003_local_user_revocation` advisory migrations adding `password_changed_at`
    and `session_version` columns.
  - `createDbLocalUserStore`, `createCompositeLocalUserStore`, and
    `resolveLocalUserStore` with `LOCAL_ADMIN_*` break-glass fallback and
    `isBreakGlassUsername` reservation/isolation.
  - Live session revocation and tenant-scoped authentication:
    `createLocalSessionAuthenticator`, `createLocalUserSession`,
    `revokeLocalUserSession`, `checkLocalSessionRevocation`, and
    `resolveLocalUserBySubject` reject disabled/demoted users, stale
    `sessionVersion`, and pre-change tokens; `createLogoutHandler` accepts
    `revokeSession` to bump `sessionVersion` on logout for `authMethod: 'local'`
    DB sessions.
  - Web-Standard admin and self-password-change handlers and router
    (`createLocalUsersHandlers`, `createLocalUsersRouter`,
    `handleListLocalUsers`, `handleCreateLocalUser`, `handleUpdateLocalUser`,
    `handleResetLocalUserPassword`, `handleSelfPasswordChange`,
    `resetLocalUsersRateLimit`) enforcing `LOCAL_LOGIN_ENABLED`, tenant
    isolation, bounded JSON bodies, CSRF checks, `requireRevocationClaims`
    (default `true`) on custom local authenticators, per-route rate limits
    (`DEFAULT_SELF_PASSWORD_RPM`, `DEFAULT_LOCAL_USERS_ADMIN_RPM`),
    `Cache-Control: no-store`, and `passwordHash` stripping.
  - `throttleLocalLogin` unknown-IP spray ceiling (`unknownIpRpm` option,
    `LOCAL_LOGIN_UNKNOWN_IP_RPM` env, `DEFAULT_LOCAL_LOGIN_UNKNOWN_IP_RPM`,
    and `NO_IP_GLOBAL_BUCKET_KEY`).
  - Transparent login rehash of legacy below-default scrypt hashes
    (`needsPasswordRehash` and `rehashOnLogin` in `authenticateLocalUser` with
    atomic `compareAndSetPassword` / `SET_PASSWORD_CAS_MARKER` CAS preservation
    across wrapped stores, failing open for read-only stores).
  - Exported `DEFAULT_LIMITER_MAX_KEYS` (`10_000`) and documented
    `RateLimiter` eviction trade-off; clarified `LEGACY_SCRYPT_PARAMS`
    documentation in `local.ts`.
- **Config, Secrets & Net (`@agent-fabric/core/config`, `@agent-fabric/core/secrets`, `@agent-fabric/core/net`)**
  - `getEncryptionKey` (`requireKey` defaults to `true`) and `LocalSecretStore`
    (`requireEncryptionKey` defaults to `true`) now fail closed when
    `APP_ENCRYPTION_KEY` is unset unless `allowInsecureDevKey: true` is
    explicitly opted into outside production.
  - `OpenBaoSecretStore` enforces KV v2 compare-and-set (`cas`) for `#field`
    updates, uses `redirect: 'manual'` and rejects all HTTP `3xx` redirects
    (preventing credential leakage and scheme downgrades; an HA standby
    returning a redirect errors rather than redirecting), and applies bounded
    request/body timeouts (`DEFAULT_OPENBAO_TIMEOUT_MS`).
  - `safeFetch` composes caller-supplied `AbortSignal` with timeout signals via
    `AbortSignal.any`.
- **Ops (`@agent-fabric/core/ops`)**
  - `UI_ENABLED` gate: `isUiEnabled`, `assertUiEnabled`, `createUiGate`,
    `isApiOrSystemPath` (allowing `/api/*` and `/.well-known/*`), `UiDisabledError`.
  - Security headers: `buildSecurityHeaders`, `applySecurityHeaders`,
    `DEFAULT_SECURITY_HEADERS`.
  - Bounded request body/JSON readers (`readJsonWithLimit`, `readBodyWithLimit`,
    `DEFAULT_MAX_JSON_BYTES`, `BodyTooLargeError` for `413` guards,
    `InvalidJsonError`).
  - Triad discovery helpers: `/api/capabilities` (`buildCapabilitiesPayload`,
    `createCapabilitiesHandler`, `ConfigUiHint` using `section` and
    `widgetHint`) and `/api/openapi.json` (`createOpenApiDocument`,
    `createOpenApiHandler`, `zodToOpenApi`, hoisting recursive/inline `$defs`
    into `components.schemas`).
- **MCP (`@agent-fabric/core/mcp`)**
  - OAuth 2.1 Protected Resource Metadata (RFC 9728) helpers:
    `WELL_KNOWN_PROTECTED_RESOURCE_PATH`, `buildProtectedResourceMetadata`,
    `createProtectedResourceMetadataHandler`, `formatBearerWwwAuthenticate`,
    `resolveOAuthAuthorizationServer`, `resolveResourceMetadataUrl` (inserting
    `/.well-known/oauth-protected-resource` before any non-empty resource path),
    plus `protectedResourceMetadata` `401` challenge support on
    `createMcpHandler` and `createLazyMcpGatewayHandler`.
  - Removed legacy `AF_KEYS_PUBLIC_URL` fallback from
    `resolveOAuthAuthorizationServer` and validated
    `AF_OAUTH_AUTHORIZATION_SERVER` strictly.
- **Secrets (`@agent-fabric/core/secrets`)**
  - `SecretStore` abstraction (`createSecretStore`, `LocalSecretStore`,
    `OpenBaoSecretStore`) with OpenBao KV v2 + AppRole backend
    (`resolveOpenBaoConfig`, `validateOpenBaoConfig`, `isOpenBaoConfigured`,
    and `bao://` ref helpers `isBaoRef` / `parseBaoRef`).
- **Storage, OpenTelemetry & AI (`@agent-fabric/core/storage`, `@agent-fabric/core/otel`, `@agent-fabric/core/ai`)**
  - `@agent-fabric/core/storage`: `BlobStorageProvider` (`createBlobStorage`,
    `LocalStorageProvider`, `S3StorageProvider`, `resolveS3StorageConfig`,
    `testS3Config`) supporting S3/MinIO and local filesystem storage.
  - `@agent-fabric/core/otel`: fail-open OTLP HTTP JSON span exporter and
    tracing helpers (`getTelemetryConfig`, `exportSpansFailOpen`, `newTraceId`,
    `newSpanId`, `withTelemetrySpan`).
  - `@agent-fabric/core/ai`: extracted `splitText`, `getTokenCount`, and
    `computeSimilarity`.
- **Packaging**: added `README.md` and MIT `LICENSE` in `packages/core`.

### `@agent-fabric/verify` (`0.2.0`)

- Added opt-in `ui` check (`af-verify --checks ui` / `--only ui`,
  `--strict-ui-tokens`) enforcing `<SuiteShell>` and `@agent-fabric/core`
  design tokens, plus gallery HTML/capture support (`src/gallery.ts`).
- Replaced the regex-based `adapters` source masker with a TypeScript
  parser/scanner (`typescript` runtime dependency) so JSX/regex/string/comment
  token boundaries are masked accurately.
- Added `README.md` and MIT `LICENSE` in `packages/verify`.

### `@agent-fabric/models` (`0.1.0`)

- Initial release extracted from shared service model code (depends on
  `@agent-fabric/core@^0.2.0`), packaged with `README.md` and MIT `LICENSE`.
- Subpath exports: `.` (root), `./providers` (`AnthropicProvider`,
  `GeminiProvider`, `GroqProvider`, `LemonadeProvider`, `LMStudioProvider`,
  `OllamaProvider`, `OpenAIProvider`, `TransformersProvider`,
  `getModelProvidersUIConfigSection`, `createProviderInstance`), `./registry`
  (`ModelRegistry`, `createInMemoryRegistryCache`), `./specialists`
  (`extractTextWithOcr`, `synthesizeSpeech`, `transcribeAudio`,
  `transcribeAudioWithStt`, `sanitizeSpeechText`), and `./pii-guard`
  (`scrubPii` with fail-closed response validation requiring a boolean `hadPii`
  and non-empty, changed `redactedText` whenever `hadPii` is `true` —
  rejecting unchanged `redactedText` rather than silently passing unredacted
  text), alongside `ModelSlotRunner` and `RoleCircuitBreaker`.

### `af-template` & Repository Hygiene

- Migrated `code/template` (`af-template` `0.2.0`) to `SuiteShell`, updated
  dependencies to `@agent-fabric/core@^0.2.0` / `@agent-fabric/verify@^0.2.0`,
  and wired `src/proxy.ts` (`createUiGate`, `applySecurityHeaders`),
  `next.config.mjs` `headers()` (`buildSecurityHeaders`),
  `/api/capabilities` (`createCapabilitiesHandler` with `section` /
  `widgetHint` `uiHints`), `/api/openapi.json` (`createOpenApiHandler`),
  `/.well-known/oauth-protected-resource`
  (`createProtectedResourceMetadataHandler`), `/api/auth/{login,logout,capabilities,session,local-users*}`
  (`createLocalUsersRouter`, `createLocalSessionAuthenticator`,
  `createLogoutHandler` with `revokeSession`, login `Origin`/`Referer`/JSON
  guard and `LOCAL_LOGIN_UNKNOWN_IP_RPM` default `20`, fail-fast
  `AUTH_SESSION_SECRET` validation in production boot/readiness, and
  `oidcEnabled: false` consistency), SSR session hydration in
  `src/app/layout.tsx`, `/settings` (`<LocalUsersPanel />`), and `/login`
  (`<LoginScreen />`).
- Added repository `SECURITY.md`, `CONTRIBUTING.md`, `.github/workflows/ci.yml`,
  and per-package `README.md` + `LICENSE` packaging across all publishable
  packages.

### Upgrade notes

- **0.2.0 alignment**: `@agent-fabric/core` and `@agent-fabric/verify` bump to
  `0.2.0` (`af-template` bumped to `0.2.0`); `@agent-fabric/models@0.1.0`
  depends on `@agent-fabric/core@^0.2.0`.
- **Fail-closed encryption default**: `getEncryptionKey()` and
  `LocalSecretStore` now default `requireKey` / `requireEncryptionKey` to
  `true`. Development/test callers without `APP_ENCRYPTION_KEY` must pass
  `{ allowInsecureDevKey: true }` explicitly (ignored in production).
- **Suite chrome migration**: `AppShell` free layout slots (`header`,
  `sidebarHeader`, `sidebarFooter`, `topbar`) are deprecated and emit a runtime
  warning. Migrate root layouts to `SuiteShell` per
  `docs/SUITE_CHROME_MIGRATION.md` and validate with `af-verify --checks ui`.
- **DB-backed local users & session revocation**: `runAdvisoryMigrations`
  applies `0002_local_users` and `0003_local_user_revocation` automatically;
  wire `resolveLocalUserStore`, `createLocalSessionAuthenticator`,
  `createLocalUsersRouter` (or `createLocalUsersHandlers`), and
  `<LocalUsersPanel />` (or `SettingsDialogue`'s `localUsers` slot) to enable
  DB-backed multi-user management with `LOCAL_ADMIN_*` fallback and live session
  revocation.
- **Transparent password rehash**: existing below-default scrypt hashes are
  upgraded to `DEFAULT_SCRYPT_PARAMS` on successful `authenticateLocalUser` when
  `compareAndSetPassword` or `store.setPassword` is implemented (failing open on
  read-only stores).
- **MCP `401` challenges & `AF_OAUTH_AUTHORIZATION_SERVER`**: `createMcpHandler` and
  `createLazyMcpGatewayHandler` emit RFC 9728 `WWW-Authenticate`
  `resource_metadata` parameters by default (pass
  `protectedResourceMetadata: false` to keep plain `Bearer`), and
  `AF_KEYS_PUBLIC_URL` has been removed in favor of validated
  `AF_OAUTH_AUTHORIZATION_SERVER`.

---

## 0.1.12 — Cache helper and safeFetch DNS pinning fix

### `@agent-fabric/core`

- New `@agent-fabric/core/cache` Redis/pub-sub helper: `resolveRedisConfig`,
  `buildRedisOptions`, `createRedisClient`, `createRedisClients`,
  `publishChannel`, `subscribeChannel`, `probeRedis`, `isTransientRedisError`,
  `isRedisConfigured`, `parseSentinelHosts`, `REDIS_SUBSCRIBER_OVERRIDES`
  and `createCache`, built on `ioredis`. `buildRedisOptions` (used by
  `createRedisClient`/`createRedisClients`) sets `enableReadyCheck: false`
  so consumers do not need Redis `INFO` ACL permission, and `probeRedis`
  uses `PING` only. Reconnect uses a capped linear `retryStrategy`; every
  client gets an error listener, and both publish and cache are fail-open.
- `safeFetch` `createPinnedLookup` fix: honour `options.all` and
  `options.family` so the pinned DNS lookup works on Node v20+/v26, where
  `autoSelectFamily` invokes `lookup` with `options.all === true`
  (fixes `ERR_INVALID_IP_ADDRESS` on modern Node).

### Upgrade notes

- Drop-in upgrade from `0.1.11`: fixes `safeFetch` `ERR_INVALID_IP_ADDRESS`
  on modern Node.
- Consumers adopting `@agent-fabric/core/cache` via `buildRedisOptions` /
  `createRedisClient(s)` do not need Redis `INFO` ACL permission
  (`enableReadyCheck: false`; `probeRedis` uses `PING`).

---

## 0.1.11 — Audit hardening

### `@agent-fabric/core`

- `safeFetch` drops `authorization`, `cookie`, `x-api-key` and
  `proxy-authorization` headers on cross-origin redirect hops.
- af-keys introspection cache is bounded: `maxEntries` with LRU eviction plus
  an expiry sweep; negative results are not cached by default (`negativeTtlMs`)
  and a pre-introspection per-key throttle (`introspectionRpm`, default `60`)
  surfaces `429 rate_limited`.
- `AUTH_MODE=open-dev` is refused unless the bind host is loopback or
  `AUTH_OPEN_DEV_ALLOW_REMOTE` is set.
- `assertCsrf` honours a `prefersBearer` option so cookie-first services keep
  CSRF.
- `grantMode` `additive`/`intersect` for `af_live_*` grants; `intersect` keeps
  central af-keys grants authoritative.
- Stale `af-ldgr` names corrected to `af-task`.

### Upgrade notes

- **open-dev now fails closed** — pass `bindHost` to `resolveAuthMode`; a
  non-loopback bind throws `AuthConfigurationError` unless
  `AUTH_OPEN_DEV_ALLOW_REMOTE=true`. Services that call `resolveAuthMode`
  without `bindHost` will now fail, so pass it.
- **cross-origin redirects drop credentials** — an integration that redirects
  to another host to receive an `Authorization` header must follow the
  redirect itself.
- **introspection throttle** — `introspectionRpm` defaults to `60` per key per
  minute; raise it or set `<= 0` to disable.
- **negative introspection caching** — unknown `af_live_*` keys are no longer
  cached for `ttlMs`; set `negativeTtlMs` if you want a short negative TTL.
- **grant mode** — `grantMode: 'intersect'` is available and keeps central
  grants authoritative; the default remains `additive`.
- **CSRF precedence** — `prefersBearer: false` for services that
  authenticate the cookie before the bearer, e.g. af-task.

---

## 0.1.10 — Security hardening

### `@agent-fabric/core`

- Purpose-bound v2 session tokens with a legacy migration path.
- Explicit auth-mode resolution that fails closed when configuration is absent.
- HA topology guard that refuses SQLite with shared-store topologies.
- `requireEncryptionKey` validation for deployments that store secrets at rest.
- Ready-endpoint failure-detail redaction by default.
- `safeFetch` SSRF protections and response-size caps.
- Rate-limiter eviction fix and global failed-local-login attempt ceiling via
  `LOCAL_LOGIN_GLOBAL_RPM` (default `100`).

### Upgrade notes

- **Session cookies** — `0.1.9` v1 session tokens are rejected after upgrading,
  so users sign in once more. To keep existing sessions valid for a rotation
  window, set `SESSION_ALLOW_LEGACY_TOKENS=true`; otherwise leave it unset
  (default `false`) and let sessions re-authenticate.
- **HA topology guard** — `createDbClient` throws `HaTopologyError` when
  `HA_MODE=true` or `REPLICAS>1` on SQLite. Point `DATABASE_URL` at PostgreSQL,
  run a single replica, or pass `assertHa: false` to `createDbClient`.
- **Ready-endpoint redaction** — `/api/ready` failure responses no longer include
  error text by default. Pass `errorDetail: 'full'` to `createReadyHandler` to
  restore the full error detail.
- **Failed-login ceiling** — new per-IP global ceiling of `100` failed local-login
  attempts per window across all usernames; tune it with `LOCAL_LOGIN_GLOBAL_RPM`.
- **New opt-in exports** — `resolveAuthMode` and `requireAuthConfigured` from
  `@agent-fabric/core/auth`, `requireEncryptionKey` from `@agent-fabric/core/config`,
  and `safeFetch` from `@agent-fabric/core/net`.

---

## 0.1.9 — Tier 1 auth consolidation

Security-first consolidation of duplicated auth code onto `@agent-fabric/core/auth`.
Services keep ≤50-line adapters; core owns the mechanisms.

### `@agent-fabric/core/auth`

- **`throttleLocalLogin`** — shared brute-force guard for local-login routes.
  - `TRUST_PROXY` is an integer **hop count**: `N >= 1` uses the Nth
    `X-Forwarded-For` entry from the right (Traefik: `N=1`); `0`/unset/invalid
    ignores `X-Forwarded-For` **and** `X-Real-IP` (both are client-forgeable).
  - Buckets are always `<ip>:<username>`; with no trusted IP it is
    `u:<username>`, never a single global bucket. An empty username is rejected
    (`400`) before throttling.
  - Explicit `Retry-After` (≥1s) plus `X-RateLimit-*` on `429`; a
    `localLoginThrottleResponse()` helper builds the `Response`.
  - Username segment capped at 64 chars; `RateLimiter` sweeps expired windows
    and evicts at a `maxKeys` bound.
  - **Per-process state.** N replicas ⇒ up to N× the attempt budget. A
    pluggable (Redis) store is planned; not in this release.
- **`clientIp(req | headers, { trustProxy })`** — one helper for trusted client
  address resolution, reusable for audit-log IPs. `resolveClientIp` is kept as
  an alias.
- **`isLocalLoginEnabled` / `getLoginCapabilities`** — single source of truth for
  `LOCAL_LOGIN_ENABLED` (default `true`).
- **`isLocalAdminEnabled` / `LOCAL_ADMIN_ENABLED`** (default `true`) — explicit
  off switch for the env break-glass admin; `hasLocalUserSource` also respects
  `LOCAL_LOGIN_ENABLED`.
- **`LocalUserStore`** interface, `authenticateLocalUser` (constant-time username
  compare, dummy-scrypt timing equalisation), read-only
  `createEnvLocalAdminStore` break-glass implementation.
- **Password hashing** now uses scrypt `N = 2^17, r = 8` (~128 MiB, ~0.3–1 s) for
  **new** hashes, with the memory ceiling plumbed through (`scryptMaxmem`).
  Existing hashes verify with their stored params; rehash on next password
  change. `LEGACY_SCRYPT_PARAMS` (N = 2^14) is exported for migration tests.
- **`authenticateApiKey`** accepts `X-API-Key` in addition to
  `Authorization: Bearer` when `headers: ['bearer', 'x-api-key']` is set
  (default stays Bearer-only); the missing-credential error names the accepted
  headers.
- **OIDC**
  - UserInfo claims are discarded when `userinfo.sub` is missing or does not
    match the ID token `sub` (OIDC Core 1.0 §5.3.2); a warning without values is
    emitted and the ID-token claims stay authoritative.
  - Discovery must include `issuer`; `jwks_uri`, `token_endpoint` and
    `userinfo_endpoint` must be `https` (loopback allowed for tests).
  - JWKS is refetched **once** on an unknown `kid`, rate-limited by
    `jwksRefreshIntervalMs` (default 30 s).
  - `exp` boundary is inclusive (`exp + skew <= now` rejects).
  - `clockSkewSeconds` default stays **60** for 0.1.x compatibility; pass `0`
    for a strict boundary. `requestTimeoutMs` (default 10 s) bounds discovery,
    JWKS and token requests.

### `@agent-fabric/verify`

- **`adapters` check** (consolidation spec §6): an adapter-path file must carry
  the `af-verify-adapter` marker, contain a real `import`/`export … from`
  statement for `@agent-fabric/core` or `@agent-fabric/core/<subpath>` (comments
  and string literals are stripped first; lookalike packages rejected), and stay
  within the ≤50-line adapter budget.
  - **Opt-in** until the `af-rsch` → `af-wiki` → `af-mmry` swaps land:
    `af-verify --checks adapters <dir>` or `--only adapters`. It becomes part of
    the default gate in a later release.

---

## 0.1.8 — MCP lazy mode, schema trimming, allow-lists

- `createMcpHandler` opt-in lazy mode (`?mode=lazy`, `X-MCP-Mode: lazy`) exposing
  only `mcp_describe_tool` / `mcp_call_tool`.
- Request `?tools=` / `X-MCP-Tools` allow-lists (intersection when both).
- Presentation-only trimming of `pattern` values longer than 32 chars; strict
  Zod runtime validation unchanged.
- `createLazyMcpGatewayHandler` for serialized downstream catalogs.

## 0.1.7 — Service-scoped introspection and login normalization

- `af-keys` introspection requests, normalization and cache scoped by service.
- Unified `LoginScreen` local/OIDC availability and copy.
- `af-verify` symlink fix; scrub skips git-ignored/private work directories.