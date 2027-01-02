# Service standard

Operator decision, 2026-12-27, after comparing ten services: everything that can be the same in all services is the same. An exception needs a very good reason and explicit operator approval. Report the place and reason to the PM; do not grant an exception yourself. Workers make no live changes.

[code/template](../../code/template) is the reference for shared files, names, versions, and CI. The numbers below are stable rule identifiers for the service-standard check; keep them when referring to findings. This page specifies the standard, not a claim that every existing service already complies.

## 1. Repository

Use the files and names from `code/template`: `test/`, `entrypoint.sh`, configuration files as `.mjs`, `af-verify.json`, `compose.yaml`, `.env.example`, `.dockerignore`, README, CHANGELOG, LICENSE (MIT), SECURITY, CONTRIBUTING, `docs/ARCHITECTURE.md`, and `docs/CHARTER.md`. Do not add service-owned Prettier or lint configuration.

## 2. Packages

Use the template's exact version ranges for `next`, `react`, `typescript`, `tailwindcss`, `eslint`, `vitest`, `zod`, `drizzle-orm`, and `pg`, and the template's `engines.node` range. Service packages must be `private` and use license `MIT`.

## 3. Scripts

Provide `build`, `dev`, `icons`, `lint`, `start`, `test`, `typecheck`, and `verify`. Run tests with Vitest (`vitest`).

## 4. Image

Use the template's Node image pinned by digest. Run as user `node`, expose port `3000`, and define a `HEALTHCHECK` on `/api/health`. Set `org.opencontainers.image.version`, `org.opencontainers.image.revision`, and `org.opencontainers.image.source` labels.

## 5. Deployment

Start the new container before stopping the old one. Automatically roll back on failure. Set a memory limit and the same three image labels from rule 4 on the deployed container. Name Docker secrets `af_<service>_<setting in lower case>_v<n>`, using the setting's name from the contract, lowercased, and the secret version for `<n>`.

## 6. Rights

Name rights `<service>:<thing>:<verb>`. Allowed verbs are `read`, `write`, `delete`, `run`, and `approve`. Only `<service>:admin` has two parts.

Check rights with core's matcher, in REST routes, MCP tools and events alike:

```ts
import { createMcpHandler, createScopeMatcher, type McpAuthenticate } from '@agent-fabric/core/mcp';

const scopeMatcher = createScopeMatcher({ service: 'keys' });

// REST: check one right of the caller.
export const mayRead = (scopes: readonly string[]) => scopeMatcher(scopes, 'keys:items:read');

// MCP tools and events: hand the same matcher to the handler.
export const mcp = (authenticate: McpAuthenticate) =>
  createMcpHandler({ name: 'af-keys', version: '1.0.0', authenticate, tools: [], scopeMatcher });
```

| Held by the caller | Covers |
| --- | --- |
| `keys:items:read` | that right only |
| `keys:*` or `keys:admin` | every right that begins with `keys:` |
| `*` | every right, of every service |
| `admin` | nothing |

Wildcards are read only in what the caller holds, never in what is asked for. Names are case-sensitive. A right of another service is never covered by `keys:*` or `keys:admin`, and `wiki:*` covers nothing here beyond its own name. `af-verify --strict-contract` reports a service that still uses `defaultScopeMatcher`, also by leaving `scopeMatcher` out, or calls `createScopeMatcher` without `service` (exception name `rights:scope-matcher`).

A caller whose key holds only `admin` loses access on the switch: give such keys `<service>:admin` first. A service that must keep them for a time says so itself with `aliases: { admin: ['keys:admin'] }`.

## 7. Audit actions

Name audit actions `<thing>.<verb>`, in lower case. Record tool calls as core writes them: `mcp.tool.call`, with the tool in `resource_id`. Do not audit reads of health, readiness, or pages, or heartbeats.

## 8. Redis names

Use `af:<service>:<purpose>:…` through core's Redis prefix, rather than constructing a separate service prefix.

## 9. Addresses

Use core's addresses for everything common: `/api/keys`, never `/api/api-keys`. Service-owned addresses use plural nouns: `/api/<things>/{id}`.

## 10. Logs

Use core's logger. Emit one JSON line per event with service, version, and request id. Do not use `console` in server code.

## 11. CI

Keep `.github/workflows/ci.yml` from the template unchanged when the repository root is a Node service (has `package.json`). A repository root without `package.json` must have `.github/workflows/ci.yml`, but its content may differ from the template, which runs `npm` at that root. Extra `.yml`/`.yaml` workflows beside it (for example `release.yml`) are allowed without a rule-11 exception; changing or removing `ci.yml` needs one when the template applies.

## 12. Other languages and headless services

Services in another language or without a web interface, including af-schd's server, af-orch, and af-fntn's worker, follow every point that does not name a Node tool. This is not a blanket exemption from the service standard; any further exception needs operator approval.

## 13. API first

API first: every action and setting has a described address that accepts an API key; the web interface can be switched off.

