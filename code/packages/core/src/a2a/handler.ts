import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DEFAULT_TENANT_ID, normalizeTenantId } from '../auth/actor.js';
import { DEFAULT_MAX_JSON_BYTES, readBodyWithLimit } from '../ops/bodyLimit.js';
import { apiError, publicError, type ErrorLogger } from '../ops/errors.js';
import { createLogger } from '../ops/logger.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import { json } from '../ops/response.js';
import {
  A2A_JSONRPC_ERROR_CODES,
  A2aError,
  isA2aError,
  type A2aAuditEvent,
  type A2aAuthContext,
  type A2aHandler,
  type A2aHandlerOptions,
  type A2aMessage,
  type A2aPart,
  type A2aSendMessageRequest,
  type A2aSendMessageResponse,
  type A2aSkillContext,
  type A2aSkillDefinition,
  type A2aSkillInput,
  type A2aSkillOutput,
  type A2aStreamChunk,
  type A2aStreamResponse,
} from './types.js';

const partSchema = z.object({
  text: z.string().optional(),
  data: z.unknown().optional(),
  url: z.string().optional(),
  raw: z.string().optional(),
  mediaType: z.string().optional(),
  filename: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const messageSchema = z.object({
  messageId: z.string().min(1),
  role: z.enum(['ROLE_USER', 'ROLE_AGENT']),
  parts: z.array(partSchema).min(1),
  contextId: z.string().optional(),
  taskId: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const sendMessageParamsSchema = z.object({
  tenant: z.string().min(1).optional(),
  message: messageSchema,
  configuration: z
    .object({
      acceptedOutputModes: z.array(z.string()).optional(),
      blocking: z.boolean().optional(),
      historyLength: z.number().int().nonnegative().optional(),
    })
    .optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const jsonRpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

const subscribeToTaskParamsSchema = z.object({
  id: z.string().min(1),
  tenant: z.string().min(1).optional(),
});

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
  data?: unknown,
): Response {
  return json(
    {
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
        ...(data !== undefined ? { data } : {}),
      },
    },
    { status },
  );
}

function jsonRpcResult(id: string | number | null, result: unknown): Response {
  return json({ jsonrpc: '2.0', id, result }, { status: 200 });
}

function hasRequiredScopes(granted: readonly string[] | undefined, required: readonly string[] | undefined): boolean {
  if (!required || required.length === 0) return true;
  if (!granted || granted.length === 0) return false;
  const set = new Set(granted);
  if (set.has('*') || set.has('admin')) return true;
  return required.every((scope) => set.has(scope));
}

function isOriginAllowed(request: Request, allowedOrigins: readonly string[] | 'any' | undefined): boolean {
  if (!allowedOrigins || allowedOrigins === 'any') return true;
  const origin = request.headers.get('origin');
  if (!origin) return true;
  return allowedOrigins.includes(origin);
}

function extractSkillId(params: unknown, skills: Map<string, A2aSkillDefinition>, defaultSkillId?: string): string | undefined {
  if (params && typeof params === 'object') {
    const p = params as Record<string, unknown>;
    const metaSkill =
      p.metadata && typeof p.metadata === 'object' ? (p.metadata as Record<string, unknown>).skillId : undefined;
    if (typeof metaSkill === 'string' && metaSkill.length > 0) return metaSkill;

    const msgMetaSkill =
      p.message &&
      typeof p.message === 'object' &&
      (p.message as Record<string, unknown>).metadata &&
      typeof (p.message as Record<string, unknown>).metadata === 'object'
        ? ((p.message as Record<string, unknown>).metadata as Record<string, unknown>).skillId
        : undefined;
    if (typeof msgMetaSkill === 'string' && msgMetaSkill.length > 0) return msgMetaSkill;
  }
  if (defaultSkillId) return defaultSkillId;
  if (skills.size === 1) return skills.keys().next().value;
  return undefined;
}

function buildSkillInput(params: A2aSendMessageRequest): A2aSkillInput {
  const texts: string[] = [];
  let firstData: unknown;
  for (const part of params.message.parts) {
    if (typeof part.text === 'string') texts.push(part.text);
    if (firstData === undefined && part.data !== undefined) firstData = part.data;
  }
  return {
    text: texts.join('\n'),
    ...(firstData !== undefined ? { data: firstData } : {}),
    message: params.message,
    ...(params.configuration ? { configuration: params.configuration } : {}),
    ...(params.metadata ? { metadata: params.metadata } : {}),
  };
}

function normalizeSkillOutput(
  output: A2aSkillOutput,
  requestMessage: A2aMessage,
): A2aSendMessageResponse {
  if (typeof output === 'string') {
    return {
      message: {
        messageId: randomUUID(),
        role: 'ROLE_AGENT',
        parts: [{ text: output }],
        ...(requestMessage.contextId ? { contextId: requestMessage.contextId } : {}),
      },
    };
  }
  if (output.task) {
    return { task: output.task };
  }
  if (output.message) {
    return { message: output.message };
  }
  const parts: A2aPart[] = output.parts ? [...output.parts] : [];
  if (parts.length === 0) {
    if (output.text !== undefined) parts.push({ text: output.text });
    if (output.data !== undefined) parts.push({ data: output.data });
  }
  return {
    message: {
      messageId: randomUUID(),
      role: 'ROLE_AGENT',
      parts: parts.length > 0 ? parts : [{ text: '' }],
      ...(requestMessage.contextId ? { contextId: requestMessage.contextId } : {}),
      ...(output.metadata ? { metadata: output.metadata } : {}),
    },
  };
}

function normalizeStreamChunk(
  chunk: A2aStreamChunk,
  taskId: string,
  contextId?: string,
): A2aStreamResponse {
  if (typeof chunk === 'string') {
    return {
      artifactUpdate: {
        taskId,
        ...(contextId ? { contextId } : {}),
        artifact: {
          artifactId: randomUUID(),
          parts: [{ text: chunk }],
        },
      },
    };
  }
  if (chunk.kind === 'task') return { task: chunk.task };
  if (chunk.kind === 'message') return { message: chunk.message };
  if (chunk.kind === 'status') {
    const msg: A2aMessage | undefined =
      typeof chunk.message === 'string'
        ? {
            messageId: randomUUID(),
            role: 'ROLE_AGENT',
            parts: [{ text: chunk.message }],
            taskId,
            ...(contextId ? { contextId } : {}),
          }
        : chunk.message;
    return {
      statusUpdate: {
        taskId,
        ...(contextId ? { contextId } : {}),
        status: {
          state: chunk.state,
          ...(msg ? { message: msg } : {}),
          timestamp: new Date().toISOString(),
        },
        ...(chunk.final !== undefined ? { final: chunk.final } : {}),
        ...(chunk.metadata ? { metadata: chunk.metadata } : {}),
      },
    };
  }
  return {
    artifactUpdate: {
      taskId,
      ...(contextId ? { contextId } : {}),
      artifact: {
        artifactId: chunk.artifactId ?? randomUUID(),
        ...(chunk.name ? { name: chunk.name } : {}),
        ...(chunk.description ? { description: chunk.description } : {}),
        parts: chunk.parts,
      },
      ...(chunk.append !== undefined ? { append: chunk.append } : {}),
      ...(chunk.lastChunk !== undefined ? { lastChunk: chunk.lastChunk } : {}),
      ...(chunk.metadata ? { metadata: chunk.metadata } : {}),
    },
  };
}

function auditActionForMethod(method: string): A2aAuditEvent['action'] {
  switch (method) {
    case 'SendMessage':
      return 'a2a.message.send';
    case 'SendStreamingMessage':
      return 'a2a.message.stream';
    case 'GetTask':
      return 'a2a.task.get';
    case 'ListTasks':
      return 'a2a.task.list';
    case 'CancelTask':
      return 'a2a.task.cancel';
    case 'SubscribeToTask':
      return 'a2a.task.subscribe';
    default:
      return 'a2a.call';
  }
}

interface SseStreamOptions {
  requestId: string | number | null;
  action: A2aAuditEvent['action'];
  method: string;
  skillId?: string;
  auth: A2aAuthContext;
  tenantId: string;
  startedAt: number;
  emitAudit: (event: A2aAuditEvent) => Promise<void>;
}

/** Wraps an async chunk producer in a JSON-RPC 2.0 SSE Response with audit emission. */
function createSseResponse(
  opts: SseStreamOptions,
  produce: (send: (result: unknown) => void) => Promise<void>,
): Response {
  const encoder = new TextEncoder();
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let ok = true;
      let errorMessage: string | undefined;
      let errorCode: number | undefined;
      const safeEnqueue = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      const send = (result: unknown) => {
        safeEnqueue(`data: ${JSON.stringify({ jsonrpc: '2.0', id: opts.requestId, result })}\n\n`);
      };
      try {
        await produce(send);
      } catch (err) {
        ok = false;
        errorCode = isA2aError(err) ? err.code : A2A_JSONRPC_ERROR_CODES.INTERNAL_ERROR;
        errorMessage = err instanceof Error ? err.message : 'Internal error';
        const clientMessage = isA2aError(err) ? err.message : 'Internal error';
        safeEnqueue(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: opts.requestId,
            error: { code: errorCode, message: clientMessage },
          })}\n\n`,
        );
      } finally {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // Stream already closed by client cancel.
          }
        }
        await opts.emitAudit({
          action: opts.action,
          method: opts.method,
          ...(opts.skillId ? { skillId: opts.skillId } : {}),
          ...(opts.auth.subject ? { subject: opts.auth.subject } : {}),
          ...(opts.auth.authMethod ? { authMethod: opts.auth.authMethod } : {}),
          tenantId: opts.tenantId,
          ok,
          durationMs: Date.now() - opts.startedAt,
          ...(errorCode !== undefined ? { errorCode } : {}),
          ...(errorMessage ? { error: errorMessage } : {}),
        });
      }
    },
    cancel() {
      closed = true;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}

/**
 * Creates a Web Standard `POST /api/a2a` handler implementing A2A v1.0.0
 * JSON-RPC 2.0 framing, bounded body parsing, authorization, tenant scoping,
 * streaming (SSE), and audit emission.
 */
export function createA2aHandler(options: A2aHandlerOptions): A2aHandler {
  const skillMap = new Map<string, A2aSkillDefinition>();
  for (const skill of options.skills) {
    if (skillMap.has(skill.id)) {
      throw new Error(`Duplicate A2A skill id: ${skill.id}`);
    }
    skillMap.set(skill.id, skill);
  }

  const methods = new Map(Object.entries(options.methods ?? {}));
  const taskMethods = { GetTask: 'getTask', ListTasks: 'listTasks', CancelTask: 'cancelTask' } as const;
  for (const name of methods.keys()) {
    const answered =
      Object.hasOwn(taskMethods, name) && options.tasks?.[taskMethods[name as keyof typeof taskMethods]] !== undefined;
    if (answered || ['SendMessage', 'SendStreamingMessage', 'SubscribeToTask'].includes(name)) {
      throw new Error(`A2A method is already answered: ${name}`);
    }
  }

  const logger: ErrorLogger = options.logger ?? createLogger('af-a2a');
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_JSON_BYTES;
  const streamingEnabled = options.streaming ?? true;
  const isEnabled =
    typeof options.enabled === 'function' ? options.enabled : () => options.enabled ?? true;

  async function emitAudit(event: A2aAuditEvent): Promise<void> {
    if (!options.audit) return;
    try {
      await options.audit(event);
    } catch (err) {
      logger.error('A2A audit hook failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return async function a2aHandler(request: Request): Promise<Response> {
    const startedAt = Date.now();

    if (request.method !== 'POST') {
      return json(
        { error: 'method_not_allowed', message: 'Only POST is supported on the A2A endpoint.' },
        { status: 405, headers: { Allow: 'POST' } },
      );
    }
    if (!isEnabled()) {
      return apiError(404, 'not_configured', 'A2A endpoint is disabled');
    }
    if (!isOriginAllowed(request, options.allowedOrigins)) {
      return apiError(403, 'forbidden_origin', 'Origin is not allowed');
    }

    let rawBytes: Uint8Array;
    try {
      rawBytes = await readBodyWithLimit(request, { maxBytes: maxBodyBytes });
    } catch (err) {
      return publicError(err, { logger });
    }

    async function runAuthorize(info: {
      method: string;
      skillId?: string;
      tenantId?: string;
    }): Promise<{ ok: true; auth: A2aAuthContext } | { ok: false; response: Response }> {
      try {
        const authResult = await options.authorize(request, info);
        if (authResult === null) {
          return {
            ok: false,
            response: json(
              { error: 'unauthorized', message: 'Authentication required' },
              { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } },
            ),
          };
        }
        if ('allow' in authResult) {
          if (!authResult.allow) {
            const status = authResult.status ?? 403;
            if (status === 401) {
              return {
                ok: false,
                response: json(
                  { error: authResult.code ?? 'unauthorized', message: authResult.message ?? 'Authentication required' },
                  { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } },
                ),
              };
            }
            return {
              ok: false,
              response: apiError(403, authResult.code ?? 'forbidden', authResult.message ?? 'Forbidden'),
            };
          }
          return { ok: true, auth: authResult.context ?? {} };
        }
        return { ok: true, auth: authResult };
      } catch (err) {
        if (isPublicError(err)) {
          return { ok: false, response: publicError(err, { logger }) };
        }
        logger.error('A2A authorize failed', { error: err instanceof Error ? err.message : String(err) });
        return {
          ok: false,
          response: json(
            { error: 'authentication_unavailable', message: 'Authorization check failed' },
            { status: 503, headers: { 'Retry-After': '5' } },
          ),
        };
      }
    }

    let parsedBody: unknown;
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
      parsedBody = JSON.parse(text);
    } catch {
      const authCheck = await runAuthorize({ method: '' });
      if (!authCheck.ok) return authCheck.response;
      return jsonRpcError(null, A2A_JSONRPC_ERROR_CODES.PARSE_ERROR, 'Parse error', 400);
    }

    const rpcCheck = jsonRpcRequestSchema.safeParse(parsedBody);
    if (!rpcCheck.success) {
      const authCheck = await runAuthorize({ method: '' });
      if (!authCheck.ok) return authCheck.response;
      const candidateId =
        parsedBody &&
        typeof parsedBody === 'object' &&
        ('id' in parsedBody) &&
        (typeof (parsedBody as { id: unknown }).id === 'string' ||
          typeof (parsedBody as { id: unknown }).id === 'number' ||
          (parsedBody as { id: unknown }).id === null)
          ? (parsedBody as { id: string | number | null }).id
          : null;
      return jsonRpcError(candidateId, A2A_JSONRPC_ERROR_CODES.INVALID_REQUEST, 'Invalid Request', 400);
    }

    const { method, params } = rpcCheck.data;
    const requestId = rpcCheck.data.id ?? null;
    const skillId = extractSkillId(params, skillMap, options.defaultSkillId);
    const paramTenant =
      params && typeof params === 'object' && typeof (params as { tenant?: unknown }).tenant === 'string'
        ? (params as { tenant: string }).tenant
        : undefined;

    const authCheck = await runAuthorize({
      method,
      ...(skillId ? { skillId } : {}),
      ...(paramTenant ? { tenantId: paramTenant } : {}),
    });
    if (!authCheck.ok) return authCheck.response;
    const auth = authCheck.auth;

    const authTenant = auth.tenantId ? normalizeTenantId(auth.tenantId) : undefined;
    if (authTenant && paramTenant && normalizeTenantId(paramTenant) !== authTenant) {
      return apiError(403, 'forbidden', 'Requested tenant does not match authenticated tenant');
    }
    const tenantId = authTenant ?? (paramTenant ? normalizeTenantId(paramTenant) : DEFAULT_TENANT_ID);

    const baseContext: Omit<A2aSkillContext, 'skillId'> = {
      auth,
      tenantId,
      requestId,
      signal: request.signal,
    };

    const action = auditActionForMethod(method);

    if (method === 'SendMessage' || method === 'SendStreamingMessage') {
      const paramsCheck = sendMessageParamsSchema.safeParse(params);
      if (!paramsCheck.success) {
        await emitAudit({
          action,
          method,
          ...(skillId ? { skillId } : {}),
          ...(auth.subject ? { subject: auth.subject } : {}),
          ...(auth.authMethod ? { authMethod: auth.authMethod } : {}),
          tenantId,
          ok: false,
          durationMs: Date.now() - startedAt,
          errorCode: A2A_JSONRPC_ERROR_CODES.INVALID_PARAMS,
          error: 'Invalid SendMessage params',
        });
        return jsonRpcError(requestId, A2A_JSONRPC_ERROR_CODES.INVALID_PARAMS, 'Invalid params');
      }

      if (!skillId || !skillMap.has(skillId)) {
        await emitAudit({
          action,
          method,
          ...(skillId ? { skillId } : {}),
          ...(auth.subject ? { subject: auth.subject } : {}),
          ...(auth.authMethod ? { authMethod: auth.authMethod } : {}),
          tenantId,
          ok: false,
          durationMs: Date.now() - startedAt,
          errorCode: A2A_JSONRPC_ERROR_CODES.INVALID_PARAMS,
          error: skillId ? `Unknown skill: ${skillId}` : 'Missing skillId',
        });
        return jsonRpcError(
          requestId,
          A2A_JSONRPC_ERROR_CODES.INVALID_PARAMS,
          skillId ? `Unknown skill: ${skillId}` : 'Missing skillId in metadata',
        );
      }

      const skill = skillMap.get(skillId)!;
      if (!hasRequiredScopes(auth.scopes, skill.scopes)) {
        await emitAudit({
          action,
          method,
          skillId,
          ...(auth.subject ? { subject: auth.subject } : {}),
          ...(auth.authMethod ? { authMethod: auth.authMethod } : {}),
          tenantId,
          ok: false,
          durationMs: Date.now() - startedAt,
          error: 'Insufficient scope',
        });
        return apiError(403, 'forbidden', `Missing required right for skill "${skillId}"`);
      }

      const input = buildSkillInput(paramsCheck.data);
      const skillContext: A2aSkillContext = { ...baseContext, skillId };

      if (method === 'SendStreamingMessage') {
        if (!streamingEnabled) {
          return jsonRpcError(
            requestId,
            A2A_JSONRPC_ERROR_CODES.UNSUPPORTED_OPERATION,
            'Streaming is not supported by this agent',
          );
        }

        const taskId = paramsCheck.data.message.taskId ?? randomUUID();
        const contextId = paramsCheck.data.message.contextId;
        return createSseResponse(
          {
            requestId,
            action,
            method,
            skillId,
            auth,
            tenantId,
            startedAt,
            emitAudit,
          },
          async (send) => {
            if (skill.stream) {
              const iterable = await skill.stream(input, skillContext);
              for await (const chunk of iterable) {
                send(normalizeStreamChunk(chunk, taskId, contextId));
              }
            } else {
              const output = await skill.handler(input, skillContext);
              send(normalizeSkillOutput(output, paramsCheck.data.message));
            }
          },
        );
      }

      try {
        const output = await skill.handler(input, skillContext);
        const result = normalizeSkillOutput(output, paramsCheck.data.message);
        await emitAudit({
          action,
          method,
          skillId,
          ...(auth.subject ? { subject: auth.subject } : {}),
          ...(auth.authMethod ? { authMethod: auth.authMethod } : {}),
          tenantId,
          ok: true,
          durationMs: Date.now() - startedAt,
        });
        return jsonRpcResult(requestId, result);
      } catch (err) {
        const code = isA2aError(err) ? err.code : A2A_JSONRPC_ERROR_CODES.INTERNAL_ERROR;
        const message = isA2aError(err) ? err.message : 'Internal error';
        if (!(isA2aError(err))) {
          logger.error('A2A skill handler failed', {
            skillId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        await emitAudit({
          action,
          method,
          skillId,
          ...(auth.subject ? { subject: auth.subject } : {}),
          ...(auth.authMethod ? { authMethod: auth.authMethod } : {}),
          tenantId,
          ok: false,
          durationMs: Date.now() - startedAt,
          errorCode: code,
          error: err instanceof Error ? err.message : String(err),
        });
        return jsonRpcError(requestId, code, message, 200, isA2aError(err) ? err.data : undefined);
      }
    }

    if (method === 'SubscribeToTask') {
      const subscribeToTask = options.tasks?.subscribeToTask;
      if (!subscribeToTask) {
        await emitAudit({
          action,
          method,
          ...(auth.subject ? { subject: auth.subject } : {}),
          ...(auth.authMethod ? { authMethod: auth.authMethod } : {}),
          tenantId,
          ok: false,
          durationMs: Date.now() - startedAt,
          errorCode: A2A_JSONRPC_ERROR_CODES.METHOD_NOT_FOUND,
          error: `Method not found: ${method}`,
        });
        return jsonRpcError(
          requestId,
          A2A_JSONRPC_ERROR_CODES.METHOD_NOT_FOUND,
          `Method not found: ${method}`,
        );
      }

      if (!streamingEnabled) {
        await emitAudit({
          action,
          method,
          ...(auth.subject ? { subject: auth.subject } : {}),
          ...(auth.authMethod ? { authMethod: auth.authMethod } : {}),
          tenantId,
          ok: false,
          durationMs: Date.now() - startedAt,
          errorCode: A2A_JSONRPC_ERROR_CODES.UNSUPPORTED_OPERATION,
          error: 'Streaming is not supported by this agent',
        });
        return jsonRpcError(
          requestId,
          A2A_JSONRPC_ERROR_CODES.UNSUPPORTED_OPERATION,
          'Streaming is not supported by this agent',
        );
      }

      const paramsCheck = subscribeToTaskParamsSchema.safeParse(params);
      if (!paramsCheck.success) {
        await emitAudit({
          action,
          method,
          ...(auth.subject ? { subject: auth.subject } : {}),
          ...(auth.authMethod ? { authMethod: auth.authMethod } : {}),
          tenantId,
          ok: false,
          durationMs: Date.now() - startedAt,
          errorCode: A2A_JSONRPC_ERROR_CODES.INVALID_PARAMS,
          error: 'Invalid SubscribeToTask params',
        });
        return jsonRpcError(requestId, A2A_JSONRPC_ERROR_CODES.INVALID_PARAMS, 'Invalid params');
      }

      let iterable: AsyncIterable<A2aStreamChunk>;
      try {
        iterable = await subscribeToTask(paramsCheck.data, { ...baseContext, skillId: skillId ?? '' });
      } catch (err) {
        const code = isA2aError(err) ? err.code : A2A_JSONRPC_ERROR_CODES.INTERNAL_ERROR;
        const message = isA2aError(err) ? err.message : 'Internal error';
        await emitAudit({
          action,
          method,
          ...(auth.subject ? { subject: auth.subject } : {}),
          ...(auth.authMethod ? { authMethod: auth.authMethod } : {}),
          tenantId,
          ok: false,
          durationMs: Date.now() - startedAt,
          errorCode: code,
          error: err instanceof Error ? err.message : String(err),
        });
        return jsonRpcError(requestId, code, message, 200, isA2aError(err) ? err.data : undefined);
      }

      return createSseResponse(
        {
          requestId,
          action,
          method,
          auth,
          tenantId,
          startedAt,
          emitAudit,
        },
        async (send) => {
          for await (const chunk of iterable) {
            send(normalizeStreamChunk(chunk, paramsCheck.data.id));
          }
        },
      );
    }

    const own = methods.get(method);
    if (own || method === 'GetTask' || method === 'ListTasks' || method === 'CancelTask') {
      const taskOp = own
        ? async (given: Record<string, unknown>, context: A2aSkillContext) => (await own(given, context)) ?? null
        : method === 'GetTask'
          ? options.tasks?.getTask
          : method === 'ListTasks'
            ? options.tasks?.listTasks
            : options.tasks?.cancelTask;
      if (!taskOp) {
        await emitAudit({
          action,
          method,
          ...(auth.subject ? { subject: auth.subject } : {}),
          ...(auth.authMethod ? { authMethod: auth.authMethod } : {}),
          tenantId,
          ok: false,
          durationMs: Date.now() - startedAt,
          errorCode: A2A_JSONRPC_ERROR_CODES.UNSUPPORTED_OPERATION,
          error: `${method} is not supported`,
        });
        return jsonRpcError(
          requestId,
          A2A_JSONRPC_ERROR_CODES.UNSUPPORTED_OPERATION,
          `${method} is not supported by this agent`,
        );
      }

      try {
        const result = await taskOp(
          (params && typeof params === 'object' ? params : {}) as never,
          { ...baseContext, skillId: skillId ?? '' },
        );
        await emitAudit({
          action,
          method,
          ...(auth.subject ? { subject: auth.subject } : {}),
          ...(auth.authMethod ? { authMethod: auth.authMethod } : {}),
          tenantId,
          ok: true,
          durationMs: Date.now() - startedAt,
        });
        return jsonRpcResult(requestId, result);
      } catch (err) {
        const code = isA2aError(err) ? err.code : A2A_JSONRPC_ERROR_CODES.INTERNAL_ERROR;
        const message = isA2aError(err) ? err.message : 'Internal error';
        await emitAudit({
          action,
          method,
          ...(auth.subject ? { subject: auth.subject } : {}),
          ...(auth.authMethod ? { authMethod: auth.authMethod } : {}),
          tenantId,
          ok: false,
          durationMs: Date.now() - startedAt,
          errorCode: code,
          error: err instanceof Error ? err.message : String(err),
        });
        return jsonRpcError(requestId, code, message, 200, isA2aError(err) ? err.data : undefined);
      }
    }

    await emitAudit({
      action,
      method,
      ...(auth.subject ? { subject: auth.subject } : {}),
      ...(auth.authMethod ? { authMethod: auth.authMethod } : {}),
      tenantId,
      ok: false,
      durationMs: Date.now() - startedAt,
      errorCode: A2A_JSONRPC_ERROR_CODES.METHOD_NOT_FOUND,
      error: `Method not found: ${method}`,
    });
    return jsonRpcError(requestId, A2A_JSONRPC_ERROR_CODES.METHOD_NOT_FOUND, `Method not found: ${method}`);
  };
}
