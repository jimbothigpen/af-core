/**
 * SEP-3415 MCP Events support for `@agent-fabric/core/mcp`.
 *
 * Wraps `@modelcontextprotocol/server/ext/events`'s `EventsExtension` with:
 * - check-and-cursor-only event definitions (`defineMcpEvent`)
 * - lowercase `thing.happened` event name validation
 * - tenant + subject principal binding (`JSON.stringify([tenantId, subject])`)
 * - per-subscription auth capture in `onSubscribe` (released in `onUnsubscribe`)
 * - per-event scope enforcement on `events/list` and subscribe, with audit logging
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { SqlWebhookSubscriptionRecord, SqlWebhookSubscriptionStore } from './eventWebhooks.js';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  EventsError,
  EventsExtension,
  WEBHOOK_SUBSCRIPTION_ID_HEADER,
  type CheckContext,
  type EventInput,
  type EventResult,
  type WebhookSender,
  type WebhookSubscriptionRecord,
  type WebhookSubscriptionStore,
} from '@modelcontextprotocol/server/ext/events';
import { nodeWebhookSender } from '@modelcontextprotocol/server/ext/events/node';
import { DEFAULT_TENANT_ID, normalizeTenantId } from '../auth/actor.js';
import type { ErrorLogger } from '../ops/errors.js';
import { redactSensitiveFields } from '../ops/logger.js';
import type {
  McpAuthContext,
  McpAuthRejection,
  McpAuthenticate,
  McpScopeMatcher,
  McpToolAuditEvent,
} from './server.js';

export const DEFAULT_EVENT_CHECK_INTERVAL_MS = 2_000;
export const DEFAULT_EVENT_HEARTBEAT_MS = 30_000;
export const DEFAULT_EVENT_RECHECK_AUTH_MS = 60_000;
export const DEFAULT_EVENT_WEBHOOK_TTL_MS = 3_600_000;
const WEBHOOK_RESUME_TIMEOUT_MS = 30_000;
/** Longest delay a Node.js timer takes; a longer one fires at once. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const WEBHOOK_PRUNE_INTERVAL_MS = 3_600_000;

/** Arguments passed to `eventOptions.webhooks.isStillAllowed` before each delivery. */
export interface McpEventWebhookCheckContext {
  tenantId: string;
  subject: string;
  keyId?: string;
  event: string;
}

/** Webhook delivery options for SEP-3415 events. */
export interface McpEventWebhookOptions {
  /** Shared subscription store (one for all tenants). */
  store: WebhookSubscriptionStore;
  /**
   * Checked before each webhook delivery with the subscription's saved
   * `tenantId`, `subject`, `keyId`, and `event`. Returning `false` deletes the
   * subscription and records an audit event; throwing aborts the delivery
   * attempt so it is retried later.
   */
  isStillAllowed: (ctx: McpEventWebhookCheckContext) => boolean | Promise<boolean>;
  /** Longest webhook subscription TTL granted in milliseconds. Defaults to `3600000` (1 hour). */
  ttlMs?: number;
  /** Exact origins (`scheme://host:port`) exempt from https/private-address rules. Defaults to none. */
  trustedOrigins?: readonly string[];
  /** Whether to take over stored subscriptions on startup and every quarter of `ttlMs`. Defaults to `true`. */
  resume?: boolean;
}

/** Stream and subscription options forwarded to `EventsExtension`. */
export interface McpEventOptions {
  /** Interval between push `check` runs in milliseconds. Defaults to `2000`. */
  checkIntervalMs?: number;
  /** Push heartbeat interval in milliseconds. Defaults to `30000`. */
  heartbeatMs?: number;
  /** How long a poll subscription lives without a poll in milliseconds. */
  pollSubscriptionTtlMs?: number;
  /** Maximum number of open subscriptions/listen streams in one process. */
  maxSubscriptions?: number;
  /** Interval between re-authentication checks on open streams in milliseconds. Defaults to `60000`. */
  recheckAuthMs?: number;
  /** Enables SEP-3415 webhook delivery when set. Off by default. */
  webhooks?: McpEventWebhookOptions;
}

const EVENT_NAME_PATTERN = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/;

/** Per-subscription context passed to an event's `check` callback. */
export interface McpEventContext {
  auth: McpAuthContext;
  /** Resolved tenant scope (defaults to `'default'`). */
  tenantId: string;
  subscriptionId: string;
  signal: AbortSignal;
  maxEvents?: number;
}

export type McpEventInput<P = Record<string, unknown>> = EventInput<P>;
export type McpEventResult<P = Record<string, unknown>> = EventResult<P>;

type InferEventArgs<S> = S extends { '~standard': { types?: { output: infer O } } }
  ? O
  : Record<string, unknown>;
