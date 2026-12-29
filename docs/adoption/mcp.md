# Adoption Guide: MCP Server, MCP Client, and Own Skill Provider

This guide shows how to move a service's MCP server endpoint, outbound MCP client, and custom `SkillProvider` onto `@agent-fabric/core/mcp`.

All symbol names, options, and defaults below match `@agent-fabric/core` 0.4.0.

> **Note:** MCP Events (`events` and `eventOptions` on `createMcpHandler`) are covered separately in the [MCP Events guide](mcp-events.md).

---

## 1. MCP Server

### Old code pattern in our services

Services previously wired `@modelcontextprotocol/sdk` (`1.x`) `McpServer` and `StreamableHTTPServerTransport` directly inside Next.js route handlers, duplicated Bearer token checks, omitted `Allow: POST` on `405` responses, skipped strict Zod input validation or output budgeting, or lacked `toolPrefix`, `rateLimit`, `maxBodyBytes`, `allowedOrigins`, `onAudit`, and RFC 9728 `WWW-Authenticate` challenges.

### Core call that replaces it

Use `createMcpHandler` (or `createLazyMcpGatewayHandler` for dynamic downstream JSON-Schema catalogs) from `@agent-fabric/core/mcp`, paired with `createRateLimiter` (`@agent-fabric/core/cache`), `createLogger` / `publicError` (`@agent-fabric/core/ops`), and `authenticateApiKey` / `apiKeyAuthToMcp` (`@agent-fabric/core/auth`):

```ts
import {
  DEFAULT_MAX_OUTPUT_CHARS,
  DEFAULT_MCP_LIST_TTL_MS,
  createMcpHandler,
  createSkillProvider,
  type McpAuthenticate,
  type McpToolDefinition,
} from '@agent-fabric/core/mcp';
import { apiKeyAuthToMcp, authenticateApiKey, type ApiKeyStore } from '@agent-fabric/core/auth';
import type { Redis } from 'ioredis';
import { createRateLimiter } from '@agent-fabric/core/cache';
import { createLogger, publicError } from '@agent-fabric/core/ops';
import { z } from 'zod';

const logger = createLogger('af-example-mcp');

const echoTool: McpToolDefinition = {
  name: 'example_echo',
  description: 'Echoes the supplied message.',
  inputSchema: z.object({ message: z.string().min(1).max(500) }).strict(),
  annotations: { readOnlyHint: true, destructiveHint: false },
  scopes: ['example:read'],
  handler: (args, context) => ({
    message: args.message,
    tenantId: context.tenantId,
  }),
};

export async function createExampleMcpPostHandler(store: ApiKeyStore, redis: Redis | null) {
  const authenticate: McpAuthenticate = async (request) => {
    const result = await authenticateApiKey(request, { service: 'af-example', store });
    return apiKeyAuthToMcp(result);
  };

  const skills = await createSkillProvider({
    skills: [
      {
        name: 'example-usage',
        description: 'How to call example tools',
        body: '---\nname: example-usage\ndescription: How to call example tools\n---\nCall `example_echo`.',
      },
    ],
  });

  const handler = createMcpHandler({
    name: 'af-example',
    version: '1.0.0',
    authenticate,
    tools: [echoTool],
    toolPrefix: 'example',
    scopeMatcher: {
      aliases: { 'example:write': ['example:read'] },
      adminScopes: ['admin', '*'],
    },
    rateLimit: {
      limiter: createRateLimiter({ client: redis }),
      limit: 60,
      windowMs: 60_000,
      key: (_request, auth) => `mcp:${auth.tenantId ?? 'default'}:${auth.subject ?? 'anonymous'}`,
    },
    maxBodyBytes: 1_048_576,
    listTtlMs: DEFAULT_MCP_LIST_TTL_MS,
    maxSubscriptions: 100,
    allowedOrigins: ['https://app.example.com'],
    errorMapper: (error) => publicError(error, { logger }),
    logger,
    skills,
    maxOutputChars: DEFAULT_MAX_OUTPUT_CHARS,
    onAudit: (event) => {
      logger.info('mcp tool call', { ...event });
    },
    protectedResourceMetadata: {
      resourceName: 'Example MCP',
      scopesSupported: ['example:read'],
    },
  });

  return async function POST(request: Request): Promise<Response> {
    return handler(request);
  };
}
```

