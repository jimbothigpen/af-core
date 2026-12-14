/** Computes the cosine similarity between two equal-length numeric vectors. */
export function computeSimilarity(x: readonly number[], y: readonly number[]): number {
  if (x.length !== y.length) {
    throw new Error('Vectors must be of the same length');
  }

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < x.length; i++) {
    const xi = x[i]!;
    const yi = y[i]!;
    dotProduct += xi * yi;
    normA += xi * xi;
    normB += yi * yi;
  }

  if (normA === 0 || normB === 0) {
    return 0;
  }

  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}
