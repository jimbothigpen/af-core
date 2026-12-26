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
import type { McpServer } from '@modelcontextprotocol/server';
import {
  EventsError,
  EventsExtension,
  type CheckContext,
  type EventInput,
  type EventResult,
} from '@modelcontextprotocol/server/ext/events';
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
  runWithAuth<T>(auth: McpAuthContext, fn: () => Promise<T>, request?: Request): Promise<T>;
  installEventsAuthMiddleware(server: McpServer, auth: McpAuthContext): void;
}

function hasSubject(auth: McpAuthContext | undefined): auth is McpAuthContext & { subject: string } {
  return typeof auth?.subject === 'string' && auth.subject.length > 0;
}

function formatPrincipal(auth: McpAuthContext): string {
  const tenantId = normalizeTenantId(auth.tenantId ?? DEFAULT_TENANT_ID);
  return JSON.stringify([tenantId, auth.subject]);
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
}

interface StoredSubscription extends StoredAuthRequest {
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

  const extension = new EventsExtension({
    checkIntervalMs,
    heartbeatMs,
    ...(pollSubscriptionTtlMs !== undefined ? { pollSubscriptionTtlMs } : {}),
    ...(maxSubscriptions !== undefined && maxSubscriptions > 0
      ? { maxSubscriptions }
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
          return await event.check(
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

  return {
    extension,
    runWithAuth: (auth, fn, request) => {
      const headers = new Headers(request?.headers);
      for (const name of ['content-length', 'content-type', 'content-encoding', 'transfer-encoding']) headers.delete(name);
      return authStorage.run({ auth, headers, requestUrl: request?.url ?? 'http://localhost/mcp' }, fn);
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
      server.server.use('events/poll', async (request, ctx, next) => {
        const params = (request as { params?: unknown }).params;
        const name = params && typeof params === 'object'
          ? (params as { name?: unknown }).name
          : undefined;
        const event = typeof name === 'string' ? eventsByName.get(name) : undefined;
        if (event) {
          await authorize(event, auth);
        }
        return next(request, ctx);
      });
    },
  };
}
