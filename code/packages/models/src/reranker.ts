import {
  MAX_RERANK_DOC_CHARS,
  MAX_RERANK_DOCS,
  RERANK_SKIP_THRESHOLD,
  RERANK_TIMEOUT_MS,
  type RerankItem,
  type RerankResult,
} from '@agent-fabric/core/ai';
import type { FetchLike } from './types.js';

export {
  MAX_RERANK_DOC_CHARS,
  MAX_RERANK_DOCS,
  RERANK_SKIP_THRESHOLD,
  RERANK_TIMEOUT_MS,
};
export type { RerankItem, RerankResult };

const MAX_ERROR_REASON_CHARS = 100;

export interface RerankerClientOptions {
  /** Base URL of the reranker service (e.g. `http://localhost:8000`). */
  baseUrl: string;
  /** Optional default model identifier sent in `POST /rerank` requests. */
  model?: string;
  /** Optional bearer API key sent in `Authorization` header. */
  apiKey?: string;
  /** Optional default headers sent with every request. */
  headers?: Record<string, string>;
  /** Request timeout in milliseconds (defaults to `RERANK_TIMEOUT_MS`). */
  timeoutMs?: number;
  /** Maximum documents sent per call (defaults to `MAX_RERANK_DOCS`). */
  maxDocs?: number;
  /** Maximum characters per document sent to the service (defaults to `MAX_RERANK_DOC_CHARS`). */
  maxDocChars?: number;
  /** Skip reranking when `documents.length <= skipThreshold` (defaults to `RERANK_SKIP_THRESHOLD`). */
  skipThreshold?: number;
  /** Optional AbortSignal applied to requests. */
  signal?: AbortSignal;
  /** Optional fetch implementation for testing or custom transports. */
  fetch?: FetchLike;
}

export interface RerankRequest {
  /** User query / intent. */
  query: string;
  /** Candidate documents to rerank. */
  documents: readonly string[];
  /** Optional per-document id returned alongside each result. */
  documentIds?: readonly string[];
  /** Optional model identifier override for this request. */
  model?: string;
  /** Optional maximum number of top results to return. */
  topN?: number;
  /** Optional flag forwarded as `return_documents` in the request body. */
  returnDocuments?: boolean;
}

export interface RerankCallOptions {
  /** Override request timeout in milliseconds. */
  timeoutMs?: number;
  /** Override maximum documents sent per call. */
  maxDocs?: number;
  /** Override maximum characters per document. */
  maxDocChars?: number;
  /** Override skip threshold. */
  skipThreshold?: number;
  /** Optional per-request AbortSignal. */
  signal?: AbortSignal;
  /** Optional per-request headers merged over client headers. */
  headers?: Record<string, string>;
}