The sample omits `enabled` so core reads `MCP_ENABLED`, including its `_FILE` form, using the default environment parser. Pass the shared Redis publisher client from `createRedisClients` (see [Redis](outgoing-models.md#2-redis)) as `redis`. Without Redis, the limiter counts per process rather than across replicas.

### Settings and defaults

| Option / Env | Default | Notes |
| --- | --- | --- |
| `name` | Required | Server name reported in `initialize` |
| `version` | Required | Server version reported in `initialize` |
| `enabled` (`MCP_ENABLED`) | `true` (`getEnvBool('MCP_ENABLED', true)`) | Accepts `boolean` or `() => boolean`; disabled endpoints answer `404` (`mcp_disabled`) |
| `authenticate` | Required | Returns `McpAuthContext`, `McpAuthRejection`, or `null` (`401` + `WWW-Authenticate`); thrown `PublicError` keeps its status; other thrown errors log and return `503 authentication_unavailable` with `Retry-After: 5` |
| `tools` | Required | Array of `McpToolDefinition`; names have 1 to 128 letters, digits, `_`, `-` or `.`; `inputSchema` must use `z.object(...).strict()` |
| `toolPrefix` | `undefined` | When set, every tool `name` must start with `<toolPrefix>_` (empty string throws) |
| `scopeMatcher` | `defaultScopeMatcher` | Exact match plus `admin` and `*` super-scopes; accepts a function or `{ service?, aliases?, adminScopes? }`. Set `{ service: '<name>' }` ([rights](service-standard.md#6-rights)) |
| `rateLimit` | `undefined` | Disabled unless set; `{ limiter?, limit, windowMs, key? }` (`limiter` defaults to in-memory `createRateLimiter()`; `key` defaults to `mcp:<tenantId>:<subject ?? 'anonymous'>`) |
| `maxBodyBytes` | 4 MiB (`4 * 1024 * 1024`) | Positive integer; `0` or `Infinity` disables both handler and protocol body limits; exceeding returns `413` |
| `listTtlMs` (`DEFAULT_MCP_LIST_TTL_MS`) | `60_000` | Private `tools/list` cache hint TTL in ms (non-negative integer) |
| `maxSubscriptions` | `@modelcontextprotocol/server` default | Max open subscriptions/listen streams per handler in one process |
| `allowedOrigins` | `PUBLIC_URL` origin, otherwise request URL origin | Unlisted `Origin` headers answer `403` (`forbidden_origin`); absent `Origin` is unaffected. In production, set `PUBLIC_URL` (or `allowedOrigins`) because otherwise the default `Origin` check falls back to the request `Host` header, accepting any host name that points to the service. Set `'any'` to disable checking, `['*']` to allow any valid origin, or an array of origin URLs with scheme and host to allow specific origins |
| `errorMapper` | `publicError(error, { logger })` | Maps uncaught request/tool errors to safe HTTP responses |
| `logger` | `createLogger('af-core-mcp')` | Used for audit hook failures and default error mapping |
| `skills` | `undefined` | Optional `SEP-2640` `SkillProvider` |
| `maxOutputChars` (`DEFAULT_MAX_OUTPUT_CHARS`) | `MCP_MAX_OUTPUT_CHARS`, else `24_000` | Tool output/error/description character budget (minimum `MIN_OUTPUT_BUDGET_CHARS` = `200`) |
| `onAudit` | `undefined` | Called with `McpToolAuditEvent` per tool invocation or denial; errors are logged and swallowed |
| `protectedResourceMetadata` | Env-based (`AF_OAUTH_AUTHORIZATION_SERVER`, `PUBLIC_URL`) | Set to `false` to always emit plain `Bearer` on `401`; otherwise formats RFC 9728 `resource_metadata` when configured |

### Template defaults and constructor validation

`af-template` `/api/mcp` sets `allowedOrigins` from `PUBLIC_URL`
(falling back to `http://localhost:<PORT>` outside production, or `undefined` in
production when `PUBLIC_URL` is unset). It rate limits authenticated callers
to 120 requests/minute by default; `MCP_RATE_LIMIT_RPM` changes this value and `0`
disables it. Core handlers themselves have no rate limit unless `rateLimit` is set.
The sample above explicitly overrides the body limit to 1 MiB, origin allow-list,
and rate limit to 60 requests/minute.

The template passes `afKeys: getEnvAfKeysClient()` to `authenticateApiKey`, accepting central `af_live_*` keys when `af-keys` is configured alongside local service keys. Its `/api/auth/login` route awaits `throttleLocalLoginAsync` using `createRateLimiter` and a Redis client from `createRedisClientFromEnv`; configured Redis shares login counters across replicas, otherwise counters remain per process.

**Breaking (`0.4.0`)**: `createMcpHandler` and `createLazyMcpGatewayHandler` validate
supplied options at construction and throw a `TypeError` naming an invalid option:
`maxOutputChars` must be an integer >= `200`; `maxBodyBytes` must be a positive
integer, `0`, or `Infinity`; `rateLimit.limit` and `rateLimit.windowMs` must be
positive integers; `allowedOrigins` must be `'any'` or an array of `'*'` / origin
URLs with scheme and host (non-opaque origins); `listTtlMs` and `maxSubscriptions`
throw a `RangeError` if not non-negative integers. Omit `rateLimit` rather than setting
its fields to zero, and use `['*']` rather than a bare `'*'`.

### What changes for users

- Only `POST` is accepted on the MCP route; `GET`, `DELETE`, and other methods answer `405` with `Allow: POST`.
- Rejected authentication (`null`) answers `401` with `WWW-Authenticate: Bearer` (including `resource_metadata` when `AF_OAUTH_AUTHORIZATION_SERVER` or `protectedResourceMetadata` is configured); `403`, `429`, and `503` `McpAuthRejection` responses pass through with `Retry-After` on `429`/`503`. A thrown `PublicError` keeps its status; other thrown authentication errors log and return `503 authentication_unavailable` with `Retry-After: 5`.
- Tool inputs must match strict Zod object schemas, outputs exceeding `maxOutputChars` are truncated into a valid JSON envelope (`{ truncated: true, note, preview }`), and per-tool scopes are enforced before execution.
- `createMcpHandler` serves both MCP `2026-07-28` and legacy `2025-11-25` Streamable HTTP at the same URL.

### How to go back

- Replace `createMcpHandler(...)` with a direct `@modelcontextprotocol/server` `createMcpHandler` (or `@modelcontextprotocol/sdk` transport) route handler and restore your local auth, body-limit, and error-handling wrappers.

---

## 2. MCP Client

### Old code pattern in our services

Services previously instantiated `Client` and `StreamableHTTPClientTransport` from `@modelcontextprotocol/sdk` with global `fetch`, bypassing `safeFetch` SSRF protections, response size limits, request timeouts, `tools/list` pagination caps, and automatic session re-negotiation on server restarts.

### Core call that replaces it

Use `createMcpClient`, `McpToolError`, and `McpProtocolError` from `@agent-fabric/core/mcp`:

```ts
import {
  DEFAULT_MCP_CLIENT_MAX_RESULT_BYTES,
  DEFAULT_MCP_CLIENT_RETRIES,
  DEFAULT_MCP_CLIENT_TIMEOUT_MS,
  McpProtocolError,
  McpToolError,
  createMcpClient,
} from '@agent-fabric/core/mcp';

export async function callRemoteTool(
  endpointUrl: string,
  bearerToken: string,
  signal?: AbortSignal,
) {
  const client = createMcpClient({
    url: endpointUrl,
    token: bearerToken,
    timeoutMs: DEFAULT_MCP_CLIENT_TIMEOUT_MS,
    maxResultBytes: DEFAULT_MCP_CLIENT_MAX_RESULT_BYTES,
    egress: 'public',
    retries: DEFAULT_MCP_CLIENT_RETRIES,
    maxPages: 100,
    maxTools: 1000,
    headers: { 'x-client-name': 'af-example' },
  });

  try {
    const { tools } = await client.listTools();
    const result = await client.callTool(
      { name: 'example_echo', arguments: { message: 'hello' } },
      undefined,
      { signal },
    );
    return { tools, result };
  } catch (error) {
    if (error instanceof McpToolError) {
      throw new Error(`Tool ${error.toolName} failed: ${error.message}`);
    }
    if (error instanceof McpProtocolError) {
      throw new Error(`Invalid MCP response: ${error.message}`);
    }
    throw error;
  }
}
```

### Settings and defaults

| Option | Default | Notes |
| --- | --- | --- |
| `url` | Required | Target Streamable HTTP MCP endpoint URL |
| `token` | `undefined` | Optional Bearer token or sync/async provider (`() => string \| Promise<string>`) sent in `Authorization`; a provider is re-invoked once on `401` and retried if the token changed |
| `timeoutMs` (`DEFAULT_MCP_CLIENT_TIMEOUT_MS`) | `30_000` | Per-request timeout in ms |
| `maxResultBytes` (`DEFAULT_MCP_CLIENT_MAX_RESULT_BYTES`) | `1_048_576` (`1024 * 1024`) | Maximum HTTP response body size in bytes; `0` means no limit (`timeoutMs` still applies) |
| `session` | `'auto'` | `'auto'` negotiates and keeps the server's session; `'stateless'` sends each request alone |
| `maxRedirects` | `5` | Redirects followed per request; `0` refuses a redirect |
| `fetch` | `undefined` | Sends the requests after `safeFetch`'s checks (see below) |
| `egress` | `undefined` (`safeFetch` default) | `'public'`, `'private'`, or `'any'` forwarded to `safeFetch`; unset follows the outbound settings (private allowed) |
| `retries` (`DEFAULT_MCP_CLIENT_RETRIES`) | `0` | Retries on transient transport / `429` / `503` (and `502`/`504`/timeout on non-`tools/call`) |
| `maxPages` | `100` | Maximum pagination pages of any list call (positive safe integer) |
| `maxTools` | `1000` | Maximum total entries collected by any list call: tools, resources or templates (positive safe integer) |
| `headers` | `undefined` | Extra headers merged into every request |
| `allowedPorts` | `[80, 443]` + `url` port | Forwarded to `safeFetch`. Setting it replaces the default, including the port of `url`: normally leave it out |
| `allowedHosts` | `undefined` (`outbound.allowedHosts`, else `OUTBOUND_ALLOWED_HOSTS`) | Hosts that may be private; forwarded to `safeFetch`. Setting it, even to `[]`, replaces the saved and environment values |

### What changes for users

- Outbound MCP requests run through `safeFetch`, which allows loopback and private addresses by default and always blocks metadata addresses. See [blocking private addresses](outgoing-models.md) (`OUTBOUND_ALLOW_PRIVATE=false`).
- `listTools` automatically paginates through `nextCursor` (detecting duplicate cursors) up to `maxPages` and `maxTools`.
- Tool failures (`isError: true`) throw `McpToolError` with `toolName`, `content`, and `structuredContent`, and malformed server replies throw `McpProtocolError`.
- With `session: 'auto'`, expired sessions (`404`) or server protocol downgrades automatically trigger one re-negotiation and retry.
- When using `loadMcpTools` with an `@modelcontextprotocol/client` `Client`, stopping an agent run forwards its `AbortSignal` to `client.callTool` as `{ signal }` so in-flight tool calls abort immediately.

### Resources, errors and gateways

`createMcpClient` also has `listResources`, `listResourceTemplates` and `readResource({ uri })`. Every list call and `readResource` take `{ signal }` as their second argument; `listTools` does too:

```ts
import { McpProtocolError, createMcpClient } from '@agent-fabric/core/mcp';
import { SafeFetchError } from '@agent-fabric/core/net';

export async function readFirst(url: string, signal: AbortSignal) {
  const client = createMcpClient({ url, session: 'stateless', maxRedirects: 0 });
  try {
    const { resources } = await client.listResources(undefined, { signal });
    return resources[0] ? await client.readResource({ uri: resources[0].uri }, { signal }) : null;
  } catch (error) {
    if (error instanceof McpProtocolError && error.status === 429) return { retryAfter: error.retryAfter };
    if (error instanceof SafeFetchError && error.code === 'body_too_large') return null;
    throw error;
  }
}
```

- **Sessions.** `'stateless'` sends no `initialize`, no discovery and no session id, speaks protocol `2025-06-18` and repeats nothing on `404`. Use it only for a server that accepts a request without a handshake; a server that speaks only `2026-07-28` or later needs `'auto'`.
- **Refusals.** An HTTP status other than 2xx throws an error that is an `McpProtocolError` with `status`, `retryAfter` (the header as sent) and `body` (the first 4 KiB). An answer that is not MCP carries `status` and `body` too. A JSON-RPC `error` in an answer is thrown as before and has none of these.
- **The body is the other server's text.** It can hold secrets. The client never logs it and it is not part of the message, `JSON.stringify` or `util.inspect`; do not log it yourself or pass it on unchecked.
- **Too large.** `body_too_large` is a `SafeFetchError` with `status` and `bytesRead` (type `McpBodyTooLargeError`), also when the large answer was a refusal; it then has no `body` or `retryAfter`.
- **Your own `fetch`.** Before every request and every redirect the client checks the URL, port and addresses as `safeFetch` does (`egress`, `allowedPorts`, `allowedHosts`); this cannot be turned off. Time limit, size limit and redirect rules stay. What is lost is pinning: your `fetch` resolves the name again, so a server that changes its DNS answer between the two (rebinding) is not caught. Leave `fetch` out unless you need it, and do not let it follow redirects itself (the client passes `redirect: 'manual'`).

### How to go back

- Replace `createMcpClient(...)` with `@modelcontextprotocol/client` (or `@modelcontextprotocol/sdk`) `Client` + `StreamableHTTPClientTransport` directly.

---

## 3. Own Skill Provider

### Old code pattern in our services

Providers created with `createSkillProvider(...)` from `@agent-fabric/core/mcp` need no change.

However, services that implemented a **custom** `SkillProvider` against `@modelcontextprotocol/sdk` (`1.x`) passed Zod schemas directly to `server.server.setRequestHandler(<zod schema>, handler)` and imported `McpServer`, `ResourceTemplate`, `McpError`, and `ErrorCode` from `@modelcontextprotocol/sdk`. On `@agent-fabric/core`, `SkillProvider.register(server)` receives a `@modelcontextprotocol/server` (`2.6`) `McpServer`, so 1.x `setRequestHandler` calls cause every MCP request to return `500`.

### Core call that replaces it

Implement `SkillProvider` (`@agent-fabric/core/mcp`) using `McpServer`, `ResourceTemplate`, `ProtocolError`, and `ProtocolErrorCode` from `@modelcontextprotocol/server`, and pass the method string plus `{ params: schema }` to `server.server.setRequestHandler`:

```ts
import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceTemplate,
  type McpServer,
} from '@modelcontextprotocol/server';
import {
  SKILL_INDEX_URI,
  SKILLS_EXTENSION_ID,
  toSkillWireEntry,
  type SkillCatalogEntry,
  type SkillIndexEntry,
  type SkillProvider,
} from '@agent-fabric/core/mcp';
import { z } from 'zod';

const SkillsListParamsSchema = z.object({ cursor: z.string().optional() }).optional();
const SkillsGetParamsSchema = z.object({
  uri: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
});

/** `body` is the SKILL.md of `entry`; `entry.frontmatter` and `entry.files` (size, sha256) describe that same text. */
export function createCustomSkillProvider(entry: SkillCatalogEntry, body: string): SkillProvider {
  const indexEntries: SkillIndexEntry[] = [
    { name: entry.name, description: entry.description, uri: entry.uri },
  ];
  const find = (uriOrName: string): SkillCatalogEntry => {
    if (uriOrName !== entry.name && uriOrName !== entry.uri) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown skill: ${uriOrName}`);
    }
    return entry;
  };

  return {
    skills: indexEntries,
    index: () => JSON.stringify(indexEntries),
    list: async () => [entry],
    get: async (uriOrName) => find(uriOrName),
    register(server: McpServer): void {
      server.server.registerCapabilities({
        extensions: { [SKILLS_EXTENSION_ID]: {} },
      });

      server.registerResource(
        'skill-index',
        SKILL_INDEX_URI,
        {
          title: 'Skill index',
          description: 'Compact index of available skills.',
          mimeType: 'application/json',
        },
        async () => ({
          contents: [
            { uri: SKILL_INDEX_URI, mimeType: 'application/json', text: JSON.stringify(indexEntries) },
          ],
        }),
      );

      const template = new ResourceTemplate('skill://{name}/{+file}', {
        list: () => ({
          resources: [
            { uri: entry.uri, name: `${entry.name}/SKILL.md`, description: entry.description, mimeType: 'text/markdown' },
          ],
        }),
      });

      server.registerResource(
        'skill',
        template,
        { title: 'Skill', description: 'Skill body (SEP-2640).' },
        async (uri) => ({
          contents: [{ uri: find(uri.toString()).uri, mimeType: 'text/markdown', text: body }],
        }),
      );

      server.server.setRequestHandler('skills/list', { params: SkillsListParamsSchema }, async () => ({
        resultType: 'complete' as const,
        skills: [toSkillWireEntry(entry)],
      }));

      server.server.setRequestHandler('skills/get', { params: SkillsGetParamsSchema }, async (rpc) => {
        const wanted = rpc.uri ?? rpc.name;
        if (!wanted) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Missing required parameter: uri');
        }
        return { resultType: 'complete' as const, skill: toSkillWireEntry(find(wanted)) };
      });
    },
  };
}
```

This sample shows every skill to every caller. For scoped skills, prefer `createSkillProvider` rather than copying this unscoped example. Custom providers must filter `index`, `list`, `get`, resource listings, and all read handlers: resolve scopes from `context?.scopes`, otherwise `extra.http?.authInfo?.scopes`, and use `context?.scopeMatcher ?? defaultScopeMatcher` from `@agent-fabric/core/mcp` instead of raw array membership. The handler supplies its resolved matcher, so aliases and custom admin scopes apply to skills just as they do to tools; the default matcher allows exact matches and the `admin` / `*` super-scopes. Each required skill scope must pass the matcher (with `context?.auth` when available).

For unauthorized `skills/get` and `resources/read`, the built-in provider returns `Unknown skill "<name>"`, matching an unknown skill rather than exposing its required scopes. It records the missing scope(s) through `context?.onAudit` with `tool` set to `skills/get` or `resources/read`, `ok: false`, caller identity, and tenant ID. MCP handlers pass `scopeMatcher`, `auth`, `tenantId`, and `onAudit` to `skills.register`; custom providers should preserve the same masking and audit behavior. Direct `provider.get(...)` has no audit hook; auditing is supplied by registration context.

Directory-backed skill manifests calculate `size` and `sha256` from raw file bytes, not decoded/re-encoded text. Resource reads return UTF-8 `text` for text MIME types (including JSON/XML variants) and base64 `blob` for non-text types such as PNG or PDF. An unreadable skill is omitted from `skills/list` with a warning naming that skill, without failing healthy entries. Filesystem read errors omit absolute server paths from client replies; directory discovery logs non-`ENOENT` failures reading `SKILL.md` or support directories, while missing optional files/directories are skipped.

### Settings and defaults

| Symbol / Wire Behaviour | Value / Change | Notes |
| --- | --- | --- |
| `SkillProvider.register(server, context?)` | `server: McpServer` (`@modelcontextprotocol/server` 2.6); `context: SkillRegisterContext` | Context supports `scopes`, `scopeMatcher`, `auth`, `tenantId`, and `onAudit`; scopes fall back to `extra?.http?.authInfo?.scopes` |
| `index(scopes?, scopeMatcher?)`, `list(scopes?, scopeMatcher?)`, `get(uriOrName, scopes?, scopeMatcher?)` | Matcher defaults to `defaultScopeMatcher` | Direct calls support the same scope matching; registered handlers also receive auth and audit context |
| `server.server.setRequestHandler` | `(method, { params: zodSchema }, handler)` | Replacing `<zod schema>` first-arg 1.x calls prevents `500` errors on every request |
| `ResourceTemplate` / `ProtocolError` | Imported from `@modelcontextprotocol/server` | Replaces `@modelcontextprotocol/sdk` `ResourceTemplate`, `McpError`, and `ErrorCode` |
| `createSkillProvider(options)` | `{ skills?: SkillDefinition[], directory?: string }` | Built-in provider; no migration required |
| Malformed params / unknown resource URIs | JSON-RPC `-32602` / `"Resource not found: <uri>"` | Unknown URIs include `data.uri`; `task` in `tools/call` is ignored rather than refused |

### What changes for users

- Built-in `createSkillProvider` users see no breaking change.
- Custom `SkillProvider` implementations must be updated to `@modelcontextprotocol/server` 2.6 signatures; otherwise MCP endpoints fail with HTTP `500`.
- Malformed requests now return JSON-RPC `-32602` (instead of `-32603`), and unknown resource URIs return `"Resource not found: <uri>"` with `data.uri`.

### How to go back

- Prefer switching to `createSkillProvider` from `@agent-fabric/core/mcp` instead of maintaining a custom `SkillProvider`. Reverting to `@modelcontextprotocol/sdk` 1.x `setRequestHandler(<schema>, ...)` is not supported on `0.4.0`.

---

## 4. Streaming Tool Calls and Tool Rules (`0.4.3`)

### `callTool` streaming (`core-918`)

`createMcpClient().callTool` takes `onMessage` to get progress and log messages as they come (it also asks the server for progress), or `stream: true` to get an async sequence of `{ type: 'progress' | 'log', params }` items that ends with `{ type: 'result', result }`. `logLevel` asks servers on newer protocol versions for log messages. An error thrown in `onMessage` ends the call; after the first message the call is not repeated.

```ts
import { createMcpClient } from '@agent-fabric/core/mcp';

