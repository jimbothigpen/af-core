# Upgrade from 0.4.5 to 0.4.6

What a service adds. Full list: `code/CHANGELOG.md`. Bump `@agent-fabric/core`, `@agent-fabric/models` and `@agent-fabric/verify` together.

## Breaking

- **Assistant for every service** (core-976). Drop the `assistant:` part of `standardSettingsSections` and `ConfigAssistantPanel` with its helpers. Add the page `/assistant` (`AssistantPage`) and serve `createAssistantRoutes` and `createAgentDefinitionRoutes`. Settings gain an "Agents" section for admins.
- **Preferences of a user** (core-970). Mount `createPreferencesRoutes` with `createDbPreferencesStore` (`GET`, `PATCH /api/user/preferences`). A new migration adds `local_users.preferences` (part of `coreMigrations`). `httpContract` now requires the address.
- **Scope matcher** (core-979). Use `createScopeMatcher({ service })`; `--strict-contract` reports the default matcher (`rights:scope-matcher`).
- **Rule 13, API first** (core-977). Every function has an API address; no `"use server"`. `--strict-contract` adds `server-actions` and `api-coverage`.

## Added

- **Settings** (core-968): `createSettingsRoutes` serves `GET`, `PATCH /api/settings`, plus a "General" section (`standardSettingsSections({ general: { schema } })`).
- **Models** (core-961, 964, 965, 966): nine standard roles (`defineModelRoles`), `/api/providers` and `/api/model-roles` (`createProviderRoutes`, `createModelRoleRoutes`), Providers and Models sections. `af-verify` requires them on every service.
- **MCP servers** (core-969): `createMcpServerRegistry` and `createMcpServerRoutes` serve `/api/mcp-servers`.
- **Limits** (core-978): rate limits keep working behind shared addresses and during Redis outages.
- **Audit** (core-973): the assistant writes `assistant_proposal.approve` and `.reject` (new verb `reject`).
- **Interface** (core-972, 971): `ActivityList`; `@agent-fabric/core/a2a`.
- **Walk** (core-973): `af-verify --only walk`, see [the walk](./walk.md).

## Template

`af-template` has the right `template:admin`; `AF_TEMPLATE_ROLE_ASSISTANT` is now `AF_TEMPLATE_ROLE_AGENT`, and it depends on `@agent-fabric/models`.

## Dates

PostgreSQL keeps microseconds; API, events and SQLite use milliseconds. See rule 4 in [database conventions](./database.md).

## Check

Run `af-verify --strict-contract` and `af-verify --only walk`.
