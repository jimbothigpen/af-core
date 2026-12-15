import { describe, expect, it, vi } from 'vitest';
import {
  SystemOneClient,
  SystemOneError,
  decideSystemOne,
} from '../src/index.js';

describe('SystemOneClient', () => {
  it('posts JSON to <baseUrl>/v1/systemone with auth and custom headers', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(url).toBe('https://systemone.example.com/v1/systemone');
      expect(init?.method).toBe('POST');
      expect(init?.headers).toEqual({
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-key',
        'X-Client': 'af-models',
        'X-Trace-Id': 'trace-123',
      });
      expect(JSON.parse(String(init?.body))).toEqual({
        model: 'systemone-v1',
        input: 'route this query',
        candidates: ['fast', 'deep'],
        context: { tenant: 'acme' },
      });

      return new Response(
        JSON.stringify({
          id: 'dec-1',
          decision: 'fast',
          confidence: 0.94,
          reason: 'Simple lookup query',
          model: 'systemone-v1',
          data: { route: 'tier-1' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const client = new SystemOneClient({
      baseUrl: 'https://systemone.example.com///',
      apiKey: 'secret-key',
      headers: { 'X-Client': 'af-models' },
      fetch: fetchMock as unknown as typeof fetch,
    });

    const result = await client.decide<{ route: string }>(
      {
        model: 'systemone-v1',
        input: 'route this query',
        candidates: ['fast', 'deep'],
        context: { tenant: 'acme' },
      },
      { headers: { 'X-Trace-Id': 'trace-123' } },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      id: 'dec-1',
      decision: 'fast',
      confidence: 0.94,
      reason: 'Simple lookup query',
      model: 'systemone-v1',
      data: { route: 'tier-1' },
    });
  });

  it('supports decideSystemOne convenience function and preserves explicit Authorization header', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.headers).toEqual({
        'Content-Type': 'application/json',
        authorization: 'Custom token-abc',
      });
      return new Response(JSON.stringify({ decision: 'allow' }), { status: 200 });
    });

    const result = await decideSystemOne(
      { input: 'hello' },
      {
        baseUrl: 'http://localhost:8080',
        apiKey: 'ignored-because-explicit',
        headers: { authorization: 'Custom token-abc' },
        fetch: fetchMock as unknown as typeof fetch,
      },
    );

    expect(result.decision).toBe('allow');
  });

  it('validates client configuration and request inputs', async () => {
    const fetchMock = vi.fn();

    expect(
      () =>
        new SystemOneClient({
          baseUrl: '',
          fetch: fetchMock as unknown as typeof fetch,
        }),
    ).toThrowError(SystemOneError);

    expect(
      () =>
        new SystemOneClient({
          baseUrl: 'ftp://example.com',
          fetch: fetchMock as unknown as typeof fetch,
        }),
    ).toThrowError(/protocol/);

    expect(
      () =>
        new SystemOneClient({
          baseUrl: 'https://example.com',
          timeoutMs: 0,
          fetch: fetchMock as unknown as typeof fetch,
        }),
    ).toThrowError(/timeoutMs/);

    const client = new SystemOneClient({
      baseUrl: 'https://example.com',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.decide({})).rejects.toMatchObject({
      name: 'SystemOneError',
      code: 'INVALID_REQUEST',
    });
    await expect(
      client.decide({ model: '   ', input: 'hi' }),
    ).rejects.toMatchObject({
      name: 'SystemOneError',
      code: 'INVALID_REQUEST',
    });
    await expect(
      client.decide({ input: 123 as unknown as string }),
    ).rejects.toMatchObject({
      name: 'SystemOneError',
      code: 'INVALID_REQUEST',
    });
    await expect(
      client.decide({ candidates: ['ok', 42 as unknown as string] }),
    ).rejects.toMatchObject({
      name: 'SystemOneError',
      code: 'INVALID_REQUEST',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws descriptive SystemOneError on non-2xx HTTP responses', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response('upstream policy engine unavailable', {
        status: 503,
        statusText: 'Service Unavailable',
      });
    });

    const client = new SystemOneClient({
      baseUrl: 'https://systemone.example.com',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.decide({ input: 'test' })).rejects.toMatchObject({
      name: 'SystemOneError',
      code: 'HTTP_ERROR',
      status: 503,
      responseBody: 'upstream policy engine unavailable',
      message:
        'SystemOne request failed with HTTP 503 Service Unavailable: upstream policy engine unavailable',
    });
  });

  it('validates response JSON and decision payload shape', async () => {
    const badJsonFetch = vi.fn(async () => new Response('not-json', { status: 200 }));
    const client1 = new SystemOneClient({
      baseUrl: 'https://systemone.example.com',
      fetch: badJsonFetch as unknown as typeof fetch,
    });
    await expect(client1.decide({ input: 'test' })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });

    const missingDecisionFetch = vi.fn(
      async () => new Response(JSON.stringify({ confidence: 0.5 }), { status: 200 }),
    );
    const client2 = new SystemOneClient({
      baseUrl: 'https://systemone.example.com',
      fetch: missingDecisionFetch as unknown as typeof fetch,
    });
    await expect(client2.decide({ input: 'test' })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });

    const badConfidenceFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ decision: 'allow', confidence: 'high' }),
          { status: 200 },
        ),
    );
    const client3 = new SystemOneClient({
      baseUrl: 'https://systemone.example.com',
      fetch: badConfidenceFetch as unknown as typeof fetch,
    });
    await expect(client3.decide({ input: 'test' })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  it('aborts and throws TIMEOUT when timeoutMs elapses', async () => {
    const fetchMock = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted', 'AbortError'));
        });
      });
    });

    const client = new SystemOneClient({
      baseUrl: 'https://systemone.example.com',
      timeoutMs: 25,
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.decide({ input: 'slow' })).rejects.toMatchObject({
      name: 'SystemOneError',
      code: 'TIMEOUT',
      message: 'SystemOne request timed out after 25ms.',
    });
  });

  it('handles pre-aborted and mid-flight AbortSignal', async () => {
    const fetchMock = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const client = new SystemOneClient({
      baseUrl: 'https://systemone.example.com',
      timeoutMs: 5_000,
      fetch: fetchMock as unknown as typeof fetch,
    });

    const preAborted = new AbortController();
    preAborted.abort('cancelled');
    await expect(
      client.decide({ input: 'test' }, { signal: preAborted.signal }),
    ).rejects.toMatchObject({
      name: 'SystemOneError',
      code: 'ABORTED',
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const midFlight = new AbortController();
    const promise = client.decide({ input: 'test' }, { signal: midFlight.signal });
    midFlight.abort('user-cancel');
    await expect(promise).rejects.toMatchObject({
      name: 'SystemOneError',
      code: 'ABORTED',
    });
  });

  it('wraps fetch rejections as NETWORK_ERROR', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed: ECONNREFUSED');
    });

    const client = new SystemOneClient({
      baseUrl: 'https://systemone.example.com',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.decide({ input: 'test' })).rejects.toMatchObject({
      name: 'SystemOneError',
      code: 'NETWORK_ERROR',
      message: 'SystemOne network error: fetch failed: ECONNREFUSED',
    });
  });
});
