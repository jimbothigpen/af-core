# `code/` — Agent Fabric Normalization Workspace

npm workspaces root for the public, deployment-agnostic `af-*` shared code:

| Workspace | Package | Purpose |
| --- | --- | --- |
| `packages/core` | `@agent-fabric/core` | Shared libs: `db`, `config`, `secrets`, `auth`, `ops`, `net`, `cache`, `storage`, `otel`, `mcp`, `ai`, `agent`, `ui`, `icons`, `tailwind`, `testing`, `styles.css` |
| `packages/models` | `@agent-fabric/models` | Agent model providers, registry, multimodal specialists, PII guard |
| `packages/verify` | `@agent-fabric/verify` | `af-verify` pre-release verification CLI |
| `template` | `af-template` | Reference Next.js service (App Router, standalone) |

## Commands

Run from `code/`:

```bash
npm install          # install workspace dependencies
npm run build        # tsup build for every workspace
npm run typecheck    # tsc --noEmit for every workspace
npm test             # release script tests, then vitest in every workspace
```

Per-package:

```bash
cd packages/core
npm run build        # tsup -> dist/{db,...,icons}/index.js + dist/styles.css
npm run typecheck
npm test
```

## `@agent-fabric/core` subpaths

- `@agent-fabric/core/db` — `createDbClient` (PostgreSQL primary, optional SQLite fallback) + `runAdvisoryMigrations`
- `@agent-fabric/core/config` — `getEnvOrFile`, AES-256-GCM `enc:v1:` secrets, `ConfigManager` (`@agent-fabric/core/config/schema` for Zod schema helpers)
- `@agent-fabric/core/secrets` — `SecretStore` (`createSecretStore`, `LocalSecretStore`, `OpenBaoSecretStore` with KV v2 CAS and AppRole support).
- `@agent-fabric/core/auth` — OIDC (PKCE + JWKS), local users, `<svc>_live_*` keys + `af_live_*` introspection, CSRF, audit
- `@agent-fabric/core/ops` — `/api/health`, `/api/ready`, `/api/capabilities`, `/api/openapi.json`, UI gate, security headers, body limits, redacting JSON logger
- `@agent-fabric/core/net` — SSRF-safe `safeFetch`, URL validation (`assertPublicUrl`), and response size caps.
- `@agent-fabric/core/cache` — Redis/Sentinel config and fail-open `createCache` / pub-sub helpers.
- `@agent-fabric/core/storage` — `BlobStorageProvider` (`createBlobStorage`, `LocalStorageProvider`, `S3StorageProvider`).
- `@agent-fabric/core/otel` — fail-open OTLP HTTP JSON tracing helpers.
- `@agent-fabric/core/mcp` — Streamable HTTP MCP wrapper (strict Zod, output budgets, `SEP-2640` skills)
- `@agent-fabric/core/ai` — provider-agnostic OpenAI-compatible client, `defineServiceRoles`, `FallbackLLM`, shared-GPU reranker/embedding guardrails
- `@agent-fabric/core/agent` — single-agent loop (`run()` / `stream()` SSE envelope, tools, MCP tools)
- `@agent-fabric/core/ui` — `SuiteShell` + `useSuiteSession`, content primitives, `LocalUsersPanel`, `SettingsPage`, `LoginScreen`, `AssistantChat`, `SplitWorkspace`
- `@agent-fabric/core/icons` — **server/build-time** SVG + PNG favicon/manifest generators (uses `node:zlib`; do not import into client bundles)
- `@agent-fabric/core/tailwind` — design tokens + `afPreset`
- `@agent-fabric/core/styles.css` — base surface, typography, and scrollbar CSS (theme-aware via `[data-theme]` / `.dark`).
- `@agent-fabric/core/testing` — `fakeOidcProvider`, `fakeAfKeys`, and `temporaryDb` test helpers.
## `@agent-fabric/core/db`

