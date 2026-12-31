import { type Actor, normalizeTenantId } from '../auth/actor.js';
import type { AsyncRateLimiter } from '../cache/rateLimit.js';
import { apiError, publicError, type ErrorLogger } from '../ops/errors.js';
import { createLogger } from '../ops/logger.js';
import { isPublicError } from '../ops/publicErrorMark.js';

export interface ProtocolAuditEvent {
  action: string;
  method: string;
  path: string;
  tenantId: string;
  subject?: string;
  authMethod?: string;
  status: number;
  ok: boolean;
  durationMs: number;
}

export interface ProtocolContext {
  actor: Actor | null;
  request: Request;
  signal: AbortSignal;
  mode?: string;
  failed?: boolean;
}

export interface ProtocolOptions {
  authenticate: (request: Request) => Promise<Actor | Response | null>;
  requiredScopes?: readonly string[];
  rateLimit?: { limiter: AsyncRateLimiter; limit: number; windowMs: number };
  audit?: (event: ProtocolAuditEvent) => void | Promise<void>;
  logger?: ErrorLogger;
  maxBodyBytes?: number;
}

export function protocolHandler(
  options: ProtocolOptions,
  methods: readonly string[],
  run: (request: Request, context: ProtocolContext) => Promise<Response>,
  publicDiscovery = false,
): (request: Request) => Promise<Response> {
  const logger = options.logger ?? createLogger('af-protocol');
  return async (request) => {
    const startedAt = Date.now();
    const context: ProtocolContext = { actor: null, request, signal: request.signal };
    let emitted = false;
    const audit = async (status: number) => {
      if (emitted) return;
      emitted = true;
      try {
        await options.audit?.({ action: 'protocol.request', method: request.method, path: new URL(request.url).pathname, tenantId: normalizeTenantId(context.actor?.tenantId), ...(context.actor?.subject ? { subject: context.actor.subject } : {}), ...(context.actor?.authMethod ? { authMethod: context.actor.authMethod } : {}), status, ok: status < 400 && !context.failed, durationMs: Date.now() - startedAt });
      } catch {
        logger.error('Protocol audit hook failed');
      }
    };
    let response: Response;
    try {
      if (!methods.includes(request.method)) {
        response = apiError(405, 'method_not_allowed', 'Method not allowed', { headers: { Allow: methods.join(', ') } });
      } else {
        const anonymousDiscovery = publicDiscovery && request.method === 'GET' && !request.headers.has('authorization') && !request.headers.has('x-api-key');
        if (!anonymousDiscovery) {
          let auth: Actor | Response | null;
          try {
            auth = await options.authenticate(request);
          } catch (err) {
            if (isPublicError(err)) throw err;
            logger.error('Protocol authentication unavailable');
            auth = apiError(503, 'authentication_unavailable', 'Authentication unavailable', { retryAfter: 5 });
          }
          if (auth instanceof Response) {
            await audit(auth.status);
            return auth;
          }
          if (!auth) {
            response = apiError(401, 'unauthorized', 'Authentication required', { headers: { 'WWW-Authenticate': 'Bearer' } });
            await audit(response.status);
            return response;
          }
          context.actor = { ...auth, tenantId: normalizeTenantId(auth.tenantId) };
          if (!(publicDiscovery && request.method === 'GET') && options.requiredScopes?.some((scope) => !auth.scopes?.includes(scope) && !auth.scopes?.includes('*'))) {
            response = apiError(403, 'forbidden', 'Missing required scope');
            await audit(response.status);
            return response;
          }
        }
        if (options.rateLimit) {
          const { limiter, limit, windowMs } = options.rateLimit;
          const key = JSON.stringify(['protocol', normalizeTenantId(context.actor?.tenantId), context.actor?.subject ?? 'anonymous', new URL(request.url).pathname]);
          const decision = await limiter.check(key, { limit, windowMs, onStoreError: 'closed' });
          if (!decision.allowed) {
            response = apiError(429, 'rate_limited', 'Too many requests', { retryAfter: decision.info?.retryAfter ?? 1 });
            await audit(response.status);
            return response;
          }
        }
        response = await run(request, context);
      }
    } catch (err) {
      response = publicError(err, { logger });
    }
    if (response.body && response.headers.get('content-type')?.includes('text/event-stream')) {
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const item = await reader.read();
            if (item.done) { await audit(response.status); controller.close(); }
            else controller.enqueue(item.value);
          } catch (err) {
            context.failed = true;
            await audit(response.status);
            controller.error(err);
          }
        },
        async cancel(reason) {
          context.failed = true;
          try { await reader.cancel(reason); } finally { await audit(response.status); }
        },
      });
      return new Response(body, { status: response.status, headers: response.headers });
    }
    await audit(response.status);
    return response;
  };
}
