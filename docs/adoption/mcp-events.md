# Adoption Guide: MCP Events (Offering, Receiving, and Web Address Delivery)

This guide shows how to let a service offer SEP-3415 MCP events, subscribe to events from another service, and enable web address (webhook) delivery using `@agent-fabric/core`.

All symbol names, options, and defaults below match `@agent-fabric/core` 0.4.0.

---

## 1. Offering Events (`createEventLog`, `defineMcpEvent`, `events`, and `example.created`)

### Old code pattern in our services

Services previously polled database tables with ad-hoc `updated_at > ...` queries, emitted in-memory events that were lost on restart or missed by other replicas, or registered `emitOnly` event handlers without transactional persistence or cursor-based replay.

### Core call that replaces it

Use `createEventLog`, `toCheck`, and `withTransaction` from `@agent-fabric/core/db` together with `defineMcpEvent` and `createMcpHandler` (`events`, `eventOptions`) from `@agent-fabric/core/mcp`. This is the same pattern used by `example.created` in `code/template/src/lib/examples.ts` and `code/template/src/app/api/mcp/route.ts`:

```ts
import { randomUUID } from 'node:crypto';
import {
  apiKeyAuthToMcp,
  authenticateApiKey,
  type ApiKeyStore,
} from '@agent-fabric/core/auth';
import {
  createEventLog,
  toCheck,
  withTransaction,
  type DbClient,
} from '@agent-fabric/core/db';
import {
  createMcpHandler,
  defineMcpEvent,
  type McpAuthenticate,
  type McpEventOptions,
  type McpToolDefinition,
} from '@agent-fabric/core/mcp';
import { z } from 'zod';

const EXAMPLE_CREATED_EVENT = 'example.created';

export function buildExampleMcpHandler(
  db: DbClient,
  keyStore: ApiKeyStore,
  serviceName = 'af-template',
) {
  const eventLog = createEventLog({
    client: db,
    retentionDays: 7,
    defaultLimit: 100,
    maxLimit: 1000,
    maxDataBytes: 64 * 1024,
    autoPrune: true,
    onError: (error) => {
      console.error('event log prune failed', error);
    },
  });

  const exampleCreateInputSchema = z.object({ title: z.string().min(1).max(200) }).strict();
  const exampleCreatedPayloadSchema = z.object({ id: z.string(), title: z.string() }).strict();

  const exampleCreateTool: McpToolDefinition = {
    name: 'template_example_create',
    description: 'Saves an example and reports the event example.created.',
    inputSchema: exampleCreateInputSchema,
    scopes: ['template:mcp:run'],
    annotations: { readOnlyHint: false, destructiveHint: false },
    handler: async (args, { tenantId }) => {
      const { title } = args as z.infer<typeof exampleCreateInputSchema>;
      const id = randomUUID();
      await withTransaction(db, async (tx) => {
        if (tx.backend === 'postgres') {
          await tx.client.query(
            'INSERT INTO template_examples (id, tenant_id, title) VALUES ($1, $2, $3)',
            [id, tenantId, title],
          );
        } else {
          tx.sqlite
            .prepare('INSERT INTO template_examples (id, tenant_id, title) VALUES (?, ?, ?)')
            .run(id, tenantId, title);
        }
        // Last statement of the transaction: append() holds a lock until commit.
        await eventLog.append({ tenantId, name: EXAMPLE_CREATED_EVENT, data: { id, title } }, { tx });
      });
      return { id, title };
    },
  };

  const exampleCreatedEvent = defineMcpEvent({
    name: EXAMPLE_CREATED_EVENT,
    description: 'An example was created.',
    inputSchema: z.object({}).strict(),
    payloadSchema: exampleCreatedPayloadSchema,
    scopes: ['template:mcp:run'],
    check: (ctx, args, cursor) =>
      toCheck<Record<string, never>, z.infer<typeof exampleCreatedPayloadSchema>>(eventLog, {
        name: EXAMPLE_CREATED_EVENT,
      })(ctx, args, cursor),
  });

  const authenticate: McpAuthenticate = async (request) => {
    const result = await authenticateApiKey(request, { service: serviceName, store: keyStore });
    return apiKeyAuthToMcp(result);
  };

  const eventOptions: McpEventOptions = {
    checkIntervalMs: 2_000,
    heartbeatMs: 30_000,
    pollSubscriptionTtlMs: 300_000,
    maxSubscriptions: 100,
    recheckAuthMs: 60_000,
  };

  return createMcpHandler({
    name: serviceName,
    version: '0.1.0',
    authenticate,
    tools: [exampleCreateTool],
    events: [exampleCreatedEvent],
    eventOptions,
  });
}
```

