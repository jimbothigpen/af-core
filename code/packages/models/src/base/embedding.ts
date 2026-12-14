import type { Chunk } from '../types.js';

export abstract class BaseEmbedding<CONFIG = Record<string, any>> {
  constructor(protected config: CONFIG) {}
  abstract embedText(texts: string[]): Promise<number[][]>;
  abstract embedChunks(chunks: Chunk[]): Promise<number[][]>;
}

export default BaseEmbedding;
