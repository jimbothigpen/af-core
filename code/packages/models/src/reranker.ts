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
/** Largest delay `setTimeout` accepts. */
const MAX_TIMER_MS = 2_147_483_647;
/** No request is started with less of `totalMs` left than this. */
const MIN_START_MS = 10;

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
  /**
   * Requests open at once per target; further calls wait first in, first out.
   * Counted per process over all clients that set it, by URL and model.
   * No limit when unset.
   */
  maxConcurrent?: number;
  /**
   * Time one request to one target may take, counted from its start. The
   * shorter of this and `timeoutMs` applies.
   */
  budgetMs?: number;
  /**
   * Time the whole call may take, the wait for a free target included. When it
   * is over, the given order comes back with `reason: 'busy'`.
   */
  totalMs?: number;
  /** Race every currently free target; first successful response wins. Default false. */
  raceFreeTargets?: boolean;
  /** Maximum waiting calls per client; overflow fails open with reason `busy`. Unset means unlimited. */
  maxQueue?: number;
  /** Maximum time spent waiting for a free target, per wait. Unset means unlimited. */
  queueMs?: number;
}

/** One reranker service of `targets`. Unset fields come from the client options. */
export interface RerankTarget {
  baseUrl: string;
  model?: string;
  apiKey?: string;
  /** Merged over the client headers. */
  headers?: Record<string, string>;
  maxConcurrent?: number;
  budgetMs?: number;
}

/** Client options that name several targets instead of one `baseUrl`. */
export interface RerankerTargetsOptions
  extends Omit<RerankerClientOptions, 'baseUrl'> {
  /**
   * Tried in this order, one at a time by default. With `raceFreeTargets`,
   * every currently free target is asked together; first success wins.
   */
  targets: readonly RerankTarget[];
  baseUrl?: never;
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

interface ResolvedTarget {
  url: string;
  model?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  maxConcurrent?: number;
  budgetMs?: number;
  /** Identifies the queue of this target. */
  key: (model: string | undefined) => string;
}

function optionalMs(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  validatePositiveFinite(value, 0, name);
  if (value > MAX_TIMER_MS) {
    throw new Error(
      `Invalid reranker ${name} "${value}": expected at most ${MAX_TIMER_MS}.`,
    );
  }
  return value;
}

function optionalCount(value: number | undefined, name: string): number | undefined {
  if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
    throw new Error(
      `Invalid reranker ${name} "${String(value)}": expected a positive integer.`,
    );
  }
  return value;
}

/** Open requests per target, of clients that set `maxConcurrent`. */
const openRequests = new Map<string, number>();

/** A call in line for one of its targets. */
interface Waiter {
  slots: { key: string; limit?: number }[];
  grant: (indexes: number[]) => void;
  race: boolean;
}

/** Calls waiting for a target, oldest first. */
const line: Waiter[] = [];

/** Gives each waiting call, in order, the first of its targets that is free. */
function serveLine(): void {
  for (let i = 0; i < line.length; ) {
    const waiter = line[i]!;
    const indexes: number[] = [];
    waiter.slots.forEach(({ key, limit }, index) => {
      if ((!waiter.race && indexes.length > 0) ||
          (limit !== undefined && (openRequests.get(key) ?? 0) >= limit)) return;
      indexes.push(index);
      if (limit !== undefined) {
        openRequests.set(key, (openRequests.get(key) ?? 0) + 1);
      }
    });
    if (indexes.length === 0) {
      i++;
      continue;
    }
    line.splice(i, 1);
    waiter.grant(indexes);
  }
}

function releaseSlot({ key, limit }: Waiter['slots'][number]): void {
  if (limit === undefined) return;
  const open = (openRequests.get(key) ?? 0) - 1;
  if (open > 0) openRequests.set(key, open);
  else openRequests.delete(key);
  serveLine();
}

/**
 * Waits for free slots and resolves to their indexes, or to `null` on abort,
 * queue overflow, or queue timeout; the call has then left the line.
 */
function takeSlot(
  slots: Waiter['slots'],
  signal: AbortSignal,
  race: boolean,
  enterQueue: () => (() => void) | undefined,
  queueMs: number | undefined,
): Promise<number[] | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let exitQueue: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', leave);
      exitQueue?.();
    };
    const leave = () => {
      const index = line.indexOf(waiter);
      if (index < 0) return;
      line.splice(index, 1);
      cleanup();
      resolve(null);
    };
    const waiter: Waiter = {
      slots,
      race,
      grant: (indexes) => {
        cleanup();
        resolve(indexes);
      },
    };
    signal.addEventListener('abort', leave, { once: true });
    line.push(waiter);
    serveLine();
    if (line.includes(waiter)) {
      exitQueue = enterQueue();
      if (!exitQueue) leave();
      else if (queueMs !== undefined) timer = setTimeout(leave, queueMs);
    }
  });
}

