/**
 * Resilient single-call MCP Events (SEP-3415) subscriber for `@agent-fabric/core/mcp`.
 *
 * Wraps `EventsClientExtension` from `@modelcontextprotocol/client/ext/events`
 * with push-then-poll delivery, awaited `onEvent` before cursor persistence,
 * 1000-id deduplication across reconnects, dynamic `headers()` for key
 * renewal, exponential backoff up to 60 s, and clean `AbortSignal` shutdown.
 */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  EventsClientExtension,
  type EventOccurrence,
} from '@modelcontextprotocol/client/ext/events';

export const DEFAULT_MCP_EVENT_INITIAL_BACKOFF_MS = 1_000;
export const DEFAULT_MCP_EVENT_MAX_BACKOFF_MS = 60_000;
export const DEFAULT_MCP_EVENT_DEDUPE_WINDOW = 1_000;

/** Persists and retrieves the subscription cursor across reconnects. */
export interface McpEventCursorStore {
  get(): string | null | undefined | Promise<string | null | undefined>;
  set(cursor: string | null): void | Promise<void>;
}

/** Static headers or a sync/async provider invoked on requests so renewed keys take effect. */
export type McpEventHeaders =
  | Record<string, string>
  | (() => Record<string, string> | Promise<Record<string, string>>);

export interface SubscribeMcpEventsOptions<T = Record<string, unknown>> {
  /** Target MCP endpoint URL. */
  url: string | URL;
  /** Static headers or a function returning headers (called per request so renewed keys are used). */
  headers?: McpEventHeaders;
  /** Event name to subscribe to (e.g. `'ops.incident'`). */
  event: string;
  /** Subscription arguments matching the event's `inputSchema`. */
  args?: Record<string, unknown>;
  /** Cursor store (`{ get, set }`). Defaults to an in-memory store. */
  cursorStore?: McpEventCursorStore;
  /** Handler invoked and awaited for each unseen event; cursor is saved only after it resolves. */
  onEvent: (event: EventOccurrence & { data: T }) => void | Promise<void>;
  /** Called when the server or client reports a gap in event delivery. */
  onGap?: (cursor: string | null) => void;
  /** Called on connection, protocol, or handler errors before reconnecting. */
  onError?: (error: unknown) => void;
  /** Aborts the subscription, any in-flight request, and any pending reconnect wait. */
  signal?: AbortSignal;
  /** Initial reconnect delay in milliseconds (default `1000`). */
  initialBackoffMs?: number;
  /** Maximum reconnect delay in milliseconds (default `60000`). */
  maxBackoffMs?: number;
  /** Number of recent `eventId` values remembered for deduplication (default `1000`). */
  dedupeWindowSize?: number;
  /** Minimum poll interval in milliseconds forwarded to `EventsClientExtension`. */
  pollIntervalFloorMs?: number;
  /** Optional `fetch` implementation (defaults to `globalThis.fetch`). */
  fetch?: typeof fetch;
}

/** Creates a simple in-memory {@link McpEventCursorStore}. */
export function createInMemoryCursorStore(initialCursor: string | null = null): McpEventCursorStore {
  let cursor: string | null = initialCursor;
  return {
    get: () => cursor,
    set: (next) => {
      cursor = next;
    },
  };
}

function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
}

