# Adoption Guide: Agent-to-Agent Interface (`@agent-fabric/core/a2a`)

This guide shows how to move a service's Agent-to-Agent (A2A) discovery card and JSON-RPC endpoint onto `@agent-fabric/core/a2a`.

**A2A specification version:** `1.0.0` (`https://a2a-protocol.org/v1.0.0/specification/`). Where an existing service implementation (`af-task`, `af-msgs`, `af-rsch` `src/lib/a2a`) differs from the specification (for example legacy v0.3 `message/send` method names, top-level `url` / `protocolVersion` on the Agent Card, or lowercase `user`/`agent` roles), **the A2A v1.0.0 specification wins**:

- Discovery uses `GET /.well-known/agent-card.json` returning `supportedInterfaces` (`url`, `protocolBinding: "JSONRPC"`, `protocolVersion: "1.0"`), `defaultInputModes`, `defaultOutputModes`, `capabilities`, and `skills` with non-empty `tags`.
- JSON-RPC 2.0 transport at `POST /api/a2a` uses `SendMessage` and `SendStreamingMessage` (SSE `StreamResponse` frames), `ROLE_USER` / `ROLE_AGENT` message roles, and standard JSON-RPC / A2A error codes (`-32700`, `-32600`, `-32601`, `-32602`, `-32001`..`-32005`).

> **Optional capability:** Only services with a use for A2A (currently `af-task`, `af-msgs`, and `af-rsch`) need to adopt `@agent-fabric/core/a2a`.

---

## 1. Agent Card and A2A JSON-RPC Handler

### Old code pattern in our services

Services previously maintained their own `src/lib/a2a` modules with duplicated JSON-RPC envelope parsing, unbounded `request.json()` calls, custom error objects, per-service `agent-card.json` builders, and manual SSE stream encoders.

### Core call that replaces it

Name the service's skills once and pass them to `createAgentCardHandler` (`GET /.well-known/agent-card.json`) and `createA2aHandler` (`POST /api/a2a`):

```ts
import {
  createA2aHandler,
  createAgentCardHandler,
  type A2aAuditEvent,
  type A2aAuthorize,
  type A2aSkillDefinition,
} from '@agent-fabric/core/a2a';
import { authenticateApiKey, type ApiKeyStore } from '@agent-fabric/core/auth';
import { createLogger } from '@agent-fabric/core/ops';

const logger = createLogger('af-example-a2a');

const skills: A2aSkillDefinition[] = [
  {
    id: 'summarize',
    name: 'Summarize',
    description: 'Summarizes the supplied text for the caller tenant.',
    tags: ['summarize', 'text'],
    examples: ['Summarize the quarterly report'],
    scopes: ['example:read'],
    handler: (input, context) => ({
      text: `[${context.tenantId}] Summary: ${input.text.slice(0, 120)}`,
    }),
  },
  {
    id: 'stream_updates',
    name: 'Stream Updates',
    description: 'Streams incremental task status and artifact updates.',
    tags: ['stream', 'updates'],
    scopes: ['example:read'],
    handler: (input) => ({ text: `Done: ${input.text}` }),
    stream: async function* (input) {
      yield { kind: 'status', state: 'TASK_STATE_WORKING', message: `Working on ${input.text}` };
      yield { kind: 'artifact', parts: [{ text: 'partial result' }], append: false, lastChunk: true };
      yield { kind: 'status', state: 'TASK_STATE_COMPLETED', final: true };
    },
  },
];

export const GET = createAgentCardHandler({
  name: 'Example Service',
  description: 'Exposes example A2A skills.',
  version: '1.0.0',
  url: 'https://service.example.com/api/a2a',
  skills,
});

export function createExampleA2aPostHandler(store: ApiKeyStore) {
  const authorize: A2aAuthorize = async (request) => {
    const result = await authenticateApiKey(request, { service: 'af-example', store });
    if (!result.ok) {
      if (result.status === 503) {
        return { allow: false, status: 401, code: 'unauthorized', message: 'Authentication unavailable' };
      }
      return null;
    }
    return {
      subject: result.subject,
      tenantId: result.tenantId,
      scopes: result.scopes,
      authMethod: result.authMethod,
    };
  };

  const audit = (event: A2aAuditEvent) => {
    logger.info('a2a call', { ...event });
  };

  return createA2aHandler({
    skills,
    authorize,
    audit,
  });
}
```

---

## 2. Settings and Defaults

### `createAgentCardHandler(options)`

| Option | Default | Notes |
| --- | --- | --- |
| `name`, `description`, `version` | Required | Agent metadata in the A2A v1.0.0 `AgentCard` |
| `url` / `supportedInterfaces` | Required (one of) | `url` builds `[{ url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }]` |
| `skills` | Required | Each skill requires a non-empty `tags` array per A2A v1.0.0 |
| `capabilities` | `{ streaming: true, pushNotifications: false, extendedAgentCard: false }` | Declared agent capabilities |
| `defaultInputModes` / `defaultOutputModes` | `['text/plain', 'application/json']` | Supported MIME types |
| `enabled` | `true` | Disabled endpoints answer `404` (`not_configured`) |
| `cacheControl` | `'public, max-age=300'` | `Cache-Control` response header |

### `createA2aHandler(options)`

| Option | Default | Notes |
| --- | --- | --- |
| `skills` | Required | Array of `A2aSkillDefinition`; duplicate `id`s throw at startup |
| `authorize` | Required | Returns `A2aAuthContext`, `{ allow, context/status }`, or `null` (`401` + `WWW-Authenticate: Bearer`) |
| `audit` | `undefined` | Called per A2A call with `action` (`a2a.message.send`, `a2a.message.stream`, etc.), `tenantId`, `ok`, `durationMs` |
| `tasks` | `undefined` | Optional `getTask`, `listTasks`, `cancelTask`, `subscribeToTask` hooks; otherwise returns `-32004` (`UnsupportedOperationError`). Services implement `tasks.subscribeToTask(params, context)` for A2A v1.0.0 `SubscribeToTask` SSE streams (throwing `A2aError` with `TASK_NOT_FOUND` or `UNSUPPORTED_OPERATION` when missing or terminal) |
| `defaultSkillId` | `undefined` | Used when `params.metadata.skillId` is omitted and multiple skills exist |
| `streaming` | `true` | Enables `SendStreamingMessage` (`text/event-stream` SSE) |
| `maxBodyBytes` | `1_048_576` (`DEFAULT_MAX_JSON_BYTES`) | Bounded body limit via `readBodyWithLimit`; overflow answers `413` |
| `allowedOrigins` | `undefined` | Optional `Origin` allow-list (`403 forbidden_origin` on mismatch) |
| `enabled` | `true` | Disabled endpoints answer `404` (`not_configured`) |

---

## 3. What Changes for Callers and Rollback

- **Discovery:** Clients fetch `GET /.well-known/agent-card.json` and read `supportedInterfaces` (`protocolBinding: "JSONRPC"`, `protocolVersion: "1.0"`).
- **Requests:** Clients send JSON-RPC 2.0 `SendMessage` or `SendStreamingMessage` with `ROLE_USER` messages and `metadata.skillId`.
- **Tenancy:** `tenantId` is taken from `authorize` (defaulting to `'default'`). If `params.tenant` is also provided and differs from the authenticated tenant, core rejects the request with `403 forbidden`.
- **Rollback:** Re-export the service's previous `src/lib/a2a` route handlers if a caller still depends on pre-1.0.0 (`message/send`) framing while clients migrate.