### Settings and options with defaults

#### `events` (`McpEventDefinition`) and `defineMcpEvent`

| Symbol | Option | Default | Notes |
| --- | --- | --- | --- |
| `defineMcpEvent` | `name` | — (required) | Must be lowercase in `thing.happened` form (`/^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/`) |
| `defineMcpEvent` | `description` | `undefined` | Human-readable event description returned in `events/list` |
| `defineMcpEvent` | `inputSchema` | `undefined` | Standard Schema / Zod schema validating subscription `arguments` |
| `defineMcpEvent` | `payloadSchema` | — (required) | Standard Schema / Zod schema for event `data` |
| `defineMcpEvent` | `scopes` | `undefined` | Required scopes; checked on `events/list`, `events/poll`, `events/subscribe`, and push auth rechecks |
| `defineMcpEvent` | `check` | — (required) | `(ctx, args, cursor) => EventCheckResult`; `emitOnly`, `match`, `transform`, and `replay` are rejected |
| `createMcpHandler` | `events` | `undefined` | Array of `McpEventDefinition` offered on MCP protocol `2026-07-28` |

#### `eventOptions` (`McpEventOptions`)

| Option | Constant / Type | Default | Notes |
| --- | --- | --- | --- |
| `checkIntervalMs` | `DEFAULT_EVENT_CHECK_INTERVAL_MS` | `2_000` | Interval in ms between push `check()` runs |
| `heartbeatMs` | `DEFAULT_EVENT_HEARTBEAT_MS` | `30_000` | Push stream heartbeat interval in ms |
| `pollSubscriptionTtlMs` | `number \| undefined` | `undefined` | How long a poll subscription stays alive without a poll (in ms); forwarded to `EventsExtension` |
| `maxSubscriptions` | `number \| undefined` | `McpHandlerOptions.maxSubscriptions` (SDK default) | Maximum open subscriptions/listen streams in one process across all callers; `0` rejects new subscriptions with `resourceExhausted` |
| `recheckAuthMs` | `DEFAULT_EVENT_RECHECK_AUTH_MS` | `60_000` | Interval in ms between re-authentication checks on open push streams |
| `webhooks` | `McpEventWebhookOptions` | `undefined` (off) | Enables SEP-3415 webhook delivery when set (see Section 3) |

#### `createEventLog` and `toCheck` (`@agent-fabric/core/db`)

| Symbol | Option | Default | Notes |
| --- | --- | --- | --- |
| `createEventLog` | `client` | — (required) | `DbClient` (PostgreSQL or SQLite; uses `af_events` from `coreMigrations`) |
| `createEventLog` | `retentionDays` | `7` (`DEFAULT_EVENT_RETENTION_DAYS`) | Days to retain events before `prune()` deletes them |
| `createEventLog` | `defaultLimit` | `100` (`DEFAULT_EVENT_READ_LIMIT`) | Default page size for `read()` |
| `createEventLog` | `maxLimit` | `1000` (`MAX_EVENT_READ_LIMIT`) | Maximum page size for `read()` |
| `createEventLog` | `maxDataBytes` | `65_536` (`MAX_EVENT_DATA_BYTES`, 64 KiB) | Maximum serialized byte size of `data` |
| `createEventLog` | `autoPrune` | `true` | Triggers background `prune()` at most once per hour from `read()` |
| `createEventLog` | `onError` | `undefined` | Error hook for background `autoPrune` failures |
| `createEventLog` | `now` | `() => new Date()` | Clock injection for tests |
| `toCheck` | `name` | — (required) | Event name to read from `EventLog` |
| `toCheck` | `subjectOf` | `undefined` | Optional `(ctx, args) => string \| null \| undefined` filter; throwing if it returns empty |

