# Upgrading from 0.4.27 to 0.4.28

Release 0.4.28 adds a built-in data agent beside the settings agent, behind one Assistant for every signed-in person. A service declares its tools, its knowledge and its model settings; core mounts the rest. A new default check, `agent-surfaces`, fails a service with a web interface that does not serve the agents. A second, `model-roles`, fails every service on core that does not offer every standard model role and is Breaking (see step 11). `local-state` now rejects only Dockerfile `VOLUME` declarations; production supports local storage (see step 1). For a service that runs `af-verify --alignment`, `alignment.noPlace` is limited to an allow-list, also Breaking (see step 10). Two library changes are also Breaking: `scrubPii` now passes text through when `pii_guard` has no model (see step 8), and `createReranker` accepts `/rerank` models only (see step 9). An HA deployment on PostgreSQL without a shared Redis is also Breaking: `createDbClient` refuses it (see step 1).

The example is `code/template`: `src/lib/assistant.ts`, `src/lib/examples.ts`, `src/lib/models.ts` and the routes under `src/app`.

Follow the steps in order.

## 1. Update the packages

**Breaking for an HA deployment (`HA_MODE`, or `REPLICAS` above 1) on PostgreSQL without Redis: configure a shared Redis before you upgrade.** `createDbClient` now refuses such a deployment with `HaTopologyError`. Set `REDIS_URL`, or `REDIS_SENTINELS` for Sentinel (each also as `_FILE`), and do not set `REDIS_BACKEND=memory`. `createDbClient` reads these from its environment (the `env` option, else `process.env`); a Redis address held only in saved settings does not count.

Install `@agent-fabric/core`, `@agent-fabric/models` and `@agent-fabric/verify` at the same version, 0.4.28. The `supplied` check fails on different versions.

