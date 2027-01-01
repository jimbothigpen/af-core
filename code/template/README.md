# af-template

Reference Agent Fabric service built on `@agent-fabric/core` and `@agent-fabric/verify`.

## Quick Start

A copy of this directory is a complete service. Replace `af-template`, `template` and every `<…>` with your own names, then create and commit the lockfile:

```bash
npm install
npm run icons && npm run build
npm test
npm run verify
```

For development, copy `.env.example` to `.env`. Without `DATABASE_URL` the service uses SQLite under `data/`:

```bash
cp .env.example .env
npm run dev
```

For production (`NODE_ENV=production`), `AUTH_SESSION_SECRET` (or `AUTH_SESSION_SECRET_FILE`) is required. One replica runs without PostgreSQL and Redis, on SQLite and in memory; HA (`HA_MODE`, or `REPLICAS` above 1) needs both. SQLite is in `/app/data` of the image and is lost with the container unless you mount a volume there (`-v af-template-data:/app/data`). Because `next.config.mjs` sets `output: 'standalone'`, the image runs the standalone server through `entrypoint.sh`, which also reads `*_FILE` secrets.

## Run With Compose

Set `POSTGRES_PASSWORD`, `AUTH_SESSION_SECRET`, `APP_ENCRYPTION_KEY`, `LOCAL_ADMIN_USERNAME` and `LOCAL_ADMIN_PASSWORD_HASH` in the shell or in `.env`, then:

In `.env`, put the password hash in single quotes so that compose keeps its `$` signs.

```bash
docker compose up --build
```

## Authentication

The template supports local username/password sign-in (`LOCAL_LOGIN_ENABLED`, `LOCAL_ADMIN_ENABLED`) and OIDC Authorization Code sign-in with PKCE and `nonce`:

- Set `OIDC_ENABLED=true`, `OIDC_ISSUER`, and `OIDC_CLIENT_ID` (plus `OIDC_CLIENT_SECRET` for confidential clients). OIDC is only reported enabled when `OIDC_ENABLED=true` **and** both `OIDC_ISSUER` and `OIDC_CLIENT_ID` are configured; otherwise a startup warning is logged.
- Register `<PUBLIC_URL>/api/auth/oidc/callback` as the redirect URI at your OIDC provider. In production (`NODE_ENV=production`), `PUBLIC_URL` has no `http://localhost` default: when `PUBLIC_URL` is unset, the template logs one startup warning, returns `503` on OIDC login/callback routes, and defaults session cookies to `Secure` unless `AF_TEMPLATE_AUTH_COOKIE_SECURE=false` is set (for example, when serving plain HTTP behind a local proxy).
- The SSO button opens `GET /api/auth/oidc/login`; `return_to` accepts a safe local return path. Failed or refused OIDC sign-ins redirect to `/login?error=<code>`, where `/login` renders a fixed message per error code.
- Configure `OIDC_SCOPES`, `OIDC_GROUPS_CLAIM`, `OIDC_ROLE_MAPPING`, `OIDC_ALLOWED_GROUPS`, and `OIDC_DEFAULT_ROLE` (e.g. `OIDC_DEFAULT_ROLE=user`) for your provider. Without `OIDC_ROLE_MAPPING` everyone who signs in gets the default role, and `/api/ready` answers `degraded` with the check `oidc_role_mapping`.
- Sessions are persisted in the configured SQL database (`af-template` uses opaque session IDs in the signed session cookie). `POST /api/auth/logout` and `POST /api/auth/oidc/logout` enforce same-origin CSRF checks and revoke the active session. `AUTH_SESSION_SECRET` (or `AUTH_SESSION_SECRET_FILE`) is required in production.
- `/api/mcp` uses the shared tenant-scoped database API key adapter (`createDbApiKeyStore`) by default; `setApiKeyStore` remains available for test overrides. `apiKeysMigrations` runs once per process during `migrate()`.

## Settings and Models

Admins change everything under `/settings`; nothing has to be configured before the first start. Without a model the service starts and is ready, and the page says so.

1. **Providers**: add a model server (for an OpenAI-compatible one: its base URL and key) and its models.
2. **Models**: choose a model per role (`agent`, `utility`, `embedding`, `reranker`, `decision`, `stt`, `tts`, `ocr`, `pii_guard`) and press Test. `AF_TEMPLATE_ROLE_<ROLE>` sets a role from the environment until one is saved.
3. **General** and **MCP servers**: the service's own settings (declared in `src/lib/settings.ts`) and the external MCP servers.

