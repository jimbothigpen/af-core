import { describe, expect, it } from 'vitest';

import { computeSimilarity } from '../../src/ai/index.js';

describe('computeSimilarity', () => {
  it('returns 1 for identical vectors', () => {
    expect(computeSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 10);
    expect(computeSimilarity([2, 4, 6], [1, 2, 3])).toBeCloseTo(1, 10);
  });

  it('returns 0 for orthogonal vectors', () => {
    expect(computeSimilarity([1, 0, 0], [0, 1, 0])).toBeCloseTo(0, 10);
  });

  it('returns -1 for opposite vectors', () => {
    expect(computeSimilarity([1, -2, 3], [-1, 2, -3])).toBeCloseTo(-1, 10);
  });

  it('returns 0 when either vector has zero norm', () => {
    expect(computeSimilarity([0, 0, 0], [1, 2, 3])).toBe(0);
    expect(computeSimilarity([1, 2, 3], [0, 0, 0])).toBe(0);
    expect(computeSimilarity([], [])).toBe(0);
  });

  it('throws on vector length mismatch', () => {
    expect(() => computeSimilarity([1, 2], [1, 2, 3])).toThrow(
      'Vectors must be of the same length',
    );
  });
});