async function resolveHeaders(headers?: McpEventHeaders): Promise<Record<string, string> | undefined> {
  if (headers === undefined) return undefined;
  return typeof headers === 'function' ? await headers() : headers;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Subscribes to an MCP event stream with one call, using push delivery when
 * available and falling back to poll, reconnecting with exponential backoff
 * up to 60 s until `signal` is aborted.
 */
export async function subscribeMcpEvents<T = Record<string, unknown>>(
  options: SubscribeMcpEventsOptions<T>,
): Promise<void> {
  const { signal } = options;
  if (signal?.aborted) return;

  const targetUrl = options.url instanceof URL ? options.url : new URL(options.url);
  const initialBackoffMs = options.initialBackoffMs ?? DEFAULT_MCP_EVENT_INITIAL_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MCP_EVENT_MAX_BACKOFF_MS;
  const dedupeWindowSize = options.dedupeWindowSize ?? DEFAULT_MCP_EVENT_DEDUPE_WINDOW;
  assertPositiveFinite('initialBackoffMs', initialBackoffMs);
  assertPositiveFinite('maxBackoffMs', maxBackoffMs);
  if (!Number.isSafeInteger(dedupeWindowSize) || dedupeWindowSize < 1) {
    throw new RangeError('dedupeWindowSize must be a positive safe integer');
  }

  const cursorStore = options.cursorStore ?? createInMemoryCursorStore();
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const seenEventIds = new Set<string>();

  const safeOnError = (err: unknown) => {
    try {
      options.onError?.(err);
    } catch {
      // Never let an error reporter break the reconnect loop.
    }
  };

  const markSeen = (eventId: string) => {
    if (seenEventIds.has(eventId)) return;
    seenEventIds.add(eventId);
    if (seenEventIds.size > dedupeWindowSize) {
      const oldest = seenEventIds.values().next().value;
      if (oldest !== undefined) seenEventIds.delete(oldest);
    }
  };

  let backoffMs = initialBackoffMs;

  while (!signal?.aborted) {
    const attemptAbort = new AbortController();
    const onOuterAbort = () => attemptAbort.abort(signal?.reason);
    signal?.addEventListener('abort', onOuterAbort, { once: true });

    let client: Client | undefined;
    let transport: StreamableHTTPClientTransport | undefined;
    let sub: Awaited<ReturnType<EventsClientExtension['subscribe']>> | undefined;

    try {
      const events = new EventsClientExtension(
        options.pollIntervalFloorMs !== undefined
          ? { pollIntervalFloorMs: options.pollIntervalFloorMs }
          : undefined,
      );
      client = new Client(
        { name: '@agent-fabric/core', version: '0.0.0' },
        { versionNegotiation: { mode: 'auto' }, extensions: [events] },
      );
      client.onerror = (err) => {
        if (!signal?.aborted) safeOnError(err);
      };

      const wrappedFetch: typeof fetch = async (input, init) => {
        if (attemptAbort.signal.aborted || signal?.aborted) {
          throw attemptAbort.signal.reason ?? new Error('Aborted');
        }
        const extraHeaders = await resolveHeaders(options.headers);
        const mergedHeaders = new Headers(extraHeaders);
        if (init?.headers) {
          new Headers(init.headers).forEach((value, key) => {
            mergedHeaders.set(key, value);
          });
        }
        const combinedSignal = init?.signal
          ? AbortSignal.any([attemptAbort.signal, init.signal])
          : attemptAbort.signal;
        return fetchImpl(input, {
          ...init,
          headers: mergedHeaders,
          signal: combinedSignal,
        });
      };

      transport = new StreamableHTTPClientTransport(targetUrl, {
        fetch: wrappedFetch,
      });

      await client.connect(transport, { signal: attemptAbort.signal });
      if (signal?.aborted) break;

      let lastSavedCursor = (await cursorStore.get()) ?? null;
      const saveCursor = async (nextCursor: string | null) => {
        if (nextCursor === lastSavedCursor) return;
        await cursorStore.set(nextCursor);
        lastSavedCursor = nextCursor;
      };

      sub = await events.subscribe<T>({
        name: options.event,
        ...(options.args !== undefined ? { arguments: options.args } : {}),
        ...(lastSavedCursor !== null ? { cursor: lastSavedCursor } : {}),
        onGap: (gapCursor) => {
          if (gapCursor === null && lastSavedCursor !== null) {
            lastSavedCursor = null;
            void Promise.resolve(cursorStore.set(null)).catch((err) => safeOnError(err));
          }
          options.onGap?.(gapCursor);
        },
      });

      backoffMs = initialBackoffMs;
      const activeSub = sub;
      const onCancel = () => {
        void activeSub.cancel().catch(() => {});
      };
      attemptAbort.signal.addEventListener('abort', onCancel, { once: true });

      try {
        const iter = activeSub[Symbol.asyncIterator]();
        while (!signal?.aborted) {
          const nextPromise = iter.next();
          if (activeSub.cursor !== lastSavedCursor) {
            await saveCursor(activeSub.cursor);
          }
          const step = await nextPromise;
          if (step.done || signal?.aborted) break;

          const ev = step.value as EventOccurrence & { data: T };
          if (seenEventIds.has(ev.eventId)) {
            if (ev.cursor !== undefined && ev.cursor !== lastSavedCursor) {
              await saveCursor(ev.cursor);
            }
            continue;
          }

          await options.onEvent(ev);
          markSeen(ev.eventId);
          if (ev.cursor !== undefined && ev.cursor !== lastSavedCursor) {
            await saveCursor(ev.cursor);
          }
        }
      } finally {
        attemptAbort.signal.removeEventListener('abort', onCancel);
      }
    } catch (err) {
      if (signal?.aborted) break;
      safeOnError(err);
    } finally {
      signal?.removeEventListener('abort', onOuterAbort);
      attemptAbort.abort();
      await sub?.cancel().catch(() => {});
      await client?.close().catch(() => {});
      await transport?.close().catch(() => {});
    }

    if (signal?.aborted) break;
    await sleepWithAbort(backoffMs, signal);
    backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
  }
}
