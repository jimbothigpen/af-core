import { Ollama } from 'ollama';
import BaseEmbedding from '../../base/embedding.js';
import type { Chunk, FetchLike } from '../../types.js';

export type OllamaEmbeddingConfig = {
  model: string;
  baseURL?: string;
  fetchImpl?: FetchLike;
};

class OllamaEmbedding extends BaseEmbedding<OllamaEmbeddingConfig> {
  ollamaClient: Ollama;

  constructor(protected override config: OllamaEmbeddingConfig) {
    super(config);

    this.ollamaClient = new Ollama({
      host: this.config.baseURL || 'http://localhost:11434',
      ...(this.config.fetchImpl && { fetch: this.config.fetchImpl }),
    });
  }

  async embedText(texts: string[]): Promise<number[][]> {
    const response = await this.ollamaClient.embed({
      input: texts,
      model: this.config.model,
    });

    return response.embeddings;
  }

  async embedChunks(chunks: Chunk[]): Promise<number[][]> {
    const response = await this.ollamaClient.embed({
      input: chunks.map((c) => c.content),
      model: this.config.model,
    });

    return response.embeddings;
  }
}

export default OllamaEmbedding;
