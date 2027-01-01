import { describe, expect, it, vi } from 'vitest';
import {
  MAX_RERANK_DOC_CHARS,
  MAX_RERANK_DOCS,
  RERANK_SKIP_THRESHOLD,
  RERANK_TIMEOUT_MS,
  RerankerClient,
  rerankDocuments,
} from '../src/index.js';
import { createReranker, type ChatModel } from '@agent-fabric/core/ai';

describe('RerankerClient', () => {
  it('re-exports core reranker guardrail constants', () => {
    expect(MAX_RERANK_DOCS).toBe(16);
    expect(MAX_RERANK_DOC_CHARS).toBe(450);
    expect(RERANK_TIMEOUT_MS).toBe(35_000);
    expect(RERANK_SKIP_THRESHOLD).toBe(3);
  });

  it('posts JSON to <baseUrl>/rerank with auth/custom headers and sorts results best-first', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(url).toBe('http://localhost:8000/rerank');
      expect(init?.method).toBe('POST');
      expect(init?.headers).toEqual({
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-token',
        'X-Client': 'af-models',
        'X-Trace': 'trace-42',
      });
      expect(JSON.parse(String(init?.body))).toEqual({
        query: 'gpu memory',
        documents: ['alpha', 'beta', 'gamma', 'delta'],
        model: 'bge-reranker-v2-m3',
        top_n: 3,
        return_documents: false,
      });

      return new Response(
        JSON.stringify({
          results: [
            { index: 2, relevance_score: 0.91 },
            { index: 0, relevance_score: 0.42 },
            { index: 3, score: 0.77 },
            { index: 1, relevance_score: 0.12 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const client = new RerankerClient({
      baseUrl: 'http://localhost:8000///',
      model: 'bge-reranker-v2-m3',
      apiKey: 'secret-token',
      headers: { 'X-Client': 'af-models' },
      fetch: fetchMock as unknown as typeof fetch,
    });

    const res = await client.rerank(
      {
        query: 'gpu memory',
        documents: ['alpha', 'beta', 'gamma', 'delta'],
        documentIds: ['d0', 'd1', 'd2', 'd3'],
        topN: 3,
        returnDocuments: false,
      },
      { headers: { 'X-Trace': 'trace-42' } },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.skipped).toBe(false);
    expect(res.failOpen).toBe(false);
    expect(res.results).toEqual([
      { index: 2, document: 'gamma', id: 'd2', score: 0.91 },
      { index: 3, document: 'delta', id: 'd3', score: 0.77 },
      { index: 0, document: 'alpha', id: 'd0', score: 0.42 },
    ]);
  });

  it('preserves explicit case-insensitive Authorization header over apiKey', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.headers).toEqual({
        'Content-Type': 'application/json',
        authorization: 'Custom my-key',
      });
      return new Response(
        JSON.stringify({
          results: [
            { index: 0, score: 0.5 },
            { index: 1, score: 0.8 },
            { index: 2, score: 0.2 },
            { index: 3, score: 0.1 },
          ],
        }),
        { status: 200 },
      );
    });

    const res = await rerankDocuments(
      { query: 'q', documents: ['a', 'b', 'c', 'd'] },
      {
        baseUrl: 'https://rerank.example.com',
        apiKey: 'ignored-key',
        headers: { authorization: 'Custom my-key' },
        fetch: fetchMock as unknown as typeof fetch,
      },
    );

    expect(res.failOpen).toBe(false);
    expect(res.results[0]?.index).toBe(1);
  });

  it('truncates documents to maxDocChars and caps sent documents at maxDocs while returning untruncated originals', async () => {
    const longDoc0 = 'A'.repeat(20);
    const longDoc1 = 'B'.repeat(20);
    const longDoc2 = 'C'.repeat(20);
    const longDoc3 = 'D'.repeat(20);
    const longDoc4 = 'E'.repeat(20);

    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body));
      expect(payload.documents).toEqual(['AAAAA', 'BBBBB', 'CCCCC']);
      return new Response(
        JSON.stringify({
          results: [
            { index: 1, relevance_score: 0.9 },
            { index: 2, relevance_score: 0.6 },
            { index: 0, relevance_score: 0.3 },
          ],
        }),
        { status: 200 },
      );
    });

    const client = new RerankerClient({
      baseUrl: 'http://localhost:8000',
      maxDocs: 3,
      maxDocChars: 5,
      skipThreshold: 1,
      fetch: fetchMock as unknown as typeof fetch,
    });

    const res = await client.rerank({
      query: 'test',
      documents: [longDoc0, longDoc1, longDoc2, longDoc3, longDoc4],
    });

    expect(res.skipped).toBe(false);
    expect(res.failOpen).toBe(false);
    expect(res.results).toEqual([
      { index: 1, document: longDoc1, score: 0.9 },
      { index: 2, document: longDoc2, score: 0.6 },
      { index: 0, document: longDoc0, score: 0.3 },
      { index: 3, document: longDoc3, score: 0 },
      { index: 4, document: longDoc4, score: 0 },
    ]);
  });

  it('skips reranking without calling fetch when documents.length <= skipThreshold', async () => {
    const fetchMock = vi.fn();
    const client = new RerankerClient({
      baseUrl: 'http://localhost:8000',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const res = await client.rerank({
      query: 'short list',
      documents: ['doc1', 'doc2', 'doc3'],
      documentIds: ['id1', 'id2', 'id3'],
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(res).toEqual({
      results: [
        { index: 0, document: 'doc1', id: 'id1', score: 0 },
        { index: 1, document: 'doc2', id: 'id2', score: 0 },
        { index: 2, document: 'doc3', id: 'id3', score: 0 },
      ],
      skipped: true,
      failOpen: false,
      reason: 'too_few_candidates',
    });
  });

  it('fails open on HTTP 500 error', async () => {
    const fetchMock = vi.fn(
      async () => new Response('upstream overloaded', { status: 500, statusText: 'Internal Server Error' }),
    );
    const client = new RerankerClient({
      baseUrl: 'http://localhost:8000',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const res = await client.rerank({
      query: 'q',
      documents: ['d0', 'd1', 'd2', 'd3'],
    });

    expect(res.skipped).toBe(false);
    expect(res.failOpen).toBe(true);
    expect(res.reason).toContain('HTTP 500');
    expect(res.reason).toContain('upstream overloaded');
    expect(res.results.map((r) => [r.index, r.document, r.score])).toEqual([
      [0, 'd0', 0],
      [1, 'd1', 0],
      [2, 'd2', 0],
      [3, 'd3', 0],
    ]);
  });

  it('fails open on network error', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const client = new RerankerClient({
      baseUrl: 'http://localhost:8000',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const res = await client.rerank({
      query: 'q',
      documents: ['d0', 'd1', 'd2', 'd3'],
    });

    expect(res.skipped).toBe(false);
    expect(res.failOpen).toBe(true);
    expect(res.reason).toContain('fetch failed');
    expect(res.results.map((r) => r.index)).toEqual([0, 1, 2, 3]);
  });

  it('fails open on timeout', async () => {
    const fetchMock = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted.', 'AbortError')),
          { once: true },
        );
      });
    });

    const client = new RerankerClient({
      baseUrl: 'http://localhost:8000',
      timeoutMs: 20,
      fetch: fetchMock as unknown as typeof fetch,
    });

    const res = await client.rerank({
      query: 'q',
      documents: ['d0', 'd1', 'd2', 'd3'],
    });

    expect(res.skipped).toBe(false);
    expect(res.failOpen).toBe(true);
    expect(res.reason).toContain('timed out after 20ms');
    expect(res.results.every((r) => r.score === 0)).toBe(true);
  });

  it('fails open on malformed JSON and invalid response shapes', async () => {
    const malformedFetch = vi.fn(
      async () => new Response('{not valid json', { status: 200 }),
    );
    const client1 = new RerankerClient({
      baseUrl: 'http://localhost:8000',
      fetch: malformedFetch as unknown as typeof fetch,
    });
    const res1 = await client1.rerank({
      query: 'q',
      documents: ['d0', 'd1', 'd2', 'd3'],
    });
    expect(res1.failOpen).toBe(true);
    expect(res1.reason).toContain('Invalid JSON response');

    const invalidShapeFetch = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const client2 = new RerankerClient({
      baseUrl: 'http://localhost:8000',
      fetch: invalidShapeFetch as unknown as typeof fetch,
    });
    const res2 = await client2.rerank({
      query: 'q',
      documents: ['d0', 'd1', 'd2', 'd3'],
    });
    expect(res2.failOpen).toBe(true);
    expect(res2.reason).toContain('missing results array');
  });

  it('fails open when caller signal is already aborted', async () => {
    const fetchMock = vi.fn();
    const controller = new AbortController();
    controller.abort('cancelled');

    const client = new RerankerClient({
      baseUrl: 'http://localhost:8000',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const res = await client.rerank(
      { query: 'q', documents: ['d0', 'd1', 'd2', 'd3'] },
      { signal: controller.signal },
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.failOpen).toBe(true);
    expect(res.reason).toBe('aborted');
  });

  it('validates client configuration', () => {
    const fetchMock = vi.fn() as unknown as typeof fetch;
    expect(() => new RerankerClient({ baseUrl: '', fetch: fetchMock })).toThrow();
    expect(() => new RerankerClient({ baseUrl: 'ftp://example.com', fetch: fetchMock })).toThrow();
    expect(
      () => new RerankerClient({ baseUrl: 'http://localhost:8000', timeoutMs: 0, fetch: fetchMock }),
    ).toThrow();
  });

  it('fails open when results have no entry with a valid index and finite score', async () => {
    const docs = ['d0', 'd1', 'd2', 'd3'];
    const payloads = [
      { results: [] },
      { results: [{ relevance_score: 0.9 }, { index: '1', score: 0.8 }] },
      {
        results: [
          { index: 0 },
          { index: 1, relevance_score: null },
          { index: 2, score: '0.5' },
          { index: 99, relevance_score: 0.9 },
        ],
      },
    ];

    for (const payload of payloads) {
      const fetchMock = vi.fn(
        async () => new Response(JSON.stringify(payload), { status: 200 }),
      );
      const client = new RerankerClient({
        baseUrl: 'http://localhost:8000',
        fetch: fetchMock as unknown as typeof fetch,
      });

      const res = await client.rerank({ query: 'q', documents: docs });
      expect(res.skipped).toBe(false);
      expect(res.failOpen).toBe(true);
      expect(res.reason).toBeTruthy();
      expect(res.results).toEqual(
        docs.map((document, index) => ({ index, document, score: 0 })),
      );
    }
  });

  it('places unscored documents last in input order even when scored documents have negative scores', async () => {
    const docs = Array.from({ length: 18 }, (_, i) => `doc-${i}`);
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body));
      expect(payload.documents).toHaveLength(16);
      const results = Array.from({ length: 16 }, (_, i) => ({
        index: i,
        relevance_score: i === 5 ? -0.1 : -1 - i * 0.1,
      }));
      return new Response(JSON.stringify({ results }), { status: 200 });
    });

    const client = new RerankerClient({
      baseUrl: 'http://localhost:8000',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const res = await client.rerank({ query: 'q', documents: docs });
    expect(res.skipped).toBe(false);
    expect(res.failOpen).toBe(false);
    expect(res.results).toHaveLength(18);
    expect(res.results[0]?.index).toBe(5);
    expect(res.results[0]?.score).toBe(-0.1);
    expect(res.results.slice(0, 16).every((item) => item.score < 0)).toBe(true);
    expect(res.results.slice(16).map((item) => [item.index, item.score])).toEqual([
      [16, 0],
      [17, 0],
    ]);
  });

  it('truncates HTTP error reason to 100 chars and omits HTML error pages', async () => {
    const htmlPage = `<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1><p>${'upstream error '.repeat(100)}</p></body></html>`;
    const fetchMock = vi.fn(
      async () =>
        new Response(htmlPage, {
          status: 502,
          statusText: 'Bad Gateway',
          headers: { 'Content-Type': 'text/html' },
        }),
    );

    const client = new RerankerClient({
      baseUrl: 'http://localhost:8000',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const res = await client.rerank({
      query: 'q',
      documents: ['d0', 'd1', 'd2', 'd3'],
    });

    expect(res.skipped).toBe(false);
    expect(res.failOpen).toBe(true);
    expect(res.reason).toContain('HTTP 502');
    expect(res.reason!.length).toBeLessThanOrEqual(100);
    expect(res.reason).not.toContain('<html');
    expect(res.reason).not.toContain('upstream error');
  });
});

describe('RerankerClient targets, queue and time limits', () => {
  const docs = ['d0', 'd1', 'd2', 'd3'];
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const answer = () =>
    new Response(
      JSON.stringify({ results: docs.map((_, index) => ({ index, score: (index + 1) / 10 })) }),
      { status: 200 },
    );

  /** Fetch whose answers the test gives; it ignores the abort signal unless asked. */
  function manualFetch() {
    const calls: {
      url: string;
      body: { query: string; model?: string };
      headers: Record<string, string>;
      signal: AbortSignal;
      reply: (res?: Response) => void;
    }[] = [];
    const fetch = (input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((resolve) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body)),
          headers: init?.headers as Record<string, string>,
          signal: init?.signal as AbortSignal,
          reply: (res = answer()) => resolve(res),
        });
      });
    return { calls, fetch: fetch as typeof globalThis.fetch };
  }

  const request = (query: string) => ({ query, documents: docs });

  it('serves waiting calls first in, first out, maxConcurrent at a time', async () => {
    const { calls, fetch } = manualFetch();
    const client = new RerankerClient({
      baseUrl: 'http://fifo.example.test',
      maxConcurrent: 2,
      fetch,
    });
    const pending = ['a', 'b', 'c', 'd', 'e'].map((q) => client.rerank(request(q)));
    await sleep(5);
    expect(calls.map((c) => c.body.query)).toEqual(['a', 'b']);
    calls[1]!.reply();
    await sleep(5);
    expect(calls.map((c) => c.body.query)).toEqual(['a', 'b', 'c']);
    calls[0]!.reply();
    await sleep(5);
    expect(calls.map((c) => c.body.query)).toEqual(['a', 'b', 'c', 'd']);
    calls[2]!.reply();
    calls[3]!.reply();
    await sleep(5);
    calls[4]!.reply();
    const results = await Promise.all(pending);
    expect(results.every((r) => r.reranked === true && !r.failOpen)).toBe(true);
    expect(results[0]?.results[0]?.index).toBe(3);
  });

  it('shares the queue between clients of the same target', async () => {
    const { calls, fetch } = manualFetch();
    const options = { baseUrl: 'http://shared.example.test', maxConcurrent: 1, fetch };
    const first = rerankDocuments(request('a'), options);
    const second = rerankDocuments(request('b'), options);
    await sleep(5);
    expect(calls).toHaveLength(1);
    calls[0]!.reply();
    await sleep(5);
    expect(calls).toHaveLength(2);
    calls[1]!.reply();
    await Promise.all([first, second]);
  });

  it('counts the wait into totalMs and returns the given order with reranked: false', async () => {
    const { calls, fetch } = manualFetch();
    const client = new RerankerClient({
      baseUrl: 'http://total.example.test',
      maxConcurrent: 1,
      totalMs: 80,
      fetch,
    });
    const start = Date.now();
    const [first, second] = await Promise.all([
      client.rerank(request('a')),
      client.rerank(request('b')),
    ]);
    expect(Date.now() - start).toBeLessThan(1000);
    for (const res of [first, second]) {
      expect(res).toMatchObject({ reranked: false, failOpen: true, reason: 'busy' });
      expect(res.results.map((r) => r.document)).toEqual(docs);
    }
    // The second call never got a turn, and the queue is free again.
    expect(calls.map((c) => c.body.query)).toEqual(['a']);
    expect(calls[0]!.signal.aborted).toBe(true);
    const third = client.rerank(request('c'));
    await sleep(5);
    calls[1]!.reply();
    expect((await third).reranked).toBe(true);
  });

  it('gives a call that waited only what is left of totalMs', async () => {
    const { calls, fetch } = manualFetch();
    const client = new RerankerClient({
      baseUrl: 'http://left.example.test',
      maxConcurrent: 1,
      totalMs: 150,
      fetch,
    });
    const first = client.rerank(request('a'));
    await sleep(60);
    const start = Date.now();
    const second = client.rerank(request('b'));
    await sleep(60);
    calls[0]!.reply();
    expect((await first).reranked).toBe(true);
    expect((await second).reason).toBe('busy');
    expect(calls).toHaveLength(2);
    expect(Date.now() - start).toBeLessThan(600);
  });

  it('removes a call from the queue at once when its caller aborts while waiting', async () => {
    const { calls, fetch } = manualFetch();
    const client = new RerankerClient({
      baseUrl: 'http://abort.example.test',
      maxConcurrent: 1,
      fetch,
    });
    const controller = new AbortController();
    const first = client.rerank(request('a'));
    const given = client.rerank(request('b'), { signal: controller.signal });
    const third = client.rerank(request('c'));
    await sleep(5);
    controller.abort();
    // Settles while the first request is still open.
    expect(await given).toMatchObject({ reranked: false, failOpen: true, reason: 'aborted' });
    calls[0]!.reply();
    await sleep(5);
    expect(calls.map((c) => c.body.query)).toEqual(['a', 'c']);
    calls[1]!.reply();
    await Promise.all([first, third]);
  });

  it('frees the target when the caller aborts a request the transport does not end', async () => {
    const { calls, fetch } = manualFetch();
    const client = new RerankerClient({
      baseUrl: 'http://abort-open.example.test',
      maxConcurrent: 1,
      fetch,
    });
    const controller = new AbortController();
    const first = client.rerank(request('a'), { signal: controller.signal });
    const second = client.rerank(request('b'));
    await sleep(5);
    controller.abort();
    expect((await first).reason).toBe('aborted');
    await sleep(5);
    expect(calls.map((c) => c.body.query)).toEqual(['a', 'b']);
    calls[1]!.reply();
    expect((await second).reranked).toBe(true);
  });

  it('asks the second target after the first failed, with its own model, key and headers', async () => {
    const { calls, fetch } = manualFetch();
    const client = new RerankerClient({
      targets: [
        { baseUrl: 'http://one.example.test', model: 'm1' },
        {
          baseUrl: 'http://two.example.test/v1/',
          model: 'm2',
          apiKey: 'k2',
          headers: { 'X-Target': '2' },
        },
      ],
      headers: { 'X-Client': 'c' },
      fetch,
    });
    const pending = client.rerank(request('a'));
    await sleep(5);
    expect(calls.map((c) => c.url)).toEqual(['http://one.example.test/rerank']);
    calls[0]!.reply(new Response('down', { status: 503 }));
    await sleep(5);
    expect(calls[1]!.url).toBe('http://two.example.test/v1/rerank');
    expect(calls[1]!.body.model).toBe('m2');
    expect(calls[1]!.headers).toEqual({
      'X-Client': 'c',
      'X-Target': '2',
      'Content-Type': 'application/json',
      Authorization: 'Bearer k2',
    });
    calls[1]!.reply();
    expect(await pending).toMatchObject({ reranked: true, failOpen: false });
  });

  it('ends a request at the budgetMs of its target and moves on', async () => {
    const { calls, fetch } = manualFetch();
    const client = new RerankerClient({
      targets: [
        { baseUrl: 'http://slow.example.test', budgetMs: 30 },
        { baseUrl: 'http://next.example.test' },
      ],
      budgetMs: 5_000,
      fetch,
    });
    const pending = client.rerank(request('a'));
    await sleep(80);
    expect(calls[0]!.signal.aborted).toBe(true);
    calls[1]!.reply();
    expect((await pending).reranked).toBe(true);
  });

  it('reports the last failure when no target answered', async () => {
    const { fetch } = manualFetch();
    const client = new RerankerClient({
      targets: [
        { baseUrl: 'http://none-1.example.test' },
        { baseUrl: 'http://none-2.example.test' },
      ],
      budgetMs: 20,
      fetch,
    });
    const res = await client.rerank(request('a'));
    expect(res).toMatchObject({
      reranked: false,
      failOpen: true,
      reason: 'Reranker request timed out after 20ms',
    });
    expect(res.results.map((r) => r.document)).toEqual(docs);
  });

  it('takes a free later target when the first one is busy', async () => {
    const { calls, fetch } = manualFetch();
    const client = new RerankerClient({
      targets: [
        { baseUrl: 'http://busy-1.example.test' },
        { baseUrl: 'http://busy-2.example.test' },
      ],
      maxConcurrent: 1,
      fetch,
    });
    const pending = ['a', 'b', 'c'].map((q) => client.rerank(request(q)));
    await sleep(5);
    expect(calls.map((c) => c.url)).toEqual([
      'http://busy-1.example.test/rerank',
      'http://busy-2.example.test/rerank',
    ]);
    calls[1]!.reply();
    await sleep(5);
    expect(calls[2]!.url).toBe('http://busy-2.example.test/rerank');
    calls[0]!.reply();
    calls[2]!.reply();
    await Promise.all(pending);
  });

  it('races all free targets, ignores failures and aborts losers', async () => {
    const { calls, fetch } = manualFetch();
    const client = new RerankerClient({
      targets: [1, 2, 3].map((n) => ({ baseUrl: `http://race-${n}.test` })),
      raceFreeTargets: true,
      maxConcurrent: 1,
      fetch,
    });
    const pending = client.rerank(request('a'));
    await sleep(5);
    expect(calls).toHaveLength(3);
    calls[0]!.reply(new Response('down', { status: 503 }));
    await sleep(5);
    expect(calls[2]!.signal.aborted).toBe(false);
    calls[1]!.reply();
    expect((await pending).reranked).toBe(true);
    expect(calls[2]!.signal.aborted).toBe(true);
  });

  it('bounds only waiting calls and restores the queue budget after cancellation', async () => {
    const { calls, fetch } = manualFetch();
    const client = new RerankerClient({
      baseUrl: 'http://bounded.test', maxConcurrent: 1, maxQueue: 1, fetch,
    });
    const first = client.rerank(request('a'));
    const controller = new AbortController();
    const queued = client.rerank(request('b'), { signal: controller.signal });
    const overflow = client.rerank(request('c'));
    expect(await overflow).toMatchObject({ failOpen: true, reason: 'busy' });
    controller.abort();
    expect((await queued).reason).toBe('aborted');
    const next = client.rerank(request('d'));
    calls[0]!.reply();
    await sleep(5);
    expect(calls.map((c) => c.body.query)).toEqual(['a', 'd']);
    calls[1]!.reply();
    await Promise.all([first, next]);
  });

  it('expires the queue wait budget without aborting an active request', async () => {
    const { calls, fetch } = manualFetch();
    const client = new RerankerClient({
      baseUrl: 'http://queue-time.test', maxConcurrent: 1, queueMs: 20, fetch,
    });
    const first = client.rerank(request('a'));
    expect((await client.rerank(request('b'))).reason).toBe('busy');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal.aborted).toBe(false);
    calls[0]!.reply();
    expect((await first).reranked).toBe(true);
  });

  it('cancels every in-flight race even when fetch ignores caller abort', async () => {
    const { calls, fetch } = manualFetch();
    const client = new RerankerClient({
      targets: [1, 2].map((n) => ({ baseUrl: `http://cancel-race-${n}.test` })),
      raceFreeTargets: true, maxConcurrent: 1, maxQueue: 0, fetch,
    });
    const controller = new AbortController();
    const pending = client.rerank(request('a'), { signal: controller.signal });
    await sleep(5);
    expect(calls).toHaveLength(2);
    controller.abort();
    expect((await pending).reason).toBe('aborted');
    expect(calls.every((c) => c.signal.aborted)).toBe(true);
    const next = client.rerank(request('b'));
    await sleep(5);
    expect(calls).toHaveLength(4);
    calls[2]!.reply();
    expect((await next).reranked).toBe(true);
  });

  it('races only free targets and queues only when every target is busy', async () => {
    const { calls, fetch } = manualFetch();
    const targets = [1, 2].map((n) => ({ baseUrl: `http://subset-${n}.test` }));
    const blocker = new RerankerClient({ baseUrl: targets[0]!.baseUrl, maxConcurrent: 1, fetch });
    const held = blocker.rerank(request('held'));
    const client = new RerankerClient({
      targets, raceFreeTargets: true, maxConcurrent: 1, maxQueue: 1, fetch,
    });
    const active = client.rerank(request('active'));
    const waiting = client.rerank(request('waiting'));
    await sleep(5);
    expect(calls.map((c) => [c.body.query, c.url])).toEqual([
      ['held', 'http://subset-1.test/rerank'],
      ['active', 'http://subset-2.test/rerank'],
    ]);
    expect((await client.rerank(request('overflow'))).reason).toBe('busy');
    calls[1]!.reply();
    await sleep(5);
    expect(calls[2]!.body.query).toBe('waiting');
    expect(calls[2]!.url).toBe('http://subset-2.test/rerank');
    calls[0]!.reply();
    calls[2]!.reply();
    await Promise.all([held, active, waiting]);
  });

  it('cancels an unmanaged request even when its transport ignores abort', async () => {
    const { calls, fetch } = manualFetch();
    const client = new RerankerClient({ baseUrl: 'http://plain-abort.test', fetch });
    const controller = new AbortController();
    const pending = client.rerank(request('a'), { signal: controller.signal });
    controller.abort();
    expect(await pending).toMatchObject({ failOpen: true, reason: 'aborted' });
    expect(calls[0]!.signal.aborted).toBe(true);
  });

  it('rejects invalid targets and limits', () => {
    const baseUrl = 'http://bad.example.test';
    expect(() => new RerankerClient({ targets: [] })).toThrow(/targets/);
    expect(() => new RerankerClient({ targets: [{ baseUrl: 'nope' }] })).toThrow(/baseUrl/);
    expect(() => new RerankerClient({ baseUrl, maxConcurrent: 1.5 })).toThrow(/maxConcurrent/);
    expect(() => new RerankerClient({ baseUrl, budgetMs: 0 })).toThrow(/budgetMs/);
    expect(() => new RerankerClient({ baseUrl, totalMs: 2 ** 31 })).toThrow(/totalMs/);
  });

  it('changes nothing without the new options: no queue and no added result field', async () => {
    const { calls, fetch } = manualFetch();
    const client = new RerankerClient({ baseUrl: 'http://plain.example.test', fetch });
    const pending = ['a', 'b', 'c'].map((q) => client.rerank(request(q)));
    await sleep(5);
    expect(calls).toHaveLength(3);
    calls.forEach((c) => c.reply());
    for (const res of await Promise.all(pending)) {
      expect(Object.keys(res).sort()).toEqual(['failOpen', 'results', 'skipped']);
    }
  });
});

