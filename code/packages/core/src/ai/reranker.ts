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
  /** Inject a chat model (defaults to the configured reranker model). */
  model?: ChatModel;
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
  /** Score in `[0, 1]`; `0` when fail-open or skipped. */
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

export interface Reranker {
  /** The model used for reranking, if any. */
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

function isTruncatedJson(text: string): boolean {
  let s = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fenced) {
    s = fenced[1]!.trim();
  } else {
    s = s.replace(/^```(?:json)?\s*/i, '').trim();
  }
  if (!s.startsWith('{')) return false;

  type State =
    | 'value'
    | 'obj_key_or_end'
    | 'obj_key'
    | 'obj_colon'
    | 'obj_comma_or_end'
    | 'arr_val_or_end'
    | 'arr_comma_or_end'
    | 'done';

  const stack: Array<'{' | '['> = [];
  let state: State = 'value';
  let i = 0;

  const afterValue = (): State => {
    const top = stack[stack.length - 1];
    if (top === '{') return 'obj_comma_or_end';
    if (top === '[') return 'arr_comma_or_end';
    return 'done';
  };

  const skipString = (): 'ok' | 'eof' | 'err' => {
    i += 1; // opening '"'
    while (i < s.length) {
      const ch = s.charCodeAt(i);
      if (ch === 0x22) {
        i += 1;
        return 'ok';
      }
      if (ch === 0x5c) {
        i += 1;
        if (i >= s.length) return 'eof';
        if (s[i] === 'u') {
          for (let k = 1; k <= 4; k += 1) {
            if (i + k >= s.length) return 'eof';
            if (!/[0-9a-fA-F]/.test(s[i + k]!)) return 'err';
          }
          i += 4;
        }
      } else if (ch < 0x20) {
        return 'err';
      }
      i += 1;
    }
    return 'eof';
  };

  const skipKeyword = (kw: string): 'ok' | 'eof' | 'err' => {
    for (let k = 0; k < kw.length; k += 1) {
      if (i + k >= s.length) return 'eof';
      if (s[i + k] !== kw[k]) return 'err';
    }
    i += kw.length;
    return 'ok';
  };

  const skipNumber = (): 'ok' | 'eof' | 'err' => {
    if (s[i] === '-') {
      i += 1;
      if (i >= s.length) return 'eof';
    }
    if (s[i] === '0') {
      i += 1;
    } else if (s[i]! >= '1' && s[i]! <= '9') {
      while (i < s.length && s[i]! >= '0' && s[i]! <= '9') i += 1;
    } else {
      return 'err';
    }
    if (i < s.length && s[i] === '.') {
      i += 1;
      if (i >= s.length) return 'eof';
      if (s[i]! < '0' || s[i]! > '9') return 'err';
      while (i < s.length && s[i]! >= '0' && s[i]! <= '9') i += 1;
    }
    if (i < s.length && (s[i] === 'e' || s[i] === 'E')) {
      i += 1;
      if (i >= s.length) return 'eof';
      if (s[i] === '+' || s[i] === '-') {
        i += 1;
        if (i >= s.length) return 'eof';
      }
      if (s[i]! < '0' || s[i]! > '9') return 'err';
      while (i < s.length && s[i]! >= '0' && s[i]! <= '9') i += 1;
    }
    return i >= s.length ? 'eof' : 'ok';
  };

  while (true) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\r' || s[i] === '\n')) {
      i += 1;
    }
    if (i >= s.length) {
      return state !== 'done';
    }
    if (state === 'done') return false;

    const ch = s[i]!;
    if (state === 'obj_key_or_end' && ch === '}') {
      stack.pop();
      state = afterValue();
      i += 1;
      continue;
    }
    if (state === 'obj_key_or_end' || state === 'obj_key') {
      if (ch !== '"') return false;
      const res = skipString();
      if (res === 'eof') return true;
      if (res === 'err') return false;
      state = 'obj_colon';
      continue;
    }
    if (state === 'obj_colon') {
      if (ch !== ':') return false;
      i += 1;
      state = 'value';
      continue;
    }
    if (state === 'obj_comma_or_end') {
      if (ch === ',') {
        i += 1;
        state = 'obj_key';
        continue;
      }
      if (ch === '}') {
        stack.pop();
        state = afterValue();
        i += 1;
        continue;
      }
      return false;
    }
    if (state === 'arr_comma_or_end') {
      if (ch === ',') {
        i += 1;
        state = 'value';
        continue;
      }
      if (ch === ']') {
        stack.pop();
        state = afterValue();
        i += 1;
        continue;
      }
      return false;
    }
    if (state === 'arr_val_or_end' && ch === ']') {
      stack.pop();
      state = afterValue();
      i += 1;
      continue;
    }

    // state is 'value' or 'arr_val_or_end'
    if (ch === '{') {
      stack.push('{');
      i += 1;
      state = 'obj_key_or_end';
    } else if (ch === '[') {
      stack.push('[');
      i += 1;
      state = 'arr_val_or_end';
    } else if (ch === '"') {
      const res = skipString();
      if (res === 'eof') return true;
      if (res === 'err') return false;
      state = afterValue();
    } else if (ch === 't' || ch === 'f' || ch === 'n') {
      const kw = ch === 't' ? 'true' : ch === 'f' ? 'false' : 'null';
      const res = skipKeyword(kw);
      if (res === 'eof') return true;
      if (res === 'err') return false;
      state = afterValue();
    } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const res = skipNumber();
      if (res === 'eof') return true;
      if (res === 'err') return false;
      state = afterValue();
    } else {
      return false;
    }
  }
}

function isTruncatedResponse(content: string, finishReason: string | null): boolean {
  if (finishReason === 'length') return true;
  return isTruncatedJson(content);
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

/**
 * Creates a fail-open reranker.
 *
 * When no `model` is supplied (or no model is configured anywhere), every call
 * is a no-op skip that preserves input order.
 */
export function createReranker(defaultModel?: ChatModel): Reranker {
  return {
    model: defaultModel,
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

      const model = options.model ?? defaultModel;
      if (!model || typeof model.complete !== 'function') {
        return {
          results: original,
          reranked: false,
          skipped: true,
          failOpen: false,
          reason: 'no_model',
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
      const prompt = buildPrompt(options.query, truncated);
      const timeoutMs = options.timeoutMs ?? RERANK_TIMEOUT_MS;

      try {
        const result = await runWithTimeout(
          (signal) =>
            model.complete({
              messages: [{ role: 'user', content: prompt }],
              responseFormat: { type: 'json_object' },
              maxTokens: Math.max(256, maxDocs * 24),
              signal,
            }),
          timeoutMs,
          options.signal,
          budgetMs,
        );
        const content = result.content ?? '';
        const { scores, scored } = parseScores(content, maxDocs);
        if (!scored) {
          return {
            results: original,
            reranked: false,
            skipped: false,
            failOpen: true,
            reason: isTruncatedResponse(content, result.finishReason) ? 'truncated' : 'failed',
          };
        }
        // Preserve original relative order via a stable score sort.
        const merged = original.map((item) => ({
          ...item,
          score: item.index < maxDocs ? scores[item.index] ?? 0 : 0,
        }));
        merged.sort((a, b) => b.score - a.score || a.index - b.index);
        return { results: merged, reranked: true, skipped: false, failOpen: false };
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
        const reason = error instanceof Error ? error.message : String(error);
        return { results: original, reranked: false, skipped: false, failOpen: true, reason };
      }
    },
  };
}