/** Settles with `work`, or rejects on abort even if `work` never notices it. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

type Attempt =
  | { scores: (number | undefined)[]; reason?: undefined }
  | { scores?: undefined; reason: string };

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
 *
 * With `targets`, `maxConcurrent`, `budgetMs` or `totalMs` set, results also
 * carry `reranked`, and a request ends on time even if the transport ignores
 * the abort signal. The reason is that of the last target asked, `'busy'` when
 * `totalMs` ran out, or `'aborted'`.
 */
export class RerankerClient {
  private readonly targets: readonly ResolvedTarget[];
  private readonly totalMs?: number;
  private readonly raceFreeTargets: boolean;
  private readonly maxQueue?: number;
  private readonly queueMs?: number;
  private waiting = 0;
  /** True when one of the queue, target or time options is set. */
  private readonly managed: boolean;
  private readonly model?: string;
  private readonly headers?: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly maxDocs: number;
  private readonly maxDocChars: number;
  private readonly skipThreshold: number;
  private readonly signal?: AbortSignal;
  private readonly fetchFn: FetchLike;

  constructor(options: RerankerClientOptions | RerankerTargetsOptions) {
    if (!options || typeof options !== 'object') {
      throw new Error('RerankerClientOptions must be an object.');
    }

    const { targets } = options as Partial<RerankerTargetsOptions>;
    if (targets !== undefined && (!Array.isArray(targets) || targets.length === 0)) {
      throw new Error('Reranker targets must be a non-empty array.');
    }
    const maxConcurrent = optionalCount(options.maxConcurrent, 'maxConcurrent');
    const budgetMs = optionalMs(options.budgetMs, 'budgetMs');
    this.totalMs = optionalMs(options.totalMs, 'totalMs');
    this.raceFreeTargets = options.raceFreeTargets ?? false;
    this.maxQueue = options.maxQueue === undefined ? undefined :
      validateNonNegativeInt(options.maxQueue, 0, 'maxQueue');
    this.queueMs = optionalMs(options.queueMs, 'queueMs');
    this.targets = (
      targets ?? [{ baseUrl: (options as RerankerClientOptions).baseUrl }]
    ).map((target: RerankTarget) => {
      const url = normalizeEndpointUrl(target.baseUrl);
      return {
        url,
        model: target.model ?? options.model,
        apiKey: target.apiKey ?? options.apiKey,
        headers: target.headers,
        maxConcurrent:
          optionalCount(target.maxConcurrent, 'maxConcurrent') ?? maxConcurrent,
        budgetMs: optionalMs(target.budgetMs, 'budgetMs') ?? budgetMs,
        key: (model) => JSON.stringify([url, model ?? '']),
      };
    });
    this.managed =
      targets !== undefined ||
      this.raceFreeTargets ||
      this.maxQueue !== undefined ||
      this.queueMs !== undefined ||
      this.totalMs !== undefined ||
      this.targets.some(
        (t) => t.maxConcurrent !== undefined || t.budgetMs !== undefined,
      );
    this.model = options.model;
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

    const unranked = this.managed ? { reranked: false } : {};

    if (documents.length <= skipThreshold) {
      return {
        ...unranked,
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
        ...unranked,
        results: original,
        skipped: false,
        failOpen: true,
        reason: 'aborted',
      };
    }

    const truncated = documents
      .slice(0, maxDocs)
      .map((doc) => doc.slice(0, maxDocChars));

    const bodyFor = (model: string | undefined): string => {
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
      return JSON.stringify(body);
    };

    const send = (
      target: ResolvedTarget,
      signal: AbortSignal | undefined,
    ): Promise<Attempt> =>
      this.send(
        target.url,
        {
          method: 'POST',
          headers: buildHeaders(
            target.apiKey,
            { ...this.headers, ...target.headers },
            callOptions?.headers,
          ),
          body: bodyFor(request.model ?? target.model),
        },
        Math.min(timeoutMs, target.budgetMs ?? timeoutMs),
        signal,
        maxDocs,
      );

    const attempt = this.managed
      ? await this.inTurn(send, request.model, externalSignal)
      : await send(this.targets[0]!, externalSignal);

    if (!attempt.scores) {
      return {
        ...unranked,
        results: original,
        skipped: false,
        failOpen: true,
        reason: attempt.reason,
      };
    }

    const { scores } = attempt;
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
      ...(this.managed ? { reranked: true } : {}),
      results: finalResults,
      skipped: false,
      failOpen: false,
    };
  }

  /** Asks the targets one at a time, each as soon as it has a free place. */
  private async inTurn(
    send: (target: ResolvedTarget, signal: AbortSignal) => Promise<Attempt>,
    requestModel: string | undefined,
    caller: AbortSignal | undefined,
  ): Promise<Attempt> {
    const total = new AbortController();
    const deadline = Date.now() + (this.totalMs ?? Infinity);
    const timer =
      this.totalMs === undefined
        ? undefined
        : setTimeout(() => total.abort(), this.totalMs);
    const signal = caller
      ? AbortSignal.any([caller, total.signal])
      : total.signal;
    const untried = [...this.targets];
    let reason = '';

    try {
      while (untried.length > 0) {
        const slots = untried.map((target) => ({
          key: target.key(requestModel ?? target.model),
          limit: target.maxConcurrent,
        }));
        const indexes = await takeSlot(slots, signal, this.raceFreeTargets, () => {
          if (this.maxQueue !== undefined && this.waiting >= this.maxQueue) return undefined;
          this.waiting++;
          return () => { this.waiting--; };
        }, this.queueMs);
        if (indexes === null) {
          reason = 'busy';
          break;
        }
        const selected = indexes.map((index) => untried[index]!);
        for (const index of [...indexes].reverse()) untried.splice(index, 1);
        const batch = new AbortController();
        const batchSignal = AbortSignal.any([signal, batch.signal]);
        let pending: Promise<Attempt>[] = [];
        try {
          if (deadline - Date.now() < MIN_START_MS) total.abort();
          if (signal.aborted) break;
          pending = selected.map((target, i) =>
            send(target, batchSignal).finally(() => releaseSlot(slots[indexes[i]!]!)),
          );
          const attempt = await new Promise<Attempt>((resolve) => {
            let remaining = pending.length;
            for (const work of pending) {
              void work.then((result) => {
                remaining--;
                if (result.scores || remaining === 0) resolve(result);
              });
            }
          });
          if (attempt.scores) return attempt;
          reason = attempt.reason;
        } finally {
          batch.abort();
          await Promise.all(pending);
          if (pending.length === 0) {
            for (const index of indexes) releaseSlot(slots[index]!);
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }

    if (caller?.aborted) return { reason: 'aborted' };
    return { reason: total.signal.aborted ? 'busy' : reason };
  }

  /** One request to one target. Never throws for a failure of the target. */
  private async send(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    externalSignal: AbortSignal | undefined,
    maxDocs: number,
  ): Promise<Attempt> {
    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => {
      controller.abort(externalSignal?.reason);
    };

    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(
        new Error(`Reranker request timed out after ${timeoutMs}ms`),
      );
    }, timeoutMs);

    const cutShort = (): Attempt | undefined => {
      if (timedOut) {
        return { reason: `Reranker request timed out after ${timeoutMs}ms` };
      }
      if (externalSignal?.aborted || controller.signal.aborted) {
        return { reason: 'aborted' };
      }
      return undefined;
    };

    const exchange = async (): Promise<Attempt> => {
      let res: Response;
      try {
        res = await this.fetchFn(url, { ...init, signal: controller.signal });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return cutShort() ?? { reason: `Reranker network error: ${message}` };
      }

      if (!res.ok) {
        const snippet = await readErrorSnippet(res);
        const statusPart = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
        const rawReason = snippet ? `${statusPart}: ${snippet}` : statusPart;
        const reason =
          rawReason.length > MAX_ERROR_REASON_CHARS
            ? `${rawReason.slice(0, MAX_ERROR_REASON_CHARS - 3)}...`
            : rawReason;
        return { reason };
      }

      let payload: unknown;
      try {
        payload = await res.json();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { reason: `Invalid JSON response: ${message}` };
      }

      const parsed = parseRerankScores(payload, maxDocs);
      if (parsed.status !== 'ok') {
        return {
          reason:
            parsed.status === 'missing_results'
              ? 'Invalid reranker response: missing results array'
              : 'Invalid reranker response: no valid scored entries',
        };
      }

      return { scores: parsed.scores };
    };

    try {
      if (controller.signal.aborted) return cutShort()!;
      if (!this.managed && !externalSignal) return await exchange();
      // The race also ends parts of the request that ignore the signal.
      try {
        return await untilAborted(exchange(), controller.signal);
      } catch (err) {
        const ended = cutShort();
        if (ended) return ended;
        throw err;
      }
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
  options: RerankerClientOptions | RerankerTargetsOptions,
  callOptions?: RerankCallOptions,
): Promise<RerankResult> {
  const client = new RerankerClient(options);
  return client.rerank(request, callOptions);
}
