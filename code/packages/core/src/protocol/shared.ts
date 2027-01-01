import { randomUUID } from 'node:crypto';
import type { AsyncRateLimiter } from '../cache/rateLimit.js';
import { DEFAULT_TENANT_ID, normalizeTenantId } from '../auth/actor.js';
import { defaultScopeMatcher } from '../mcp/server.js';
import { DEFAULT_MAX_JSON_BYTES, parseJsonBody } from '../ops/bodyLimit.js';
import { apiError, publicError, type ErrorLogger } from '../ops/errors.js';
import { createLogger, redactSensitiveFields } from '../ops/logger.js';
import { isPublicError } from '../ops/publicErrorMark.js';

/** What the handlers read of a caller. Services may return a richer actor; callbacks receive it unchanged. */
export interface ProtocolActor {
  subject?: string | null;
  tenantId?: string | null;
  authMethod?: string;
  roles?: readonly string[];
  scopes?: readonly string[];
}

export type ProtocolAction = 'chat.completions' | 'models.list' | 'agui.discover' | 'agui.run';

export interface ProtocolAuditEvent {
  action: ProtocolAction;
  ok: boolean;
  status: number;
  subject?: string;
  authMethod?: string;
  tenantId: string;
  durationMs: number;
  /** Error code of a refusal or failure; `aborted` when the client left a stream. */
  error?: string;
}

export interface ProtocolRateLimit<A extends ProtocolActor> {
  limiter: AsyncRateLimiter;
  limit: number;
  windowMs: number;
  /** Bucket of a caller; defaults to tenant and subject. */
  key?: (actor: A, request: Request) => string;
}

export interface ProtocolHandlerOptions<A extends ProtocolActor = ProtocolActor> {
  /**
   * The actor behind the request, `null` without a credential, or the refusal
   * `Response` to send as it is (the shape of `authenticateActor`).
   */
  authenticate: (request: Request) => A | Response | null | Promise<A | Response | null>;
  /**
   * Rights an API key needs (all of them; `admin`, `*` and the role `admin` cover any).
   * A browser session (no credential header, no scopes) is not asked for them.
   */
  requiredScopes?: readonly string[];
  /** Applied per caller after authentication; off when omitted. */
  rateLimit?: ProtocolRateLimit<A>;
  /** Called once per request (anonymous AG-UI discovery excepted). A failure is logged, not answered. */
  audit?: (event: ProtocolAuditEvent) => void | Promise<void>;
  /** Maximum JSON body size; defaults to 1 MiB. */
  maxBodyBytes?: number;
  logger?: ErrorLogger;
}

export interface ProtocolContext<A extends ProtocolActor = ProtocolActor> {
  actor: A;
  /** The request; its body has been read. */
  request: Request;
  /** Aborted when the client goes away. */
  signal: AbortSignal;
}

export type ProtocolHandler = (request: Request) => Promise<Response>;

/** One request's audit and error state. */
export interface ProtocolCall<A extends ProtocolActor> {
  logger: ErrorLogger;
  actor?: A;
  /** Writes the audit event; only the first call counts. */
  finish: (ok: boolean, status: number, error?: string) => Promise<void>;
  /** Audits and answers a refusal. */
  refuse: (response: Response) => Promise<Response>;
  /** Audits and answers a thrown value as a safe error. */
  fail: (error: unknown) => Promise<Response>;
  /** Authenticates, checks rights and the rate limit; a `Response` is the refusal. */
  admit: () => Promise<A | Response>;
  readJson: () => Promise<unknown>;
}

