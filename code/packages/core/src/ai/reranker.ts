/**
 * Shared-GPU-safe reranker for `@agent-fabric/core/ai`.
 *
 * Reranking is expensive and the GPU is shared across the whole suite, so the
 * reranker is deliberately conservative:
 *
 * - At most {@link MAX_RERANK_DOCS} documents are considered per call.
 * - Each document is truncated to {@link MAX_RERANK_DOC_CHARS} characters
 *   before it ever reaches the model.
 * - A hard {@link RERANK_TIMEOUT_MS} bounds the whole call.
 * - A caller-supplied {@link RerankOptions.budgetMs} also bounds the whole call;
 *   when it is spent the input order is returned with `reranked: false` and
 *   `reason: 'busy'`.
 * - **Strictly fail-open:** any error or timeout returns the input documents in
 *   their original order with a neutral score, so a degraded reranker never
 *   blocks a request.
 * - When there are `<= 3` candidates the call is skipped entirely (reranking
 *   barely helps at that size and is not worth the GPU time).
 * - The model is a chat model or a {@link RerankEndpoint} (`POST /rerank`).
 */

import type { ChatModel } from './client.js';

/** Maximum documents passed to the model in a single call. */
export const MAX_RERANK_DOCS = 16;
/** Maximum characters of each document considered. */
export const MAX_RERANK_DOC_CHARS = 450;
/** Hard timeout for the whole rerank operation. */
export const RERANK_TIMEOUT_MS = 35_000;
/** Skip reranking entirely when there are this few candidates or fewer. */
export const RERANK_SKIP_THRESHOLD = 3;

export interface RerankOptions {
  /** User query / intent. */
  query: string;
  /** Candidate documents (may include their own identifiers). */
  documents: readonly string[];
  /** Optional per-document id returned alongside each result. */
  documentIds?: readonly string[];
  /** Use this model for this call (the configured model and fallback are not asked). */
  model?: ChatModel | RerankEndpoint;
  /** Override the hard timeout. */
  timeoutMs?: number;
  /** Total time budget; when spent, returns input order with `reason: 'busy'`. */
  budgetMs?: number;
  /** Override the document cap. */
  maxDocs?: number;
  /** Override the per-document character cap. */
  maxDocChars?: number;
  signal?: AbortSignal;
}

export interface RerankItem {
  index: number;
  /** Original document text (untruncated). */
  document: string;
  id?: string;
  /**
   * `0` when fail-open or skipped. In `[0, 1]` from a chat model; from a
   * {@link RerankEndpoint}, as the endpoint gave it.
   */
  score: number;
}

export interface RerankResult {
  /** Documents ordered best-first. */
  results: RerankItem[];
  /** True when the model reordered the documents. */
  reranked?: boolean;
  /** True when the call was skipped (≤ threshold) or failed open. */
  skipped: boolean;
  /** True when reranking errored/timed out and we fell back to input order. */
  failOpen: boolean;
  /** Reason for skip/fail-open, if any. */
  reason?: 'too_few_candidates' | 'no_model' | 'busy' | 'failed' | 'truncated' | (string & {});
}

/**
 * A `/rerank` model. `RerankerClient` of `@agent-fabric/models` is one. Returns
 * the documents best-first with their input `index`, or `failOpen: true` with a
 * `reason`.
 */
export interface RerankEndpoint {
  rerank(
    request: { query: string; documents: readonly string[] },
    options: {
      signal: AbortSignal;
      timeoutMs: number;
      maxDocs: number;
      maxDocChars: number;
      skipThreshold: number;
    },
  ): Promise<RerankResult>;
}

export interface Reranker {
  /** The chat model used for reranking, if any. */
  readonly model?: ChatModel;
  rerank(options: RerankOptions): Promise<RerankResult>;
}

/** Builds the strict JSON instruction that asks the model to score candidates. */
function buildPrompt(query: string, documents: readonly string[]): string {
  const list = documents.map((doc, index) => `${index}: ${doc}`).join('\n');
  return [
    'You are a relevance reranker.',
    'Given a query and numbered candidate passages, output ONLY a JSON object of the form',
    '{"scores":[{"index":<int>,"score":<float 0..1>}]} with one entry per candidate index.',
    'Higher score means more relevant to the query.',
    '',
    `Query: ${query}`,
    '',
    'Candidates:',
    list,
  ].join('\n');
}