export async function run(client: ReturnType<typeof createMcpClient>) {
  const first = await client.callTool(
    { name: 'notes_export', arguments: {} },
    { onMessage: (message) => console.log(message.type, message.params) },
  );

  for await (const event of client.callTool({ name: 'notes_export', arguments: {} }, { stream: true })) {
    if (event.type === 'result') return event.result;
  }
  return first;
}
```

### `mcpContract` and `lintTools` (`core-923`)

`mcpContract` (generated in [CONTRACT.md](../CONTRACT.md#mcp-tool-rules-mcpcontract)) fixes the rules for tools of all services: `name` (`<short service name>_<object or verb>`, at most 40 characters), `description` (at most 200), `annotations`, `input` (refuses unknown fields), `fields` (`limit`, `cursor`, `query`, `idempotencyKey`, `include`), `list` (`items` and `nextCursor`), `scopes` and `errors`. `lintTools(tools, service, options?)` returns findings `{ tool, rule, message }`; `ignore` skips rules and `errorCodes` takes your `defineErrorCodes` result. Individual tools (`LintableMcpTool`, `McpToolDefinition`, and `LazyMcpCatalogTool`) can also set `lint: { ignore: ['annotations'] }` (or any `McpRule[]`) to suppress specific contract lint checks only for that tool while keeping all rules active for other tools. `createMcpHandler` warns in development.

```ts
import { lintTools } from '@agent-fabric/core/contract';