### What changes for users

- Event emission is atomic with the database write when `eventLog.append(..., { tx })` is called inside `withTransaction(...)`, so both the domain row and the event exist or neither does.
- `events/list` only returns events for which the caller holds all required `scopes`, and unauthenticated or unauthorized `events/poll` / `events/subscribe` calls are rejected with `forbidden` and audited via `onAudit`.
- Open push streams automatically re-run `authenticate` every `recheckAuthMs` (`60_000` ms) and terminate if the credential is revoked or the tenant/subject changes.
- Unexpected errors thrown inside `check()` are logged via `logger` and retried at the next interval; clients receive a neutral `'Event check failed'` error.
- **`check()` context after a takeover**: after a takeover by another process (`webhooks.resume`, see Section 3), the `ctx` passed to `check()` holds `subject`, `tenantId`, and `keyId` (when present on the subscription), but only the `scopes` of the event (`event.scopes`) and no `authMethod`, until the next subscription renewal. Do not make `check()` decide what to send based on further scopes or `authMethod`; use a separate event with its own `scopes` for that.

### How to go back

- Remove `events` and `eventOptions` from `createMcpHandler(...)` to stop advertising SEP-3415 events while keeping existing MCP tools active.
- If a service still needs custom polling endpoints temporarily, keep them alongside `eventLog.append` until all subscribers move to MCP events.

---

## 2. Receiving Events (`subscribeMcpEvents`, Cursor Stores, and `af-mcp-events`)

### Old code pattern in our services

Services wrote manual `setInterval` polling loops against REST endpoints, managed reconnect backoff by hand, risked losing events on crash by saving cursors before processing, or failed to deduplicate replayed events across reconnects.

### Core call that replaces it

Use `subscribeMcpEvents` with `createInMemoryCursorStore`, `createFileCursorStore`, or `createSqlCursorStore` from `@agent-fabric/core/mcp`:

```ts
import type { DbClient } from '@agent-fabric/core/db';
import {
  createFileCursorStore,
  createInMemoryCursorStore,
  createSqlCursorStore,
  subscribeMcpEvents,
} from '@agent-fabric/core/mcp';

interface ExampleCreatedData {
  id: string;
  title: string;
}

export async function watchExampleEvents(options: {
  mcpUrl: string;
  getApiKey: () => Promise<string> | string;
  cursorMode: 'memory' | 'file' | 'sql';
  cursorFilePath?: string;
  db?: DbClient;
  tenantId?: string;
  signal: AbortSignal;
}) {
  let cursorStore;
  if (options.cursorMode === 'file') {
    cursorStore = createFileCursorStore({
      path: options.cursorFilePath ?? '/var/lib/my-service/example-cursor.json',
      onError: (err) => console.warn('Corrupt cursor file, resetting:', err),
    });
  } else if (options.cursorMode === 'sql') {
    if (!options.db) {
      throw new Error('cursorMode sql needs db');
    }
    cursorStore = createSqlCursorStore({
      client: options.db,
      name: 'example.created:watcher',
      tenantId: options.tenantId,
    });
  } else {
    cursorStore = createInMemoryCursorStore(null);
  }

  await subscribeMcpEvents<ExampleCreatedData>({
    url: options.mcpUrl,
    headers: async () => ({
      authorization: `Bearer ${await options.getApiKey()}`,
    }),
    event: 'example.created',
    args: {},
    cursorStore,
    onEvent: async (ev) => {
      console.log('Received event', ev.eventId, ev.data.id, ev.data.title);
    },
    onGap: (cursor) => {
      console.warn('Event gap detected at cursor:', cursor);
    },
    onError: (error) => {
      console.error('MCP event subscription error:', error);
    },
    signal: options.signal,
    initialBackoffMs: 1_000,
    maxBackoffMs: 60_000,
    dedupeWindowSize: 1_000,
    pollIntervalFloorMs: 1_000,
    fetch: globalThis.fetch,
  });
}
```

For non-TypeScript processes, shell scripts, or environments without native MCP event subscriptions, `@agent-fabric/core` ships the `af-mcp-events` CLI binary:

