/**
 * Server-Sent Events helpers for `@agent-fabric/core/agent`.
 *
 * Events are serialized as `data: <json>\n\n` with an `event:` line matching
 * the envelope `type`, so browsers can either listen generically (`onmessage`)
 * or per-type (`addEventListener('text_delta', …)`).
 */

import { randomUUID } from 'node:crypto';
import type { ErrorLogger } from '../ops/errors.js';
import { createLogger, redactSensitiveFields, type Logger } from '../ops/logger.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import type { AgentErrorContext, AgentEvent } from './types.js';

/** A single Server-Sent Event frame payload. */
export interface SseEvent {
  event?: string;
  data: string;
  id?: string;
  retry?: number;
}

/** Options for {@link createSseResponse}. */
export interface CreateSseResponseOptions {
  /** Heartbeat comment interval in milliseconds; `0` disables heartbeats. Defaults to `15000`. */
  heartbeatMs?: number;
  /** Optional abort signal that closes the stream and calls `source.return()`. */
  signal?: AbortSignal;
  /** Additional or overriding response headers. */
  headers?: HeadersInit;
  /** Logger for unexpected (non-`PublicError`) stream failures. */
  logger?: ErrorLogger;
  /** Optional error hook for unexpected (non-`PublicError`) stream failures. */
  onError?: (error: unknown, context?: AgentErrorContext) => void;
}

/** Options for {@link toSseResponse}. */
export interface ToSseResponseOptions {
  /** Logger for unexpected (non-`PublicError`) stream failures. */
  logger?: ErrorLogger;
  /** Optional error hook for unexpected (non-`PublicError`) stream failures. */
  onError?: (error: unknown, context?: AgentErrorContext) => void;
}

const DEFAULT_HEARTBEAT_MS = 15_000;
const HEARTBEAT_FRAME = new TextEncoder().encode(': heartbeat\n\n');

let defaultAgentLogger: Logger | undefined;

function getDefaultAgentLogger(): Logger {
  defaultAgentLogger ??= createLogger('af-core');
  return defaultAgentLogger;
}

/**
 * Applies the `publicError` rule to an agent/stream/tool error:
 * `PublicError` keeps its message; all other errors become `'Internal error'`
 * with a `requestId` while logging the redacted cause and notifying `onError`.
 */
export function resolvePublicAgentError(
  err: unknown,
  options?: {
    logger?: ErrorLogger;
    onError?: (error: unknown, context?: AgentErrorContext) => void;
    context?: Omit<AgentErrorContext, 'requestId'>;
    logMessage?: string;
  },
): { message: string; requestId?: string } {
  if (err instanceof Error && isPublicError(err)) {
    return { message: err.message };
  }
  const requestId = randomUUID();
  const source = options?.context?.source ?? 'stream';
  const logger = options?.logger ?? getDefaultAgentLogger();
  logger.error(options?.logMessage ?? 'Agent error', {
    requestId,
    source,
    ...(options?.context?.toolName !== undefined ? { toolName: options.context.toolName } : {}),
    ...(options?.context?.toolCallId !== undefined ? { toolCallId: options.context.toolCallId } : {}),
    error: redactSensitiveFields(err),
  });
  if (options?.onError) {
    try {
      options.onError(err, {
        source,
        requestId,
        ...(options?.context?.toolName !== undefined ? { toolName: options.context.toolName } : {}),
        ...(options?.context?.toolCallId !== undefined ? { toolCallId: options.context.toolCallId } : {}),
      });
    } catch {
      // A failing onError hook must not alter error handling.
    }
  }
  return { message: `Internal error (requestId: ${requestId})`, requestId };
}

function stripFieldLineBreaks(value: string): string {
  return value.replace(/[\r\n]+/g, '');
}

/** Formats a single SSE frame, splitting multiline `data` into multiple `data:` lines. */
export function formatSseEvent({ event, data, id, retry }: SseEvent): string {
  let frame = '';
  if (event !== undefined) {
    frame += `event: ${stripFieldLineBreaks(event)}\n`;
  }
  if (id !== undefined) {
    frame += `id: ${stripFieldLineBreaks(id)}\n`;
  }
  if (retry !== undefined && Number.isFinite(retry) && retry >= 0) {
    frame += `retry: ${Math.floor(retry)}\n`;
  }
  for (const line of data.split(/\r\n|\r|\n/)) {
    frame += `data: ${line}\n`;
  }
  return `${frame}\n`;
}

/** Encodes a single agent event as an SSE frame. */
export function encodeSseEvent(event: AgentEvent): string {
  return formatSseEvent({ event: event.type, data: JSON.stringify(event) });
}

/** SSE response headers (no buffering, no caching). */
export const SSE_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

/**
 * Converts an async iterable of SSE frames into a Web Standard streaming
 * `Response` with `text/event-stream`, optional comment heartbeats, abort
 * handling, and safe public error framing.
 */
