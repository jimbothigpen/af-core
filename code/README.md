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
`${DATA_DIR}/data/db.sqlite` (WAL, `foreign_keys=ON`, `busy_timeout=5000`). SQLite is
never imported or opened in PostgreSQL mode. `runAdvisoryMigrations()` takes a
`pg_advisory_lock(hashtext(lockKey))` on PostgreSQL and an immediate transaction plus a
`ran_migrations` table of applied migrations on SQLite, so it is safe to call from every replica on boot.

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

## Public-repo scrub

Nothing in this workspace may reference internal hostnames, private LAN IPs, real
usernames, or secrets. Keep examples on reserved names (`example.test`, `localhost`,
`127.0.0.1`). `af-verify` enforces this automatically.