- Every `/api/` endpoint used by the web interface must be described in `/api/openapi.json` and accept an API key with the needed right (allowed without a key: signing in and out, and changing the caller's own password).
- Web-framework server actions (`"use server"`) are not an API and are forbidden.
- Setting `UI_ENABLED=false` switches off the web interface while keeping `/api/*` and `/.well-known/*` active.

## Agents and protocol addresses

Every service serves, with core's handlers:

| id | Address | `createServiceAgents` | Taken from core directly |
| --- | --- | --- | --- |
| `settingsAgent` | `/api/assistant/*` | `assistant` | `createAssistantEntryRoutes`, `createAssistantRoutes` or `createAssistantHandlers` (`core/agent`) |
| `dataAgent` | `/api/assistant/*` | `assistant` | `createAssistantEntryRoutes`, `createDataAgentRoutes` or `createDataAgentHandlers` (`core/agent`) |
| `chatCompletions` | `/api/v1/chat/completions` | `chatCompletions` | `createChatCompletionsHandler` (`core/protocol`) |
| `models` | `/api/v1/models` | `models` | `createModelsHandler` (`core/protocol`) |
| `agui` | `/api/ag-ui` | `agui` | `createAgUiHandler` (`core/protocol`) |
| `a2a` | `/api/a2a` | `a2a` | `createA2aHandler` (`core/a2a`) |
| `agentCard` | `/.well-known/agent-card.json` | `agentCard` | `createAgentCardHandler` (`core/a2a`) |

The default `af-verify` check `agent-surfaces` fails a service that lacks one. It applies to the same services as `settings-sections`: those that depend on core and have a web interface. An import is not enough: the Next route file that answers the address has to use the handler in every request method it exports, directly or through local modules. With an own start program (`walk.start`), the program has to name the address and call the handler, or take it from `createServiceAgents`. The check reads source only. It does not look for the Assistant page, for `/api/assistant/actions/*` or `/api/assistant/proposals/*`, or for `/api/ag-ui/{mode}`.

Only an exception approved by the operator leaves one out; `alignment.noPlace` does not. An exception for something that is not missing fails.

```json
{
  "agentSurfaces": {
    "exceptions": [
      { "id": "agui", "reason": "why this service has none", "approvedBy": "who approved it, and when" }
    ]
  }
}
```

In af-keys no agent tool may create keys or change rights. Core's data agent refuses a tool whose right is in the `config`, `keys`, `rights` or `admin` area. It judges the right only, so af-keys must not give a tool that creates keys or changes rights a right of another area. `agent-surfaces` does not check the tools.

## Check

`af-verify --strict-repo <serviceDir>` names each place that breaks rules 1 to 4, 9 and 11, with the rule number, file, present and wanted value. It reads files only; the template files it compares with are packed into `@agent-fabric/verify` at build.
`af-verify --strict-contract <serviceDir>` checks rule 13's `"use server"` prohibition and, with `--url`, `/api/openapi.json` and API-key coverage; `af-verify --only walk --api` verifies running with `UI_ENABLED=false` using an API key alone.

- Rule 1 also compares `eslint.config.mjs` with the template's.
- Rule 4 reads `Dockerfile`: the final stage and the stages it starts from.
- A service needs no required volume: production supports SQLite and local blobs, and an optional deployment mount at `${DATA_DIR}/data` retains those files. PostgreSQL and Redis are optional for a single replica; HA requires both. The default `af-verify` check `local-state` rejects only Dockerfile `VOLUME` declarations, not optional deployment mounts or the ignored `AF_TEST_ALLOW_LOCAL_STATE` flag. Services upgrading to 0.4.28 must remove their own production SQLite guards. See [optional persistent disk](upgrade-no-persistent-disk.md).
- Every service that depends on core offers every standard model role in settings, web interface or not, even when it has no use for it: the default `af-verify` check `model-roles` fails when one is not declared. `defineModelRoles` always includes them; `defineRoleCatalogue` and `defineServiceRoles` lists must name all of them, or an approved exception goes into `af-verify.json` under `modelRoles.exceptions`.
- Rule 9 reads the addresses of Next.js routes (accepting `/api/a2a` and `/api/user/preferences` as core-owned routes). It also finds other names for core's addresses (such as `/api/api-keys` or `/api/healthz`) written in source files; tests are not read. Plural nouns are judged by spelling, and only in Next.js routes.
- A service without `package.json` is in another language: rules 2 and 3, the `.mjs` configuration files and the Node image layout of rule 4 (`FROM` the Node image, `USER node`, `EXPOSE 3000` and `HEALTHCHECK` on `/api/health`; the OCI labels still apply) are not checked (rule 12). In a mixed-language repository with `--repo-root`, a Dockerfile at a non-Node repository root gets the same treatment, while a Node stage in it still uses the template's Node image and a Dockerfile of the Node service in the code root keeps all Node rules.

An exception approved by the operator goes into `af-verify.json`, in the form of the alignment exceptions. The id is `rule-<n>`; `files` lists paths or `dir/*` and covers only findings of that rule in those files. A path without a finding is an error.

```json
{
  "repo": {
    "exceptions": [
      {
        "id": "rule-11",
        "reason": "…",
        "coreLacks": "…",
        "approvedBy": "…",
        "files": [".github/workflows/ci.yml"]
      }
    ]
  }
}
```