type InferEventPayload<S> = S extends { '~standard': { types?: { input: infer I } } }
  ? I
  : Record<string, unknown>;

type RegisterCheckDefinition = Parameters<EventsExtension['registerEvent']>[1];
type StandardSchema = RegisterCheckDefinition['payloadSchema'];

/** A check-and-cursor MCP event definition (SEP-3415). */
export interface McpEventDefinition<
  InputSchema = StandardSchema,
  PayloadSchema = StandardSchema,
> {
  name: string;
  description?: string;
  inputSchema?: InputSchema;
  payloadSchema: PayloadSchema;
  scopes?: readonly string[];
  check: (
    ctx: McpEventContext,
    args: InferEventArgs<InputSchema>,
    cursor: string | null,
  ) => McpEventResult<InferEventPayload<PayloadSchema>> | Promise<McpEventResult<InferEventPayload<PayloadSchema>>>;
}

/**
 * Validates and defines a check-and-cursor MCP event.
 *
 * Only `check` events with cursor support are allowed (`emitOnly` is rejected).
 * Event names must be lowercase in `thing.happened` form.
 */
export function defineMcpEvent<
  InputSchema = StandardSchema,
  PayloadSchema = StandardSchema,
>(
  definition: McpEventDefinition<InputSchema, PayloadSchema>,
): McpEventDefinition<InputSchema, PayloadSchema> {
  if (typeof definition.name !== 'string' || !EVENT_NAME_PATTERN.test(definition.name)) {
    throw new TypeError(
      `Invalid MCP event name ${JSON.stringify(definition.name)}: must be lowercase in thing.happened form`,
    );
  }
  const raw = definition as unknown as Record<string, unknown>;
  if (
    raw.emitOnly !== undefined
    || raw.match !== undefined
    || raw.transform !== undefined
    || raw.replay !== undefined
  ) {
    throw new TypeError(
      `MCP event ${JSON.stringify(definition.name)} must use check() with a cursor; emitOnly is not supported`,
    );
  }
  if (typeof definition.check !== 'function') {
    throw new TypeError(`MCP event ${JSON.stringify(definition.name)} must provide a check() function`);
  }
  if (!definition.payloadSchema || typeof definition.payloadSchema !== 'object') {
    throw new TypeError(`MCP event ${JSON.stringify(definition.name)} must provide a payloadSchema`);
  }
  return definition;
}

export interface McpEventsController {
  readonly extension: EventsExtension;
  runWithAuth<T>(auth: McpAuthContext, fn: () => Promise<T>, request?: Request, internal?: boolean): Promise<T>;
  installEventsAuthMiddleware(server: McpServer, auth: McpAuthContext): void;
  getInternalAuth(request: Request): McpAuthContext | undefined;
  startWebhookResume(handler: (request: Request) => Promise<Response>, isEnabled: () => boolean): void;
  /** Stops the resume timers and resolves when the running resume round has ended. */
  close(): Promise<void>;
}

function hasSubject(auth: McpAuthContext | undefined): auth is McpAuthContext & { subject: string } {
  return typeof auth?.subject === 'string' && auth.subject.length > 0;
}

function formatPrincipal(auth: McpAuthContext): string {
  const tenantId = normalizeTenantId(auth.tenantId ?? DEFAULT_TENANT_ID);
  return JSON.stringify([tenantId, auth.subject]);
}

function parsePrincipalAuth(principal: string | null): McpAuthContext | undefined {
  if (!principal) return undefined;
  try {
    const parsed: unknown = JSON.parse(principal);
    if (Array.isArray(parsed)) {
      const tenantId = typeof parsed[0] === 'string' && parsed[0].length > 0
        ? normalizeTenantId(parsed[0])
        : DEFAULT_TENANT_ID;
      const subject = typeof parsed[1] === 'string' && parsed[1].length > 0
        ? parsed[1]
        : undefined;
      if (subject) {
        return { subject, tenantId, scopes: [] };
      }
    }
  } catch {
    // Ignore malformed principal.
  }
  return undefined;
}

function missingScopes(
  event: McpEventDefinition<unknown, unknown>,
  auth: McpAuthContext,
  scopeMatcher: McpScopeMatcher,
): string[] {
  return (event.scopes ?? []).filter((scope) => !scopeMatcher(auth.scopes, scope, auth));
}

interface StoredAuthRequest {
  auth: McpAuthContext;
  /** Headers of the request that opened the stream, without those of its body. */
  headers: Headers;
  requestUrl: string;
  internal?: boolean;
  /** Set for a webhook renewal without a cursor: the stored subscription that this process has to take over first. */
  renewal?: { record?: WebhookSubscriptionRecord };
}

