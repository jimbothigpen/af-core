import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  MAX_RERANK_DOC_CHARS,
  MAX_RERANK_DOCS,
  RERANK_SKIP_THRESHOLD,
  RERANK_TIMEOUT_MS,
  createReranker,
  type RerankEndpoint,
} from '../../src/ai/reranker.js';
import type { ChatCompletionResult, ChatModel, ChatRequest } from '../../src/ai/client.js';
import { getTokenCount } from '../../src/ai/text.js';
import { FakeChatModel, completion } from './fakes.js';

const QUERY = 'best pizza';

function docs(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `doc ${i}`);
}

describe('createReranker', () => {
  it('exposes the shared-GPU defaults', () => {
    expect(MAX_RERANK_DOCS).toBe(16);
    expect(MAX_RERANK_DOC_CHARS).toBe(450);
    expect(RERANK_SKIP_THRESHOLD).toBe(3);
  });

  it('skips when there are 3 or fewer candidates', async () => {
    const model = new FakeChatModel('rerank');
    const reranker = createReranker(model);
    const result = await reranker.rerank({ query: QUERY, documents: docs(3) });
    expect(result.skipped).toBe(true);
    expect(result.failOpen).toBe(false);
    expect(result.reason).toBe('too_few_candidates');
    expect(result.results.map((r) => r.index)).toEqual([0, 1, 2]);
    expect(model.requests).toHaveLength(0);
  });

  it('skips when no model is configured', async () => {
    const reranker = createReranker();
    const result = await reranker.rerank({ query: QUERY, documents: docs(5) });
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe('no_model');
    expect(result.results).toHaveLength(5);
  });

  it('reorders documents by model score', async () => {
    const model = new FakeChatModel('rerank', [
      completion({
        content: JSON.stringify({
          scores: [
            { index: 0, score: 0.1 },
            { index: 1, score: 0.9 },
            { index: 2, score: 0.5 },
            { index: 3, score: 0.7 },
          ],
        }),
      }),
    ]);
    const reranker = createReranker(model);
    const result = await reranker.rerank({ query: QUERY, documents: docs(4) });
    expect(result.skipped).toBe(false);
    expect(result.failOpen).toBe(false);
    expect(result.results.map((r) => r.index)).toEqual([1, 3, 2, 0]);
    expect(result.results.map((r) => r.score)).toEqual([0.9, 0.7, 0.5, 0.1]);
  });

  it('reranks normally within the time budget', async () => {
    const model = new FakeChatModel('rerank', [
      completion({
        content: JSON.stringify({
          scores: [
            { index: 0, score: 0.2 },
            { index: 1, score: 0.9 },
            { index: 2, score: 0.4 },
            { index: 3, score: 0.7 },
          ],
        }),
      }),
    ]);
    const reranker = createReranker(model);
    const result = await reranker.rerank({
      query: QUERY,
      documents: docs(4),
      budgetMs: 1_000,
    });
    expect(result.reranked).toBe(true);
    expect(result.reason).toBeUndefined();
    expect(result.results.map((r) => r.index)).toEqual([1, 3, 2, 0]);
  });

  it('returns the original order with reranked false and reason busy when the budget is spent', async () => {
    let receivedSignal: AbortSignal | undefined;
    const hanging = {
      model: 'hang',
      complete: ({ signal }: { signal?: AbortSignal }) => {
        receivedSignal = signal;
        return new Promise<never>(() => undefined);
      },
    };
    const reranker = createReranker(hanging as never);
    const started = Date.now();
    const result = await reranker.rerank({
      query: QUERY,
      documents: docs(5),
      budgetMs: 10,
      timeoutMs: 100,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result.reranked).toBe(false);
    expect(result.reason).toBe('busy');
    expect(result).not.toHaveProperty('degraded');
    expect(result.results.map((r) => r.index)).toEqual([0, 1, 2, 3, 4]);
    expect(result.results.map((r) => r.score)).toEqual([0, 0, 0, 0, 0]);
    expect(receivedSignal?.aborted).toBe(true);
  });

  it('truncates documents and caps the number considered', async () => {
    const model = new FakeChatModel('rerank', [completion({ content: '{"scores":[]}' })]);
    const reranker = createReranker(model);
    const longDocs = Array.from({ length: 20 }, () => 'x'.repeat(1_000));
    const result = await reranker.rerank({ query: QUERY, documents: longDocs });
    expect(result.results).toHaveLength(20);

    const prompt = model.requests[0]!.messages[0]!.content as string;
    // Only the first 16 documents are included, each truncated to 450 chars.
    expect(prompt).toContain('15:');
    expect(prompt).not.toContain('16:');
    const longestLine = Math.max(...prompt.split('\n').map((line) => line.length));
    // "15: " prefix (4) + 450 chars.
    expect(longestLine).toBeLessThanOrEqual(4 + MAX_RERANK_DOC_CHARS);
  });

  it('parses fenced JSON responses', async () => {
    const model = new FakeChatModel('rerank', [
      completion({ content: '```json\n{"scores":[{"index":0,"score":0},{"index":1,"score":1},{"index":2,"score":0},{"index":3,"score":0}]}\n```' }),
    ]);
    const reranker = createReranker(model);
    const result = await reranker.rerank({ query: QUERY, documents: docs(4) });
    expect(result.results[0]!.index).toBe(1);
  });

  it('clamps out-of-range scores and defaults missing ones to 0', async () => {
    const model = new FakeChatModel('rerank', [
      completion({
        content: JSON.stringify({
          scores: [
            { index: 0, score: 5 },
            { index: 1, score: -2 },
            { index: 2, score: 'nope' },
          ],
        }),
      }),
    ]);
    const reranker = createReranker(model);
    const result = await reranker.rerank({ query: QUERY, documents: docs(4) });
    const byIndex = new Map(result.results.map((r) => [r.index, r.score]));
    expect(byIndex.get(0)).toBe(1);
    expect(byIndex.get(1)).toBe(0);
    expect(byIndex.get(2)).toBe(0);
    expect(byIndex.get(3)).toBe(0);
  });

  it('fails open (input order) when the model throws', async () => {
    const model = new FakeChatModel('rerank', [new Error('gpu exploded')]);
    const reranker = createReranker(model);
    const result = await reranker.rerank({ query: QUERY, documents: docs(5) });
    expect(result.failOpen).toBe(true);
    expect(result.results.map((r) => r.index)).toEqual([0, 1, 2, 3, 4]);
    expect(result.reason).toBe('failed');
  });

  it('fails open on timeout', async () => {
    const hanging = {
      model: 'hang',
      complete: () => new Promise<never>(() => undefined),
    };
    const reranker = createReranker(hanging as never);
    const result = await reranker.rerank({ query: QUERY, documents: docs(5), timeoutMs: 10 });
    expect(result.failOpen).toBe(true);
    expect(result.reason).toBe('timed_out');
  });

  it('preserves document ids', async () => {
    const model = new FakeChatModel('rerank', [
      completion({
        content: JSON.stringify({
          scores: [
            { index: 0, score: 0 },
            { index: 1, score: 0 },
            { index: 2, score: 0 },
            { index: 3, score: 1 },
          ],
        }),
      }),
    ]);
    const reranker = createReranker(model);
    const result = await reranker.rerank({
      query: QUERY,
      documents: docs(4),
      documentIds: ['a', 'b', 'c', 'd'],
    });
    expect(result.results[0]).toMatchObject({ index: 3, id: 'd' });
  });

  it('makes no request and rejects when already aborted', async () => {
    const model = new FakeChatModel('rerank');
    const reranker = createReranker(model);
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));

    await expect(
      reranker.rerank({ query: QUERY, documents: docs(5), signal: controller.signal }),
    ).rejects.toThrow('cancelled');
    expect(model.requests).toHaveLength(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('aborts the provider request and rejects on cancel instead of falling back', async () => {
    let receivedSignal: AbortSignal | undefined;
    const hanging = {
      model: 'hang',
      complete: ({ signal }: { signal?: AbortSignal }) => {
        receivedSignal = signal;
        return new Promise<never>(() => undefined);
      },
    };
    const reranker = createReranker(hanging as never);
    const controller = new AbortController();

    const promise = reranker.rerank({ query: QUERY, documents: docs(5), signal: controller.signal });
    controller.abort(new Error('cancelled'));

    await expect(promise).rejects.toThrow('cancelled');
    expect(receivedSignal?.aborted).toBe(true);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('brings listener count back to zero after completion or provider error', async () => {
    const controller = new AbortController();
    const okModel = new FakeChatModel('rerank', [completion({ content: '{"scores":[]}' })]);
    const okReranker = createReranker(okModel);
    await okReranker.rerank({ query: QUERY, documents: docs(4), signal: controller.signal });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

    const failModel = new FakeChatModel('rerank', [new Error('gpu exploded')]);
    const failReranker = createReranker(failModel);
    const result = await failReranker.rerank({ query: QUERY, documents: docs(5), signal: controller.signal });
    expect(result.failOpen).toBe(true);
    expect(result.results.map((r) => r.index)).toEqual([0, 1, 2, 3, 4]);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('returns reranked false with reason failed when model output has no usable scores', async () => {
    for (const content of ['sorry, no idea', '{"scores": broken}', '{"scores": []}']) {
      const model = new FakeChatModel('rerank', [completion({ content })]);
      const reranker = createReranker(model);
      const res = await reranker.rerank({ query: QUERY, documents: docs(4) });
      expect(res.reranked).toBe(false);
      expect(res.failOpen).toBe(true);
      expect(res.reason).toBe('failed');
      expect(res.results.map((r) => r.index)).toEqual([0, 1, 2, 3]);
    }
  });

  describe('maxTokens and truncation handling', () => {
    function createTokenLimitedModel(docCount: number): {
      model: ChatModel;
      requests: ChatRequest[];
    } {
      const requests: ChatRequest[] = [];
      const fullContent = JSON.stringify({
        scores: Array.from({ length: docCount }, (_, index) => ({
          index,
          score: Number(((index + 1) / (docCount + 1)).toFixed(4)),
        })),
      });

      const model: ChatModel = {
        model: 'token-limited-rerank',
        async complete(request: ChatRequest): Promise<ChatCompletionResult> {
          requests.push(request);
          const maxTokens = request.maxTokens;
          if (maxTokens !== undefined && getTokenCount(fullContent) > maxTokens) {
            let cut = fullContent;
            while (cut.length > 0 && getTokenCount(cut) > maxTokens) {
              cut = cut.slice(0, Math.max(0, cut.length - 16));
            }
            return completion({ content: cut, finishReason: 'length' });
          }
          return completion({ content: fullContent, finishReason: 'stop' });
        },
      };

      return { model, requests };
    }

    it.each([
      { count: 8, expectedMaxTokens: 256 },
      { count: 16, expectedMaxTokens: 384 },
      { count: 50, expectedMaxTokens: 1200 },
    ])(
      'sorts $count documents when the model honours maxTokens',
      async ({ count, expectedMaxTokens }) => {
        const { model, requests } = createTokenLimitedModel(count);
        const reranker = createReranker(model);
        const res = await reranker.rerank({
          query: QUERY,
          documents: docs(count),
          ...(count > MAX_RERANK_DOCS ? { maxDocs: count } : {}),
        });

        expect(requests[0]?.maxTokens).toBe(expectedMaxTokens);
        expect(res.reranked).toBe(true);
        expect(res.failOpen).toBe(false);
        expect(res.reason).toBeUndefined();
        expect(res.results.map((r) => r.index)).toEqual(
          Array.from({ length: count }, (_, i) => count - 1 - i),
        );
      },
    );

    it('returns reason truncated when finishReason is length', async () => {
      const model = new FakeChatModel('rerank', [
        completion({ content: '{"scores":[{"index":0,"score":0.5', finishReason: 'length' }),
        completion({ content: '{"scores":[]}', finishReason: 'length' }),
      ]);
      const reranker = createReranker(model);

      for (let i = 0; i < 2; i += 1) {
        const res = await reranker.rerank({ query: QUERY, documents: docs(4) });
        expect(res.reranked).toBe(false);
        expect(res.failOpen).toBe(true);
        expect(res.reason).toBe('truncated');
        expect(res.results.map((r) => r.index)).toEqual([0, 1, 2, 3]);
      }
    });

    it('returns reason truncated when JSON ends early even without finishReason length', async () => {
      const cutPayloads = [
        '{"scores":[{"index":0,"score":0.9}',
        '{"scores":[{"index":0,"score":0.9},{"index":1,"sc',
        '{"scores":[{"index":0,"score":0.',
        '{"scores":[',
        '```json\n{"scores":[{"index":0,"score":0.9}',
      ];

      for (const content of cutPayloads) {
        const model = new FakeChatModel('rerank', [
          completion({ content, finishReason: 'stop' }),
        ]);
        const reranker = createReranker(model);
        const res = await reranker.rerank({ query: QUERY, documents: docs(4) });
        expect(res.reranked).toBe(false);
        expect(res.failOpen).toBe(true);
        expect(res.reason).toBe('truncated');
        expect(res.results.map((r) => r.index)).toEqual([0, 1, 2, 3]);
      }
    });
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

  const chatScores = completion({
    content: JSON.stringify({ scores: [{ index: 2, score: 0.9 }, { index: 1, score: 0.5 }] }),
  });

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

it('sanitizes a thrown chat fallback error', async () => {
  const model = new FakeChatModel('chat', [new Error('private server text at redis.example.test')]);
  const result = await createReranker(endpoint('HTTP 404'), model).rerank({ query: QUERY, documents: docs(4) });
  expect(model.requests).toHaveLength(1);
  expect(result).toMatchObject({ failOpen: true, reason: 'failed' });
  expect(result.results.map((r) => r.index)).toEqual([0, 1, 2, 3]);
});

it('asks the chat model when the endpoint cannot rerank', async () => {
    const model = new FakeChatModel('chat', [chatScores]);
    const result = await createReranker(endpoint('HTTP 404'), model).rerank({ query: QUERY, documents: docs(4) });
    expect(result).toMatchObject({ reranked: true, failOpen: false });
    expect(result.results.map((r) => r.index)).toEqual([2, 1, 0, 3]);
  });

  it('does not ask the chat model when the endpoint reorders or is busy', async () => {
    const model = new FakeChatModel('chat', [chatScores]);
    await createReranker(endpoint(), model).rerank({ query: QUERY, documents: docs(4) });
    const busy = await createReranker(endpoint('busy'), model).rerank({ query: QUERY, documents: docs(4) });
    expect(busy).toMatchObject({ failOpen: true, reason: 'busy' });
    expect(model.requests).toHaveLength(0);
  });

  it('reports a model that can neither rerank nor chat', async () => {
    const model = new FakeChatModel('embedding-only', [completion({ content: 'no' })]);
    const both = await createReranker(endpoint('HTTP 404'), model).rerank({ query: QUERY, documents: docs(4) });
    expect(both).toMatchObject({ reranked: false, failOpen: true, reason: 'failed' });
    expect(both.results.map((r) => r.index)).toEqual([0, 1, 2, 3]);

    const none = await createReranker({ model: 'x' } as unknown as RerankEndpoint).rerank({
      query: QUERY,
      documents: docs(4),
    });
    expect(none).toMatchObject({ reranked: false, skipped: false, failOpen: true, reason: 'unsupported_model' });
    expect(none.results.map((r) => r.index)).toEqual([0, 1, 2, 3]);
  });
});
