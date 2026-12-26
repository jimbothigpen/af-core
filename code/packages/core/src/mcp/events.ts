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
import type { McpAuthContext, McpScopeMatcher, McpToolAuditEvent } from './server.js';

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
  runWithAuth<T>(auth: McpAuthContext, fn: () => Promise<T>): Promise<T>;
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

export function createMcpEventsController(options: {
  events: readonly McpEventDefinition<unknown, unknown>[];
  maxSubscriptions?: number;
  scopeMatcher: McpScopeMatcher;
  onAudit: (event: McpToolAuditEvent) => Promise<void>;
}): McpEventsController {
  const authStorage = new AsyncLocalStorage<McpAuthContext>();
  const subscriptions = new Map<string, McpAuthContext>();
  const eventsByName = new Map<string, McpEventDefinition<unknown, unknown>>();

  async function authorize(
    event: McpEventDefinition<unknown, unknown>,
    auth: McpAuthContext | undefined,
  ): Promise<McpAuthContext & { subject: string }> {
    const tenantId = normalizeTenantId(auth?.tenantId ?? DEFAULT_TENANT_ID);
    if (!hasSubject(auth)) {
      const message = 'Event subscriptions require an authenticated subject';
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
      throw new EventsError('forbidden', message);
    }
    const missing = missingScopes(event, auth, options.scopeMatcher);
    if (missing.length > 0) {
      const message = `Missing required scope(s): ${missing.join(', ')}`;
      await options.onAudit({
        tool: event.name,
        subject: auth.subject,
        authMethod: auth.authMethod,
        tenantId,
        scopes: auth.scopes,
        ok: false,
        durationMs: 0,
        outputChars: 0,
        truncated: false,
        error: message,
      });
      throw new EventsError('forbidden', message);
    }
    return { ...auth, tenantId };
  }

  const extension = new EventsExtension({
    ...(options.maxSubscriptions !== undefined && options.maxSubscriptions > 0
      ? { maxSubscriptions: options.maxSubscriptions }
      : {}),
    getPrincipal: () => {
      const auth = authStorage.getStore();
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
        const auth = authStorage.getStore();
        if (options.maxSubscriptions === 0) {
          throw new EventsError('resourceExhausted', 'Subscription limit reached', {
            limit: 'subscriptions',
            max: 0,
          });
        }
        if (ctx.mode !== 'poll') {
          const authorized = await authorize(event, auth);
          subscriptions.set(ctx.subscriptionId, authorized);
          return;
        }
        const tenantId = normalizeTenantId(auth?.tenantId ?? DEFAULT_TENANT_ID);
        if (hasSubject(auth)) {
          subscriptions.set(ctx.subscriptionId, { ...auth, tenantId });
        }
      },
      onUnsubscribe: (ctx) => {
        subscriptions.delete(ctx.subscriptionId);
      },
      check: (ctx: CheckContext, args: Record<string, unknown>, cursor: string | null) => {
        const auth = ctx.mode === 'poll'
          ? authStorage.getStore()
          : subscriptions.get(ctx.subscriptionId);
        if (!auth) {
          throw new EventsError('forbidden', 'Missing subscription authentication context');
        }
        const tenantId = normalizeTenantId(auth.tenantId ?? DEFAULT_TENANT_ID);
        return event.check(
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
      },
    });
  }

  return {
    extension,
    runWithAuth: (auth, fn) => authStorage.run(auth, fn),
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
