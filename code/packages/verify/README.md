# `@agent-fabric/verify`

Pre-release verification gate CLI (`af-verify`) for Agent Fabric (`af-*`) services.

## Install

```bash
npm install -D @agent-fabric/verify
```

Requires Node.js `>=22.18.0`.

## Usage

```bash
npx af-verify [options] <serviceDir>
npx af-verify gallery --url <base-url> [--out <dir>] [--routes <paths>] [--viewports <widths>] [--themes light,dark]
```

### Options

- `--url <base-url>` — Run live HTTP/MCP contract checks against a running service (`/api/health`, `/api/ready`, `/api/mcp`).
- `--skip <names>` — Comma-separated checks to skip (`tsc`, `eslint`, `test`, `build`, `scrub`, `tool-prefix`, `supplied`, `oidc-roles`, `settings-sections`, `model-roles`, `agent-surfaces`, `http`, `mcp-events`, `ui`, `contract`, `repo`).
- `--only <names>` — Run only the specified checks (overrides `--skip`).
- `--checks <names>` — Enable opt-in checks (`adapters`, `shell`, `alignment`, `db`, `walk`, `standalone`).
- `--alignment` — Check `@agent-fabric/core/contract` capability alignment (uses `af-verify.json` `alignment` answers).
- `--report <file>` — Write the alignment report JSON to `<file>` (used with `--alignment`).
- `--strict-adapters` — Fail the `adapters` check on R01-R25 copy, own `scrypt` and own session store findings instead of warning (default).
- `--mode <mode>` — Service layout mode for adapter copy detection (`auto`, `next`, `single-package`, `non-next`; default `auto`).
- `--strict-ui-tokens` — Fail the `ui` check on raw Tailwind color or arbitrary-size classes instead of warning (default).
- `--scrub-dir <dir>` — Additional directory to scan with the public-repo scrub check (repeatable).
- `--repo-root <dir>` — Repository root for the `repo` check when `<serviceDir>` is the code root inside a mixed-language repository (defaults to `<serviceDir>`).
- `--timeout <seconds>` — Per-check timeout in seconds (default `600`).
- `-v, --verbose` — Print check output on success.
- `-h, --help` — Show help.

## Checks

