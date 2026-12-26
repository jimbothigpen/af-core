import OpenAI from 'openai';
import BaseEmbedding from '../../base/embedding.js';
import type { Chunk, FetchLike } from '../../types.js';

export type OpenAIEmbeddingConfig = {
  apiKey: string;
  model: string;
  baseURL?: string;
  defaultHeaders?: Record<string, string>;
  fetchImpl?: FetchLike;
};

/**
 * Sorts OpenAI embedding items by their input index and verifies that the
 * response count and every index `0..expectedCount - 1` match the request.
 */
function extractOrderedEmbeddings(
  data: Array<{ index?: number; embedding: number[] }>,
  expectedCount: number,
): number[][] {
  if (!Array.isArray(data) || data.length !== expectedCount) {
    throw new Error(
      `OpenAI embedding response count mismatch: expected ${expectedCount}, got ${Array.isArray(data) ? data.length : 0}`,
    );
  }

  const sorted = [...data].sort((a, b) => (a.index ?? -1) - (b.index ?? -1));
  for (let i = 0; i < sorted.length; i += 1) {
    const item = sorted[i];
    if (!item || item.index !== i) {
      throw new Error(
        `OpenAI embedding response index mismatch at position ${i}: got ${String(item?.index)}`,
      );
    }
  }

  return sorted.map((item) => item.embedding);
}

class OpenAIEmbedding extends BaseEmbedding<OpenAIEmbeddingConfig> {
  openAIClient: OpenAI;

  constructor(protected override config: OpenAIEmbeddingConfig) {
    super(config);

    this.openAIClient = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      ...(config.fetchImpl && { fetch: config.fetchImpl }),
      ...(config.defaultHeaders && { defaultHeaders: config.defaultHeaders }),
    });
  }

  async embedText(texts: string[]): Promise<number[][]> {
    const response = await this.openAIClient.embeddings.create({
      model: this.config.model,
      input: texts,
    });

    return extractOrderedEmbeddings(response.data, texts.length);
  }

  async embedChunks(chunks: Chunk[]): Promise<number[][]> {
    const response = await this.openAIClient.embeddings.create({
      model: this.config.model,
      input: chunks.map((c) => c.content),
    });

    return extractOrderedEmbeddings(response.data, chunks.length);
  }
}

export default OpenAIEmbedding;