`createDbClient()` selects PostgreSQL whenever `DATABASE_URL` (or `DATABASE_URL_FILE`) is
set or `DB_BACKEND=postgres`; otherwise it opens the standalone SQLite database at
`${DATA_DIR}/data/db.sqlite` (WAL, `foreign_keys=ON`, `busy_timeout=5000`). SQLite is for
development and tests: with `NODE_ENV=production` it is refused (see the
[upgrade checklist](../docs/adoption/upgrade-no-persistent-disk.md)). SQLite is
never imported or opened in PostgreSQL mode. `runAdvisoryMigrations()` takes a
`pg_advisory_lock(hashtext(lockKey))` on PostgreSQL and an immediate transaction plus a
`ran_migrations` table of applied migrations on SQLite, so it is safe to call from every replica on boot.

Audit stores built from a raw Drizzle handle detect SQLite by the handle's `all()` method, falling back to
the dialect constructor name, so detection still works when a production build minifies class names.
Anything else is treated as PostgreSQL; pass the backend override to force one.

## MCP handler shutdown and API key fields

`createMcpHandler` / `createLazyMcpGatewayHandler` return an `McpHandler` with `close(): Promise<void>`.
It clears the webhook resume timers (no new rounds start) and resolves once a running resume round ends.
Call it before closing the database. It is idempotent and the handler keeps serving requests afterwards.
There is no timeout on `close()` itself: each subscription takeover in a round is limited to 30 s, but a
round over many subscriptions can take longer. Without `eventOptions.webhooks` it resolves immediately.

`ApiKeysPanel` (`@agent-fabric/core/ui`) takes `createFields?: readonly ApiKeyCreateField[]` to add fields
to the create-key form. A field has `name`, `label`, optional `defaultValue`, `required`, `placeholder`, and
either `type: 'text'` or `type: 'select'` with `options` (`SelectOption[]`; the empty choice shows
`placeholder` or `Select…`). `required` fields that are blank (after trimming) block creation with
`<label> is required.`. `onCreated(created, extraValues)` runs after the key is created, with the
`CreateApiKeyResult` (including the one-time `key`) and a `Record<string, string>` keyed by `name`. The
values are not sent to `api.create`; the service stores them itself. The panel has already shown the secret and
listed the key when `onCreated` runs; if the callback throws or rejects, the panel shows the fixed text
`Key created, but follow-up failed.` and neither shows nor logs the callback error. The key still exists,
so make the callback safe to retry and report its errors inside the callback if you need them.

## `af-template`

Reference Next.js service (`node:26.14.0-slim`, `USER node`, `PORT=3000`, `HOSTNAME=0.0.0.0`,
`output: 'standalone'`). `entrypoint.sh` hydrates `*_FILE` secrets, `instrumentation.ts`
runs boot migrations, and the image ships a `HEALTHCHECK` on `/api/health`. The template builds as
a service on its own: build from a copy of the directory that has its own `package-lock.json`.

```bash
cp -r code/template /tmp/service && cd /tmp/service
npm install --package-lock-only
docker build -t af-template .
```

The template exposes the normalized contract: `GET /api/health`, `GET /api/ready`,
`POST /api/mcp` (bearer auth; `401` + `WWW-Authenticate: Bearer` without a token). See [`template/README.md`](template/README.md) for quick start, auth, and MCP event details.

## `af-verify`

```bash
node packages/verify/dist/cli.js [--url http://localhost:3000] [--skip tsc,eslint] [--checks ui,adapters] <serviceDir>
node packages/verify/dist/cli.js --only scrub,tool-prefix <serviceDir>
```

See [`packages/verify/README.md`](packages/verify/README.md) for all options and checks.

Runs `tsc --noEmit`, `eslint`, `npm test`, `npm run build`, the public-repo scrub, the
`tool-prefix` note, and (when `--url` is given) the HTTP/MCP contract checks. `--checks adapters` opts into the
consolidation adapter rule (adapter-path files must be ≤50-line `@agent-fabric/core`
adapters); it is opt-in until the service swaps land. Exits non-zero if any check fails.

HTTP and API coverage probes treat a `text/event-stream` response as status-and-headers only: the body is
cancelled unread, so never-ending streams (e.g. `/api/events`) cannot hit the probe timeout. MCP `POST`
calls (the contract MCP path and `AF_VERIFY_MCP_TOKEN` checks) still read the stream to get the JSON-RPC answer.

## Public-repo scrub

Nothing in this workspace may reference internal hostnames, private LAN IPs, real
usernames, or secrets. Keep examples on reserved names (`example.test`, `localhost`,
`127.0.0.1`). `af-verify` enforces this automatically.
