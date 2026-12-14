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

    return response.data.map((embedding) => embedding.embedding);
  }

  async embedChunks(chunks: Chunk[]): Promise<number[][]> {
    const response = await this.openAIClient.embeddings.create({
      model: this.config.model,
      input: chunks.map((c) => c.content),
    });

    return response.data.map((embedding) => embedding.embedding);
  }
}

export default OpenAIEmbedding;
