# Upgrade from 0.4.9 to 0.4.10

What a service changes. Full list: `code/CHANGELOG.md`. Bump `@agent-fabric/core`, `@agent-fabric/models` and `@agent-fabric/verify` together.

## Mark sign-in settings `adminOnly: true` when passing `service` (available since `0.4.11`)

- **Set `adminOnly: true` on sign-in settings in your schema (`core-1010`).** When passing `service` to `createSettingsRoutes` (so `<service>:config:write` keys are accepted), mark any sign-in settings in your `defineSettings` schema (who may sign in, who is admin) with `adminOnly: true` (available since `@agent-fabric/core` `0.4.11`). Changing or removing an `adminOnly` key requires the `admin` role, `*`, or `<service>:admin`; a caller with only `<service>:config:write` gets `403` and nothing in the request is saved.

## Non-breaking

- **Scoped `<service>:config:write` and `<service>:admin` options on route creators** (`core-1007`, `core-1008`, `core-1009`, `f51b38df`). `mayConfigureService` is exported from `@agent-fabric/core/contract`. `createProviderRoutes`, `createModelRoleRoutes`, `createMcpServerRoutes`, `createSettingsRoutes`, `createAgentDefinitionRoutes`, and `createAssistantRoutes` accept optional `service?: string` to allow `<service>:config:write` keys alongside `admin`. `createLocalUsersRouter`, `createApiKeyRoutes`, and `createAuditRoutes` accept optional `service?: string` so `<service>:admin` (or `*`) scopes/grants count as admin.
- **`ApiKeysPanel` shows `Created` and sortable `Last used`** (`core-1002`). Never-used keys display `Never`.
- **`af-verify` fixes** (`core-1003`, `core-1004`, `core-1006`). `--strict-db` reads SQLite `CHECK (...)` constraints containing parentheses in full; `--alignment` restricts the `async-mutex` SQLite detector to files with runtime database imports; `--strict-repo` rule 9 accepts `/api/a2a` as a core-owned route.
- **Template auth gating** (`core-1005`). `af-template` wraps `/` and `/users` in `<AuthGate>` and omits `ServiceShell` when signed out.