```bash
AF_MCP_KEY=your-api-key af-mcp-events \
  --url https://service.example.com/api/mcp \
  --event example.created \
  --args '{}' \
  --cursor-file /var/lib/my-app/example.cursor.json
```

Or reading the Bearer key from a file (re-read on each request so key rotation takes effect):

```bash
af-mcp-events \
  --url https://service.example.com/api/mcp \
  --event example.created \
  --key-file /run/secrets/mcp-key \
  --cursor-file /var/lib/my-app/example.cursor.json
```

### Settings and options with defaults

#### `subscribeMcpEvents` (`SubscribeMcpEventsOptions<T>`)

| Option | Constant / Type | Default | Notes |
| --- | --- | --- | --- |
| `url` | `string \| URL` | — (required) | Target MCP endpoint URL |
| `headers` | `Record<string, string> \| (() => ...)` | `undefined` | Static headers or sync/async function called per request so renewed keys take effect |
| `event` | `string` | — (required) | Event name to subscribe to |
| `args` | `Record<string, unknown>` | `undefined` | Subscription arguments matching the event's `inputSchema` |
| `cursorStore` | `McpEventCursorStore` | `createInMemoryCursorStore()` | `{ get, set }`; cursor is saved only after `onEvent` resolves |
| `onEvent` | `(event: EventOccurrence & { data: T }) => void \| Promise<void>` | — (required) | Awaited for each unseen event before advancing the cursor |
| `onGap` | `(cursor: string \| null) => void` | `undefined` | Called when a gap in event delivery is reported |
| `onError` | `(error: unknown) => void` | `undefined` | Called on connection, protocol, or handler errors before reconnecting |
| `signal` | `AbortSignal` | `undefined` | Aborts the subscription, in-flight requests, and pending reconnect waits |
| `initialBackoffMs` | `DEFAULT_MCP_EVENT_INITIAL_BACKOFF_MS` | `1_000` | Initial reconnect delay in ms (must be positive finite) |
| `maxBackoffMs` | `DEFAULT_MCP_EVENT_MAX_BACKOFF_MS` | `60_000` | Maximum reconnect delay in ms (must be positive finite) |
| `dedupeWindowSize` | `DEFAULT_MCP_EVENT_DEDUPE_WINDOW` | `1_000` | Number of recent `eventId` values remembered across reconnects |
| `pollIntervalFloorMs` | `number` | `undefined` | Minimum poll interval in ms forwarded to `EventsClientExtension` |
| `fetch` | `typeof fetch` | `globalThis.fetch` | Custom `fetch` implementation (for example `createGuardedFetch(...)`) |

#### Cursor stores (`@agent-fabric/core/mcp`)

| Symbol | Option | Default | Notes |
| --- | --- | --- | --- |
| `createInMemoryCursorStore` | `initialCursor` | `null` | Ephemeral in-process cursor |
| `createFileCursorStore` | `path` | — (required) | Atomic write-to-temp + rename with mode `0600`; missing (`ENOENT`) or damaged files return `null` |
| `createFileCursorStore` | `onError` | `undefined` | Called when an existing cursor file cannot be parsed (unreadable files other than `ENOENT` reject) |
| `createSqlCursorStore` | `client` | — (required) | `DbClient` (PostgreSQL or SQLite; uses `af_event_cursors` from `coreMigrations`) |
| `createSqlCursorStore` | `name` | — (required) | Subscription key combined with `tenantId` |
| `createSqlCursorStore` | `tenantId` | `'default'` | Tenant scope for `(tenant_id, name)` primary key |

#### `af-mcp-events` CLI flags and environment

| Flag / Env | Default | Notes |
| --- | --- | --- |
| `--url <url>` | — (required) | `http:` or `https:` MCP endpoint URL |
| `--event <name>` | — (required) | Event name to subscribe to |
| `--args <json>` | `undefined` | JSON object for subscription arguments |
| `--cursor-file <path>` | `undefined` | Persists cursor via `createFileCursorStore` |
| `--key-file <path>` | `undefined` | Path to Bearer key file (re-read per request) |
| `-h`, `--help` | — | Prints usage to `stderr` and exits `0` |
| `AF_MCP_KEY` / `AF_MCP_TOKEN` | `undefined` | Bearer key from environment (`AF_MCP_KEY` wins; `--key`/`--token`/`--api-key` flags are rejected) |