export function startCall<A extends ProtocolActor>(
  action: ProtocolAction,
  request: Request,
  options: ProtocolHandlerOptions<A>,
): ProtocolCall<A> {
  const startedAt = Date.now();
  const logger = options.logger ?? createLogger('af-protocol');
  let audited = false;

  const call: ProtocolCall<A> = {
    logger,
    async finish(ok, status, error) {
      if (audited) return;
      audited = true;
      const actor = call.actor;
      try {
        await options.audit?.({
          action,
          ok,
          status,
          ...(actor?.subject ? { subject: actor.subject } : {}),
          ...(actor?.authMethod ? { authMethod: actor.authMethod } : {}),
          tenantId: actor ? normalizeTenantId(actor.tenantId) : DEFAULT_TENANT_ID,
          durationMs: Date.now() - startedAt,
          ...(error ? { error } : {}),
        });
      } catch (err) {
        logger.error('Protocol audit hook failed', { error: redactSensitiveFields(err) });
      }
    },
    async refuse(response) {
      await call.finish(false, response.status);
      return response;
    },
    async fail(error) {
      const response = publicError(error, { logger });
      const code = isPublicError(error) ? (error as { code?: string }).code : 'internal_error';
      await call.finish(false, response.status, code);
      return response;
    },
    async admit() {
      let result: A | Response | null;
      try {
        result = await options.authenticate(request);
      } catch (error) {
        if (isPublicError(error)) return call.fail(error);
        logger.error('Protocol authentication failed', { error: redactSensitiveFields(error) });
        return call.refuse(apiError(503, 'authentication_unavailable', 'Authorization check failed', { retryAfter: 5 }));
      }
      if (result instanceof Response) return call.refuse(result);
      if (!result) {
        return call.refuse(apiError(401, 'unauthorized', 'Unauthorized', { headers: { 'www-authenticate': 'Bearer' } }));
      }
      call.actor = result;
      if (!hasRights(request, result, options.requiredScopes)) {
        const wanted = options.requiredScopes!.map((scope) => `"${scope}"`).join(', ');
        return call.refuse(apiError(403, 'forbidden', `Requires ${wanted} scope`));
      }
      const rate = options.rateLimit;
      if (rate) {
        try {
          const key = rate.key?.(result, request)
            ?? `protocol:${normalizeTenantId(result.tenantId)}:${result.subject ?? 'anonymous'}`;
          const decision = await rate.limiter.check(key, { limit: rate.limit, windowMs: rate.windowMs });
          if (!decision.allowed) {
            return call.refuse(apiError(429, 'rate_limited', 'Too many requests', {
              retryAfter: decision.info?.retryAfter ?? Math.ceil(rate.windowMs / 1000),
            }));
          }
        } catch (error) {
          return call.fail(error);
        }
      }
      return result;
    },
    readJson() {
      return parseJsonBody<unknown>(
        request,
        { safeParse: (data) => ({ success: true, data }) },
        { maxBytes: options.maxBodyBytes ?? DEFAULT_MAX_JSON_BYTES, signal: request.signal },
      );
    },
  };
  return call;
}

function hasRights(request: Request, actor: ProtocolActor, required: readonly string[] | undefined): boolean {
  if (!required?.length) return true;
  const session = !request.headers.has('authorization') && !request.headers.has('x-api-key')
    && actor.authMethod !== 'api_key' && actor.authMethod !== 'af_keys' && !actor.scopes?.length;
  if (session || actor.roles?.includes('admin')) return true;
  return required.every((scope) => defaultScopeMatcher(actor.scopes ?? [], scope));
}

export function methodNotAllowed(allow: string): Response {
  return apiError(405, 'method_not_allowed', 'Method not allowed', { headers: { allow } });
}

/** The message a caller may see for a failure inside a stream; unexpected ones are logged. */
export function streamError(error: unknown, logger: ErrorLogger): { message: string; code: string } {
  if (error instanceof Error && isPublicError(error)) {
    return { message: error.message, code: (error as { code?: string }).code ?? 'internal_error' };
  }
  const requestId = randomUUID();
  logger.error('Protocol stream failed', { requestId, error: redactSensitiveFields(error) });
  return { message: 'An unexpected error occurred.', code: 'internal_error' };
}

/** An `AbortController` that follows the request's signal. */
export function followSignal(signal: AbortSignal): AbortController {
  const controller = new AbortController();
  if (signal.aborted) controller.abort(signal.reason);
  else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  return controller;
}

/**
 * SSE `data` payloads of a service's stream: `map` for each item, then `end`, or
 * `onError` after a failure. The call is audited before the last payload is sent;
 * a client that leaves aborts the service and is audited at once.
 */
export function sseData<T>(
  source: AsyncIterable<T>,
  call: ProtocolCall<ProtocolActor>,
  abort: AbortController,
  frames: { map: (item: T) => string[]; end: () => string[]; onError: (error: { message: string; code: string }) => string[] },
): AsyncIterable<string> {
  return {
    [Symbol.asyncIterator]() {
      const queue: string[] = [];
      let iterator: AsyncIterator<T> | undefined;
      let done = false;
      return {
        async next(): Promise<IteratorResult<string>> {
          for (;;) {
            const value = queue.shift();
            if (value !== undefined) return { value, done: false };
            if (done) return { value: undefined, done: true };
            try {
              iterator ??= source[Symbol.asyncIterator]();
              const item = await iterator.next();
              if (done) continue;
              if (!item.done) {
                queue.push(...frames.map(item.value));
                continue;
              }
              done = true;
              queue.push(...frames.end());
              await call.finish(true, 200);
            } catch (error) {
              if (done) continue;
              done = true;
              const safe = streamError(error, call.logger);
              queue.push(...frames.onError(safe));
              void iterator?.return?.().catch(() => undefined);
              await call.finish(false, 200, safe.code);
            }
          }
        },
        async return(): Promise<IteratorResult<string>> {
          queue.length = 0;
          if (!done) {
            done = true;
            abort.abort();
            // Not awaited: a generator answers only after its pending step.
            void (iterator ?? source[Symbol.asyncIterator]()).return?.().catch(() => undefined);
            await call.finish(false, 200, 'aborted');
          }
          return { value: undefined, done: true };
        },
      };
    },
  };
}