describe('core createReranker with RerankerClient', () => {
  const documents = ['alpha', 'beta', 'gamma', 'delta'];
  const server = (status: number) =>
    new RerankerClient({
      baseUrl: 'http://localhost:8000',
      model: 'm',
      fetch: async () =>
        new Response(
          JSON.stringify({ results: documents.map((_, index) => ({ index, relevance_score: index / 10 })) }),
          { status },
        ),
    });
  const chat = (content: string): ChatModel => ({
    model: 'm',
    complete: async () => ({ model: 'm', content, toolCalls: [], finishReason: 'stop' }),
  });
  const order = async (reranker: ReturnType<typeof createReranker>) => {
    const result = await reranker.rerank({ query: 'q', documents });
    return { failOpen: result.failOpen, reason: result.reason, order: result.results.map((r) => r.index) };
  };

  it('reorders with a /rerank model', async () => {
    expect(await order(createReranker(server(200)))).toEqual({ failOpen: false, order: [3, 2, 1, 0] });
  });

  it('reorders with a chat model whose server refuses /rerank', async () => {
    const model = chat('{"scores":[{"index":1,"score":1}]}');
    expect(await order(createReranker(server(404), model))).toEqual({ failOpen: false, order: [1, 0, 2, 3] });
  });

  it('reports a model that can do neither', async () => {
    expect(await order(createReranker(server(404), chat('cannot')))).toEqual({
      failOpen: true,
      reason: 'failed',
      order: [0, 1, 2, 3],
    });
  });
});