The addresses are `/api/providers`, `/api/model-roles`, `/api/settings` and `/api/mcp-servers` (see `/api/openapi.json`). They take a signed-in admin or an API key with `template:admin` or `template:config:write`; a signed-in user may also manage their own MCP servers. Call the chosen models through `getModelHelpers()` in `src/lib/models.ts`.

Saved keys are encrypted with `APP_ENCRYPTION_KEY`, which production needs before a key can be saved.

Redis settings saved on the settings page are kept in the database, also encrypted with `APP_ENCRYPTION_KEY`, override the environment and apply after a restart. The database is set by the environment only.

## Pages & Navigation

`createServiceAgents` (`src/lib/assistant.ts`) serves the Assistant, `/api/agents`, `/api/v1/chat/completions`, `/api/v1/models`, `/api/ag-ui`, `/api/a2a` and `/.well-known/agent-card.json`, with the example tools and knowledge of `src/lib/examples.ts`. Every signed-in person may use the examples; a delete has to be confirmed. An API key needs `template:data:read|write|delete`.

`/`, `/users`, `/settings`, and `/assistant` are wrapped in `AuthGate`, and `ServiceShell` is omitted when signed out so visitors on `/login` see no navigation menu. `/settings` renders the shared `SettingsPage` with direct `?section=` links for `auth` (Sign-in), `preferences`, `api-keys` (API Keys) and, for admins, `general`, `providers`, `models`, `agents`, `mcp-servers` and `audit` (Audit Log), and `TemplateShell` provides the single Settings entry in the sidebar footer. API keys and audit listing are served by `GET/POST /api/keys`, `DELETE /api/keys/:id`, and `GET /api/audit`.

## Development / Tests

The test suite is self-contained: `src/` and `test/` relative imports stay inside the service directory. `test/standard.test.ts` checks the files, versions and names that every service shares; the versions stand in `shared-versions.json`.

In the `af-core` repository, run `npm run build --workspace=@agent-fabric/core` first.

## MCP Example Event

Copy `src/lib/examples.ts` to add a transactional MCP tool and event to your service.
Rename the table, tool, event, scopes, and payload; register the tool/event in `src/app/api/mcp/route.ts` and tool/event metadata in `src/lib/capabilities.ts`.
Include your migrations in `src/lib/server.ts`; keep the row write and event-log append in the same transaction.
Delete the template example table/migration, tool/event registrations, capability metadata, and example-specific tests when replacing the example.

### Subscribing to MCP Events

Events (such as `example.created`, triggered by `template_example_create`) require an API key with the `template:mcp:run` scope (created in `/settings?section=api-keys` or via `createDbApiKeyStore(db, { service: 'af-template' }).create({ name, scopes: ['template:mcp:run'] })`).

- **`af-mcp-events` (recommended for headless/automated subscribers):**
  `@agent-fabric/core` ships the `af-mcp-events` CLI, which prints one JSON line per event to stdout and persists the subscription cursor across app or subscriber restarts:
  ```bash
  af-mcp-events \
    --url http://localhost:3000/api/mcp \
    --event example.created \
    --key-file /path/to/mcp-key.txt \
    --cursor-file /path/to/cursor.json
  ```
  Supply the Bearer key via `--key-file` or `AF_MCP_KEY` / `AF_MCP_TOKEN` in the environment (never as a CLI argument).

- **OpenCode (`opencode`):**
  Register the service's MCP endpoint, then create an event-triggered automation from a local session:
  ```bash
  opencode mcp add \
    --url http://localhost:3000/api/mcp \
    --header "Authorization=Bearer <api-key>" \
    af-template
  ```
  In a local OpenCode session (not a workspace environment or HTTP API call), ask the agent to create an automation via `automation_create` watching the `example.created` event on `af-template`. OpenCode saves the event cursor and resumes watching across restarts.

- **Claude Code & Antigravity (`agy`):**
  Claude Code supports MCP events only in an interactive session with a person at the terminal and not in the mode that bypasses permissions; Antigravity (`agy`) does not support MCP event subscriptions at all. Use `af-mcp-events` (with `--cursor-file`) as the workaround in both environments.