export function createSseResponse(
  source: AsyncIterable<SseEvent | string>,
  options?: CreateSseResponseOptions,
): Response {
  const encoder = new TextEncoder();
  const iterator = source[Symbol.asyncIterator]();
  const heartbeatMs = options?.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const signal = options?.signal;

  const headers = new Headers(SSE_HEADERS);
  if (options?.headers) {
    new Headers(options.headers).forEach((value, key) => {
      headers.set(key, value);
    });
  }

  let closed = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let onAbort: (() => void) | undefined;

  const cleanup = (): void => {
    closed = true;
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
      onAbort = undefined;
    }
  };

  const returnSource = async (reason: unknown): Promise<void> => {
    try {
      await iterator.return?.(reason);
    } catch {}
  };

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal?.aborted) {
        cleanup();
        try {
          controller.close();
        } catch {
          // Stream already closed.
        }
        void returnSource(signal.reason);
        return;
      }

      if (signal) {
        onAbort = () => {
          if (closed) return;
          cleanup();
          try {
            controller.close();
          } catch {
            // Stream already closed.
          }
          void returnSource(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      if (Number.isFinite(heartbeatMs) && heartbeatMs > 0) {
        heartbeatTimer = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(HEARTBEAT_FRAME);
          } catch {
            cleanup();
          }
        }, heartbeatMs);
      }
    },
    async pull(controller) {
      if (closed) return;
      try {
        const { value, done } = await iterator.next();
        if (closed) return;
        if (done) {
          cleanup();
          controller.close();
          return;
        }
        const frame =
          typeof value === 'string'
            ? formatSseEvent({ data: value })
            : formatSseEvent(value);
        controller.enqueue(encoder.encode(frame));
      } catch (error) {
        if (closed) return;
        cleanup();
        const { message } = resolvePublicAgentError(error, {
          logger: options?.logger,
          onError: options?.onError,
          context: { source: 'stream' },
          logMessage: 'SSE stream error',
        });
        controller.enqueue(
          encoder.encode(formatSseEvent({ event: 'error', data: message })),
        );
        controller.close();
      }
    },
    async cancel(reason) {
      if (closed) return;
      cleanup();
      await returnSource(reason);
    },
  });

  return new Response(body, { headers });
}

/**
 * Converts an async iterable of events into a Web Standard streaming
 * `Response` with `text/event-stream`.
 *
 * The returned body is a `ReadableStream<Uint8Array>` that enqueues each SSE
 * frame and closes when the source completes or errors.
 */
export function toSseResponse(
  events: AsyncIterable<AgentEvent>,
  options?: ToSseResponseOptions,
): Response {
  const mapped: AsyncIterable<SseEvent> = {
    [Symbol.asyncIterator]() {
      const iterator = events[Symbol.asyncIterator]();
      let failed = false;
      return {
        async next() {
          if (failed) {
            return { value: undefined, done: true };
          }
          try {
            const { value, done } = await iterator.next();
            if (done) {
              return { value: undefined, done: true };
            }
            return {
              value: { event: value.type, data: JSON.stringify(value) },
              done: false,
            };
          } catch (error) {
            failed = true;
            const { message } = resolvePublicAgentError(error, {
              logger: options?.logger,
              onError: options?.onError,
              context: { source: 'stream' },
              logMessage: 'Agent SSE stream error',
            });
            const errorEvent: AgentEvent = {
              type: 'error',
              error: message,
              finishReason: 'error',
            };
            return {
              value: { event: errorEvent.type, data: JSON.stringify(errorEvent) },
              done: false,
            };
          }
        },
        async return(reason?: unknown): Promise<IteratorResult<SseEvent>> {
          await iterator.return?.(reason);
          return { value: undefined, done: true };
        },
      };
    },
  };

  return createSseResponse(mapped, {
    heartbeatMs: 0,
    logger: options?.logger,
    onError: options?.onError,
  });
}

/** Parses an SSE `Response` body into agent events. */
export async function* readAgentSse(body: ReadableStream<Uint8Array>): AsyncGenerator<AgentEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const dataLine = frame.split('\n').find((line) => line.startsWith('data:'));
        if (!dataLine) continue;
        const json = dataLine.slice('data:'.length).trim();
        if (!json) continue;
        yield JSON.parse(json) as AgentEvent;
      }
    }
    if (buffer.trim() !== '') {
      const dataLine = buffer.split('\n').find((line) => line.startsWith('data:'));
      if (dataLine) {
        const json = dataLine.slice('data:'.length).trim();
        if (json) yield JSON.parse(json) as AgentEvent;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Parses an SSE body into agent events. Primarily for tests and clients; the
 * server never needs this.
 */
export async function* parseSse(body: ReadableStream<Uint8Array> | string): AsyncGenerator<AgentEvent> {
  const stream =
    typeof body === 'string'
      ? new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(body));
            controller.close();
          },
        })
      : body;
  yield* readAgentSse(stream);
}