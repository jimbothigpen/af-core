# Adoption Guide (`@agent-fabric/core`)

This is the starting point for adopting `@agent-fabric/core`, `@agent-fabric/models`, `@agent-fabric/verify`, and `af-template` across Agent Fabric services.

Each guide in [docs/adoption/](./adoption) follows the same structure: the old per-service pattern it replaces, the shared core replacement with a compiling TypeScript sample, settings and options with their defaults, what changes for users, and how to roll back if needed.

## Service standard

Follow the [service standard](./adoption/service-standard.md) for the thirteen numbered rules shared by all services. Exceptions require a very good reason and operator approval; raise the place and reason with the PM before deviating.

## Order of work

- [Run a service alone](./adoption/standalone.md).
- [Standalone core dependency inventory](./adoption/standalone-core-parts.md).

Adopt the shared modules in this order so each layer builds on the previous one:

- **Production local storage (0.4.28)**: SQLite and local blobs, no required volume, optional persistence and external backends — [docs/adoption/upgrade-no-persistent-disk.md](./adoption/upgrade-no-persistent-disk.md)
0. **Upgrading from 0.3 to 0.4** — [docs/adoption/upgrade-0.4.md](./adoption/upgrade-0.4.md)
   Every breaking change in `0.4.0` in the order a service developer meets it, from install through models.
   - **Upgrading from 0.4.5 to 0.4.6** — [docs/adoption/upgrade-0.4.5-to-0.4.6.md](./adoption/upgrade-0.4.5-to-0.4.6.md)
     What a service adds from `0.4.5` to `0.4.6`, in one screen.
   - **Upgrading from 0.4.6 to 0.4.7** — [docs/adoption/upgrade-0.4.6-to-0.4.7.md](./adoption/upgrade-0.4.6-to-0.4.7.md)
     What a service changes from `0.4.6` to `0.4.7`.
   - **Upgrading from 0.4.7 to 0.4.8** — [docs/adoption/upgrade-0.4.7-to-0.4.8.md](./adoption/upgrade-0.4.7-to-0.4.8.md)
     What a service changes from `0.4.7` to `0.4.8`.
   - **Upgrading from 0.4.8 to 0.4.9** — [docs/adoption/upgrade-0.4.8-to-0.4.9.md](./adoption/upgrade-0.4.8-to-0.4.9.md)
     What a service changes from `0.4.8` to `0.4.9`.
   - **Upgrading from 0.4.9 to 0.4.10** — [docs/adoption/upgrade-0.4.9-to-0.4.10.md](./adoption/upgrade-0.4.9-to-0.4.10.md)
     What a service changes from `0.4.9` to `0.4.10`.
   - **Upgrading from 0.4.10 to 0.4.11** — [docs/adoption/upgrade-0.4.10-to-0.4.11.md](./adoption/upgrade-0.4.10-to-0.4.11.md)
     What a service changes from `0.4.10` to `0.4.11`.
   - **Upgrading from 0.4.26 to 0.4.27** — [docs/adoption/upgrade-0.4.26-to-0.4.27.md](./adoption/upgrade-0.4.26-to-0.4.27.md)
     Every standard settings section is required (breaking).
   - **Upgrading from 0.4.27 to 0.4.28** — [docs/adoption/upgrade-0.4.27-to-0.4.28.md](./adoption/upgrade-0.4.27-to-0.4.28.md)
     Embedded agents, model settings, one Assistant for every signed-in person,
     rerank models only and an optional PII guard.
     The Assistant can [use the saved MCP servers](./adoption/upgrade-0.4.27-to-0.4.28.md#saved-mcp-servers-in-the-assistant).
1. **Settings, Secrets, Database, Migrations, and Audit** — [docs/adoption/settings-data.md](./adoption/settings-data.md)
   Replace per-service configuration loaders, secret encryption, database pool wiring, schema migrations (`coreMigrations`), and audit log routes.
   - **Database Schema Conventions** — [docs/adoption/database.md](./adoption/database.md)
     Normalized PostgreSQL and SQLite table, column, index, tenancy, and migration rules across services, plus normalizing existing service table columns with `normalizeColumns`.
     Run structure checks with [database verification](./adoption/database.md).
   - **One table declaration for PostgreSQL and SQLite (`defineTable`)** — [docs/adoption/define-table.md](./adoption/define-table.md)
2. **Sessions, Local Users, Single Sign-On, Roles, and Keys** — [docs/adoption/sign-in.md](./adoption/sign-in.md)
   Move session cookies/stores, local password auth, OIDC SSO, role derivation, and API key authentication onto `@agent-fabric/core/auth`.
3. **Request Bodies, Errors, and Limits** — [docs/adoption/requests.md](./adoption/requests.md)
   Standardize bounded request body parsing (`parseJsonBody`), public error formatting (`PublicError` / `publicError`), and route rate limiting.
4. **Outgoing Requests, Redis, Fallback Engine, and Models** — [docs/adoption/outgoing-models.md](./adoption/outgoing-models.md)
   Route outbound HTTP through SSRF-safe fetch (`safeFetch` / `createGuardedFetch`), standardize Redis clients/caching/locks, and adopt `@agent-fabric/models`.
5. **MCP Server, MCP Client, and Own Skill Provider** — [docs/adoption/mcp.md](./adoption/mcp.md)
   Host MCP endpoints with `createMcpHandler`, call remote MCP servers with `createMcpClient`, and implement custom `SkillProvider`s.
6. **MCP Events (Offering, Receiving, and Web Address Delivery)** — [docs/adoption/mcp-events.md](./adoption/mcp-events.md)
   Emit transactional SEP-3415 events (`createEventLog`, `defineMcpEvent`), consume events (`subscribeMcpEvents`, `af-mcp-events`), and enable webhook delivery (`eventOptions.webhooks`).
7. **Interface (`@agent-fabric/core/ui`, `af-template`, `af-verify`)** — [docs/adoption/interface.md](./adoption/interface.md)
   Adopt `SuiteShell`, theme, settings panels, tables, sign-in UI, `af-template` conventions, and `af-verify` checks.
8. **Agent-to-Agent Interface (`@agent-fabric/core/a2a`)** — [docs/adoption/a2a.md](./adoption/a2a.md)
   Optional (for services with A2A, such as `af-task`, `af-msgs`, `af-rsch`): expose A2A v1.0.0 `/.well-known/agent-card.json` and `POST /api/a2a` with `createAgentCardHandler` and `createA2aHandler`.

**Infrastructure settings (`@agent-fabric/core/config`)** — [docs/adoption/infra-settings.md](./adoption/infra-settings.md)
`/api/infra-settings` from core; saved settings live in the service database (`createDbInfraStore`), database settings come from the environment.

**Protocol addresses (`@agent-fabric/core/protocol`)** — [docs/adoption/protocol.md](./adoption/protocol.md)
Services with an OpenAI-compatible or AG-UI interface serve `/api/v1/chat/completions`, `/api/v1/models`, `/api/ag-ui` and `/api/ag-ui/{mode}` with these handlers.
9. **The walk (`af-verify --only walk`)** — [docs/adoption/walk.md](./adoption/walk.md)
   Go through a finished service in a real browser: every step names what is missing.

## Verification

All TypeScript samples in `docs/ADOPTION.md` and `docs/adoption/*.md` are typechecked against the built `@agent-fabric/core` and `@agent-fabric/models` packages by [adoption.test.ts](../code/packages/core/test/docs/adoption.test.ts).
