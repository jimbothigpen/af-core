/**
 * Server-Sent Events helpers for `@agent-fabric/core/agent`.
 *
 * Events are serialized as `data: <json>\n\n` with an `event:` line matching
 * the envelope `type`, so browsers can either listen generically (`onmessage`)
 * or per-type (`addEventListener('text_delta', …)`).
 */

import type { AgentEvent } from './types.js';

/** Encodes a single agent event as an SSE frame. */
export function encodeSseEvent(event: AgentEvent): string {
  const data = JSON.stringify(event);
  return `event: ${event.type}\ndata: ${data}\n\n`;
}

/** SSE response headers (no buffering, no caching). */
export const SSE_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

/**
 * Converts an async iterable of events into a Web Standard streaming
 * `Response` with `text/event-stream`.
 *
 * The returned body is a `ReadableStream<Uint8Array>` that enqueues each SSE
 * frame and closes when the source completes or errors.
 */
export function toSseResponse(events: AsyncIterable<AgentEvent>): Response {
  const encoder = new TextEncoder();
  const iterator = events[Symbol.asyncIterator]();

  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (cancelled) return;
        if (done) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(encodeSseEvent(value)));
      } catch (error) {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : String(error);
        controller.enqueue(encoder.encode(encodeSseEvent({ type: 'error', error: message, finishReason: 'error' })));
        controller.close();
      }
    },
    async cancel(reason) {
      cancelled = true;
      await iterator.return?.(reason);
    },
  });

  return new Response(body, { headers: SSE_HEADERS });
}

/**
 * Parses an SSE body into agent events. Primarily for tests and clients; the
 * server never needs this.
 */
export async function* parseSse(body: ReadableStream<Uint8Array> | string): AsyncGenerator<AgentEvent> {
  const text =
    typeof body === 'string'
      ? body
      : await new Response(body as ReadableStream<Uint8Array>).text();
  for (const frame of text.split('\n\n')) {
    const trimmed = frame.trim();
    if (!trimmed) continue;
    const dataLine = trimmed
      .split('\n')
      .find((line) => line.startsWith('data:'));
    if (!dataLine) continue;
    const json = dataLine.slice('data:'.length).trim();
    if (!json) continue;
    yield JSON.parse(json) as AgentEvent;
  }
}