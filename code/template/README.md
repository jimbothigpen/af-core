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

For development, copy `.env.example` to `.env`. `DATA_DIR` defaults to `/data`, so point it to a writable directory:

```bash
cp .env.example .env
DATA_DIR=./.data npm run dev
```

For production (`NODE_ENV=production`), `AUTH_SESSION_SECRET` (or `AUTH_SESSION_SECRET_FILE`) is required. Because `next.config.mjs` sets `output: 'standalone'`, the image runs the standalone server through `entrypoint.sh`, which also reads `*_FILE` secrets.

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
- Configure `OIDC_SCOPES`, `OIDC_GROUPS_CLAIM`, `OIDC_ROLE_MAPPING`, `OIDC_ALLOWED_GROUPS`, and `OIDC_DEFAULT_ROLE` (e.g. `OIDC_DEFAULT_ROLE=user`) for your provider.
- Sessions are persisted in the configured SQL database (`af-template` uses opaque session IDs in the signed session cookie). `POST /api/auth/logout` and `POST /api/auth/oidc/logout` enforce same-origin CSRF checks and revoke the active session. `AUTH_SESSION_SECRET` (or `AUTH_SESSION_SECRET_FILE`) is required in production.
- `/api/mcp` uses the shared tenant-scoped database API key adapter (`createDbApiKeyStore`) by default; `setApiKeyStore` remains available for test overrides. `apiKeysMigrations` runs once per process during `migrate()`.

## Pages & Navigation

The start page (`/`) is public and omits the service version, database backend, and runtime mode (both on `/` and in the shell header) unless a user session is active. `/settings` and `/assistant` are wrapped in `AuthGate`. `/settings` renders the shared `SettingsPage` with direct `?section=` links for `auth` (Sign-in), `api-keys` (API Keys), `audit` (Audit Log, admin-only), and `assistant` (Assistant), and `TemplateShell` provides the single Settings entry in the sidebar footer. API keys and audit listing are served by `GET/POST /api/keys`, `DELETE /api/keys/:id`, and `GET /api/audit`.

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