function clampScore(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function isTruncatedResponse(content: string, finishReason: string | null): boolean {
  if (finishReason === 'length') return true;
  // JSON that ends early leaves brackets open.
  return (content.match(/[{[]/g)?.length ?? 0) > (content.match(/[}\]]/g)?.length ?? 0);
}

function parseScores(text: string, count: number): { scores: number[]; scored: boolean } {
  const scores = new Array<number>(count).fill(0);
  let jsonText = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(jsonText);
  if (fenced) jsonText = fenced[1]!.trim();
  // Take the first balanced object in the response.
  const start = jsonText.indexOf('{');
  const end = jsonText.lastIndexOf('}');
  if (start !== -1 && end > start) jsonText = jsonText.slice(start, end + 1);

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { scores, scored: false };
  }
  const entries = (parsed as { scores?: unknown }).scores;
  if (!Array.isArray(entries)) return { scores, scored: false };
  let scored = false;
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { index, score } = entry as { index?: unknown; score?: unknown };
    if (
      typeof index === 'number' &&
      Number.isInteger(index) &&
      index >= 0 &&
      index < count &&
      typeof score === 'number' &&
      Number.isFinite(score)
    ) {
      scores[index] = clampScore(score);
      scored = true;
    }
  }
  return { scores, scored };
}

class RerankBudgetExceededError extends Error {
  constructor() {
    super('rerank budget spent');
    this.name = 'RerankBudgetExceededError';
  }
}