### What changes for users

- `subscribeMcpEvents` prefers push delivery, falls back to poll automatically, awaits `onEvent` before persisting the cursor, and deduplicates the last `1_000` `eventId` values across reconnects.
- `af-mcp-events` writes one JSON line per event to `stdout` and all diagnostics to `stderr`. It exits `0` on `SIGTERM`/`SIGINT` after saving the cursor, `2` on invalid CLI arguments, and `1` on permanent refusals (`401`, `403`, or non-internal JSON-RPC protocol errors). Temporary `404`/`5xx`, network outages, and `resourceExhausted` are retried without exiting.

### How to go back

- Replace `subscribeMcpEvents` with direct `EventsClientExtension` or `client.request({ method: 'events/poll', ... })` calls if a caller needs manual poll scheduling.

---

## 3. Web Address Delivery (`eventOptions.webhooks` and `createSqlWebhookSubscriptionStore`)

### Old code pattern in our services

Services stored callback URLs and webhook secrets in custom tables or plaintext columns, skipped re-checking whether an API key or scope was still valid before sending, or delivered webhooks without SSRF/origin restrictions.

### Core call that replaces it

`af-verify --alignment` counts this configuration as use of the `webhook-delivery` entry.

Configure `eventOptions.webhooks` on `createMcpHandler` with `createSqlWebhookSubscriptionStore` from `@agent-fabric/core/mcp` and `isStillAllowed`. Ensure `authenticate` sets `keyId` (done automatically by `apiKeyAuthToMcp`):

```ts
import {
  apiKeyAuthToMcp,
  authenticateApiKey,
  type ApiKeyStore,
} from '@agent-fabric/core/auth';
import type { DbClient } from '@agent-fabric/core/db';
import {
  createMcpHandler,
  createSqlWebhookSubscriptionStore,
  DEFAULT_EVENT_WEBHOOK_TTL_MS,
  type McpAuthenticate,
  type McpEventDefinition,
  type McpToolDefinition,
} from '@agent-fabric/core/mcp';
import type { ErrorLogger } from '@agent-fabric/core/ops';
import type { SecretStore } from '@agent-fabric/core/secrets';

export function buildWebhookEnabledMcpHandler(options: {
  db: DbClient;
  secrets: SecretStore;
  keyStore: ApiKeyStore;
  isKeyActive: (ctx: { tenantId: string; keyId: string }) => Promise<boolean>;
  tools: readonly McpToolDefinition[];
  events: readonly McpEventDefinition<unknown, unknown>[];
  logger?: ErrorLogger;
}) {
  const webhookStore = createSqlWebhookSubscriptionStore({
    client: options.db,
    secrets: options.secrets,
    logger: options.logger,
  });

  const authenticate: McpAuthenticate = async (request) => {
    const result = await authenticateApiKey(request, {
      service: 'af-template',
      store: options.keyStore,
    });
    return apiKeyAuthToMcp(result);
  };

  return createMcpHandler({
    name: 'af-template',
    version: '0.1.0',
    authenticate,
    tools: options.tools,
    events: options.events,
    logger: options.logger,
    eventOptions: {
      webhooks: {
        store: webhookStore,
        ttlMs: DEFAULT_EVENT_WEBHOOK_TTL_MS,
        trustedOrigins: ['https://webhooks.example.test:8443'],
        isStillAllowed: async ({ tenantId, keyId }) => {
          if (!keyId) return false;
          return options.isKeyActive({ tenantId, keyId });
        },
      },
    },
  });
}
```

### Settings and options with defaults