const findings = lintTools(
  [
    {
      name: 'notes_list',
      description: 'List notes; returns items and nextCursor.',
      inputSchema: { type: 'object', properties: { limit: { type: 'integer' } }, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      scopes: ['notes:read'],
    },
  ],
  'af-notes',
  { ignore: ['errors'] },
);
if (findings.length > 0) throw new Error(findings.map((f) => `${f.tool}: ${f.message}`).join('\n'));
```

### How to go back

- Use the plain `await client.callTool(params)` form and skip `lintTools`.

---

## 5. External MCP Servers (`core-969`)

### Old code pattern in our services

A service's own `mcp_client_servers` table, `src/app/api/mcp-servers` routes (list, change, test) and hand-written JSON-RPC calls.

### Core call that replaces it

```ts
import type { AuditStore } from '@agent-fabric/core/auth';
import { coreMigrations, mcpServersMigrations, runAdvisoryMigrations, type DbClient } from '@agent-fabric/core/db';
import { createMcpServerRegistry, createMcpServerRoutes, type McpServerRoutesOptions } from '@agent-fabric/core/mcp';

export async function mcpServers(db: DbClient, authorize: McpServerRoutesOptions['authorize'], audit: AuditStore) {
  await runAdvisoryMigrations(db, { migrations: [...coreMigrations, ...mcpServersMigrations] });
  const registry = createMcpServerRegistry(db);
  return { registry, route: createMcpServerRoutes({ store: registry, authorize, audit }) };
}
```

- Mount `route` for `GET`, `POST`, `PATCH` and `DELETE` on `/api/mcp-servers` and everything below it, and add `buildMcpServerOpenApiRoutes()` to the OpenAPI description.
- `authorize(request, action)` accepts a session or an API key and checks the right for `list`, `create`, `update`, `delete` or `test`. It returns the actor (with `groups`), `null` (401) or a refusal. Admins (role `admin`, scope `*`, or a right covering `<service>:config:write` when `service` is passed) manage shared servers; everyone manages their own.
- In the page: `standardSettingsSections({ mcpServers: true, ... })`.
- Pass `usedBy: ['Research agent', 'Import function']` to `createMcpServerRoutes` to name the service's agents or functions wired to these servers. `GET /api/mcp-servers` returns this service-wide `usedBy` array alongside `items` and `nextCursor`, including when the list is empty. Omitted `usedBy` means `[]`; registering a server does not itself wire an agent to it.
- `mcpServersApi()` carries this metadata to `McpServersPanel` through `getUsedBy()`. A custom panel can instead pass `usedBy?: string[]` directly (also through `standardSettingsSections({ mcpServers: { api, isAdmin, usedBy } })`). Above the list it says `Used by: Research agent, Import function.` or `No agent of this service uses MCP servers yet. Servers you add here are saved for later.` The template uses the latter: its settings agent does not call external MCP servers.
- In a session: `await registry.resolveMcpServers(user)` gives the servers the user may use, each with `required`, `effectiveDefault` and a `client` that applies the auth header, the address checks and the allowed tools.

### Settings and defaults

- `APP_ENCRYPTION_KEY` encrypts the auth values.
- Private addresses are allowed unless `outbound.allowPrivate` is off or `OUTBOUND_ALLOW_PRIVATE=false`; then only hosts in `outbound.allowedHosts` or `OUTBOUND_ALLOWED_HOSTS` are reached. The registry's `egress` option overrides both.
- A call times out after 30 seconds unless the server says otherwise (1 to 120 seconds).

### What changes for users

- The list answers `{ items, nextCursor, usedBy }`; the auth value is never returned, and the field is `authHeaderValue`.
- A new address of another origin needs the auth value entered again.
- Own choices move from `users.preferences.mcpDefaultServerIds` into `mcp_client_server_choices`.

### How to go back

The migration replaces the service's `mcp_client_servers` table. Back up the database first and restore it to go back.
