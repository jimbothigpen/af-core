import BaseEmbedding from '../../base/embedding.js';
import type { Chunk } from '../../types.js';

export type FeatureExtractionPipelineLike = (
  texts: string[],
  options?: { pooling?: string; normalize?: boolean },
) => Promise<{ tolist(): unknown }>;

export type TransformerConfig = {
  model: string;
  pipelineLoader?: (
    model: string,
  ) => Promise<FeatureExtractionPipelineLike>;
};

const TRANSFORMERS_PACKAGE = '@huggingface/transformers';

class TransformerEmbedding extends BaseEmbedding<TransformerConfig> {
  private pipelinePromise: Promise<FeatureExtractionPipelineLike> | null = null;

  constructor(protected override config: TransformerConfig) {
    super(config);
  }

  async embedText(texts: string[]): Promise<number[][]> {
    return this.embed(texts);
  }

  async embedChunks(chunks: Chunk[]): Promise<number[][]> {
    return this.embed(chunks.map((c) => c.content));
  }

  private loadPipeline(): Promise<FeatureExtractionPipelineLike> {
    if (!this.pipelinePromise) {
      const attempt = (async () => {
        if (this.config.pipelineLoader) {
          return this.config.pipelineLoader(this.config.model);
        }
        const mod = (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ TRANSFORMERS_PACKAGE)) as {
          pipeline: (
            task: string,
            model: string,
            options?: Record<string, unknown>,
          ) => Promise<FeatureExtractionPipelineLike>;
        };
        return mod.pipeline('feature-extraction', this.config.model, {
          dtype: 'fp32',
        });
      })().catch((err: unknown) => {
        if (this.pipelinePromise === attempt) {
          this.pipelinePromise = null;
        }
        throw err;
      });
      this.pipelinePromise = attempt;
    }

    return this.pipelinePromise;
  }

  private async embed(texts: string[]): Promise<number[][]> {
    const pipe = await this.loadPipeline();
    const output = await pipe(texts, { pooling: 'mean', normalize: true });
    return output.tolist() as number[][];
  }
}

export default TransformerEmbedding;
