import { describe, expect, it, vi } from 'vitest';
import {
  MAX_RERANK_DOC_CHARS,
  MAX_RERANK_DOCS,
  RERANK_SKIP_THRESHOLD,
  RERANK_TIMEOUT_MS,
  RerankerClient,
  rerankDocuments,
} from '../src/index.js';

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
