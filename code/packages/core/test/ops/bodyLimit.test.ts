import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { PublicError } from '../../src/ops/errors.js';
import {
  BodyTooLargeError,
  DEFAULT_MAX_JSON_BYTES,
  InvalidJsonError,
  parseJsonBody,
  publicError,
  readBodyWithLimit,
  readJsonWithLimit,
} from '../../src/ops/index.js';

describe('readBodyWithLimit', () => {
  it('exports DEFAULT_MAX_JSON_BYTES as 1 MiB', () => {
    expect(DEFAULT_MAX_JSON_BYTES).toBe(1024 * 1024);
  });

  it('rejects a body that was already read instead of returning an empty one', async () => {
    const request = new Request('https://api.example.test/items', { method: 'POST', body: '{"a":1}' });
    await expect(readJsonWithLimit(request)).resolves.toEqual({ a: 1 });
    await expect(readBodyWithLimit(request)).rejects.toThrow('Request body was already read');
    await expect(readJsonWithLimit(request, { allowEmpty: true })).rejects.toThrow('Request body was already read');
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

describe('parseJsonBody', () => {
  const Schema = z.object({
    name: z.string(),
    count: z.number(),
  });

  function jsonRequest(
    body: unknown,
    contentType: string | null = 'application/json',
  ): Request {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return new Request('https://api.example.test/items', {
      method: 'POST',
      headers: contentType === null ? undefined : { 'content-type': contentType },
      body: text,
    });
  }

  it('parses and validates a JSON body with maxBytes and timeoutMs', async () => {
    const req = jsonRequest({ name: 'alpha', count: 3 });
    await expect(
      parseJsonBody(req, Schema, { maxBytes: 128, timeoutMs: 1000 }),
    ).resolves.toEqual({ name: 'alpha', count: 3 });
  });

  it('accepts a charset parameter and +json media types', async () => {
    await expect(
      parseJsonBody(jsonRequest({ name: 'alpha', count: 3 }, 'application/json; charset=utf-8'), Schema),
    ).resolves.toEqual({ name: 'alpha', count: 3 });
    await expect(
      parseJsonBody(
        jsonRequest({ name: 'alpha', count: 3 }, 'application/merge-patch+json; charset=utf-8'),
        Schema,
      ),
    ).resolves.toEqual({ name: 'alpha', count: 3 });
  });

  it('rejects missing or non-JSON Content-Type with PublicError 415', async () => {
    for (const contentType of [null, 'text/plain', 'application/x-www-form-urlencoded']) {
      const error = await parseJsonBody(jsonRequest({ name: 'alpha', count: 3 }, contentType), Schema)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PublicError);
      expect(error).toMatchObject({ status: 415 });
    }
  });

  it('rejects broken JSON with 400 invalid_json', async () => {
    const error = await parseJsonBody(jsonRequest('{"name": '), Schema)
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 400, code: 'invalid_json' });
  });

  it('rejects schema failures with 400 invalid_request naming field paths and never values', async () => {
    const secret = 'super-secret-input-value';
    const NestedSchema = z.object({
      name: z.string(),
      nested: z.object({ email: z.string().email() }),
    });
    const error = await parseJsonBody(
      jsonRequest({ name: 42, nested: { email: secret } }),
      NestedSchema,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PublicError);
    expect(error).toMatchObject({ status: 400, code: 'invalid_request' });
    const message = (error as PublicError).message;
    expect(message).toContain('name');
    expect(message).toContain('nested.email');
    expect(message).not.toContain(secret);
    expect(message).not.toContain('42');

    const reply = publicError(error);
    expect(reply.status).toBe(400);
    const text = await reply.text();
    expect(text).not.toContain(secret);
    expect(text).not.toContain('42');
  });

  it('rejects bodies larger than maxBytes with 413', async () => {
    const req = jsonRequest({ name: 'x'.repeat(200), count: 1 });
    await expect(parseJsonBody(req, Schema, { maxBytes: 20 })).rejects.toMatchObject({
      status: 413,
      code: 'payload_too_large',
    });
  });

  it('bounds long validation field paths, strips control chars, and caps reported paths at 10', async () => {
    const RecSchema = z.record(z.string(), z.number());
    const longKey = `k\n\x1b[31m${'a'.repeat(5000)}`;
    const err1 = (await parseJsonBody(jsonRequest({ [longKey]: 'bad' }), RecSchema).catch(
      (e: unknown) => e,
    )) as PublicError;
    expect(err1.status).toBe(400);
    expect(err1.message.length).toBeLessThan(150);
    expect(err1.message).toContain('…');
    expect(err1.message).not.toContain('\n');
    expect(err1.message).not.toContain('\x1b');

    const manyBad: Record<string, string> = {};
    for (let i = 0; i < 50; i += 1) manyBad[`f${i}`] = 'bad';
    const err2 = (await parseJsonBody(jsonRequest(manyBad), RecSchema).catch(
      (e: unknown) => e,
    )) as PublicError;
    expect(err2.status).toBe(400);
    expect(err2.message).toContain('and 40 more');
    expect(err2.message).not.toContain('f10');
  });
});
