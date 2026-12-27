import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  SystemOneClient,
  SystemOneError,
  askSystemOne,
  decideSystemOne,
} from '../src/index.js';

const SYSTEMONE_QUESTIONS = {
  skipSearch: {
    type: 'noul',
    instructions: 'Can this query be answered from general knowledge?',
  },
  needsThinking: {
    type: 'noul',
    instructions: 'Does this require multi-step reasoning?',
  },
};

const SYSTEMONE_ANSWERS_RESPONSE = {
  model: 'd3-mini',
  answers: {
    skipSearch: { type: 'noul', noul: 0.82 },
    needsThinking: { type: 'noul', noul: 0.31 },
  },
  usage: { input_tokens: 12, output_tokens: 4 },
};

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

describe('SystemOneClient /v1/systemone { answers } contract', () => {
  it('normalizes baseUrl variants to <origin>/v1/systemone', async () => {
    const seen: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      seen.push(String(url));
      return new Response(JSON.stringify(SYSTEMONE_ANSWERS_RESPONSE), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    for (const baseUrl of [
      'https://systemone.example.com',
      'https://systemone.example.com/',
      'https://systemone.example.com///',
      'https://systemone.example.com/v1',
      'https://systemone.example.com/v1/',
      '  https://systemone.example.com/v1//  ',
    ]) {
      const client = new SystemOneClient({
        baseUrl,
        fetch: fetchMock as unknown as typeof fetch,
      });
      await client.ask({ state: 'User query: hi', questions: SYSTEMONE_QUESTIONS });
    }

    expect(seen).toEqual(
      Array.from(
        { length: 6 },
        () => 'https://systemone.example.com/v1/systemone',
      ),
    );
  });

  it('posts state and questions and returns the raw { answers } payload', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://systemone.example.com/v1/systemone');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({
        model: 'd3-mini',
        state: 'User query: hi',
        questions: SYSTEMONE_QUESTIONS,
      });
      return new Response(JSON.stringify(SYSTEMONE_ANSWERS_RESPONSE), {
        status: 200,
      });
    });

    const client = new SystemOneClient({
      baseUrl: 'https://systemone.example.com/v1',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const response = await client.ask({
      model: 'd3-mini',
      state: 'User query: hi',
      questions: SYSTEMONE_QUESTIONS,
    });

    expect(response).toEqual(SYSTEMONE_ANSWERS_RESPONSE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('supports askSystemOne convenience function', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(SYSTEMONE_ANSWERS_RESPONSE), { status: 200 }),
    );

    const response = await askSystemOne(
      { state: 'User query: hi', questions: SYSTEMONE_QUESTIONS },
      {
        baseUrl: 'http://localhost:8080/v1',
        fetch: fetchMock as unknown as typeof fetch,
      },
    );

    expect(response.answers.skipSearch).toEqual({ type: 'noul', noul: 0.82 });
  });

  it('maps { answers } to a decision in decide() for backwards compatibility', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(SYSTEMONE_ANSWERS_RESPONSE), { status: 200 }),
    );

    const client = new SystemOneClient({
      baseUrl: 'https://systemone.example.com',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const decision = await client.decide<{
      answers: typeof SYSTEMONE_ANSWERS_RESPONSE.answers;
    }>({ state: 'User query: hi', questions: SYSTEMONE_QUESTIONS });

    expect(decision.decision).toBe('skipSearch');
    expect(decision.confidence).toBe(0.82);
    expect(decision.model).toBe('d3-mini');
    expect(decision.data).toEqual({ answers: SYSTEMONE_ANSWERS_RESPONSE.answers });
    expect(decision.usage).toEqual({ input_tokens: 12, output_tokens: 4 });
  });

  it('falls back to probability and score when noul is absent', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          answers: {
            a: { probability: 0.4 },
            b: { score: 0.9 },
            c: {},
          },
        }),
        { status: 200 },
      ),
    );

    const client = new SystemOneClient({
      baseUrl: 'https://systemone.example.com',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const decision = await client.decide({ state: 'x', questions: SYSTEMONE_QUESTIONS });
    expect(decision.decision).toBe('b');
    expect(decision.confidence).toBe(0.9);
  });

  it('validates { answers } response shape', async () => {
    const makeClient = (body: unknown) =>
      new SystemOneClient({
        baseUrl: 'https://systemone.example.com',
        fetch: vi.fn(
          async () => new Response(JSON.stringify(body), { status: 200 }),
        ) as unknown as typeof fetch,
      });

    await expect(
      makeClient({ model: 'd3-mini' }).ask({ state: 'x', questions: SYSTEMONE_QUESTIONS }),
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });

    await expect(
      makeClient({ answers: 'nope' }).ask({ state: 'x', questions: SYSTEMONE_QUESTIONS }),
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });

    await expect(
      makeClient({ answers: { skipSearch: 0.9 } }).ask({
        state: 'x',
        questions: SYSTEMONE_QUESTIONS,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });

    await expect(
      makeClient({ answers: {}, model: 7 }).ask({
        state: 'x',
        questions: SYSTEMONE_QUESTIONS,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });

    await expect(
      makeClient({ answers: {}, usage: 'tokens' }).ask({
        state: 'x',
        questions: SYSTEMONE_QUESTIONS,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });

    await expect(
      makeClient({ answers: {} }).decide({ state: 'x', questions: SYSTEMONE_QUESTIONS }),
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('validates state and questions request fields', async () => {
    const fetchMock = vi.fn();
    const client = new SystemOneClient({
      baseUrl: 'https://systemone.example.com',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(
      client.ask({ state: 42 as unknown as string, questions: SYSTEMONE_QUESTIONS }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    await expect(
      client.ask({ state: 'x', questions: ['skipSearch'] as unknown as Record<string, never> }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    await expect(
      client.ask({
        state: 'x',
        questions: { skipSearch: { type: 'noul' } } as unknown as typeof SYSTEMONE_QUESTIONS,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    await expect(
      client.ask({
        state: 'x',
        questions: { skipSearch: { type: 'noul', instructions: '   ' } },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    await expect(
      client.ask({
        state: 'x',
        questions: { skipSearch: { type: 1 as unknown as string, instructions: 'q' } },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('surfaces HTTP errors from /v1/systemone without retrying', async () => {
    const fetchMock = vi.fn(async () =>
      new Response('unsupported', { status: 404, statusText: 'Not Found' }),
    );

    const client = new SystemOneClient({
      baseUrl: 'https://systemone.example.com/v1',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(
      client.ask({ state: 'x', questions: SYSTEMONE_QUESTIONS }),
    ).rejects.toMatchObject({
      code: 'HTTP_ERROR',
      status: 404,
      responseBody: 'unsupported',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('SystemOneClient object state and typed answers', () => {
  const askWith = async (answer: Record<string, unknown>) => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ answers: { q: answer } }), { status: 200 }),
    );
    const response = await askSystemOne(
      { state: 'x', questions: { q: { instructions: 'Decide.' } } },
      {
        baseUrl: 'https://systemone.example.test',
        fetch: fetchMock as unknown as typeof fetch,
      },
    );
    return response.answers.q!;
  };

  it('types a noul answer', async () => {
    const answer = await askWith({ type: 'noul', noul: 0.63 });

    expectTypeOf(answer.noul).toEqualTypeOf<number | undefined>();
    expect(answer.noul).toBe(0.63);
  });

  it('types a choice answer with its probabilities', async () => {
    const answer = await askWith({
      type: 'choice',
      choice: 'billing',
      probabilities: { billing: 0.9, shipping: 0.1 },
      confidence: 0.8,
    });

    expectTypeOf(answer.choice).toEqualTypeOf<string | undefined>();
    expectTypeOf(answer.probabilities).toEqualTypeOf<Record<string, number> | undefined>();
    expectTypeOf(answer.confidence).toEqualTypeOf<number | undefined>();
    expect(answer.choice).toBe('billing');
    expect(answer.probabilities).toEqual({ billing: 0.9, shipping: 0.1 });
  });

  it('types a score answer with its legend', async () => {
    const answer = await askWith({
      type: 'score',
      score: 1.4,
      legend: { '0': 'can wait', '1': 'today' },
      probabilities: { '0': 0.3, '1': 0.7 },
      confidence: 0.4,
    });

    expectTypeOf(answer.score).toEqualTypeOf<number | undefined>();
    expectTypeOf(answer.legend).toEqualTypeOf<Record<string, unknown> | undefined>();
    expect(answer.score).toBe(1.4);
    expect(answer.legend).toEqual({ '0': 'can wait', '1': 'today' });
  });

  it('posts an object state unchanged from ask() and decide()', async () => {
    interface Ticket {
      customer: string;
      messages: number;
    }
    const state: Ticket = { customer: 'charged twice', messages: 2 };
    const bodies: unknown[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(SYSTEMONE_ANSWERS_RESPONSE), { status: 200 });
    });
    const client = new SystemOneClient({
      baseUrl: 'https://systemone.example.test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await client.ask({ state, questions: SYSTEMONE_QUESTIONS });
    await client.decide({ state, questions: SYSTEMONE_QUESTIONS });

    expect(bodies).toEqual([
      { state, questions: SYSTEMONE_QUESTIONS },
      { state, questions: SYSTEMONE_QUESTIONS },
    ]);
  });

  it('still rejects a state that is neither text nor an object', async () => {
    const fetchMock = vi.fn();
    const client = new SystemOneClient({
      baseUrl: 'https://systemone.example.test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    for (const state of [42, true, null, ['a']]) {
      await expect(
        client.ask({ state: state as unknown as string, questions: SYSTEMONE_QUESTIONS }),
      ).rejects.toMatchObject({
        code: 'INVALID_REQUEST',
        message: 'Invalid SystemOne request: "state" must be a string or an object when provided.',
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