Production now supports SQLite and local blobs without a required volume. PostgreSQL and Redis are optional for a single replica; HA requires both. To keep local files across container replacement, optionally mount `${DATA_DIR}/data` (or the working directory's `data` directory when `DATA_DIR` is unset). Without a mount, local data is ephemeral. S3 remains optional.

Remove service-owned production SQLite/local-blob guards and startup checks that require PostgreSQL solely because `NODE_ENV=production`. `assertProductionDatabase()` is deprecated: it no longer throws, it only logs the local-storage warning. Remove the call, and any test that expects it to throw. Updating the dependency does not remove guards copied into service code. Keep production secret checks and HA topology checks.

`AF_TEST_ALLOW_LOCAL_STATE` and its `_FILE` form are ignored; remove them from tests and deployments. `/api/ready` no longer reports `testLocalStateAllowed`; update readiness assertions. See the [storage upgrade checklist](./upgrade-no-persistent-disk.md) and run the [standalone check](./standalone.md).

Run core migrations before the first request. The agents keep pending actions in `af_agent_decisions`. Services that pick core migrations by id must include `0011_agent_decisions`.

## 2. Define the rights

The data agent works only as far as the caller may. Rights are `<service>:<area>:<verb>`, with the service name without `af-`.

| Caller | Needs |
| --- | --- |
| Any use of the data agent (AG-UI discovery is not one, see below) | `<service>:data:read` |
| A tool | the right the tool declares |
| Settings messages | the right to configure (`<service>:config:write` or the role `admin`) |

The role `admin` covers every right. Core does not give signed-in people data rights: the function passed as `auth.authorize` returns them. The template adds `template:data:read`, `write` and `delete` to a session actor and leaves an API key with its own scopes.

If your service already has its own rights (for example `<service>:tasks:read`), every caller of the data agent, Assistant and protocol addresses (`/api/assistant/chat`, `/api/v1/chat/completions`, `/api/v1/models`, `POST /api/ag-ui`, `/api/a2a` Assistant skill) still needs `<service>:data:read` (or `<service>:config:write` / `admin`; custom A2A skills and methods need only their own `right`). Existing API keys get `403` until granted `<service>:data:read`.

`GET /api/ag-ui` (discovery: the Assistant's name and description, and that it streams) is answered to anonymous callers and needs no right. A request with an `Authorization` or `x-api-key` header is authenticated, and refused when `auth.authorize` refuses it; core checks no right on it. A session cookie alone is not checked. If your service protected this `GET` before and still wants that, it must keep its own check in front of core's handler.

List the new `<service>:data:*` scopes where the service publishes them (`TEMPLATE_SCOPES` in `src/lib/capabilities.ts`), and update tests that assert the capability scope list. In OpenAPI, move any existing `/api/assistant/chat` entry from the config right to `<service>:data:read` (see step 7).

## 3. Declare tools and knowledge

- `tools` is a list of `AgentTool`: `name`, `description`, `inputSchema` (Zod), `right`, `execute`, and optionally `readOnly` and `destructive`. `execute` gets the `tenantId` and the `actor` of the caller in its second argument; use them.
- A tool with the right verb `delete`, or with `destructive: true`, runs only after the person who asked confirms it. Mark other writes `destructive: true` when they need that too. In Assistant runs that offer any saved MCP tool, every local write (including create and update) waits for confirmation; without an offered saved MCP tool, ordinary writes still run immediately. The confirmation shows the tool and its arguments/target, with secrets redacted.
- `actor` holds the signed-in person's `subject`, `roles`, `scopes` and `grants`; for a confirmed action it is the person confirming, with the rights held then. Use it to record who wrote, to show each person only their own data, or to require a finer right. Never take the person from the tool's arguments: the model writes those. `actor` and `subject` are optional in the type, so refuse a write without a `subject`.
- `knowledge` is a list of `AgentSkill` (`name`, `description`, `body` in Markdown). It is optional.

`createServiceAgents` throws `DataAgentToolError` for:

- a tool without a `right`, or with a right of another service;
- a right in the `config`, `settings`, `keys`, `rights` or `admin` area;
- the tool names `list_settings`, `read_setting` and `propose_config_diff`;
- a write or delete tool marked `readOnly`.

In af-keys core accepts only read tools: a tool whose right verb is not `read`, or that is marked `destructive`, throws `DataAgentToolError`. Core judges what the tool declares (`right`, `destructive`), not what `execute` does, so a tool declared as a read must change nothing.

```ts
import type { AgentSkill, AgentTool } from '@agent-fabric/core/agent';
import { z } from 'zod';

declare function listNotes(tenantId: string): Promise<unknown>;
declare function deleteNote(tenantId: string, id: string): Promise<unknown>;

export const tools: readonly AgentTool[] = [
  {
    name: 'wiki_list_notes',
    description: 'Lists the newest notes with their ids.',
    right: 'wiki:data:read',
    readOnly: true,
    inputSchema: z.object({}).strict(),
    execute: (_args, { tenantId }) => listNotes(tenantId),
  },
  {
    name: 'wiki_delete_note',
    description: 'Deletes one note by its id.',
    right: 'wiki:data:delete',
    inputSchema: z.object({ id: z.string().uuid() }).strict(),
    execute: (args, { tenantId }) => deleteNote(tenantId, (args as { id: string }).id),
  },
];

export const knowledge: readonly AgentSkill[] = [
  { name: 'notes', description: 'What a note is.', body: '# Notes\n\nList the notes to find an id before you delete one.' },
];
```

### Reusing existing MCP tool handlers

To reuse an `McpToolDefinition` handler as an `AgentTool`, build `McpToolContext.auth` from `context.actor` (never from the model's `args`) and refuse writes when `actor?.subject` is missing:

```ts
import type { AgentTool } from '@agent-fabric/core/agent';
import type { McpToolDefinition } from '@agent-fabric/core/mcp';

function fromMcpTool(mcpTool: McpToolDefinition, right: string): AgentTool {
  const isRead = Boolean(mcpTool.annotations.readOnlyHint) && !mcpTool.annotations.destructiveHint;
  return {
    name: mcpTool.name,
    description: mcpTool.description,
    inputSchema: mcpTool.inputSchema,
    right,
    ...(isRead ? { readOnly: true } : {}),
    ...(mcpTool.annotations.destructiveHint ? { destructive: true } : {}),
    execute: (args, { signal, toolCallId, tenantId, actor }) => {
      if (!isRead && !actor?.subject) throw new Error('Signed-in subject required');
      return mcpTool.handler(args as Record<string, unknown>, {
        signal,
        requestId: toolCallId,
        tenantId,
        auth: {
          subject: actor?.subject,
          scopes: [...(actor?.scopes ?? []), ...(actor?.grants ?? [])],
          tenantId,
        },
      });
    },
  };
}
```

## 4. Declare the model settings

Both agents use the model of the role `agent`.

> With thinking off (the default), some models skip a tool call and invent an answer; pass `thinkingLevel` to `createServiceAgents`, or with your own `modelRoles` set `getThinkingLevel` on the `ModelRegistry`.

Without the `modelRoles` option, `createServiceAgents` reads that role from the settings saved in `db` first, then from `AF_<SERVICE>_ROLE_AGENT` in `env` (a model saved in settings wins over `env`), and reaches the model with `OPENAI_BASE_URL` and `OPENAI_API_KEY`. It skips a saved target that names a provider (`providerId::modelKey`), so a service with a saved provider target that does not pass `modelRoles` answers `409` (`no_model_for_role`).

The agents call the role through `createFallbackLLM`: when a model call fails or passes the `timeoutMs` of its target, the same call goes to the next saved target. Only the model call is repeated, so a tool that already ran does not run again. To use this, save more than one target for the role, for example `AF_WIKI_ROLE_AGENT='first-model, second-model'`. With your own `modelRoles`, return the model of `roles.resolveRole` (a catalogue of `defineModelRoles`), which holds all targets; a model built from the first target alone has no fallback.

`af-verify --alignment` counts `createServiceAgents` as a use of `ai-fallback` and `reranking`. Remove an `alignment.noPlace` entry for either.

When the `reranker` role has a `/rerank` model (from saved settings, `AF_<SERVICE>_ROLE_RERANKER`, or `modelRoles.resolveReranker`), the data agent ranks `knowledge` entries against the caller's message with `createReranker` before passing them to the model. A chat model on `reranker` is never called, and any failure or timeout falls back to the original order. With a model on `pii_guard`, the reranker gets the message and the entries with the same placeholders as the model; when the guard fails and the role has no `failOpen`, nothing is sent to it. As for the model, an entry is not checked by the guard itself: only values found in the conversation are replaced in it.

**Breaking, if you already pass `modelRoles` to an agent of core.** Every entry point now needs the functions below and throws a `TypeError` at start without them:

| Entry point | Required besides `resolveRole` |
| --- | --- |
| `createDataAgent`, `createSettingsAgent`, `createAssistantRoutes`, `createAssistantHandlers`, `piiGuardFromRoles` | `getSlot` |
| `createDataAgentRoutes`, `createDataAgentHandlers`, `createAssistantEntryRoutes` (`settings.modelRoles` and `data.modelRoles`), `createServiceAgents` | `getSlot`, `resolveReranker` (`settings` needs only `getSlot`) |

The data agent no longer takes a reranker from `resolveRole('reranker')`; return it from `resolveReranker`.

A service with the Providers section saves such targets, so it passes `modelRoles`, an object with three functions, all required:

- `getSlot(role)`: the saved setting of the role, from `roles.getSlot`. It says whether `pii_guard` has a model.
- `resolveRole(role)`: the chat model of `agent` and `pii_guard`.
- `resolveReranker()`: the `/rerank` model of `reranker`, or `undefined` when it has none.

Without `getSlot` or `resolveReranker`, TypeScript rejects the option and `createServiceAgents` throws a `TypeError` at start: the agents would otherwise send personal data to the model although `pii_guard` has one, and leave `knowledge` unranked.

As in `code/template/src/lib/models.ts` and `assistant.ts`:

1. Create a `ConfigManager` on `createDbConfigStore(db)` with encryption for the provider keys (`APP_ENCRYPTION_KEY`).
2. Create a `ModelRegistry` on `createConfigManagerProviderStore(manager)`, and the roles with `defineModelRoles(service, { env, settings: manager })` from `@agent-fabric/core/ai`.
3. Serve `/api/providers` with `createProviderRoutes`, and `/api/model-roles` and `/api/model-roles/test` with `createModelRoleRoutes` (`@agent-fabric/models`).
4. Pass a `resolveRole` that calls `roles.resolveRole` and builds the model of the saved provider (`toChatModel`), and a `resolveReranker` that gives a `RerankerClient` (`@agent-fabric/models`) for the targets of the saved providers (`createGatewayEndpointResolver`).
5. Before each request, load what was saved since the last one: `manager.load()`, `registry.reload()`, `roles.invalidate()`.

**If your service has an async per-request model resolver:** `modelRoles.resolveRole` is synchronous and `createServiceAgents` is built once (for example with `lazy(...)` in step 5). Keep `getSlot`, `resolveRole` and `resolveReranker` synchronous readers of the in-memory `roles` / `registry` state (or an `AsyncLocalStorage` / request-scoped cache), and run the async load/reload (`manager.load()`, `registry.reload()`, `roles.invalidate()`, or your own async lookup) in the request wrapper before calling `agents[address](request)`.

```ts
import type { ServiceAgentsOptions } from '@agent-fabric/core/agent';
import type { ChatModel, RerankEndpoint, RoleCatalogue, RoleSlotTarget, StandardModelRoleKey } from '@agent-fabric/core/ai';

declare const roles: RoleCatalogue<StandardModelRoleKey>; // step 2
declare const createModel: (target: RoleSlotTarget) => ChatModel | undefined; // step 4
declare const reranker: () => RerankEndpoint | undefined; // step 4

export const modelRoles: ServiceAgentsOptions['modelRoles'] = {
  getSlot: (role) => roles.getSlot(role as StandardModelRoleKey),
  resolveRole: (role) => roles.resolveRole(role as StandardModelRoleKey, { createModel }),
  resolveReranker: reranker,
};
```

The settings page has the `providers`, `modelRoles` and `agents` parts of `standardSettingsSections`, as [0.4.27](./upgrade-0.4.26-to-0.4.27.md) requires.

## 5. Mount the agents

Replace the service's own wiring of `createAssistantRoutes` and `createAgentDefinitionRoutes` with one `createServiceAgents`, built once with `lazy(...)` and refreshed before each non-`agentCard` request as `code/template/src/lib/assistant.ts` does:

```ts
import {
  createServiceAgents,
  type AgentSkill,
  type AgentTool,
  type ServiceAgents,
  type ServiceAgentsOptions,
} from '@agent-fabric/core/agent';
import { createDbAuditStore, type DbClient } from '@agent-fabric/core/db';

declare function lazy<T>(init: (env: NodeJS.ProcessEnv) => Promise<T>): (env?: NodeJS.ProcessEnv) => Promise<T>;
declare function migrate(): Promise<void>;
declare function getDb(): Promise<DbClient>;
declare function loadModels(env: NodeJS.ProcessEnv): Promise<void>;
declare function unavailable(name: string, error: unknown): Response;
declare const tools: readonly AgentTool[];
declare const knowledge: readonly AgentSkill[];
declare const settings: ServiceAgentsOptions['settings']; // { schema, manager }
declare const auth: ServiceAgentsOptions['auth']; // { authorize, csrf }
declare const modelRoles: ServiceAgentsOptions['modelRoles'];

const getAgents = lazy(async (env) => {
  await migrate();
  const db = await getDb();
  const agents = createServiceAgents({
    service: 'af-wiki',
    tools,
    knowledge,
    db,
    settings,
    auth,
    audit: createDbAuditStore(db),
    modelRoles,
    env,
  });
  return { manager: settings.manager, agents };
});

export async function handleAgentRequest(
  address: keyof ServiceAgents,
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  try {
    const { manager, agents } = await getAgents(env);
    if (address !== 'agentCard') {
      await manager.load();
      await loadModels(env);
    }
    return await agents[address](request);
  } catch (error) {
    return unavailable('Assistant', error);
  }
}
```

Optional: `env`, `publicUrl` (the base URL in the agent card; else `PUBLIC_URL`, else the origin of the request), `version` (the version in the agent card; else `SERVICE_VERSION` or `BUILD_VERSION`, else the `version` of `package.json` in the working directory, else `1.0.0`), `rateLimit` and `onError`.

Messages that reach a model are limited to 30 a minute per actor, over the Assistant, chat completions, AG-UI and A2A together; over the limit the answer is `429` with `Retry-After`. Change it with `rateLimit: { limit, windowMs, limiter }` or turn it off with `rateLimit: false`. The default limiter counts per process.

Each property of the result is a handler taking a `Request`. In Next.js, each route file exports the methods below and calls the handler:

| Route file under `src/app` | Methods | Handler |
| --- | --- | --- |
| `api/assistant/[...path]/route.ts` | `POST` | `assistant` |
| `api/agents/[[...key]]/route.ts` | `GET`, `PATCH` | `agents` |
| `api/v1/chat/completions/route.ts` | `POST` | `chatCompletions` |
| `api/v1/models/route.ts` | `GET` | `models` |
| `api/ag-ui/route.ts` | `GET`, `POST` | `agui` |
| `api/a2a/route.ts` | `POST` | `a2a` |
| `.well-known/agent-card.json/route.ts` | `GET` | `agentCard` |

Every exported request method of a protocol route has to use the handler. Remove the service's own code at these addresses, except a check on `GET /api/ag-ui` that you want to keep: core's handler answers that `GET` to anonymous callers (step 2). `createServiceAgents` does not serve `/api/ag-ui/{mode}`; keep `createAgUiHandler` for it.

The protocol and A2A addresses answer with the caller's rights; `GET /api/ag-ui` (discovery) and the agent card need none. None of them runs a delete or a settings change: the answer names the pending action and the Assistant address that confirms it. They share the rate limit above. They have no audit hook of their own; a service that needs one builds them from `@agent-fabric/core/protocol` and `@agent-fabric/core/a2a`. Details are in the [core README](https://github.com/jimbothigpen/af-core/blob/main/code/packages/core/README.md#both-agents-in-one-call).

### A service with its own A2A API

A service whose `/api/a2a` is its own task API gives **all** of its existing skills and JSON-RPC methods (for example `GetTask`, `ListTasks`, `CancelTask`, or older method names like `tasks/get`) to `createServiceAgents` in the `a2a` option before removing its own handler, so callers do not lose them. The Assistant skill stays.

```ts
import { A2A_JSONRPC_ERROR_CODES, A2aError } from '@agent-fabric/core/a2a';
import { createServiceAgents, type ServiceA2aOptions, type ServiceAgentsOptions } from '@agent-fabric/core/agent';

declare const options: ServiceAgentsOptions; // as above
declare const queue: {
  add(tenantId: string, title: string): Promise<string>;
  get(tenantId: string, id: string): Promise<{ id: string; title: string } | undefined>;
};

const getTask: NonNullable<ServiceA2aOptions['methods']>[string] = {
  description: 'Returns one task.',
  right: 'wiki:tasks:read',
  handler: async (params, { actor }) => {
    const task = typeof params.id === 'string' ? await queue.get(actor.tenantId, params.id) : undefined;
    if (!task) throw new A2aError(A2A_JSONRPC_ERROR_CODES.TASK_NOT_FOUND, 'No such task');
    return task;
  },
};

export const agents = createServiceAgents({
  ...options,
  a2a: {
    skills: [
      {
        id: 'add-task',
        name: 'Add a task',
        description: 'Adds a task with the message text as its title.',
        tags: ['tasks'],
        right: 'wiki:tasks:write',
        handler: async ({ text }, { actor }) => `Added ${await queue.add(actor.tenantId, text)}`,
      },
    ],
    // `tasks/get` is this service's older name of the same method.
    methods: { GetTask: getTask, 'tasks/get': getTask },
  },
});
```

- A caller picks a skill with `metadata.skillId` of `SendMessage` or `SendStreamingMessage`; without one the message goes to the Assistant. A skill answers a stream with its whole result at once.
- `right` is a right of your service (`<service>:<thing>:<verb>` or `<service>:admin`). Core checks it before the handler; a caller without it gets `403`. It is all that skill or method asks for: `<service>:data:read` is not needed too.
- The handler gets `actor` (`subject`, `tenantId`, `rights`; `['*']` for an administrator). Read and write only data of `actor.tenantId`. A method gets `params` as the caller sent them: check them.
- Only an `A2aError` reaches the caller with its message and data. Any other error answers `Internal error` and goes to `onError`.
- Set `usesModel: true` on a skill or method that calls a model: its calls then count against `rateLimit`. Other calls do not.
- Every skill and method is listed in the agent card (a method with the tag `method`), whoever asks.
- `createServiceAgents` throws at start for a skill or method named `assistant`, a method named `SendMessage`, `SendStreamingMessage` or `SubscribeToTask`, a name used twice, or a missing right.
- `GET /api/a2a` answers `405` with core's handler. A route file that exports `GET` has to export `agents.a2a` for it too, not an answer of its own.

### Migrating an existing assistant

- **Consumers of old `/api/assistant/...` routes (such as `/api/assistant/fleet`):** `createServiceAgents` owns `/api/assistant/*` (`chat`, `proposals/{id}/*`, `actions/{id}/*`). Update internal UI and external callers from old custom assistant paths to `/api/assistant/chat` (or `AssistantPage`), or keep explicit compatibility routes outside core's `/api/assistant/*` handler if external clients still call them.
- **Existing PII scrubbing and history:** Remove manual `scrubPii` calls from your assistant route or `ChatModel`; `createServiceAgents` runs `pii_guard` per request when configured and restores values before tools execute and before streaming. Note that `POST /api/assistant/chat` takes `{ input: string }` without stored multi-turn history, whereas `POST /api/v1/chat/completions` and `POST /api/ag-ui` forward the caller's `messages` history to the data agent.
- **Identity passed to a non-Node backend:** When a tool in `tools` calls a Go, Python or other backend, pass the caller's identity from `AgentTool.execute`'s second argument (`actor?.subject`, `tenantId`, and rights or a forwarded token) — never from the model's `args` — and refuse writes without `actor?.subject`.
- **Protocol auth and model name:** `/api/v1/chat/completions`, `/api/v1/models`, `POST /api/ag-ui` and `/api/a2a` authenticate via `auth.authorize(request, 'chat')` (requiring `<service>:data:read`, `<service>:config:write` or `admin`, plus CSRF for browser requests unless `auth.csrf: false`). `GET /api/ag-ui` does not ask for this (step 2). `GET /api/v1/models` returns one model named `<service>-assistant` (for example `wiki-assistant`); update protocol clients that expect a different model name.

## 6. Show the Assistant to everyone

- `ServiceShell` now shows the Assistant link to every signed-in person.
- The `/assistant` page renders `AssistantPage` inside `AuthGate` (as `code/template/src/app/assistant/page.tsx` does, since `proxy.ts` does not check authentication); a proxy or middleware guard that blocks or redirects unauthenticated requests before rendering `/assistant` is also enough (`AssistantPage` checks `/api/auth/session` itself). The page is no longer only for administrators and shows pending data actions with Confirm and Reject.
- `AssistantPage` needs `createAssistantEntryRoutes` or `createServiceAgents` at its `basePath` (default `/api/assistant`). With only `createAssistantRoutes`, people who may not configure are refused.
- A message goes to the settings agent when the person may configure and it contains "setting", "config", "configure" or "configuration", or names a setting by its full key. Every other message goes to the data agent.

## 7. Describe the addresses in OpenAPI

Add the routes as `code/template/src/app/api/openapi.json/route.ts` does: `buildAssistantOpenApiRoutes()`, `buildAgentDefinitionOpenApiRoutes()`, the `/actions/` routes of `buildDataAgentOpenApiRoutes({ basePath: '/api/assistant' })`, and entries for the protocol, A2A and agent card addresses.

- Move any existing `/api/assistant/chat` OpenAPI entry from the config/admin right to `<service>:data:read` (proposals under `/api/assistant/proposals/{id}/*` and `/api/agents*` still require `<service>:config:write` or `admin`).
- Required rights for the new entries: `/api/assistant/actions/{id}/confirm|reject`, `POST /api/v1/chat/completions`, `GET /api/v1/models`, `POST /api/ag-ui`, and `POST /api/a2a` (Assistant skill) need `<service>:data:read` (or `<service>:config:write` / `admin`; custom A2A skills and methods need their own `right`); `GET /api/ag-ui` (discovery) and `GET /.well-known/agent-card.json` are public.
- Write `GET /api/v1/models` as a literal object in `routes` (not inside a `.map(...)` tuple list) so `af-verify` reads the path as an OpenAPI declaration and not as a call:

```ts
const routes = [
  {
    method: 'GET',
    path: '/api/v1/models',
    operationId: 'listModels',
    summary: 'List the Assistant as a model',
    tags: ['Agents'],
    responses: { 200: { description: 'OK' } },
  },
];
```

## 8. Update `scrubPii` and personal-data handling (Breaking)

`scrubPii` now passes text through when `pii_guard` has no model.

The `pii_guard` role is optional. Before, an enabled slot with no targets (the state of a role with no model) threw `PiiUnavailableError`, or returned `degraded: true` with `failOpen: true`. Now it returns the text unchanged with `redacted: false` and `degraded: false`.

These still throw `PiiUnavailableError` unless the slot has `failOpen: true`:

- configured targets that all fail or have no usable endpoint;
- a saved role setting that cannot be read (`slot.error`). Before, such a setting let the text through unchecked.

If your service relied on the error to stop unchecked text while no model is chosen, check before the call that `roles.getSlot('pii_guard').targets` is not empty, and refuse the text yourself.

### Personal data: the model sees placeholders, tools get the real values

**Agents of core.** Nothing to change for `createServiceAgents`, or for the settings and data agents with roles from `defineModelRoles` / `defineRoleCatalogue`: when `pii_guard` has a model they use it. Expect one guard call for each different message and tool result of a run. The agent's own system prompt and tool definitions are not sent to the guard. Your own `modelRoles` needs `getSlot` (step 4).

**Your own `createAgentRunner`.** Pass the guard, and stop scrubbing inside your `ChatModel`:

```ts
import { createAgentRunner, piiGuardFromRoles, type AgentModelRoles, type AgentRunnerConfig } from '@agent-fabric/core/agent';

declare const config: AgentRunnerConfig;
declare const roles: AgentModelRoles;

createAgentRunner({ ...config, piiGuard: () => piiGuardFromRoles(roles) });
```

**A service that calls `scrubPii` itself.** Its placeholders are only as good as the way back. Restore every text that leaves the model, before a tool runs or a person reads it:

```ts
import { createPiiRestorer } from '@agent-fabric/core/ai';
import type { ChatModel, ChatToolCall } from '@agent-fabric/core/ai';
import { scrubPii, type ModelSlotRunner } from '@agent-fabric/models';

declare const input: string;
declare const runner: ModelSlotRunner;
declare const model: ChatModel;
declare const toolCall: ChatToolCall;

const scrubbed = await scrubPii(input, runner);
const answer = await model.complete({ messages: [{ role: 'user', content: scrubbed.text }] });
const restorer = createPiiRestorer(scrubbed.mapping ?? {});
restorer.restore(answer.content ?? '');    // a whole reply
restorer.restoreJson(toolCall.arguments);  // tool arguments (JSON text)
const stream = restorer.stream();          // a streamed reply: push(chunk) …, then flush()
```

- Keep `mapping` in memory for the one request. Never store or log it. A spread copy of the result (`{ ...scrubbed }`) does not have it.
- Each call numbers its placeholders from 1. Do not merge the mappings of several calls: use `piiGuard` of `createAgentRunner` for a conversation.
- `mapping` is empty when the values cannot be found: the guard changed other words, or two placeholders have nothing between them. A placeholder that stands for two values, or that your text already held, is left out. Check that no placeholder is left before a write.

**Holding an action for confirmation.** Restore the arguments first and hold them as your service holds any action. Do not hold the mapping.

## 9. Update reranking to rerank models (Breaking)

`createReranker` takes one `/rerank` model (`RerankEndpoint`, for example `RerankerClient` from `@agent-fabric/models`). It no longer ranks with a chat model.

| Before | Now |
| --- | --- |
| `createReranker(chatModel)` ranked with a chat prompt | a type error; without types, the input order with `failOpen: true`, `reason: 'unsupported_model'` |
| `reranker.model` was that chat model | removed |
| `options.model` accepted a chat model | takes a `/rerank` model only |
| `reason: 'truncated'` for a cut-off chat reply | no longer given |

### Reranker steps

1. Run the type check: it names the calls that pass a chat model.
2. If your service wraps `rerankDocuments` in `createReranker(chatModel)` (which no longer compiles), remove the `createReranker(...)` wrapper and use the `RerankResult` returned by `rerankDocuments(...)` directly.
3. Otherwise pass `new RerankerClient({ baseUrl, apiKey, model })` (or `targets`) for the `reranker` role instead.
4. In the model settings, choose a rerank model for the `reranker` role.

## 10. Update `af-verify.json`

For a service that runs `af-verify --alignment`:

### Own-work alignment and always-required parts

- **Optional capabilities (`not-applicable`)**: `af-verify --alignment` asks for an optional core capability only when the service's own code does that work. When no such work exists, the entry is `not-applicable` and needs no `alignment.noPlace` or `alignment.exceptions` entry; remove any old `noPlace` or `exceptions` entries for absent work (the check reports them as removable). As soon as a service adds that work, the check asks for the core part.
- **Always-required parts**: Parts every `af-` service must have are always required, used yet or not: embedded agents (`agent-runner`, `agent-sse`, `agent-definitions`, `settings-agent`, `data-agent`), chat and model lists (`ui-assistant`, `protocol-handlers`, `model-providers`, `model-catalogue`, `model-provider-routes`, `model-role-routes`), A2A (`a2a-server`), and settings for all inference and helper models including reranker, speech, and OCR (`ai-roles`, `settings-schema`, `settings-store`, `settings-routes`, `ui-settings-page`, `models-rerank`, `model-specialists`), plus `required: true` contract/auth/ops parts.
- **Catalogue use in tests & parse errors**: `capability-catalogue` usage in test files counts as `used`, and unparseable source files fail `--alignment` closed.

### Breaking: `alignment.noPlace` takes only ids on core's allow-list

Every other `alignment.noPlace` entry now fails, whatever its text. Only these ids may be `noPlace`:

| Id | Only for |
| --- | --- |
| `af-keys-introspection` | the service `af-keys` (the name in its `package.json`, `go.mod` or `pyproject.toml`) |
| `ui-oauth-consent` | a service that is not an OAuth authorization server: it serves no authorization server metadata, `/oauth/authorize` or `/oauth/token`. The check treats it as not applicable there: remove an existing entry and add none |

For any other entry, use core's part, or get the operator's approval and add an exception to `alignment.exceptions` with all of these fields:

- `id`: the catalogue id;
- `reason`: why the service does not use core's part;
- `coreLacks`: what core would need for the service to use it;
- `approvedBy`: who approved it, and when;
- `files`: the files that hold the service's own version (a path, or `dir/*` for the files directly in a directory); `[]` when nothing of it is in the source.

```json
{
  "alignment": {
    "exceptions": [
      {
        "id": "reranking",
        "reason": "why this service does not use core's part",
        "coreLacks": "what core would need",
        "approvedBy": "who approved it, and when",
        "files": []
      }
    ]
  }
}
```

Remove the `noPlace` entry when you add the exception: an id with both fails.

### What counts as use

- `createServiceAgents` counts as a use of `a2a-server`, `protocol-handlers`, `agent-runner`, `agent-sse` and `data-agent` (a new entry). Remove their `alignment.noPlace` entries.
- Mounting core's API key or audit routes counts as a use of `db-pagination`.
- `createMcpHandler` with event webhooks (`eventOptions.webhooks`) counts as a use of `webhook-delivery`.
- A service that reads `createRateLimiter`, `createDbInfraStore` or `rerankDocuments` uses `in-memory-rate-limiter`, `bootstrap-config` or `reranking`.
- An import that its file never reads no longer counts: use it, or answer the entry with an exception.

### Agent addresses

To leave an address out, get the operator's approval and add it to `agentSurfaces.exceptions` with `id`, `reason` and `approvedBy`. The ids are `settingsAgent`, `dataAgent`, `chatCompletions`, `models`, `agui`, `a2a` and `agentCard`. An exception for something that is not missing fails. `alignment.noPlace` leaves nothing out here.

## 11. Run `af-verify`

```bash
npx af-verify .
npx af-verify --only agent-surfaces,settings-sections,model-roles,local-state,repo .
```

When the Node service is in a subfolder of a mixed-language repository (for example `web/`), give the code root as the directory and the repository root with `--repo-root`:

```bash
npx af-verify --repo-root . web
npx af-verify --alignment --repo-root . web
```

With `--repo-root`, `--alignment` (and `model-roles`, `agent-surfaces` and `settings-sections`) reads `af-verify.json` from the code root (`web/af-verify.json`), not the repository root; only `repo` falls back to `<repo-root>/af-verify.json` when `<code-root>/af-verify.json` is absent.

A mixed-language service gets the Node rules for its Node component and the applicable rules for its non-Node component. A Dockerfile at a repository root without `package.json` (for example a Go or Rust build) is judged as that component's image: its `FROM` images, `USER`, `EXPOSE` port and `HEALTHCHECK` need not match the Node template, while the three OCI labels are still required. A Node stage in it still uses the template's Node image. A Dockerfile of the Node service in the code root keeps every Node rule, including `FROM`, `USER node`, `EXPOSE 3000` and `HEALTHCHECK` on `/api/health`.

A `.github/workflows/ci.yml` at a repository root without `package.json` must exist but may differ from the template, which runs `npm` at a root that has no `package.json`; it can run the non-Node component's checks and the Node checks in the code root. A Node repository root (with `package.json`) still requires the template's `ci.yml` unchanged. `af-verify` reports no exception entry for either case.

| Check | Since 0.4.27 | What fails |
| --- | --- | --- |
| `agent-surfaces` | new, runs by default | a service with a web interface on core that does not serve one of the addresses in step 5 with core's handlers. See the [service standard](./service-standard.md#agents-and-protocol-addresses). |
| `repo`, rule 9 (`--strict-repo`) | stricter | a protocol route that imports a core handler without using it, or answers one of its request methods itself. Handlers of `createServiceAgents` are accepted, directly or through a local module. |
| `settings-sections`, `modelRoles` | unchanged | a missing Models section or `/api/model-roles` route. |
| `model-roles` | **Breaking**: new, runs by default | a standard model role that is not declared. See below. |
| `local-state` | simplified | a `VOLUME` declaration in a Dockerfile only; the old `AF_TEST_ALLOW_LOCAL_STATE` flag is not checked. See below. |

### Breaking: `model-roles` requires every standard model role

Every service that depends on `@agent-fabric/core` (also in `peerDependencies`), with a web interface or not, declares all standard model roles in its settings: `agent`, `utility`, `embedding`, `reranker`, `decision`, `stt`, `tts`, `ocr` and `pii_guard`. This holds for a role the service has no use for; `unused` is never a reason.

- `defineModelRoles(service, { own })` always includes them.
- A `defineRoleCatalogue` list names every standard role or spreads `[...STANDARD_MODEL_ROLES]`.
- A `defineServiceRoles` list names every standard role or passes `STANDARD_MODEL_ROLES.map((r) => r.key)`.

To leave a role out, get the operator's approval and add it to `modelRoles.exceptions` (`id`, `reason`, `approvedBy`) in `af-verify.json`.

### `local-state` rejects Dockerfile `VOLUME` only

The default check rejects Dockerfile `VOLUME` declarations, with no exceptions. It no longer scans settings or container run flags for `AF_TEST_ALLOW_LOCAL_STATE` (or `_FILE`); that old flag is ignored by core. Optional deployment mounts are allowed to retain local SQLite and blobs. With `--repo-root`, `local-state` and `scrub` scan the repository root too. See [optional persistent disk](./upgrade-no-persistent-disk.md).

### Switching off the web interface

A service sets `UI_ENABLED=false`. `createUiGate` and `isUiEnabled` read `UI_ENABLED`, not `AF_UI_ENABLED`: rename a setting of that name, and replace own checks of it with core's gate.

## 12. Try it

Prerequisites:
- A model is configured for the `agent` role (in Settings > Models, or `AF_<SERVICE>_ROLE_AGENT` with `OPENAI_BASE_URL` / `OPENAI_API_KEY`).
- The non-admin user has `<service>:data:read` and `<service>:data:delete` (or another tool marked `destructive: true`).
- The API key in step 4 has been granted `<service>:data:read`.

1. Sign in as a person who is not an administrator and open `/assistant`.
2. Ask for something that a read tool answers.
3. Ask for a delete: a card with Confirm and Reject appears, and nothing changes before Confirm.
4. Call `GET /api/v1/models` with an API key that has `<service>:data:read`: it lists `<service>-assistant`.

## Saved MCP servers in the Assistant

A service that lets people save MCP servers (`createMcpServerRoutes`) passes the same registry to the Assistant. Nothing else is needed:

```ts
import { createAssistantRoutes, type AssistantRoutesOptions } from '@agent-fabric/core/agent';
import type { DbClient } from '@agent-fabric/core/db';
import { createMcpServerRegistry } from '@agent-fabric/core/mcp';

declare const db: DbClient;
declare const options: AssistantRoutesOptions; // what the service passes today

export const assistant = createAssistantRoutes({ ...options, mcpServers: createMcpServerRegistry(db) });
```

With `createAssistantEntryRoutes`, set it in `settings.mcpServers`; the settings agent and the data agent both get the tools. `createServiceAgents` takes the same `mcpServers` option; its Assistant then offers the tools on every address it answers, including chat completions, AG-UI and A2A.

For each chat message:

- The servers are those of the signed-in person: their own and the shared ones of their groups (`groups` on the actor `authorize` returns). A server the person turned off is not used; a required one always is. The data agent uses them only for a caller with `<service>:data:read`.
- **Only a tool its server declares read-only (`annotations.readOnlyHint: true`, without `destructiveHint: true`) is offered.** A call to a remote server cannot be held back for confirmation once sent, so a tool that may change data, or does not say, is left out. The declaration comes from the server: core cannot check it, so save only servers you trust.
- Tools are named `mcp_<server>__<tool>`, at most 100 per message. Their descriptions and results go to the model as untrusted data. The model can put anything it has read into a call's arguments.
- The saved address checks, auth value, tool list and time limit apply. Connecting and listing take at most 10 seconds per server. A server that fails is left out and reported to `onError`; the chat goes on.
- Core does not subscribe to events of saved servers.

`af-verify --alignment` counts a source file that mounts one of these routes and sets `mcpServers` as a use of `mcp-client`: remove an `alignment.noPlace` entry for it. Set `mcpServers` in the file that calls the core function.

## Provider updates keep stored keys

`PATCH /api/providers/:id` no longer drops a stored secret just because `config` leaves it out. Every secret field the registry knows (including `apiKey`, secret references such as `bao:…`, and extra `password` fields of provider types) is kept when `config` omits it or sends `""`. The Providers settings form already sends only changed secrets and has a **Clear** button.

To clear a key through the API, send JSON `null` for that field:

```json
{ "config": { "baseURL": "https://gateway.example/v1", "apiKey": null } }
```

A stored key is never reused for a new address. If an update changes the address while the key is omitted, `""` or `********`, it is refused with `400` and `Enter "<key>" again for a new address`; enter the new key or send `null` to clear it. A provider that needs no key still updates with no key.

## Replacing a service's own text redaction

Optional. A service that keeps its own redaction function because core removes
ordinary ids (for example 48-hex reservation ids) can use `keepIds`:

```ts
import { redactText } from '@agent-fabric/core/ops';

export function before(value: string): string {
  if (/:\/\/|\bBearer\s|(?:password|token|api[_-]?key)\s*[:=]/i.test(value)) return '[redacted]';
  return value;
}

export function after(value: string): string {
  return redactText(value, { keepIds: true });
}
```

`redactSensitiveFields(data, { keepIds: true })` does the same for a whole object
and also redacts by field name, and `createLogger(name, { keepIds: true })` for
log records.

With `keepIds`:

- Every `Bearer` value is removed, whatever its length and the case of the word,
  also in `x Bearer abc` and `x-Bearer abc`. Prose is affected too: `Bearer token`
  becomes `Bearer [REDACTED]`.
- HTTP `Basic` credentials are removed, also in `x-Basic ...`. Because "basic" is
  an ordinary word, a value counts only if it is the base64 of `user:password`,
  or if `Authorization:` or `Proxy-Authorization:` stands before it. Other text
  after "basic" stays, so a malformed or cut-off credential without that header
  can stay too.
- PEM private keys, URL passwords, `x-api-key:` headers, `"password":"..."` and
  `password=`, `token=`, `secret=`, `api_key=` are removed.
- Nothing is removed for its length or prefix, and `strict` is ignored. A bare
  key or JSON web token that nothing around it names as a secret stays, so do not
  use `keepIds` on text that can hold one.

Compare this with what your function did before you delete it. Core replaces only
the secret, not the whole value, so a URL without a password stays. A value
labelled with a colon in plain text (`password: abc`, `token: abc`) is not
removed. If your function must catch these, keep that check next to the call.