| Symbol | Option | Default | Notes |
| --- | --- | --- | --- |
| `eventOptions.webhooks` | `store` | — (required) | Shared `WebhookSubscriptionStore` across all tenants (use `createSqlWebhookSubscriptionStore`) |
| `eventOptions.webhooks` | `isStillAllowed` | — (required) | Called before each webhook delivery with `{ tenantId, subject, keyId, event }`; `createMcpHandler` throws `TypeError` if omitted |
| `eventOptions.webhooks` | `ttlMs` | `3_600_000` (`DEFAULT_EVENT_WEBHOOK_TTL_MS`, 1 hour) | Longest webhook subscription TTL granted in ms |
| `eventOptions.webhooks` | `trustedOrigins` | `undefined` (none) | Exact `scheme://host:port` origins exempt from HTTPS/private-address rules |
| `eventOptions.webhooks` | `resume` | `true` | Takes over stored subscriptions on startup and every quarter of `ttlMs` |
| `createSqlWebhookSubscriptionStore` | `client` | — (required) | `DbClient` (`af_event_webhooks` and `af_event_webhook_deliveries` tables from `coreMigrations`) |
| `createSqlWebhookSubscriptionStore` | `secrets` | — (required) | `SecretStore` used to encrypt and store webhook signing secrets |
| `createSqlWebhookSubscriptionStore` | `logger` | `undefined` | Logs unreadable subscription secrets without blocking other deliveries |
| `createSqlWebhookSubscriptionStore` | `now` | `Date.now` | Clock function returning epoch milliseconds (used by `pruneExpired`, `claimDelivery`, and `completeDelivery`) |

### What changes for users

- Webhook delivery is **off by default** until `eventOptions.webhooks` is configured.
- The secret store must be able to encrypt (OpenBao, or `APP_ENCRYPTION_KEY` / `APP_ENCRYPTION_KEY_FILE` set); without it every subscription is refused with `"Webhook subscriptions are unavailable"`.
- Subscription metadata lives in `af_event_webhooks` while signing secrets are encrypted in `SecretStore`, and expired subscriptions are pruned automatically via `pruneExpired`. `af_event_webhook_deliveries` records which events were delivered; `pruneExpired` removes its rows after 24 hours, except the newest delivered one per subscription.
- When handlers share a claim-capable `WebhookSubscriptionStore` (such as `createSqlWebhookSubscriptionStore`), non-control event deliveries are coordinated with a `60s` claim (`claimDelivery`): an already-delivered event short-circuits to `200`, an active claim returns `503` so the caller retries, a `2xx` response marks delivery complete (`completeDelivery`), and a non-`2xx` response or thrown error releases the claim (`releaseDelivery`). Subscription creation also persists the start cursor via `setStartCursor`. Delivery remains at-least-once across crash-after-send failures, so webhook receivers must deduplicate by `eventId`.
- **Restart and multi-process takeover (`webhooks.resume`, default `true`)**: shortly after a handler is created and every quarter of `ttlMs`, it scans `listByName` for unexpired subscriptions, checks `isStillAllowed` (deleting the subscription on `false` and retrying on the next round on a throw), and takes over delivery from `restartCursor(id)` without requiring a new webhook verification or changing the stored subscription. A takeover that takes longer than 30 seconds is logged and tried again in the next round. With two processes or across a restart, an event that was sent just before a crash before `completeDelivery` completed can be delivered again (at-least-once), so receivers must deduplicate by `eventId`. Set `resume: false` to disable automatic takeover.
- **Renewal at another process**: a renewal without a `cursor` for a stored subscription that this process does not watch runs the same takeover first, also with `resume: false`. The events since the last delivery follow. The takeover uses the key of the renewing caller, so a revoked earlier key loses nothing. When the takeover fails (for example `isStillAllowed` throws), the renewal is answered with an error and the receiver repeats it.
- Before every non-control webhook delivery, `isStillAllowed({ tenantId, subject, keyId, event })` is checked: returning `false` deletes the subscription, audits the denial, and returns `410`; throwing aborts the attempt so delivery can be retried later. For `af_live_*` subscribers, pass `createAfKeysWebhookAllowedCheck(afKeys, { requiredScopes })` from `@agent-fabric/core/auth`, which rechecks `keyId` via `afKeys.introspectByKeyId` (with bounded short-TTL caching), fails closed (`false`) if `keyId` is missing or inactive/revoked/kill-switched, and throws on `unavailable` so delivery is retried.
- Only `https://` public addresses are allowed as webhook targets unless an exact origin is listed in `trustedOrigins`.

### How to go back

- Remove `webhooks` from `eventOptions` to disable web address delivery immediately; existing poll and push stream subscriptions continue to work without changes.
