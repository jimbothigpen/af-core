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
