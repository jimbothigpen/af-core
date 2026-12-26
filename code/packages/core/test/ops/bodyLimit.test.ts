import { describe, expect, it, vi } from 'vitest';
import { PublicError } from '../../src/ops/errors.js';
import {
  BodyTooLargeError,
  DEFAULT_MAX_JSON_BYTES,
  InvalidJsonError,
  readBodyWithLimit,
  readJsonWithLimit,
} from '../../src/ops/index.js';

describe('readBodyWithLimit', () => {
  it('exports DEFAULT_MAX_JSON_BYTES as 1 MiB', () => {
    expect(DEFAULT_MAX_JSON_BYTES).toBe(1024 * 1024);
  });

  it('reads empty and multi-chunk bodies within maxBytes', async () => {
    const emptyReq = new Request('https://api.example.test/items', { method: 'POST' });
    expect(await readBodyWithLimit(emptyReq)).toEqual(new Uint8Array(0));

    const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])];
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) {
          controller.enqueue(chunks[index++]!);
        } else {
          controller.close();
        }
      },
    });
    const req = new Request('https://api.example.test/items', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit);

    const bytes = await readBodyWithLimit(req, { maxBytes: 5 });
    expect(bytes).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
  });

  it('rejects immediately on oversized Content-Length without reading stream chunks', async () => {
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(10));
      },
      cancel() {
        cancelled = true;
      },
    });

    const req = new Request('https://api.example.test/items', {
      method: 'POST',
      headers: { 'content-length': '2000' },
      body: stream,
      duplex: 'half',
    } as RequestInit);

    await expect(readBodyWithLimit(req, { maxBytes: 1000 })).rejects.toMatchObject({
      name: 'BodyTooLargeError',
      status: 413,
      code: 'payload_too_large',
      maxBytes: 1000,
      receivedBytes: 2000,
    });
    expect(pulled).toBe(0);
    expect(cancelled).toBe(true);
  });

  it('aborts and cancels ReadableStream pre-buffering as soon as chunks exceed maxBytes', async () => {
    let pulled = 0;
    let cancelled = false;
    const chunkSizes = [400, 400, 400, 400];

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const size = chunkSizes[pulled];
        pulled += 1;
        if (size === undefined) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(size).fill(65));
      },
      cancel() {
        cancelled = true;
      },
    });

    const req = new Request('https://api.example.test/items', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit);

    await expect(readBodyWithLimit(req, { maxBytes: 700 })).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(cancelled).toBe(true);
    // Chunks 1 (400B) and 2 (800B > 700B) are pulled; chunks 3 and 4 are never read.
    expect(pulled).toBe(2);
  });

  for (const timeoutMs of [25, undefined]) {
    it(`cancels a stalled upload at ${timeoutMs ?? 30000}ms without awaiting cancellation`, async () => {
      vi.useFakeTimers();
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const stream = new ReadableStream<Uint8Array>({ cancel });
      const request = new Request('https://api.example.test/items', {
        method: 'POST', body: stream, duplex: 'half',
      } as RequestInit);
      try {
        const options = { timeoutMs };
        const outcome = readBodyWithLimit(request, options as Parameters<typeof readBodyWithLimit>[1])
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(timeoutMs ?? 30000);
        expect(cancel).toHaveBeenCalledOnce();
        expect(await outcome).toBeInstanceOf(PublicError);
        expect(await outcome).toMatchObject({ status: 408, code: 'request_timeout' });
        expect(stream.locked).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  }

  for (const alreadyAborted of [false, true]) {
    it(`cancels an ${alreadyAborted ? 'already aborted' : 'aborting'} upload`, async () => {
      const controller = new AbortController();
      const reason = new Error('upload stopped');
      if (alreadyAborted) controller.abort(reason);
      const cancel = vi.fn();
      const stream = new ReadableStream<Uint8Array>({ cancel });
      const request = new Request('https://api.example.test/items', {
        method: 'POST', body: stream, duplex: 'half',
      } as RequestInit);
      const options = { signal: controller.signal };
      const outcome = readBodyWithLimit(request, options as Parameters<typeof readBodyWithLimit>[1])
        .catch((error: unknown) => error);
      if (!alreadyAborted) controller.abort(reason);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(cancel).toHaveBeenCalledOnce();
      expect(await outcome).toBe(reason);
      expect(stream.locked).toBe(false);
    });
  }

  it('reads a normal upload and removes its timer and abort listener', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const request = new Request('https://api.example.test/items', { method: 'POST', body: '{"ok":true}' });
    try {
      const options = { timeoutMs: 100, signal: controller.signal };
      await expect(readJsonWithLimit(request, options as Parameters<typeof readJsonWithLimit>[1]))
        .resolves.toEqual({ ok: true });
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects invalid maxBytes configuration', async () => {
    const req = new Request('https://api.example.test/items', { method: 'POST', body: 'hi' });
    await expect(readBodyWithLimit(req, { maxBytes: -1 })).rejects.toThrow(RangeError);
    await expect(readBodyWithLimit(req, { maxBytes: Number.NaN })).rejects.toThrow(RangeError);
  });
});

describe('readJsonWithLimit', () => {
  it('parses valid JSON within the limit', async () => {
    const req = new Request('https://api.example.test/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'alpha', count: 3 }),
    });
    await expect(readJsonWithLimit<{ name: string; count: number }>(req, { maxBytes: 128 })).resolves.toEqual({
      name: 'alpha',
      count: 3,
    });
  });

  it('throws BodyTooLargeError (413) before calling JSON.parse on oversized payloads', async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        // Invalid JSON bytes on purpose: must still fail with 413, not 400.
        controller.enqueue(new TextEncoder().encode('{not-json-at-all-'));
      },
    });
    const req = new Request('https://api.example.test/items', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit);

    await expect(readJsonWithLimit(req, { maxBytes: 10 })).rejects.toMatchObject({
      status: 413,
      code: 'payload_too_large',
    });
    expect(pulled).toBe(1);
  });

  it('throws InvalidJsonError (400) on malformed JSON, bad UTF-8, or empty body by default', async () => {
    const badJsonReq = new Request('https://api.example.test/items', {
      method: 'POST',
      body: '{"unterminated": ',
    });
    await expect(readJsonWithLimit(badJsonReq)).rejects.toMatchObject({
      name: 'InvalidJsonError',
      status: 400,
      code: 'invalid_json',
    });

    const badUtf8Req = new Request('https://api.example.test/items', {
      method: 'POST',
      body: new Uint8Array([0xff, 0xfe, 0xfd]),
    });
    await expect(readJsonWithLimit(badUtf8Req)).rejects.toBeInstanceOf(InvalidJsonError);

    const emptyReq = new Request('https://api.example.test/items', { method: 'POST', body: '   ' });
    await expect(readJsonWithLimit(emptyReq)).rejects.toBeInstanceOf(InvalidJsonError);
  });

  it('returns undefined for empty bodies when allowEmpty is true', async () => {
    const emptyReq = new Request('https://api.example.test/items', { method: 'POST' });
    await expect(readJsonWithLimit(emptyReq, { allowEmpty: true })).resolves.toBeUndefined();

    const whitespaceReq = new Request('https://api.example.test/items', { method: 'POST', body: ' \n\t ' });
    await expect(readJsonWithLimit(whitespaceReq, { allowEmpty: true })).resolves.toBeUndefined();
  });
});