async function runWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  external?: AbortSignal,
  budgetMs?: number,
): Promise<T> {
  if (external?.aborted) {
    throw external.reason ?? new Error('aborted');
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let budgetError: RerankBudgetExceededError | undefined;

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
    // Avoid an unhandled rejection if a limit wins the race.
    work.catch(() => undefined);

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new Error('timed out'));
        reject(new Error(`rerank timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    const budget =
      budgetMs === undefined
        ? undefined
        : new Promise<never>((_, reject) => {
            budgetTimer = setTimeout(() => {
              budgetError = new RerankBudgetExceededError();
              controller.abort(budgetError);
              reject(budgetError);
            }, Math.max(0, budgetMs));
          });

    const pending = [
      work,
      timeout,
      ...(aborted ? [aborted] : []),
      ...(budget ? [budget] : []),
    ];
    try {
      return await Promise.race(pending);
    } catch (error) {
      if (budgetError && !external?.aborted) throw budgetError;
      throw error;
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (budgetTimer !== undefined) clearTimeout(budgetTimer);
    if (external && onAbort) {
      external.removeEventListener('abort', onAbort);
    }
  }
}

function isEndpoint(model: ChatModel | RerankEndpoint): model is RerankEndpoint {
  return typeof (model as Partial<RerankEndpoint>).rerank === 'function';
}

function isChatModel(model: ChatModel | RerankEndpoint): model is ChatModel {
  return typeof (model as Partial<ChatModel>).complete === 'function';
}

/** What one model made of the documents: a best-first order, or why there is none. */
type Ranking =
  | { order: { index: number; score: number }[]; reason?: undefined }
  | { order?: undefined; reason: string };

interface RankInput {
  query: string;
  /** Already capped and truncated. */
  documents: readonly string[];
  maxDocChars: number;
  timeoutMs: number;
  signal: AbortSignal;
}

const SAFE_REASONS = new Set([
  'too_few_candidates',
  'no_model',
  'busy',
  'failed',
  'truncated',
  'unsupported_model',
  'aborted',
]);

function sanitizeReason(raw?: string): string {
  if (!raw) return 'failed';
  if (SAFE_REASONS.has(raw)) return raw;
  const http = /^HTTP\s+(\d{3})\b/i.exec(raw.trim());
  if (http) return `HTTP ${http[1]}`;
  if (/\btimed?\s*out\b/i.test(raw)) return 'timed_out';
  return 'failed';
}

async function rankWithEndpoint(endpoint: RerankEndpoint, input: RankInput): Promise<Ranking> {
  const { query, documents, maxDocChars, timeoutMs, signal } = input;
  const result = await endpoint.rerank(
    { query, documents },
    { signal, timeoutMs, maxDocs: documents.length, maxDocChars, skipThreshold: 0 },
  );
  if (result.failOpen || result.skipped) return { reason: sanitizeReason(result.reason) };
  return { order: result.results.map(({ index, score }) => ({ index, score })) };
}

async function rankWithChat(model: ChatModel, input: RankInput): Promise<Ranking> {
  const { query, documents, signal } = input;
  const result = await model.complete({
    messages: [{ role: 'user', content: buildPrompt(query, documents) }],
    responseFormat: { type: 'json_object' },
    maxTokens: Math.max(256, documents.length * 24),
    signal,
  });
  const content = result.content ?? '';
  const { scores, scored } = parseScores(content, documents.length);
  if (!scored) {
    return { reason: isTruncatedResponse(content, result.finishReason) ? 'truncated' : 'failed' };
  }
  // A stable sort keeps the input order of equal scores.
  const order = scores.map((score, index) => ({ index, score }));
  order.sort((a, b) => b.score - a.score || a.index - b.index);
  return { order };
}

/** Asks the models in turn until one orders the documents. */
async function rankWithFirst(
  models: readonly (ChatModel | RerankEndpoint)[],
  input: RankInput,
): Promise<Ranking> {
  let last: Ranking = { reason: 'failed' };
  for (const [position, model] of models.entries()) {
    try {
      last = isEndpoint(model) ? await rankWithEndpoint(model, input) : await rankWithChat(model, input);
    } catch (error) {
      if (input.signal.aborted || position === models.length - 1) throw error;
      continue;
    }
    // A busy endpoint is not a wrong kind of model: do not add load elsewhere.
    if (last.order || last.reason === 'busy') break;
  }
  return last;
}

/**
 * Creates a fail-open reranker.
 *
 * `defaultModel` is a chat model or a {@link RerankEndpoint}. For a role that
 * may name either kind, pass the endpoint and `fallbackModel`, the same model
 * as a chat model: it is asked when the endpoint cannot rerank.
 *
 * When no `model` is supplied (or no model is configured anywhere), every call
 * is a no-op skip that preserves input order. A model that cannot rerank gives
 * the input order with `failOpen: true` and a `reason`.
 */
export function createReranker(
  defaultModel?: ChatModel | RerankEndpoint,
  fallbackModel?: ChatModel,
): Reranker {
  return {
    model: fallbackModel ?? (defaultModel && isChatModel(defaultModel) ? defaultModel : undefined),
    async rerank(options: RerankOptions): Promise<RerankResult> {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? new Error('aborted');
      }

      const count = options.documents.length;
      const original = options.documents.map((document, index) => ({
        index,
        document,
        ...(options.documentIds?.[index] !== undefined ? { id: options.documentIds[index] } : {}),
        score: 0,
      }));

      if (count <= RERANK_SKIP_THRESHOLD) {
        return {
          results: original,
          reranked: false,
          skipped: true,
          failOpen: false,
          reason: 'too_few_candidates',
        };
      }

      const configured = options.model ? [options.model] : [defaultModel, fallbackModel];
      const supplied = configured.filter((model) => model !== undefined);
      const models = supplied.filter((model) => isEndpoint(model) || isChatModel(model));
      if (models.length === 0) {
        const unsupported = supplied.length > 0;
        return {
          results: original,
          reranked: false,
          skipped: !unsupported,
          failOpen: unsupported,
          reason: unsupported ? 'unsupported_model' : 'no_model',
        };
      }

      const budgetMs =
        typeof options.budgetMs === 'number' && Number.isFinite(options.budgetMs)
          ? options.budgetMs
          : undefined;
      if (budgetMs !== undefined && budgetMs <= 0) {
        return {
          results: original,
          reranked: false,
          skipped: false,
          failOpen: true,
          reason: 'busy',
        };
      }

      const maxDocs = Math.min(options.maxDocs ?? MAX_RERANK_DOCS, count);
      const maxDocChars = options.maxDocChars ?? MAX_RERANK_DOC_CHARS;
      const considered = options.documents.slice(0, maxDocs);
      const truncated = considered.map((doc) => doc.slice(0, maxDocChars));
      const timeoutMs = options.timeoutMs ?? RERANK_TIMEOUT_MS;

      try {
        const ranking = await runWithTimeout(
          (signal) =>
            rankWithFirst(models, {
              query: options.query,
              documents: truncated,
              maxDocChars,
              timeoutMs,
              signal,
            }),
          timeoutMs,
          options.signal,
          budgetMs,
        );
        if (!ranking.order) {
          return {
            results: original,
            reranked: false,
            skipped: false,
            failOpen: true,
            reason: sanitizeReason(ranking.reason),
          };
        }
        const ranked = ranking.order.map(({ index, score }) => ({ ...original[index]!, score }));
        return {
          results: [...ranked, ...original.slice(maxDocs)],
          reranked: true,
          skipped: false,
          failOpen: false,
        };
      } catch (error) {
        if (options.signal?.aborted) {
          throw error;
        }
        if (error instanceof RerankBudgetExceededError) {
          return {
            results: original,
            reranked: false,
            skipped: false,
            failOpen: true,
            reason: 'busy',
          };
        }
        const reason = sanitizeReason(error instanceof Error ? error.message : String(error));
        return { results: original, reranked: false, skipped: false, failOpen: true, reason };
      }
    },
  };
}