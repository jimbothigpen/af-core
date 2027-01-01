# Protocol addresses (`@agent-fabric/core/protocol`)

Core owns `/api/v1/chat/completions`, `/api/v1/models`, `/api/ag-ui` and `/api/ag-ui/{mode}`,
as it owns `/api/a2a`. A service supplies the model or agent callback and writes no routing,
authentication, framing or error handling of its own. `af-verify` rule 9 accepts these
addresses only when the route, or a local module it imports, takes the handler from this subpath.

## Common options

```ts
import { createChatCompletionsHandler, createModelsHandler, createAgUiHandler, type ProtocolHandlerOptions } from '@agent-fabric/core/protocol';
import { PublicError } from '@agent-fabric/core/ops';

declare const authenticate: ProtocolHandlerOptions['authenticate'];

const common: ProtocolHandlerOptions = {
  authenticate, // actor, null, or the refusal Response (what authenticateActor returns)
  requiredScopes: ['rsch:research:run'], // asked of API keys, not of browser sessions
  audit: (event) => console.log(event.action, event.status),
};

export const chat = createChatCompletionsHandler({
  ...common,
  defaultModel: 'balanced',
  complete: async (input) => ({ text: `You asked: ${input.followUp}`, sources: [] }),
  stream: async (input) => {
    if (!input.model) throw new PublicError(503, 'service_unavailable', 'No active models configured');
    return (async function* () {
      yield 'You asked: ';
      yield input.followUp;
    })();
  },
});

export const models = createModelsHandler({
  ...common,
  listModels: () => [{ id: 'balanced', owned_by: 'af-example' }],
});

export const agUi = createAgUiHandler({
  ...common,
  modes: ['fast', 'deep'],
  aliases: { speed: 'fast' },
  capabilities: (request, { mode }) => ({ identity: { name: 'af-example' }, mode }),
  run: async function* (input, { mode, signal }) {
    yield { type: 'RUN_STARTED', threadId: 'thread', runId: 'run' };
    yield { type: 'RUN_FINISHED', threadId: 'thread', runId: 'run' };
  },
});
```

`rateLimit: { limiter, limit, windowMs }` limits each caller; it is off when omitted.

## Routes (Next.js)

| File | Export |
| --- | --- |
| `app/api/v1/chat/completions/route.ts` | `chat` as `POST` |
| `app/api/v1/models/route.ts` | `models` as `GET` |
| `app/api/ag-ui/route.ts`, `app/api/ag-ui/[mode]/route.ts` | `agUi` as `GET` and `POST` |

## What stays with the service

- Chat: the answer text, including any citation list or brief digest, and `sources`.
- AG-UI: validating `RunAgentInput` (throw `PublicError(400, 'invalid_request', …)` before
  returning the event iterable), capabilities, events, interrupts, and object-level rights.
- Stop work when `context.signal` aborts.

## Mounting the built-in agents (`createServiceAgents`)

One call mounts the settings agent, the data agent, and the protocol and A2A
addresses. The template does this in `code/template/src/lib/assistant.ts`; its
example tools and knowledge are in `code/template/src/lib/examples.ts`.

### 1. Declare tools and knowledge

Each tool names the right it needs, `<service>:<area>:<verb>`. A tool with the verb
`delete`, or marked `destructive`, runs only after the person who asked confirms it.
Read and write only rows of the `tenantId` that `execute` receives.

### 2. Mount

```ts
import { createServiceAgents, type AgentSkill, type AgentTool, type ServiceAgentsOptions } from '@agent-fabric/core/agent';
import { createDbAuditStore, type DbClient } from '@agent-fabric/core/db';

declare const tools: readonly AgentTool[];
declare const knowledge: readonly AgentSkill[];
declare const db: DbClient;
declare const settings: ServiceAgentsOptions['settings'];
declare const authorize: ServiceAgentsOptions['auth']['authorize'];
declare const csrf: ServiceAgentsOptions['auth']['csrf'];

export const agents = createServiceAgents({
  service: 'af-wiki',
  tools,
  knowledge,
  db,
  settings,
  auth: { authorize, csrf },
  audit: createDbAuditStore(db),
});
```

`authorize` returns the actor with its rights. The data agent needs
`<service>:data:read`. A signed-in session has roles but no scopes, so `authorize`
has to add the data rights that people of the service have; only the role `admin`
covers them without this. Leave API keys with their own scopes.

A service with saved providers (`@agent-fabric/models`) passes `modelRoles`.
Call `manager.load()` (and reload the models) before a request that may use them.

### 3. Routes

| Property | Address | Next.js route file below `src/app/` |
| --- | --- | --- |
| `assistant` | `POST /api/assistant/*` | `api/assistant/[...path]/route.ts` |
| `agents` | `GET /api/agents`, `PATCH /api/agents/{key}` | `api/agents/[[...key]]/route.ts` |
| `chatCompletions` | `POST /api/v1/chat/completions` | `api/v1/chat/completions/route.ts` |
| `models` | `GET /api/v1/models` | `api/v1/models/route.ts` |
| `agui` | `GET`, `POST /api/ag-ui` | `api/ag-ui/route.ts` |
| `a2a` | `POST /api/a2a` | `api/a2a/route.ts` |
| `agentCard` | `GET /.well-known/agent-card.json` | `.well-known/agent-card.json/route.ts` |

Put `<AssistantPage />` on `/assistant`. `ServiceShell` links to it for every
signed-in person.

`af-verify` rule 9 does not yet accept the `chatCompletions`, `models` and `agui`
routes of this call: it looks for an import from `@agent-fabric/core/protocol`.

Rights, confirmation and the model are described under "Both agents in one call"
in the `@agent-fabric/core` README.