interface StoredSubscription extends StoredAuthRequest {
  webhook: boolean;
  lastAuthCheckAt: number;
}

function isAuthRejectionResult(value: McpAuthContext | McpAuthRejection): value is McpAuthRejection {
  return typeof (value as McpAuthRejection).reject === 'object' && (value as McpAuthRejection).reject !== null;
}

export function createMcpEventsController(options: {
  events: readonly McpEventDefinition<unknown, unknown>[];
  maxSubscriptions?: number;
  eventOptions?: McpEventOptions;
  authenticate?: McpAuthenticate;
  logger?: ErrorLogger;
  scopeMatcher: McpScopeMatcher;
  onAudit: (event: McpToolAuditEvent) => Promise<void>;
}): McpEventsController {
  const authStorage = new AsyncLocalStorage<StoredAuthRequest>();
  const subscriptions = new Map<string, StoredSubscription>();
  const eventsByName = new Map<string, McpEventDefinition<unknown, unknown>>();
  /** Requests made by core itself for a takeover. Nobody outside can add one. */
  const internalAuths = new WeakMap<Request, McpAuthContext>();

  async function auditForbidden(
    event: McpEventDefinition<unknown, unknown>,
    auth: McpAuthContext | undefined,
    tenantId: string,
    message: string,
  ): Promise<void> {
    await options.onAudit({
      tool: event.name,
      subject: auth?.subject,
      authMethod: auth?.authMethod,
      tenantId,
      scopes: auth?.scopes ?? [],
      ok: false,
      durationMs: 0,
      outputChars: 0,
      truncated: false,
      error: message,
    });
  }

  async function authorize(
    event: McpEventDefinition<unknown, unknown>,
    auth: McpAuthContext | undefined,
  ): Promise<McpAuthContext & { subject: string; tenantId: string }> {
    const tenantId = normalizeTenantId(auth?.tenantId ?? DEFAULT_TENANT_ID);
    if (!hasSubject(auth)) {
      const message = 'Event subscriptions require an authenticated subject';
      await auditForbidden(event, auth, tenantId, message);
      throw new EventsError('forbidden', message);
    }
    const missing = missingScopes(event, auth, options.scopeMatcher);
    if (missing.length > 0) {
      const message = `Missing required scope(s): ${missing.join(', ')}`;
      await auditForbidden(event, auth, tenantId, message);
      throw new EventsError('forbidden', message);
    }
    return { ...auth, tenantId };
  }

  const checkIntervalMs = options.eventOptions?.checkIntervalMs ?? DEFAULT_EVENT_CHECK_INTERVAL_MS;
  const heartbeatMs = options.eventOptions?.heartbeatMs ?? DEFAULT_EVENT_HEARTBEAT_MS;
  const pollSubscriptionTtlMs = options.eventOptions?.pollSubscriptionTtlMs;
  const maxSubscriptions = options.eventOptions?.maxSubscriptions ?? options.maxSubscriptions;
  const recheckAuthMs = options.eventOptions?.recheckAuthMs ?? DEFAULT_EVENT_RECHECK_AUTH_MS;
  const webhooks = options.eventOptions?.webhooks;
  if (webhooks !== undefined) {
    const store = webhooks?.store as Partial<WebhookSubscriptionStore> | undefined;
    if (!store || (['get', 'put', 'delete', 'listByName'] as const).some((name) => typeof store[name] !== 'function')) {
      throw new TypeError('eventOptions.webhooks.store is required');
    }
    if (typeof webhooks.isStillAllowed !== 'function') {
      throw new TypeError('eventOptions.webhooks.isStillAllowed is required when webhooks are enabled');
    }
  }

  /** Callers see a neutral text when the store fails; the cause is logged. */
  function storeFailed(operation: string, err: unknown): Error {
    try {
      options.logger?.error('MCP webhook store failed', { operation, error: redactSensitiveFields(err) });
    } catch {
      // Never let logger failures replace the neutral error.
    }
    return new Error('Webhook subscriptions are unavailable');
  }

  type DeliveryStore = WebhookSubscriptionStore & Partial<Pick<SqlWebhookSubscriptionStore,
    'claimDelivery' | 'completeDelivery' | 'releaseDelivery' | 'setStartCursor' | 'restartCursor'>>;

  function neutralStore(store: DeliveryStore): DeliveryStore {
    const guard = async <T>(operation: string, run: () => Promise<T> | T): Promise<T> => {
      try {
        return await run();
      } catch (err) {
        throw storeFailed(operation, err);
      }
    };
    return {
      ...(store.claimDelivery ? {
        claimDelivery: (...args: Parameters<SqlWebhookSubscriptionStore['claimDelivery']>) =>
          guard('claimDelivery', () => store.claimDelivery!(...args)),
      } : {}),
      ...(store.completeDelivery ? {
        completeDelivery: (...args: Parameters<SqlWebhookSubscriptionStore['completeDelivery']>) =>
          guard('completeDelivery', () => store.completeDelivery!(...args)),
      } : {}),
      ...(store.releaseDelivery ? {
        releaseDelivery: (...args: Parameters<SqlWebhookSubscriptionStore['releaseDelivery']>) =>
          guard('releaseDelivery', () => store.releaseDelivery!(...args)),
      } : {}),
      ...(store.setStartCursor ? {
        setStartCursor: (...args: Parameters<SqlWebhookSubscriptionStore['setStartCursor']>) =>
          guard('setStartCursor', () => store.setStartCursor!(...args)),
      } : {}),
      ...(store.restartCursor ? {
        restartCursor: (...args: Parameters<SqlWebhookSubscriptionStore['restartCursor']>) =>
          guard('restartCursor', () => store.restartCursor!(...args)),
      } : {}),
      get: async (id) => {
        const record = await guard('get', () => store.get(id));
        const renewal = authStorage.getStore()?.renewal;
        if (renewal && record && record.expiresAt > Date.now() && !subscriptions.has(id)) {
          // Renewed here, watched elsewhere: going on would start "from now" and lose the events since the last
          // delivery. The library reads the record before it changes anything, so the request can start again.
          renewal.record = record;
          throw new Error('Webhook subscriptions are unavailable');
        }
        return record;
      },
      put: (record) => guard('put', async () => {
        const storedCtx = authStorage.getStore();
        if (storedCtx?.internal) {
          // A takeover writes nothing: the row may have been renewed, given a new secret or deleted meanwhile.
          if (!(await store.get(record.id))) throw new Error('Webhook subscription ended during its takeover');
          return;
        }
        const storedAuth = storedCtx?.auth;
        let keyId = (record as SqlWebhookSubscriptionRecord).keyId;
        if (storedAuth !== undefined) {
          keyId = storedAuth.keyId;
        } else if (keyId === undefined) {
          keyId = (await store.get(record.id) as SqlWebhookSubscriptionRecord | undefined)?.keyId;
        }
        // A renewal without a key id must not keep the id of the earlier key.
        return store.put({ ...record, keyId } as SqlWebhookSubscriptionRecord);
      }),
      delete: (id) => guard('delete', () => store.delete(id)),
      async *listByName(name) {
        try {
          yield* store.listByName(name);
        } catch (err) {
          throw storeFailed('listByName', err);
        }
      },
    };
  }

  /** The type of a control message; `undefined` for an event, whatever its fields say. */
  function webhookControlType(body: string): string | undefined {
    try {
      const parsed = JSON.parse(body) as { type?: unknown; eventId?: unknown };
      return parsed?.eventId === undefined && typeof parsed?.type === 'string' ? parsed.type : undefined;
    } catch {
      return undefined;
    }
  }

  function extractWebhookSubscriptionMeta(
    rawRecord: WebhookSubscriptionRecord,
  ): { tenantId: string; subject: string; keyId: string | undefined } {
    const record = rawRecord as SqlWebhookSubscriptionRecord;
    const parsedPrincipal = parsePrincipalAuth(record.principal);
    const tenantId = normalizeTenantId(record.tenantId ?? parsedPrincipal?.tenantId ?? DEFAULT_TENANT_ID);
    const subject = record.subject ?? parsedPrincipal?.subject ?? '';
    return { tenantId, subject, keyId: record.keyId };
  }

  async function revokeDisallowedWebhookSubscription(
    store: DeliveryStore,
    subscriptionId: string,
    eventName: string,
    meta: { tenantId: string; subject: string },
  ): Promise<void> {
    await store.delete(subscriptionId);
    subscriptions.delete(subscriptionId);
    await options.onAudit({
      tool: eventName,
      ...(meta.subject ? { subject: meta.subject } : {}),
      tenantId: meta.tenantId,
      scopes: [],
      ok: false,
      durationMs: 0,
      outputChars: 0,
      truncated: false,
      error: 'Webhook subscription key or scope is no longer allowed',
    });
  }

  const baseWebhookSender = nodeWebhookSender();
  const deliveryOwner = randomUUID();
  function guardedWebhookSender(
    store: DeliveryStore,
    isStillAllowed: NonNullable<McpEventWebhookOptions['isStillAllowed']>,
  ): WebhookSender {
    return async (request) => {
      // `terminated` carries only the reason and is sent after the subscription was deleted.
      if (['verification', 'terminated'].includes(webhookControlType(request.body) ?? '')) {
        return baseWebhookSender(request);
      }
      const subscriptionId = request.headers[WEBHOOK_SUBSCRIPTION_ID_HEADER];
      if (subscriptionId) {
        const record = await store.get(subscriptionId);
        if (!record) {
          return { status: 410, body: '' };
        }
        const { tenantId, subject, keyId } = extractWebhookSubscriptionMeta(record);
        const event = record.name;

        const allowed = await isStillAllowed({ tenantId, subject, keyId, event });
        if (!allowed) {
          await revokeDisallowedWebhookSubscription(store, subscriptionId, event, { tenantId, subject });
          return { status: 410, body: '' };
        }
        if (store.claimDelivery && webhookControlType(request.body) === undefined) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(request.body);
          } catch {
            parsed = undefined;
          }
          const message = typeof parsed === 'object' && parsed !== null
            ? parsed as { eventId?: unknown; cursor?: unknown }
            : undefined;
          if (typeof message?.eventId === 'string') {
            const eventId = message.eventId;
            const cursor = typeof message.cursor === 'string' ? message.cursor : null;
            const claim = await store.claimDelivery(subscriptionId, eventId, cursor, deliveryOwner, 60_000);
            if (claim === 'delivered') return { status: 200, body: '' };
            if (claim === 'busy') return { status: 503, body: '' };
            let response: Awaited<ReturnType<WebhookSender>>;
            try {
              response = await baseWebhookSender(request);
            } catch (error) {
              await store.releaseDelivery?.(subscriptionId, eventId, deliveryOwner).catch(() => undefined);
              throw error;
            }
            if ('status' in response && response.status >= 200 && response.status < 300) {
              await store.completeDelivery?.(subscriptionId, eventId).catch(() => undefined); // logged; the event did arrive
            } else {
              await store.releaseDelivery?.(subscriptionId, eventId, deliveryOwner).catch(() => undefined);
            }
            return response;
          }
        }
      }
      return baseWebhookSender(request);
    };
  }

  let lastWebhookPruneAt: number | undefined;
  function maybePruneExpiredWebhooks(): void {
    if (!webhooks) return;
    const pruneExpired = (webhooks.store as { pruneExpired?: (beforeMs?: number) => Promise<number> }).pruneExpired;
    if (typeof pruneExpired !== 'function') return;
    const now = Date.now();
    if (lastWebhookPruneAt !== undefined && now - lastWebhookPruneAt < WEBHOOK_PRUNE_INTERVAL_MS) {
      return;
    }
    lastWebhookPruneAt = now;
    void Promise.resolve(pruneExpired.call(webhooks.store, now - WEBHOOK_PRUNE_INTERVAL_MS)).catch((err) => {
      try {
        options.logger?.error('MCP webhook pruneExpired failed', {
          error: redactSensitiveFields(err),
        });
      } catch {
        // Never let logger failures affect event delivery.
      }
    });
  }

  async function recheckSubscriptionAuth(
    event: McpEventDefinition<unknown, unknown>,
    subscriptionId: string,
    entry: StoredSubscription,
  ): Promise<McpAuthContext> {
    if (!options.authenticate) return entry.auth;
    const now = Date.now();
    if (now - entry.lastAuthCheckAt < recheckAuthMs) return entry.auth;

    const recheckRequest = new Request(entry.requestUrl, { method: 'POST', headers: entry.headers });
    const previousTenantId = normalizeTenantId(entry.auth.tenantId ?? DEFAULT_TENANT_ID);

    let authResult: McpAuthContext | McpAuthRejection | null;
    try {
      authResult = await options.authenticate(recheckRequest);
      if (authResult && isAuthRejectionResult(authResult)
        && (authResult.reject.status === 429 || authResult.reject.status >= 500)) {
        // The credential could not be checked; that is not a refusal.
        throw new Error(`Authentication unavailable (${authResult.reject.status})`);
      }
    } catch (err) {
      try {
        options.logger?.error('MCP event auth recheck failed', {
          event: event.name,
          subscriptionId,
          tenantId: previousTenantId,
          error: redactSensitiveFields(err),
        });
      } catch {
        // Never let logger failures break the open stream during transient auth outages.
      }
      entry.lastAuthCheckAt = now;
      return entry.auth;
    }

    if (!authResult || isAuthRejectionResult(authResult)) {
      const message = 'Subscription authentication is no longer valid';
      await auditForbidden(event, entry.auth, previousTenantId, message);
      throw new EventsError('forbidden', message);
    }

    const authorized = await authorize(event, authResult);
    if (authorized.tenantId !== previousTenantId || authorized.subject !== entry.auth.subject) {
      const message = 'Subscription owner changed';
      await auditForbidden(event, entry.auth, previousTenantId, message);
      throw new EventsError('forbidden', message);
    }

    entry.lastAuthCheckAt = now;
    entry.auth = authorized;
    return authorized;
  }

  const guardedStore = webhooks !== undefined ? neutralStore(webhooks.store) : undefined;
  const extension = new EventsExtension({
    checkIntervalMs,
    heartbeatMs,
    ...(pollSubscriptionTtlMs !== undefined ? { pollSubscriptionTtlMs } : {}),
    ...(maxSubscriptions !== undefined && maxSubscriptions > 0
      ? { maxSubscriptions }
      : {}),
    ...(webhooks !== undefined && guardedStore !== undefined
      ? {
        webhookTtlMs: webhooks.ttlMs ?? DEFAULT_EVENT_WEBHOOK_TTL_MS,
        webhookSender: guardedWebhookSender(guardedStore, webhooks.isStillAllowed),
        webhookStore: guardedStore,
        ...(webhooks.trustedOrigins !== undefined ? { trustedOrigins: webhooks.trustedOrigins } : {}),
      }
      : {}),
    ...(options.logger
      ? {
        onerror: (error) => {
          options.logger!.error('MCP events error', { error: redactSensitiveFields(error) });
        },
      }
      : {}),
    getPrincipal: () => {
      const auth = authStorage.getStore()?.auth;
      return hasSubject(auth) ? formatPrincipal(auth) : null;
    },
  });

  for (const event of options.events) {
    // Re-validate in case a caller passed a plain object without defineMcpEvent.
    defineMcpEvent(event);
    if (eventsByName.has(event.name)) {
      throw new Error(`Duplicate MCP event name ${JSON.stringify(event.name)}`);
    }
    eventsByName.set(event.name, event);

    extension.registerEvent<StandardSchema, StandardSchema>(event.name, {
      description: event.description,
      inputSchema: event.inputSchema as StandardSchema | undefined,
      payloadSchema: event.payloadSchema as StandardSchema,
      onSubscribe: async (ctx) => {
        const stored = authStorage.getStore();
        const auth = stored?.auth;
        const headers = stored?.headers ?? new Headers();
        const requestUrl = stored?.requestUrl ?? 'http://localhost/mcp';
        if (maxSubscriptions === 0) {
          throw new EventsError('resourceExhausted', 'Subscription limit reached', {
            limit: 'subscriptions',
            max: 0,
          });
        }
        if (ctx.mode !== 'poll') {
          const authorized = await authorize(event, auth);
          subscriptions.set(ctx.subscriptionId, {
            auth: authorized,
            headers,
            requestUrl,
            webhook: ctx.mode === 'webhook',
            lastAuthCheckAt: Date.now(),
          });
          return;
        }
        const tenantId = normalizeTenantId(auth?.tenantId ?? DEFAULT_TENANT_ID);
        if (hasSubject(auth)) {
          subscriptions.set(ctx.subscriptionId, {
            auth: { ...auth, tenantId },
            headers,
            requestUrl,
            webhook: false,
            lastAuthCheckAt: Date.now(),
          });
        }
      },
      onUnsubscribe: (ctx) => {
        subscriptions.delete(ctx.subscriptionId);
      },
      check: async (ctx: CheckContext, args: Record<string, unknown>, cursor: string | null) => {
        let auth: McpAuthContext | undefined;
        if (ctx.mode === 'poll') {
          auth = authStorage.getStore()?.auth;
        } else if (ctx.mode === 'webhook') {
          const entry = subscriptions.get(ctx.subscriptionId);
          // The first check of a renewal can run before the renewal is answered.
          auth = entry?.auth ?? authStorage.getStore()?.auth ?? parsePrincipalAuth(ctx.principal);
        } else {
          const entry = subscriptions.get(ctx.subscriptionId);
          if (entry) {
            auth = await recheckSubscriptionAuth(event, ctx.subscriptionId, entry);
          }
        }
        if (!auth) {
          throw new EventsError('forbidden', 'Missing subscription authentication context');
        }
        const tenantId = normalizeTenantId(auth.tenantId ?? DEFAULT_TENANT_ID);
        try {
          const result = await event.check(
            {
              auth: { ...auth, tenantId },
              tenantId,
              subscriptionId: ctx.subscriptionId,
              signal: ctx.signal,
              maxEvents: ctx.maxEvents,
            },
            args,
            cursor,
          );
          if (ctx.mode === 'webhook' && result.events.length > 0) {
            maybePruneExpiredWebhooks();
          }
          return result;
        } catch (err) {
          if (err instanceof EventsError) throw err;
          try {
            options.logger?.error('MCP event check failed', {
              event: event.name,
              subscriptionId: ctx.subscriptionId,
              tenantId,
              mode: ctx.mode,
              error: redactSensitiveFields(err),
            });
          } catch {
            // Never let logger failures replace the neutral client error.
          }
          throw new Error('Event check failed');
        }
      },
    });
  }

  function logResumeFault(message: string, context: Record<string, unknown>): void {
    try {
      options.logger?.error(message, context);
    } catch {
      // Never let logger failures abort the resume round.
    }
  }

  let mcpHandler: ((request: Request) => Promise<Response>) | undefined;
  let resumeStarted = false;
  let resuming = false;
  let initialTimer: ReturnType<typeof setTimeout> | undefined;
  let intervalTimer: ReturnType<typeof setInterval> | undefined;
  let resumeRound: Promise<void> = Promise.resolve();
  let closed: Promise<void> | undefined;

  async function resumeSubscription(
    handler: (request: Request) => Promise<Response>,
    event: McpEventDefinition<unknown, unknown>,
    record: WebhookSubscriptionRecord,
  ): Promise<void> {
    if (!webhooks || !guardedStore) return;
    if (record.expiresAt <= Date.now()) return;
    if (subscriptions.has(record.id)) return;

    const { tenantId, subject, keyId } = extractWebhookSubscriptionMeta(record);

    let allowed: boolean;
    try {
      allowed = await webhooks.isStillAllowed({ tenantId, subject, keyId, event: event.name });
    } catch (err) {
      logResumeFault('MCP webhook resume isStillAllowed failed', {
        event: event.name,
        subscriptionId: record.id,
        tenantId,
        error: redactSensitiveFields(err),
      });
      return;
    }

    if (!allowed) {
      await revokeDisallowedWebhookSubscription(guardedStore, record.id, event.name, { tenantId, subject });
      return;
    }

    const cursor = (await guardedStore.restartCursor?.(record.id)) ?? null;
    const internalAuth: McpAuthContext = {
      ...(subject ? { subject } : {}),
      tenantId,
      ...(keyId !== undefined ? { keyId } : {}),
      scopes: [...(event.scopes ?? [])],
    };

    const request = new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'events/subscribe',
        'mcp-name': record.name,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `resume-${randomUUID()}`,
        method: 'events/subscribe',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
          name: record.name,
          arguments: record.arguments ?? {},
          cursor,
          delivery: {
            mode: 'webhook',
            url: record.url,
            secret: record.secret,
          },
        },
      }),
    });
    internalAuths.set(request, internalAuth);

    const response = await handler(request);
    const responseText = await response.text().catch(() => '');
    if (!response.ok) {
      throw new Error(`Webhook resume subscribe failed with status ${response.status}: ${responseText}`);
    }
    if (responseText) {
      let parsed: { error?: { message?: string } } | undefined;
      try {
        parsed = JSON.parse(responseText) as { error?: { message?: string } };
      } catch {
        parsed = undefined;
      }
      if (parsed?.error) {
        throw new Error(`Webhook resume subscribe failed: ${parsed.error.message ?? 'JSON-RPC error'}`);
      }
    }
  }

  /** One subscription that hangs must not hold up the others or the later rounds. */
  async function withinResumeTimeout(run: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        run,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Webhook takeover timed out after ${WEBHOOK_RESUME_TIMEOUT_MS} ms`)),
            WEBHOOK_RESUME_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Runs a subscribe request without a cursor; a stored subscription that this process does not watch is taken over first. */
  async function renewAfterTakeover<T>(event: McpEventDefinition<unknown, unknown>, run: () => Promise<T>): Promise<T> {
    const stored = authStorage.getStore();
    if (!stored || stored.internal || !mcpHandler) return run();
    const renewal: NonNullable<StoredAuthRequest['renewal']> = {};
    const attempt = () => authStorage.run({ ...stored, renewal }, run);
    try {
      return await attempt();
    } catch (error) {
      const { record } = renewal;
      if (!record) throw error;
      try {
        // The caller of this renewal owns the subscription, perhaps with a new key: the old one, which may be
        // revoked, must not decide about the takeover or about the deliveries that follow it.
        await guardedStore?.put(record);
        await withinResumeTimeout(resumeSubscription(mcpHandler, event, { ...record, keyId: stored.auth.keyId } as SqlWebhookSubscriptionRecord));
      } catch (err) {
        logResumeFault('MCP webhook takeover before a renewal failed', {
          event: event.name,
          subscriptionId: record.id,
          error: redactSensitiveFields(err),
        });
        throw error;
      }
      // Without a takeover this is refused again: the receiver repeats its renewal, and nothing is lost.
      return attempt();
    }
  }

  async function runResumeRound(
    handler: (request: Request) => Promise<Response>,
    isEnabled: () => boolean,
  ): Promise<void> {
    if (!webhooks || !guardedStore || resuming || !isEnabled()) return;
    resuming = true;
    const known = [...subscriptions].filter(([, entry]) => entry.webhook).map(([id]) => id);
    const stored = new Set<string>();
    let listedAll = true;
    try {
      for (const event of options.events) {
        try {
          for await (const record of guardedStore.listByName(event.name)) {
            stored.add(record.id);
            try {
              await withinResumeTimeout(resumeSubscription(handler, event, record));
            } catch (err) {
              logResumeFault('MCP webhook resume failed', {
                event: event.name,
                subscriptionId: record.id,
                error: redactSensitiveFields(err),
              });
            }
          }
        } catch (err) {
          listedAll = false;
          logResumeFault('MCP webhook resume listByName failed', {
            event: event.name,
            error: redactSensitiveFields(err),
          });
        }
      }
      if (listedAll) {
        // Ended by another process: forget it, so that a new subscription with the same id is taken over again.
        for (const id of known) if (!stored.has(id)) subscriptions.delete(id);
      }
    } finally {
      resuming = false;
    }
  }

  return {
    extension,
    runWithAuth: (auth, fn, request, internal) => {
      const headers = new Headers(request?.headers);
      for (const name of ['content-length', 'content-type', 'content-encoding', 'transfer-encoding']) headers.delete(name);
      return authStorage.run({ auth, headers, requestUrl: request?.url ?? 'http://localhost/mcp', internal }, fn);
    },
    getInternalAuth: (request) => internalAuths.get(request),
    startWebhookResume: (handler, isEnabled) => {
      mcpHandler = handler;
      if (resumeStarted || !webhooks || webhooks.resume === false || !guardedStore) return;
      resumeStarted = true;
      const ttlMs = webhooks.ttlMs ?? DEFAULT_EVENT_WEBHOOK_TTL_MS;
      const intervalMs = Math.min(Math.max(1, Math.floor(ttlMs / 4)), MAX_TIMER_DELAY_MS);
      const startRound = () => {
        // A skipped tick must not replace the round that close() has to wait for.
        if (closed || resuming) return;
        resumeRound = runResumeRound(handler, isEnabled).catch((err) => {
          logResumeFault('MCP webhook resume round failed', { error: redactSensitiveFields(err) });
        });
      };
      initialTimer = setTimeout(startRound, 200);
      initialTimer.unref?.();
      intervalTimer = setInterval(startRound, intervalMs);
      intervalTimer.unref?.();
    },
    close: () => {
      clearTimeout(initialTimer);
      clearInterval(intervalTimer);
      closed ??= resumeRound;
      return closed;
    },
    installEventsAuthMiddleware: (server, auth) => {
      server.server.use('events/list', async (request, ctx, next) => {
        const result = await next(request, ctx) as {
          events: Array<{ name: string }>;
          nextCursor?: string;
        };
        if (!hasSubject(auth)) {
          return { ...result, events: [] };
        }
        return {
          ...result,
          events: result.events.filter((descriptor) => {
            const event = eventsByName.get(descriptor.name);
            if (!event) return false;
            return missingScopes(event, auth, options.scopeMatcher).length === 0;
          }),
        };
      });
      const authorizeEventRequest: Parameters<McpServer['server']['use']>[1] = async (
        request,
        ctx,
        next,
      ) => {
        const params = (request as { params?: unknown }).params;
        const name = params && typeof params === 'object'
          ? (params as { name?: unknown }).name
          : undefined;
        const event = typeof name === 'string' ? eventsByName.get(name) : undefined;
        if (!event) return next(request, ctx);
        const authorized = await authorize(event, auth);
        const mode = (params as { delivery?: { mode?: unknown } }).delivery?.mode;
        const result = mode === 'webhook' && ((params as { cursor?: unknown }).cursor ?? null) === null
          ? await renewAfterTakeover(event, () => next(request, ctx))
          : await next(request, ctx);
        // A renewal does not run onSubscribe, and it may reach another process than the first request.
        const id = (result as { id?: unknown } | undefined)?.id;
        if (mode === 'webhook' && typeof id === 'string') {
          const cursor = (result as { cursor?: unknown }).cursor;
          if (typeof cursor === 'string') await guardedStore?.setStartCursor?.(id, cursor);
          const stored = authStorage.getStore();
          subscriptions.set(id, {
            auth: authorized,
            headers: stored?.headers ?? new Headers(),
            requestUrl: stored?.requestUrl ?? 'http://localhost/mcp',
            webhook: true,
            lastAuthCheckAt: Date.now(),
          });
        }
        return result;
      };
      server.server.use('events/poll', authorizeEventRequest);
      server.server.use('events/subscribe', authorizeEventRequest);
    },
  };
}
