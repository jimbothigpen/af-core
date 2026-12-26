/**
 * Shared-GPU-safe embeddings for `@agent-fabric/core/ai`.
 *
 * Batch size and timeout defaults protect the shared GPU from a single service
 * monopolizing it:
 *
 * - Requests are chunked into batches of {@link EMBED_BATCH_SIZE} inputs.
 * - Each batch is bounded by {@link EMBED_TIMEOUT_MS}.
 * - **Strictly fail-open:** a failing/timed-out batch yields `null` for its
 *   inputs instead of throwing, so semantic features degrade gracefully to
 *   lexical search.
 */

import type { EmbeddingModel } from './client.js';

/** Maximum number of inputs sent to the embedding endpoint per request. */
export const EMBED_BATCH_SIZE = 16;
/** Hard timeout per embedding batch. */
export const EMBED_TIMEOUT_MS = 90_000;

export interface EmbedOptions {
  /** Override the embedding model (defaults to the configured one). */
  model?: EmbeddingModel;
  /** Override the batch size. */
  batchSize?: number;
  /** Override the per-batch timeout. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface EmbedResult {
  /** Vectors aligned with the input; `null` marks a failed/timed-out input. */
  vectors: Array<number[] | null>;
  /** Successful vectors only, with their original indices. */
  embeddings: Array<{ index: number; vector: number[] }>;
  /** Per-batch errors that were swallowed (fail-open). */
  errors: Array<{ batch: number; reason: string }>;
  /** True when at least one batch failed and was degraded to `null`. */
  degraded: boolean;
}

export interface Embedder {
  readonly model?: EmbeddingModel;
  embed(inputs: readonly string[], options?: EmbedOptions): Promise<EmbedResult>;
}

async function withTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  external?: AbortSignal,
): Promise<T> {
  if (external?.aborted) {
    throw external.reason ?? new Error('aborted');
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  try {
    const aborted = external
      ? new Promise<never>((_, reject) => {
          onAbort = () => {
            const reason = external.reason ?? new Error('aborted');
            controller.abort(reason);
            reject(reason);
          };
          external.addEventListener('abort', onAbort, { once: true });
        })
      : undefined;

    const work = fn(controller.signal);
    work.catch(() => undefined);

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new Error('timed out'));
        reject(new Error(`embedding batch timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    return await (aborted ? Promise.race([work, timeout, aborted]) : Promise.race([work, timeout]));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (external && onAbort) {
      external.removeEventListener('abort', onAbort);
    }
  }
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

/**
 * Creates a fail-open embedder.
 *
 * When no model is available, every input resolves to `null` (degraded) rather
 * than throwing.
 */
export function createEmbedder(defaultModel?: EmbeddingModel): Embedder {
  return {
    model: defaultModel,
    async embed(inputs: readonly string[], options: EmbedOptions = {}): Promise<EmbedResult> {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? new Error('aborted');
      }

      const vectors: Array<number[] | null> = new Array<number[] | null>(inputs.length).fill(null);
      const embeddings: Array<{ index: number; vector: number[] }> = [];
      const errors: Array<{ batch: number; reason: string }> = [];

      if (inputs.length === 0) {
        return { vectors, embeddings, errors, degraded: false };
      }

      const model = options.model ?? defaultModel;
      if (!model || typeof model.embed !== 'function') {
        for (let batch = 0; batch < Math.ceil(inputs.length / EMBED_BATCH_SIZE); batch += 1) {
          errors.push({ batch, reason: 'no_embedding_model' });
        }
        return { vectors, embeddings, errors, degraded: true };
      }

      const batchSize = Math.max(1, options.batchSize ?? EMBED_BATCH_SIZE);
      const timeoutMs = options.timeoutMs ?? EMBED_TIMEOUT_MS;
      const batches = chunk(inputs, batchSize);

      let offset = 0;
      for (let batch = 0; batch < batches.length; batch += 1) {
        if (options.signal?.aborted) {
          throw options.signal.reason ?? new Error('aborted');
        }
        const items = batches[batch]!;
        const start = offset;
        offset += items.length;
        try {
          const result = await withTimeout(
            (signal) => model.embed({ input: [...items], signal }),
            timeoutMs,
            options.signal,
          );
          if (result.embeddings.length !== items.length) {
            throw new Error(`Expected ${items.length} embeddings, received ${result.embeddings.length}`);
          }
          result.embeddings.forEach((vector, i) => {
            vectors[start + i] = vector;
            embeddings.push({ index: start + i, vector });
          });
        } catch (error) {
          if (options.signal?.aborted) {
            throw error;
          }
          errors.push({ batch, reason: error instanceof Error ? error.message : String(error) });
        }
      }

      return { vectors, embeddings, errors, degraded: errors.length > 0 };
    },
  };
}