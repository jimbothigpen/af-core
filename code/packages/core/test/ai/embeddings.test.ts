import { describe, expect, it } from 'vitest';
import { EMBED_BATCH_SIZE, EMBED_TIMEOUT_MS, createEmbedder } from '../../src/ai/embeddings.js';
import { FakeEmbeddingModel } from './fakes.js';

function inputs(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `text ${i}`);
}

describe('createEmbedder', () => {
  it('exposes the shared-GPU defaults', () => {
    expect(EMBED_BATCH_SIZE).toBe(16);
    expect(EMBED_TIMEOUT_MS).toBe(90_000);
  });

  it('returns an empty result for empty input', async () => {
    const embedder = createEmbedder(new FakeEmbeddingModel());
    const result = await embedder.embed([]);
    expect(result).toEqual({ vectors: [], embeddings: [], errors: [], degraded: false });
  });

  it('batches inputs of 16 and preserves index alignment', async () => {
    const model = new FakeEmbeddingModel('embed', [
      (batch) => ({ model: 'embed', embeddings: batch.map(() => [1]) }),
      (batch) => ({ model: 'embed', embeddings: batch.map(() => [2]) }),
    ]);
    const embedder = createEmbedder(model);
    const result = await embedder.embed(inputs(20));

    expect(model.calls.map((call) => call.input.length)).toEqual([16, 4]);
    expect(result.embeddings).toHaveLength(20);
    expect(result.vectors[0]).toEqual([1]);
    expect(result.vectors[15]).toEqual([1]);
    expect(result.vectors[16]).toEqual([2]);
    expect(result.vectors[19]).toEqual([2]);
    expect(result.degraded).toBe(false);
  });

  it('honours a custom batch size', async () => {
    const model = new FakeEmbeddingModel();
    const embedder = createEmbedder(model);
    await embedder.embed(inputs(5), { batchSize: 2 });
    expect(model.calls.map((call) => call.input.length)).toEqual([2, 2, 1]);
  });

  it('fails open per batch: failed batches yield null, others succeed', async () => {
    const model = new FakeEmbeddingModel('embed', [
      new Error('gpu busy'),
      (batch) => ({ model: 'embed', embeddings: batch.map(() => [9]) }),
    ]);
    const embedder = createEmbedder(model);
    const result = await embedder.embed(inputs(20));

    expect(result.degraded).toBe(true);
    expect(result.vectors.slice(0, 16).every((v) => v === null)).toBe(true);
    expect(result.vectors.slice(16)).toEqual([[9], [9], [9], [9]]);
    expect(result.errors).toEqual([{ batch: 0, reason: 'gpu busy' }]);
    expect(result.embeddings.map((e) => e.index)).toEqual([16, 17, 18, 19]);
  });

  it('fails open when no model is configured', async () => {
    const embedder = createEmbedder();
    const result = await embedder.embed(inputs(4));
    expect(result.degraded).toBe(true);
    expect(result.vectors).toEqual([null, null, null, null]);
    expect(result.errors[0]?.reason).toBe('no_embedding_model');
  });

  it('fails open on a mismatched embedding count', async () => {
    const model = new FakeEmbeddingModel('embed', [() => ({ model: 'embed', embeddings: [[1]] })]);
    const embedder = createEmbedder(model);
    const result = await embedder.embed(inputs(3));
    expect(result.degraded).toBe(true);
    expect(result.vectors).toEqual([null, null, null]);
    expect(result.errors[0]?.reason).toContain('Expected 3 embeddings');
  });

  it('fails open on timeout', async () => {
    const hanging = { model: 'hang', embed: () => new Promise<never>(() => undefined) };
    const embedder = createEmbedder(hanging as never);
    const result = await embedder.embed(inputs(2), { timeoutMs: 10 });
    expect(result.degraded).toBe(true);
    expect(result.errors[0]?.reason).toContain('timed out');
  });
});