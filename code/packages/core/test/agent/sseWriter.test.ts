import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  encodeSseEvent,
  formatSseEvent,
  createSseResponse,
  toSseResponse,
} from '../../src/agent/index.js';
import type { AgentEvent } from '../../src/agent/types.js';
import { PublicError } from '../../src/ops/errors.js';

describe('formatSseEvent', () => {
  it('formats multiline data as multiple data lines', () => {
    const frame = formatSseEvent({
      event: 'message',
      data: 'first line\nsecond line\r\nthird line',
    });
    expect(frame).toBe(
      'event: message\ndata: first line\ndata: second line\ndata: third line\n\n',
    );
  });

  it('includes id and retry fields when provided', () => {
    const frame = formatSseEvent({
      event: 'update',
      id: 'evt-42',
      retry: 3000,
      data: 'payload',
    });
    expect(frame).toBe('event: update\nid: evt-42\nretry: 3000\ndata: payload\n\n');
  });

  it('omits event when not provided', () => {
    expect(formatSseEvent({ data: 'hello' })).toBe('data: hello\n\n');
  });
});

describe('createSseResponse', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sets SSE headers and merges custom headers', async () => {
    async function* source() {
      yield { event: 'ping', data: 'ok' };
    }
    const res = createSseResponse(source(), {
      heartbeatMs: 0,
      headers: { 'x-request-id': 'req-1' },
    });
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    expect(res.headers.get('x-request-id')).toBe('req-1');
    expect(await res.text()).toBe('event: ping\ndata: ok\n\n');
  });

  it('emits heartbeat comment lines with fake timers and disables when heartbeatMs is 0', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    async function* slowSource() {
      await gate;
      yield { event: 'done', data: 'ok' };
    }

    const res = createSseResponse(slowSource(), { heartbeatMs: 1000 });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    const firstRead = reader.read();
    await vi.advanceTimersByTimeAsync(1000);
    const chunk1 = await firstRead;
    expect(chunk1.done).toBe(false);
    expect(decoder.decode(chunk1.value)).toBe(': heartbeat\n\n');

    const secondRead = reader.read();
    await vi.advanceTimersByTimeAsync(1000);
    const chunk2 = await secondRead;
    expect(chunk2.done).toBe(false);
    expect(decoder.decode(chunk2.value)).toBe(': heartbeat\n\n');

    release();
    const thirdChunk = await reader.read();
    expect(decoder.decode(thirdChunk.value)).toBe('event: done\ndata: ok\n\n');
    const endChunk = await reader.read();
    expect(endChunk.done).toBe(true);
  });

  it('does not emit heartbeats when heartbeatMs is 0', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    async function* slowSource() {
      await gate;
      yield { data: 'final' };
    }

    const res = createSseResponse(slowSource(), { heartbeatMs: 0 });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    let settled = false;
    const readPromise = reader.read().then((r) => {
      settled = true;
      return r;
    });

    await vi.advanceTimersByTimeAsync(30000);
    expect(settled).toBe(false);

    release();
    const chunk = await readPromise;
    expect(decoder.decode(chunk.value)).toBe('data: final\n\n');
    await reader.cancel();
  });

  it('calls source return() when the client leaves', async () => {
    let returnCalled = false;
    const source: AsyncIterable<{ data: string }> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return new Promise(() => {});
          },
          async return() {
            returnCalled = true;
            return { value: undefined, done: true };
          },
        };
      },
    };

    const res = createSseResponse(source, { heartbeatMs: 0 });
    const reader = res.body!.getReader();
    void reader.read();
    await reader.cancel('client-left');
    expect(returnCalled).toBe(true);
  });

  it('calls source return() and closes when signal aborts', async () => {
    let returnCalled = false;
    const controller = new AbortController();
    const source: AsyncIterable<{ data: string }> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return new Promise(() => {});
          },
          async return() {
            returnCalled = true;
            return { value: undefined, done: true };
          },
        };
      },
    };

    const res = createSseResponse(source, { heartbeatMs: 0, signal: controller.signal });
    const reader = res.body!.getReader();
    const readPromise = reader.read();
    controller.abort();
    const result = await readPromise;
    expect(result.done).toBe(true);
    expect(returnCalled).toBe(true);
  });

  it.each(['abort', 'cancel'] as const)('ends cleanly when cleanup throws on %s', async (mode) => {
    let cleanedUp = false;
    async function* source() {
      try {
        while (true) yield { data: 'event' };
      } finally {
        cleanedUp = true;
        throw new Error('cleanup failed');
      }
    }
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const controller = new AbortController();
      const response = createSseResponse(source(), { heartbeatMs: 0, signal: controller.signal });
      const reader = response.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      if (mode === 'abort') {
        controller.abort();
      } else {
        await expect(reader.cancel()).resolves.toBeUndefined();
      }
      expect((await reader.read()).done).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(cleanedUp).toBe(true);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('emits one error event with public text then ends when source throws a PublicError', async () => {
    async function* failingSource() {
      yield { event: 'status', data: 'started' };
      throw new PublicError(400, 'bad_request', 'Invalid stream parameter');
    }

    const text = await createSseResponse(failingSource(), { heartbeatMs: 0 }).text();
    expect(text).toBe(
      'event: status\ndata: started\n\nevent: error\ndata: Invalid stream parameter\n\n',
    );
  });

  it('masks internal error details and emits one error event with public text then ends', async () => {
    async function* failingSource() {
      yield { event: 'status', data: 'started' };
      throw new Error('postgres://secret-credentials@internal');
    }

    const text = await createSseResponse(failingSource(), { heartbeatMs: 0 }).text();
    expect(text).toMatch(/^event: status\ndata: started\n\nevent: error\ndata: Internal error \(requestId: [0-9a-f-]+\)\n\n$/);
    expect(text).not.toContain('secret-credentials');
  });
});

describe('AgentEvent SSE output compatibility', () => {
  it('keeps encodeSseEvent and toSseResponse output byte-for-byte unchanged', async () => {
    const sampleEvents: AgentEvent[] = [
      { type: 'status', status: 'started' },
      { type: 'text_delta', text: 'hello\nworld' },
      { type: 'tool_call', id: 'c1', name: 'search', arguments: { q: 'x' } },
      { type: 'tool_result', id: 'c1', name: 'search', ok: true, output: 'done' },
      { type: 'error', error: 'oops', finishReason: 'error' },
    ];

    const expected = sampleEvents
      .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
      .join('');

    expect(sampleEvents.map(encodeSseEvent).join('')).toBe(expected);

    async function* source(): AsyncGenerator<AgentEvent> {
      for (const e of sampleEvents) yield e;
    }

    const response = toSseResponse(source());
    expect(await response.text()).toBe(expected);
  });
});