function normalizeEndpointUrl(baseUrl: string): string {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    throw new Error('Reranker baseUrl must be a non-empty string.');
  }

  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new Error(`Invalid reranker baseUrl: "${baseUrl}".`, { cause: err });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid reranker baseUrl protocol "${parsed.protocol}": expected http: or https:.`,
    );
  }

  return `${trimmed}/rerank`;
}

function validatePositiveFinite(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(
      `Invalid reranker ${name} "${String(value)}": expected a positive finite number.`,
    );
  }
  return value;
}

function validateNonNegativeInt(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(
      `Invalid reranker ${name} "${String(value)}": expected a non-negative integer.`,
    );
  }
  return value;
}

function hasHeaderIgnoreCase(
  headers: Record<string, string>,
  name: string,
): boolean {
  const target = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === target);
}

function buildHeaders(
  apiKey: string | undefined,
  baseHeaders: Record<string, string> | undefined,
  callHeaders: Record<string, string> | undefined,
): Record<string, string> {
  const merged: Record<string, string> = {
    ...(baseHeaders ?? {}),
    ...(callHeaders ?? {}),
    'Content-Type': 'application/json',
  };

  if (
    apiKey &&
    apiKey.trim().length > 0 &&
    !hasHeaderIgnoreCase(merged, 'authorization')
  ) {
    merged['Authorization'] = `Bearer ${apiKey.trim()}`;
  }

  return merged;
}

function buildOriginalItems(
  documents: readonly string[],
  documentIds?: readonly string[],
): RerankItem[] {
  return documents.map((document, index) => ({
    index,
    document,
    ...(documentIds?.[index] !== undefined ? { id: documentIds[index] } : {}),
    score: 0,
  }));
}

async function readErrorSnippet(res: Response): Promise<string | undefined> {
  try {
    const contentType = res.headers?.get?.('content-type')?.toLowerCase() ?? '';
    if (
      contentType.includes('text/html') ||
      contentType.includes('application/xhtml')
    ) {
      return undefined;
    }
    if (typeof res.text === 'function') {
      const text = (await res.text()).trim();
      if (!text || text.startsWith('<')) return undefined;
      return text;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

type ParsedRerankScores =
  | { status: 'missing_results' }
  | { status: 'no_valid_entries' }
  | { status: 'ok'; scores: (number | undefined)[] };

function parseRerankScores(
  payload: unknown,
  maxDocs: number,
): ParsedRerankScores {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { status: 'missing_results' };
  }

  const record = payload as { results?: unknown };
  if (!Array.isArray(record.results)) {
    return { status: 'missing_results' };
  }

  const scores = new Array<number | undefined>(maxDocs).fill(undefined);
  let hasValidEntry = false;
  for (const entry of record.results) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as {
      index?: unknown;
      relevance_score?: unknown;
      score?: unknown;
    };
    if (
      typeof item.index === 'number' &&
      Number.isInteger(item.index) &&
      item.index >= 0 &&
      item.index < maxDocs
    ) {
      const rawScore =
        item.relevance_score !== undefined ? item.relevance_score : item.score;
      if (typeof rawScore === 'number' && Number.isFinite(rawScore)) {
        scores[item.index] = rawScore;
        hasValidEntry = true;
      }
    }
  }

  if (!hasValidEntry) {
    return { status: 'no_valid_entries' };
  }

  return { status: 'ok', scores };
}

/**
 * Shared fail-open HTTP reranker client (`POST <baseUrl>/rerank`).
 *
 * Enforces `@agent-fabric/core/ai` guardrails (`MAX_RERANK_DOCS`,
 * `MAX_RERANK_DOC_CHARS`, `RERANK_TIMEOUT_MS`, `RERANK_SKIP_THRESHOLD`) and
 * returns input documents in their original order with `score: 0` and
 * `failOpen: true` on HTTP, network, timeout, abort, or parse errors.
 */
export class RerankerClient {
  private readonly endpointUrl: string;
  private readonly model?: string;
  private readonly apiKey?: string;
  private readonly headers?: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly maxDocs: number;
  private readonly maxDocChars: number;
  private readonly skipThreshold: number;
  private readonly signal?: AbortSignal;
  private readonly fetchFn: FetchLike;

  constructor(options: RerankerClientOptions) {
    if (!options || typeof options !== 'object') {
      throw new Error('RerankerClientOptions must be an object.');
    }

    this.endpointUrl = normalizeEndpointUrl(options.baseUrl);
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.headers = options.headers;
    this.timeoutMs = validatePositiveFinite(
      options.timeoutMs,
      RERANK_TIMEOUT_MS,
      'timeoutMs',
    );
    this.maxDocs = validatePositiveFinite(
      options.maxDocs,
      MAX_RERANK_DOCS,
      'maxDocs',
    );
    this.maxDocChars = validatePositiveFinite(
      options.maxDocChars,
      MAX_RERANK_DOC_CHARS,
      'maxDocChars',
    );
    this.skipThreshold = validateNonNegativeInt(
      options.skipThreshold,
      RERANK_SKIP_THRESHOLD,
      'skipThreshold',
    );
    this.signal = options.signal;
    this.fetchFn = options.fetch ?? globalThis.fetch;

    if (typeof this.fetchFn !== 'function') {
      throw new Error('No fetch implementation available for RerankerClient.');
    }
  }

  async rerank(
    request: RerankRequest,
    callOptions?: RerankCallOptions,
  ): Promise<RerankResult> {
    const documents = request.documents ?? [];
    const original = buildOriginalItems(documents, request.documentIds);
    const skipThreshold = validateNonNegativeInt(
      callOptions?.skipThreshold,
      this.skipThreshold,
      'skipThreshold',
    );

    if (documents.length <= skipThreshold) {
      return {
        results: original,
        skipped: true,
        failOpen: false,
        reason: 'too_few_candidates',
      };
    }

    const timeoutMs = validatePositiveFinite(
      callOptions?.timeoutMs,
      this.timeoutMs,
      'timeoutMs',
    );
    const maxDocs = Math.min(
      Math.floor(
        validatePositiveFinite(callOptions?.maxDocs, this.maxDocs, 'maxDocs'),
      ),
      documents.length,
    );
    const maxDocChars = Math.floor(
      validatePositiveFinite(
        callOptions?.maxDocChars,
        this.maxDocChars,
        'maxDocChars',
      ),
    );
    const externalSignal = callOptions?.signal ?? this.signal;

    if (externalSignal?.aborted) {
      return {
        results: original,
        skipped: false,
        failOpen: true,
        reason: 'aborted',
      };
    }

    const truncated = documents
      .slice(0, maxDocs)
      .map((doc) => doc.slice(0, maxDocChars));

    const model = request.model ?? this.model;
    const body: Record<string, unknown> = {
      query: request.query,
      documents: truncated,
    };
    if (model !== undefined && model.trim() !== '') {
      body.model = model;
    }
    if (request.topN !== undefined) {
      body.top_n = request.topN;
    }
    if (request.returnDocuments !== undefined) {
      body.return_documents = request.returnDocuments;
    }

    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => {
      controller.abort(externalSignal?.reason);
    };

    if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(
        new Error(`Reranker request timed out after ${timeoutMs}ms`),
      );
    }, timeoutMs);

    try {
      const headers = buildHeaders(
        this.apiKey,
        this.headers,
        callOptions?.headers,
      );

      let res: Response;
      try {
        res = await this.fetchFn(this.endpointUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (err) {
        if (timedOut) {
          return {
            results: original,
            skipped: false,
            failOpen: true,
            reason: `Reranker request timed out after ${timeoutMs}ms`,
          };
        }
        if (externalSignal?.aborted || controller.signal.aborted) {
          return {
            results: original,
            skipped: false,
            failOpen: true,
            reason: 'aborted',
          };
        }
        const message = err instanceof Error ? err.message : String(err);
        return {
          results: original,
          skipped: false,
          failOpen: true,
          reason: `Reranker network error: ${message}`,
        };
      }

      if (!res.ok) {
        const snippet = await readErrorSnippet(res);
        const statusPart = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
        const rawReason = snippet ? `${statusPart}: ${snippet}` : statusPart;
        const reason =
          rawReason.length > MAX_ERROR_REASON_CHARS
            ? `${rawReason.slice(0, MAX_ERROR_REASON_CHARS - 3)}...`
            : rawReason;
        return {
          results: original,
          skipped: false,
          failOpen: true,
          reason,
        };
      }

      let payload: unknown;
      try {
        payload = await res.json();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          results: original,
          skipped: false,
          failOpen: true,
          reason: `Invalid JSON response: ${message}`,
        };
      }

      const parsed = parseRerankScores(payload, maxDocs);
      if (parsed.status !== 'ok') {
        return {
          results: original,
          skipped: false,
          failOpen: true,
          reason:
            parsed.status === 'missing_results'
              ? 'Invalid reranker response: missing results array'
              : 'Invalid reranker response: no valid scored entries',
        };
      }

      const { scores } = parsed;
      const merged = original.map((item) => ({
        ...item,
        score: item.index < maxDocs ? (scores[item.index] ?? 0) : 0,
      }));
      merged.sort((a, b) => {
        const hasScoreA = a.index < maxDocs && scores[a.index] !== undefined;
        const hasScoreB = b.index < maxDocs && scores[b.index] !== undefined;
        if (hasScoreA !== hasScoreB) {
          return hasScoreA ? -1 : 1;
        }
        if (!hasScoreA) {
          return a.index - b.index;
        }
        return b.score - a.score || a.index - b.index;
      });

      const finalResults =
        request.topN !== undefined &&
        Number.isInteger(request.topN) &&
        request.topN >= 0
          ? merged.slice(0, request.topN)
          : merged;

      return {
        results: finalResults,
        skipped: false,
        failOpen: false,
      };
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}

/**
 * Convenience helper to send a single rerank request to `POST <baseUrl>/rerank`.
 */
export async function rerankDocuments(
  request: RerankRequest,
  options: RerankerClientOptions,
  callOptions?: RerankCallOptions,
): Promise<RerankResult> {
  const client = new RerankerClient(options);
  return client.rerank(request, callOptions);
}
