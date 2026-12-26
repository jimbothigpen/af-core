# af-template

Reference Agent Fabric service built on `@agent-fabric/core`, `@agent-fabric/models`, and `@agent-fabric/verify`.

## Authentication

The template supports local username/password sign-in (`LOCAL_LOGIN_ENABLED`, `LOCAL_ADMIN_ENABLED`) and OIDC Authorization Code sign-in with PKCE and `nonce`:

- Set `OIDC_ENABLED=true`, `OIDC_ISSUER`, and `OIDC_CLIENT_ID` (plus `OIDC_CLIENT_SECRET` for confidential clients). OIDC is only reported enabled when `OIDC_ENABLED=true` **and** both `OIDC_ISSUER` and `OIDC_CLIENT_ID` are configured; otherwise a startup warning is logged.
- Register `<PUBLIC_URL>/api/auth/oidc/callback` as the redirect URI at your OIDC provider.
- The SSO button opens `GET /api/auth/oidc/login`; `return_to` accepts a safe local return path. Failed or refused OIDC sign-ins redirect to `/login?error=<code>`, where `/login` renders a fixed message per error code.
- Configure `OIDC_SCOPES`, `OIDC_GROUPS_CLAIM`, `OIDC_ROLE_MAPPING`, `OIDC_ALLOWED_GROUPS`, and `OIDC_DEFAULT_ROLE` (e.g. `OIDC_DEFAULT_ROLE=user`) for your provider.
- Sessions are persisted in the configured SQL database (`af-template` uses opaque session IDs in the signed session cookie). `POST /api/auth/logout` and `POST /api/auth/oidc/logout` enforce same-origin CSRF checks and revoke the active session. `AUTH_SESSION_SECRET` (or `AUTH_SESSION_SECRET_FILE`) is required in production.
- `/api/mcp` uses the shared tenant-scoped database API key adapter (`createDbApiKeyStore`) by default; `setApiKeyStore` remains available for test overrides. `apiKeysMigrations` runs once per process during `migrate()`.

## Pages & Navigation

`/settings` and `/assistant` are wrapped in `AuthGate`. `/settings` renders the shared `SettingsPage` with direct `?section=` links for `auth` (Sign-in), `api-keys` (API Keys), `audit` (Audit Log, admin-only), and `assistant` (Assistant), and `TemplateShell` provides the single Settings entry in the sidebar footer. API keys and audit listing are served by `GET/POST /api/keys`, `DELETE /api/keys/:id`, and `GET /api/audit`.

## Development / Tests

Run `npm run build` before `npm test` so `@agent-fabric/core` resolves through its built package exports. The template test suite is self-contained: `src/` and `test/` relative imports must stay inside the template directory. Real-handler MCP events verification tests live in `@agent-fabric/verify`, not in the copied service template.

## MCP Example Event

Copy `src/lib/examples.ts` to add a transactional MCP tool and event to your service.
Rename the table, tool, event, scopes, and payload; register the tool/event in `src/app/api/mcp/route.ts` and tool metadata in `src/lib/capabilities.ts`.
Include your migrations in `src/lib/server.ts`; keep the row write and event-log append in the same transaction.
Delete the template example table/migration, tool/event registrations, capability metadata, and example-specific tests when replacing the example.
