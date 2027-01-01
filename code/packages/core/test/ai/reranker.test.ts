import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  MAX_RERANK_DOC_CHARS,
  MAX_RERANK_DOCS,
  RERANK_SKIP_THRESHOLD,
  RERANK_TIMEOUT_MS,
  createReranker,
  type Reranker,
  type RerankEndpoint,
} from '../../src/ai/reranker.js';
import { FakeChatModel, completion } from './fakes.js';

const QUERY = 'best pizza';

function docs(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `doc ${i}`);
}

describe('createReranker', () => {
  /** A /rerank model that never answers. */
  function hanging(seen: { signal?: AbortSignal } = {}): RerankEndpoint {
    return {
      rerank(_request, { signal }) {
        seen.signal = signal;
        return new Promise<never>(() => undefined);
      },
    };
  }

  /** A /rerank model that gives the documents their positions as scores, reversed. */
  function reversing(calls: unknown[] = []): RerankEndpoint {
    return {
      async rerank(request) {
        calls.push(request);
        const results = request.documents.map((document, index) => ({ index, document, score: index })).reverse();
        return { results, skipped: false, failOpen: false };
      },
    };
  }

  const exploding: RerankEndpoint = {
    async rerank() {
      throw new Error('gpu exploded');
    },
  };

  it('exposes the shared-GPU defaults', () => {
    expect(MAX_RERANK_DOCS).toBe(16);
    expect(MAX_RERANK_DOC_CHARS).toBe(450);
    expect(RERANK_SKIP_THRESHOLD).toBe(3);
  });

  it('skips when there are 3 or fewer candidates', async () => {
    const calls: unknown[] = [];
    const result = await createReranker(reversing(calls)).rerank({ query: QUERY, documents: docs(3) });
    expect(result).toMatchObject({ skipped: true, failOpen: false, reason: 'too_few_candidates' });
    expect(result.results.map((r) => r.index)).toEqual([0, 1, 2]);
    expect(calls).toHaveLength(0);
  });

  it('skips when no model is configured', async () => {
    const result = await createReranker().rerank({ query: QUERY, documents: docs(5) });
    expect(result).toMatchObject({ skipped: true, reason: 'no_model' });
    expect(result.results).toHaveLength(5);
  });

  it('never asks a chat model to rank: input order, unsupported_model', async () => {
    const chat = new FakeChatModel('chat', [completion({ content: '{"scores":[{"index":3,"score":1}]}' })]);
    const result = await createReranker(chat as unknown as RerankEndpoint).rerank({ query: QUERY, documents: docs(4) });
    expect(result).toMatchObject({ reranked: false, skipped: false, failOpen: true, reason: 'unsupported_model' });
    expect(result.results.map((r) => r.index)).toEqual([0, 1, 2, 3]);
    const perCall = await createReranker(reversing()).rerank({
      query: QUERY,
      documents: docs(4),
      model: chat as unknown as RerankEndpoint,
    });
    expect(perCall).toMatchObject({ failOpen: true, reason: 'unsupported_model' });
    expect(chat.requests).toHaveLength(0);
  });

  it('returns the original order with reason busy when the budget is spent', async () => {
    const seen: { signal?: AbortSignal } = {};
    const result = await createReranker(hanging(seen)).rerank({
      query: QUERY,
      documents: docs(5),
      budgetMs: 10,
      timeoutMs: 100,
    });
    expect(result).toMatchObject({ reranked: false, reason: 'busy' });
    expect(result.results.map((r) => r.index)).toEqual([0, 1, 2, 3, 4]);
    expect(result.results.map((r) => r.score)).toEqual([0, 0, 0, 0, 0]);
    expect(seen.signal?.aborted).toBe(true);
  });

  it('fails open on timeout', async () => {
    const result = await createReranker(hanging()).rerank({ query: QUERY, documents: docs(5), timeoutMs: 10 });
    expect(result).toMatchObject({ failOpen: true, reason: 'timed_out' });
  });

  it('makes no request and rejects when already aborted', async () => {
    const calls: unknown[] = [];
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(
      createReranker(reversing(calls)).rerank({ query: QUERY, documents: docs(5), signal: controller.signal }),
    ).rejects.toThrow('cancelled');
    expect(calls).toHaveLength(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('aborts the request and rejects on cancel', async () => {
    const seen: { signal?: AbortSignal } = {};
    const controller = new AbortController();
    const promise = createReranker(hanging(seen)).rerank({ query: QUERY, documents: docs(5), signal: controller.signal });
    controller.abort(new Error('cancelled'));
    await expect(promise).rejects.toThrow('cancelled');
    expect(seen.signal?.aborted).toBe(true);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('leaves no abort listener after completion or error', async () => {
    const controller = new AbortController();
    const options = { query: QUERY, documents: docs(5), signal: controller.signal };
    await createReranker(reversing()).rerank(options);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    const failed = await createReranker(exploding).rerank(options);
    expect(failed).toMatchObject({ failOpen: true, reason: 'failed' });
    expect(failed.results.map((r) => r.index)).toEqual([0, 1, 2, 3, 4]);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });
});

describe('createReranker with a /rerank endpoint', () => {
  type Call = Parameters<RerankEndpoint['rerank']>;

  /** An endpoint that puts the last document first, or fails open with `reason`. */
  function endpoint(reason?: string, calls: Call[] = []): RerankEndpoint {
    return {
      async rerank(request, options) {
        calls.push([request, options]);
        const items = request.documents.map((document, index) => ({ index, document, score: index }));
        if (reason !== undefined) return { results: items, skipped: false, failOpen: true, reason };
        return { results: items.reverse(), skipped: false, failOpen: false };
      },
    };
  }

  it('reorders, keeps ids and sends only the capped documents', async () => {
    const calls: Call[] = [];
    const result = await createReranker(endpoint(undefined, calls)).rerank({
      query: QUERY,
      documents: ['aaaa', 'bbbb', 'cccc', 'dddd', 'eeee'],
      documentIds: ['a', 'b', 'c', 'd', 'e'],
      maxDocs: 4,
      maxDocChars: 2,
    });
    expect(result).toMatchObject({ reranked: true, skipped: false, failOpen: false });
    expect(result.results.map((r) => r.id)).toEqual(['d', 'c', 'b', 'a', 'e']);
    expect(result.results.map((r) => r.document)).toEqual(['dddd', 'cccc', 'bbbb', 'aaaa', 'eeee']);
    expect(calls[0]![0]).toEqual({ query: QUERY, documents: ['aa', 'bb', 'cc', 'dd'] });
    expect(calls[0]![1]).toMatchObject({ maxDocs: 4, maxDocChars: 2, skipThreshold: 0, timeoutMs: RERANK_TIMEOUT_MS });
  });

  it('reports a failed endpoint and keeps the input order', async () => {
    const result = await createReranker(endpoint('HTTP 404')).rerank({ query: QUERY, documents: docs(4) });
    expect(result).toMatchObject({ reranked: false, failOpen: true, reason: 'HTTP 404' });
    expect(result.results.map((r) => r.index)).toEqual([0, 1, 2, 3]);
    expect(result.results.map((r) => r.score)).toEqual([0, 0, 0, 0]);
  });

  it('strips server body and network error text from endpoint reason, keeping HTTP status only', async () => {
    const httpErr = await createReranker(
      endpoint('HTTP 502 Bad Gateway: {"error":"internal stack trace"}'),
    ).rerank({ query: QUERY, documents: docs(4) });
    expect(httpErr.reason).toBe('HTTP 502');

    const netErr = await createReranker(
      endpoint('Reranker network error: connect ECONNREFUSED 192.0.2.1:8080'),
    ).rerank({ query: QUERY, documents: docs(4) });
    expect(netErr.reason).toBe('failed');
  });

  it.each([
  ['connect ECONNREFUSED redis.example.test:8080; private server text', 'failed'],
  ['HTTP 502 Bad Gateway: private server text at redis.example.test', 'HTTP 502'],
])('sanitizes a thrown custom endpoint error: %s', async (message, reason) => {
  const throwing: RerankEndpoint = { async rerank() { throw new Error(message); } };
  const result = await createReranker(throwing).rerank({ query: QUERY, documents: docs(4) });
  expect(result).toMatchObject({ failOpen: true, reranked: false, reason });
  expect(result.results.map((r) => r.index)).toEqual([0, 1, 2, 3]);
});

    it('takes one model: a failed /rerank keeps the input order and asks no other model', async () => {
    const other: Call[] = [];
    const withExtra = createReranker as (...args: unknown[]) => Reranker;
    const result = await withExtra(endpoint('HTTP 404'), endpoint(undefined, other)).rerank({
      query: QUERY,
      documents: docs(4),
    });
    expect(other).toHaveLength(0);
    expect(result).toMatchObject({ reranked: false, failOpen: true, reason: 'HTTP 404' });
    expect(result.results.map((r) => r.index)).toEqual([0, 1, 2, 3]);
  });

  it('reports an object that cannot rerank', async () => {
    const result = await createReranker({ model: 'x' } as unknown as RerankEndpoint).rerank({
      query: QUERY,
      documents: docs(4),
    });
    expect(result).toMatchObject({ reranked: false, skipped: false, failOpen: true, reason: 'unsupported_model' });
    expect(result.results.map((r) => r.index)).toEqual([0, 1, 2, 3]);
  });
});