- **`tsc` / `eslint` / `test` / `build`** — Runs standard TypeScript, ESLint, unit test, and build scripts when present.
- **`scrub`** — Scans tracked source, docs, and config (including `.pem`, `.key`, `.txt`, `.conf`, `.ini`, `.sql`, `.cfg`, `.properties`, and extensionless files, skipping files with a zero byte in the first 8 kB as binary) for internal domains, private LAN/CGNAT IPs, banned usernames, private paths, credentials (including generated `<name>_live_` and `whsec_` keys, PEM private key headers, and `user:password@` URLs with a real password and host), and non-public email addresses; fails when a folder is missing or unreadable.
- **`tool-prefix`** — Looks for `createMcpHandler({ … })` calls without `toolPrefix` and prints a note naming each one. It never fails the gate.
- **`supplied`** — For a service that depends on `@agent-fabric/core`. Fails on the service's own font load (`next/font`, `@font-face`, `@fontsource`, Google Fonts, `fontClassName`), on a `version` given to `ServiceShell` or `createHealthHandler`, on a `'use client'` file that renders `ServiceShell`, and on `@agent-fabric/verify` or `@agent-fabric/models` installed or declared at another version than `@agent-fabric/core`. A repair on the same core keeps the same versions. If `playwright-core` is declared or installed, it must be exactly `1.60.0` to match the shared Chromium browsers. Test files are not read.
- **`oidc-roles`** — Runs by default. Fails a service that signs users in with OpenID Connect (`OIDC_ISSUER` or `OIDC_CLIENT_ID` in an env example, compose file or env table, or a call of `createOidcRoutes`/`createOidcHandlers`) and declares no role mapping: neither `OIDC_ROLE_MAPPING` in one of those files nor a `roleMapping` in its sources. README files and tests do not count. With `--url`, it also fails when `/api/ready` reports `oidc_role_mapping`, i.e. the deployed mapping is empty; `http` then fails too, because the service answers `degraded`.
- **`settings-sections`** — Runs by default. For a service that depends on `@agent-fabric/core` and has a web interface (a `next` dependency or an import of `@agent-fabric/core/ui`): fails when a standard settings section or the route behind it is missing. See [Settings sections](#settings-sections).
- **`local-state`** — Runs by default. Fails on a `VOLUME` line in a Dockerfile, and on a line that sets `AF_TEST_ALLOW_LOCAL_STATE` (or `_FILE`) in a Dockerfile, `.env`/`.env.*`, `*.sh`, `.github/workflows/`, compose file or service spec (YAML, JSON, TOML, HCL); mentions in comments, descriptions and lists of names pass. Test directories and the rest of `.github` are not read. No exceptions. See [no persistent disk](../../../docs/adoption/upgrade-no-persistent-disk.md).
- **`model-roles`** — Runs by default. For every service that depends on `@agent-fabric/core`, with a web interface or not, fails when a standard model role is not declared in its settings: `agent`, `utility`, `embedding`, `reranker`, `decision`, `stt`, `tts`, `ocr`, `pii_guard`. Every service on core offers every standard model role, even when it has no use for one; `unused` is never a reason. `defineModelRoles(service, { own })` always includes them; a `defineRoleCatalogue` list must name every standard role or spread `[...STANDARD_MODEL_ROLES]`, and a `defineServiceRoles` list must name every standard role or pass `STANDARD_MODEL_ROLES.map((r) => r.key)`. Test files are not read. Add a missing role, or an approved exception (`modelRoles.exceptions`: `id`, `reason`, `approvedBy`) in `af-verify.json`. See [Model roles](#model-roles).
- **`agent-surfaces`** — Runs by default, for the same services as `settings-sections`: fails when the Assistant's settings agent or data agent, chat completions, the model list, AG-UI, A2A or the agent card is not served with core's handlers. Only `agentSurfaces.exceptions` in `af-verify.json` (`{ id, reason, approvedBy }`) leaves one out. See [agents and protocol addresses](../../../docs/adoption/service-standard.md#agents-and-protocol-addresses).
- **`ui`** — Verifies `<SuiteShell>` usage in root layout, guards against custom chrome or raw Tailwind token drift, and scans CSS files for own colours and global style overrides (`:root`, `html`, `body`, `*`, `--af-*`). Strict by default (`--strict-ui`, `--strict-ui-tokens`, `--strict-adapters`); allowed exceptions can be configured in `af-verify.json` under `ui.exceptions` (`{ file, reason, approvedBy }`).
- **`contract`** — Verifies settings names, error answers, `"use server"` prohibition, and (with `--url`) HTTP/MCP contract against `@agent-fabric/core` (`--strict-contract`, enabled by default). Exceptions go in `af-verify.json` under `contract.exceptions`. A gateway that relays MCP tools of other services lists their prefixes in `af-verify.json` under `contract.federatedTools` (`{ prefix, reason }`, e.g. `"wiki_"`); matching tools are not linted, the report counts them as not checked, and the unknown-field refusal probe uses an own tool only. The service's own prefix is refused, and misnamed own tools still fail.
- **`repo`** — Verifies repository files against the `af-template` service standard (`--strict-repo`, enabled by default). Rule 9 accepts the core-owned `/api/v1/chat/completions`, `/api/v1/models`, `/api/ag-ui` and `/api/ag-ui/{mode}` only for routes that use the handler from `@agent-fabric/core/protocol`, or the `chatCompletions`, `models` or `agui` address of `createServiceAgents` (which does not serve `/api/ag-ui/{mode}`), directly or through a local module; every exported request method has to use it, and an import alone does not count. Rule 11 requires the template `.github/workflows/ci.yml` unchanged; extra `.yml`/`.yaml` workflows beside it are allowed. Exceptions go in `af-verify.json` under `repo.exceptions`.

  For a mixed-language repository whose service code is in a subfolder (for example a Go repository with the Node app in `web/`), pass the repository root with `--repo-root <dir>` and the code root as `<serviceDir>`. Rules 2, 3, 9 and the Node configuration/image checks read the code root; a Dockerfile at a repository root without `package.json` is judged as the non-Node component's image (not held to the Node image layout, OCI labels still checked), and a root `ci.yml` without a root `package.json` must exist but may differ from the template. The repository files of rule 1 are looked for at the repository root first and then at the code root, and the CI workflow of rule 11 only at the repository root. `scrub` and `local-state` also scan the repository root. `af-verify.json` is read from the code root, or the repository root when the code root has none. Without `--repo-root`, the service directory is both roots, as before.
- **`adapters`** (opt-in) — Verifies adapter-path files use `@agent-fabric/core` imports, have every runtime export re-export or delegate to core, and stay within the 50-line and 20-statement adapter budgets (literal Next.js route segment config is allowed) using a TypeScript AST/scanner masker. It also reports, in any source file, own `scrypt` hashing (`node:crypto` or a scrypt package) and own session stores (a `SessionStore` implementation, or a `…SessionStore` class or factory that revokes or destroys): errors by default (`--strict-adapters`).
- **`alignment`** (opt-in, `--alignment`) — Verifies every `@agent-fabric/core/contract` `catalogue` entry has an answer (`noPlace`, `exceptions`, `sameRules`) in `af-verify.json` under `alignment`. A `noPlace` entry counts only when its id is on core's reviewed allow-list and its condition holds. The list has two ids: `af-keys-introspection`, only for the authority itself (the service whose package.json, go.mod or pyproject.toml names it `af-keys`), and `ui-oauth-consent`, only for a service that is not an OAuth authorization server (it serves no `/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration`, `/oauth/authorize` or `/oauth/token`, also under `/oauth2/` or `/api/`, as a route file, registered or compared path or rewrite source; in Go and Python files, as a quoted path). Every other entry has a place in every `af-` service (chat, model lists, agents, A2A, reranker, speech, OCR), so any other `noPlace` fails and the way to leave an entry out is an approved `alignment.exceptions` entry (`reason`, `coreLacks`, `approvedBy`, `files`). An import counts only when the file reads the imported name (an unused import is dead code), and an entry that another export brings along (`includedIn`, such as `in-memory-rate-limiter` under `createRateLimiter`) counts as used when the service reads that export from `@agent-fabric/core` or `@agent-fabric/models`. So `db-pagination` is used by a service that mounts core's API key or audit routes. `webhook-delivery` is also used by a `createMcpHandler` call (from `@agent-fabric/core/mcp`) whose options set `eventOptions.webhooks`, written inline or held in constants, local functions or files of the service; options that arrive as a function parameter are not followed. When a service imports `createOidcHandlers`, it also checks that `/api/auth/oidc/login`, `/api/auth/oidc/callback`, and `/api/auth/oidc/logout` are answered (as route files, a catch-all reaching `createOidcHandlers`, or in the source of `walk.start`) unless an approved `oidc-sso` exception in `alignment.exceptions` covers the file(s) using `createOidcHandlers`. For `sessions` it reports, as own versions: code that uses core's session functions without `createSqlSessionStore` (a Redis store alone does not count), a `createSessionManager({ … })` call with no `store`, own session stores (a store whose `revoke` or `destroy` does not hand on to another store, or hand-signed session cookies), and own revocation (functions or classes named for revoking or denylisting sessions that do not hand it to a store, and `Set`/`Map` lists of revoked sessions or tokens).
- **`http`** — Verifies `/api/health`, `/api/ready`, `/api/mcp` (`405` on `GET`, `401` + `WWW-Authenticate: Bearer` on unauthenticated `POST`), and optional authenticated MCP calls via `AF_VERIFY_MCP_TOKEN`. Probes treat a `text/event-stream` response as status and headers only: the body is cancelled unread, so never-ending streams (e.g. `/api/events`) cannot hit the timeout. Authenticated MCP `POST` calls (`AF_VERIFY_MCP_TOKEN`) and the contract probe of the MCP path `POST` still read the stream for the JSON-RPC answer.
- **`mcp-events`** — Verifies `/api/capabilities`, `server/discover`, legacy `initialize`, `thing.happened` event names, descriptions, `payloadSchema`, and `capabilities` vs `events/list` agreement when `--url` is supplied (passes when a service has no events). The key in `AF_VERIFY_MCP_TOKEN` needs the scopes of all events.

### Package-free processes (`af-verify.json`)

For services that run a second standalone process in an image without `node_modules` (so it cannot import `@agent-fabric/core`), declare `processes` in `af-verify.json` as an array of `{ entry, env }` service-relative paths:

```json
{
  "processes": [
    { "entry": "src/proxy/server.ts", "env": "src/proxy/env.ts" }
  ]
}
```

`af-verify` verifies that `entry` and its transitive imports load only Node built-ins (excluding `node:module`) and service-local files, that `env` is reachable from `entry`, and that `env` exports `envContract` as an object literal of the environment variable names it reads so the process passes `env-read`, `env-docs`, `env-readers`, and `env-contract`.

## Settings sections

| Id | Part of `standardSettingsSections` | Route |
| --- | --- | --- |
| `authentication` | `authentication` | none of its own |
| `general` | `general` | `/api/settings` |
| `preferences` | `preferences` | `/api/user/preferences` |
| `apiKeys` | `apiKeys` | `/api/keys` |
| `providers` | `providers` | `/api/providers` |
| `modelRoles` | `modelRoles` | `/api/model-roles` |
| `agents` | `agents` | `/api/agents` |
| `mcpServers` | `mcpServers` | `/api/mcp-servers` |
| `infrastructure` | `infrastructure` | `/api/infra-settings` |
| `audit` | `audit` | `/api/audit` |
| `localUsers` | | `/api/auth/local-users` |
| `signOn` | | `/api/auth/oidc/login`, `callback`, `logout` |

A section is missing when its part is not passed, is only `{ unavailable }`, or is `{ exception }` in the source. A part that is unavailable only on a condition counts. The check reads the object literal given to `standardSettingsSections`, including spreads of constants in the same file; write the parts there. A route is served by a Next route file at that address, by a catch-all above it that reaches core's route factory, or by the `walk.start` program.

Only an approved exception leaves something out; `alignment.noPlace` does not. One exception covers the section and the route of its id:

```json
{
  "settingsSections": {
    "exceptions": [
      { "id": "infrastructure", "reason": "why this service has none", "approvedBy": "who approved it, and when" }
    ]
  }
}
```

An exception for something that is not missing fails.

## Model roles

Every service that depends on `@agent-fabric/core` offers every standard model role in settings, web interface or not, even when it has no use for it. The standard roles are `agent`, `utility`, `embedding`, `reranker`, `decision`, `stt`, `tts`, `ocr` and `pii_guard` (the keys of `STANDARD_MODEL_ROLES` in `@agent-fabric/core/ai`).

- `defineModelRoles(service, { own })` always includes them, so a service that calls it passes.
- `defineRoleCatalogue` and `defineServiceRoles` do not. Their role list is read from the source (including spreads of constants in the same file, `[...STANDARD_MODEL_ROLES]` for `defineRoleCatalogue`, and `STANDARD_MODEL_ROLES.map((r) => r.key)` for `defineServiceRoles`) and every standard key must be there.
- Tests are not read; a role list only in a test does not count.

Only an approved exception leaves a role out:

```json
{
"modelRoles": {
"exceptions": [
{ "id": "reranker", "reason": "why this service declares none", "approvedBy": "who approved it, and when" }
]
}
}
```

An exception for a role that is declared, or for an unknown id, fails.

## Walk

`af-verify --only standalone <dir>` starts the built service with no PostgreSQL, Redis or peer settings and requires `/api/ready` to answer `ready`. Guide: [docs/adoption/standalone.md](https://github.com/jimbothigpen/af-core/blob/main/docs/adoption/standalone.md).

`af-verify --only walk --local <dir>` or `--url <base-url> --cookie-file <file> [--write]` goes through a service in a real browser (needs `playwright-core`). Steps: [docs/adoption/walk.md](https://github.com/jimbothigpen/af-core/blob/main/docs/adoption/walk.md).

The browser walk notes every `/api/` request and ends with the result `api`: each is described in `/api/openapi.json` and accepts an API key (sign-in, sign-out and the own password need none). The key check sends the requests again with an empty body, so against `--url` it runs only with `--write`.

The API key of step 3 holds `<service>:mcp:run`, `<service>:preferences:read` and every other `<service>:…:read` right the key form offers, so that MCP `tools/list` shows the read tools. It gets no write, delete, approve or admin right. The step fails before it makes the key when an MCP tool in `/api/capabilities` names a `<service>:…:read` right that the form does not offer; when the key lists no tools, the failure names the rights it holds.

`af-verify --only walk --api --local <dir>` walks over the API alone: the service starts with `UI_ENABLED=false`, the walk signs in once, makes an API key and uses only that key. No browser is needed.

## License

MIT — see [LICENSE](LICENSE).
