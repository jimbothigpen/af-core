import type { FetchLike } from './types.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_ERROR_BODY_CHARS = 1_000;

export type SystemOneErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_REQUEST'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'NETWORK_ERROR'
  | 'HTTP_ERROR'
  | 'INVALID_RESPONSE';

export class SystemOneError extends Error {
  readonly code: SystemOneErrorCode;
  readonly status?: number;
  readonly responseBody?: string;

  constructor(
    message: string,
    options: {
      code: SystemOneErrorCode;
      status?: number;
      responseBody?: string;
      cause?: unknown;
    },
  ) {
    super(
      message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'SystemOneError';
    this.code = options.code;
    if (options.status !== undefined) {
      this.status = options.status;
    }
    if (options.responseBody !== undefined) {
      this.responseBody = options.responseBody;
    }
  }
}

/**
 * Single answer as returned by `POST /v1/systemone`. Despite its name it covers
 * `noul`, `choice` and `score` answers; `type` tells which fields are set. The
 * fields are typed as the server documents them and are not checked at runtime.
 */
export interface SystemOneNoulAnswer {
  /** Answer kind (e.g. `noul`). */
  type?: string;
  /** `noul`: probability that the answer is true. */
  noul?: number;
  /** Probability score. */
  probability?: number;
  /** `score`: expected level index, can lie between two levels. */
  score?: number;
  /** `choice`: the option with the highest probability. */
  choice?: string;
  /** `choice`: probability per option. `score`: probability per level index. */
  probabilities?: Record<string, number>;
  /** `score`: description of each level index, as sent in the question. */
  legend?: Record<string, unknown>;
  /** `choice` and `score`: confidence from 0 to 1. */
  confidence?: number;
  /** Additional service-specific fields. */
  [key: string]: unknown;
}

/** Question definition sent in the `questions` map of a SystemOne request. */
export interface SystemOneQuestion {
  /** Question kind (e.g. `noul`). */
  type?: string;
  /** Natural-language instructions evaluated by the model. */
  instructions: string;
  /** Additional service-specific fields. */
  [key: string]: unknown;
}

/** `{ answers }` response returned by `POST /v1/systemone`. */
export interface SystemOneAnswersResponse {
  /** Model identifier that produced the answers. */
  model?: string;
  /** Answers keyed by the question keys sent in the request. */
  answers: Record<string, SystemOneNoulAnswer>;
  /** Optional token usage metadata. */
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    [key: string]: unknown;
  };
  /** Additional service-specific response fields. */
  [key: string]: unknown;
}

export interface SystemOneRequest {
  /** Optional model or policy identifier to evaluate. */
  model?: string;
  /** Primary input text or prompt for the decision. */
  input?: string;
  /** Text or object evaluated by the `questions` map (SystemOne `state` field). */
  state?: string | object;
  /** Question map evaluated by SystemOne (`{ key: { type, instructions } }`). */
  questions?: Record<string, SystemOneQuestion>;
  /** Optional structured context passed to SystemOne. */
  context?: Record<string, unknown>;
  /** Optional candidate actions, routes, or labels to evaluate. */
  candidates?: string[];
  /** Optional arbitrary metadata. */
  metadata?: Record<string, unknown>;
  /** Additional service-specific request fields. */
  [key: string]: unknown;
}

export interface SystemOneDecision<TData = Record<string, unknown>> {
  /** Primary decision outcome (e.g. 'allow', 'deny', 'route', 'escalate'). */
  decision: string;
  /** Optional confidence score. */
  confidence?: number;
  /** Optional rationale or explanation for the decision. */
  reason?: string;
  /** Optional decision trace identifier. */
  id?: string;
  /** Optional model identifier that produced the decision. */
  model?: string;
  /** Optional structured decision payload. */
  data?: TData;
  /** Optional usage or timing metadata. */
  usage?: Record<string, unknown>;
  /** Additional service-specific response fields. */
  [key: string]: unknown;
}

export interface SystemOneCallOptions {
  /** Per-request timeout in milliseconds (overrides client default). */
  timeoutMs?: number;
  /** Optional per-request AbortSignal. */
  signal?: AbortSignal;
  /** Optional per-request headers merged over client headers. */
  headers?: Record<string, string>;
}

export interface SystemOneClientOptions {
  /** Base URL of the SystemOne service (e.g. `https://systemone.example.com`). */
  baseUrl: string;
  /** Optional bearer API key sent in `Authorization` header. */
  apiKey?: string;
  /** Optional default headers sent with every request. */
  headers?: Record<string, string>;
  /** Request timeout in milliseconds (defaults to 10000ms). */
  timeoutMs?: number;
  /** Optional AbortSignal applied to requests. */
  signal?: AbortSignal;
  /** Optional fetch implementation for testing or custom transports. */
  fetch?: FetchLike;
}

function normalizeEndpointUrl(baseUrl: string): string {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    throw new SystemOneError('SystemOne baseUrl must be a non-empty string.', {
      code: 'INVALID_CONFIG',
    });
  }

  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new SystemOneError(`Invalid SystemOne baseUrl: "${baseUrl}".`, {
      code: 'INVALID_CONFIG',
      cause: err,
    });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SystemOneError(
      `Invalid SystemOne baseUrl protocol "${parsed.protocol}": expected http: or https:.`,
      { code: 'INVALID_CONFIG' },
    );
  }

  const origin = trimmed.replace(/\/v1$/i, '').replace(/\/+$/, '');
  return `${origin}/v1/systemone`;
}

function validateTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) {
    return DEFAULT_TIMEOUT_MS;
  }
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new SystemOneError(
      `Invalid SystemOne timeoutMs "${String(timeoutMs)}": expected a positive finite number.`,
      { code: 'INVALID_CONFIG' },
    );
  }
  return timeoutMs;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(request: SystemOneRequest): void {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new SystemOneError(
      'Invalid SystemOne request: expected a non-null JSON object.',
      { code: 'INVALID_REQUEST' },
    );
  }

  const hasDefinedField = Object.values(request).some((v) => v !== undefined);
  if (!hasDefinedField) {
    throw new SystemOneError(
      'Invalid SystemOne request: request object must contain at least one field.',
      { code: 'INVALID_REQUEST' },
    );
  }

  if (
    request.model !== undefined &&
    (typeof request.model !== 'string' || request.model.trim() === '')
  ) {
    throw new SystemOneError(
      'Invalid SystemOne request: "model" must be a non-empty string when provided.',
      { code: 'INVALID_REQUEST' },
    );
  }

  if (request.input !== undefined && typeof request.input !== 'string') {
    throw new SystemOneError(
      'Invalid SystemOne request: "input" must be a string when provided.',
      { code: 'INVALID_REQUEST' },
    );
  }

  if (
    request.state !== undefined &&
    typeof request.state !== 'string' &&
    !isRecord(request.state)
  ) {
    throw new SystemOneError(
      'Invalid SystemOne request: "state" must be a string or an object when provided.',
      { code: 'INVALID_REQUEST' },
    );
  }

  if (request.questions !== undefined) {
    if (!isRecord(request.questions)) {
      throw new SystemOneError(
        'Invalid SystemOne request: "questions" must be an object of question definitions when provided.',
        { code: 'INVALID_REQUEST' },
      );
    }
    for (const [key, question] of Object.entries(request.questions)) {
      if (key.trim() === '' || !isRecord(question)) {
        throw new SystemOneError(
          'Invalid SystemOne request: each "questions" entry must be a named object.',
          { code: 'INVALID_REQUEST' },
        );
      }
      if (
        typeof question.instructions !== 'string' ||
        question.instructions.trim() === ''
      ) {
        throw new SystemOneError(
          `Invalid SystemOne request: questions.${key}.instructions must be a non-empty string.`,
          { code: 'INVALID_REQUEST' },
        );
      }
      if (question.type !== undefined && typeof question.type !== 'string') {
        throw new SystemOneError(
          `Invalid SystemOne request: questions.${key}.type must be a string when provided.`,
          { code: 'INVALID_REQUEST' },
        );
      }
    }
  }

  if (
    request.candidates !== undefined &&
    (!Array.isArray(request.candidates) ||
      request.candidates.some((c) => typeof c !== 'string'))
  ) {
    throw new SystemOneError(
      'Invalid SystemOne request: "candidates" must be an array of strings when provided.',
      { code: 'INVALID_REQUEST' },
    );
  }
}

function validateDecision<TData>(payload: unknown): SystemOneDecision<TData> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new SystemOneError(
      'Invalid SystemOne response: expected a JSON object.',
      { code: 'INVALID_RESPONSE' },
    );
  }

  const record = payload as Record<string, unknown>;
  if (
    typeof record.decision !== 'string' ||
    record.decision.trim().length === 0
  ) {
    throw new SystemOneError(
      'Invalid SystemOne response: missing non-empty string "decision".',
      { code: 'INVALID_RESPONSE' },
    );
  }

  if (
    record.confidence !== undefined &&
    (typeof record.confidence !== 'number' || !Number.isFinite(record.confidence))
  ) {
    throw new SystemOneError(
      'Invalid SystemOne response: "confidence" must be a finite number when provided.',
      { code: 'INVALID_RESPONSE' },
    );
  }

  if (record.reason !== undefined && typeof record.reason !== 'string') {
    throw new SystemOneError(
      'Invalid SystemOne response: "reason" must be a string when provided.',
      { code: 'INVALID_RESPONSE' },
    );
  }

  return record as SystemOneDecision<TData>;
}

function readAnswerScore(answer: SystemOneNoulAnswer): number {
  const value = answer.noul ?? answer.probability ?? answer.score ?? 0;
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function validateAnswersResponse(payload: unknown): SystemOneAnswersResponse {
  if (!isRecord(payload)) {
    throw new SystemOneError(
      'Invalid SystemOne response: expected a JSON object.',
      { code: 'INVALID_RESPONSE' },
    );
  }

  if (!isRecord(payload.answers)) {
    throw new SystemOneError(
      'Invalid SystemOne response: missing object "answers".',
      { code: 'INVALID_RESPONSE' },
    );
  }

  for (const [key, answer] of Object.entries(payload.answers)) {
    if (!isRecord(answer)) {
      throw new SystemOneError(
        `Invalid SystemOne response: answers.${key} must be an object.`,
        { code: 'INVALID_RESPONSE' },
      );
    }
  }

  if (payload.model !== undefined && typeof payload.model !== 'string') {
    throw new SystemOneError(
      'Invalid SystemOne response: "model" must be a string when provided.',
      { code: 'INVALID_RESPONSE' },
    );
  }

  if (payload.usage !== undefined && !isRecord(payload.usage)) {
    throw new SystemOneError(
      'Invalid SystemOne response: "usage" must be an object when provided.',
      { code: 'INVALID_RESPONSE' },
    );
  }

  return payload as SystemOneAnswersResponse;
}

function answersToDecision<TData>(
  response: SystemOneAnswersResponse,
): SystemOneDecision<TData> {
  let bestKey: string | undefined;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const [key, answer] of Object.entries(response.answers)) {
    const score = readAnswerScore(answer);
    if (score > bestScore) {
      bestKey = key;
      bestScore = score;
    }
  }

  if (bestKey === undefined) {
    throw new SystemOneError(
      'Invalid SystemOne response: "answers" must contain at least one answer.',
      { code: 'INVALID_RESPONSE' },
    );
  }

  return {
    decision: bestKey,
    confidence: bestScore,
    ...(response.model !== undefined ? { model: response.model } : {}),
    data: { answers: response.answers } as TData,
    ...(response.usage !== undefined
      ? { usage: response.usage as Record<string, unknown> }
      : {}),
  };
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

async function readErrorSnippet(res: Response): Promise<string | undefined> {
  try {
    if (typeof res.text === 'function') {
      const text = await res.text();
      if (!text) return undefined;
      return text.length > MAX_ERROR_BODY_CHARS
        ? `${text.slice(0, MAX_ERROR_BODY_CHARS)}...`
        : text;
    }
    if (typeof res.json === 'function') {
      const json = await res.json();
      const text = JSON.stringify(json);
      return text.length > MAX_ERROR_BODY_CHARS
        ? `${text.slice(0, MAX_ERROR_BODY_CHARS)}...`
        : text;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export class SystemOneClient {
  private readonly endpointUrl: string;
  private readonly apiKey?: string;
  private readonly headers?: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly signal?: AbortSignal;
  private readonly fetchFn: FetchLike;

  constructor(options: SystemOneClientOptions) {
    if (!options || typeof options !== 'object') {
      throw new SystemOneError('SystemOneClientOptions must be an object.', {
        code: 'INVALID_CONFIG',
      });
    }

    this.endpointUrl = normalizeEndpointUrl(options.baseUrl);
    this.apiKey = options.apiKey;
    this.headers = options.headers;
    this.timeoutMs = validateTimeoutMs(options.timeoutMs);
    this.signal = options.signal;
    this.fetchFn = options.fetch ?? globalThis.fetch;

    if (typeof this.fetchFn !== 'function') {
      throw new SystemOneError(
        'No fetch implementation available for SystemOneClient.',
        { code: 'INVALID_CONFIG' },
      );
    }
  }

  async decide<TData = Record<string, unknown>>(
    request: SystemOneRequest,
    callOptions?: SystemOneCallOptions,
  ): Promise<SystemOneDecision<TData>> {
    const payload = await this.post(request, callOptions);
    if (
      isRecord(payload) &&
      payload.decision === undefined &&
      isRecord(payload.answers)
    ) {
      return answersToDecision<TData>(validateAnswersResponse(payload));
    }
    return validateDecision<TData>(payload);
  }

  /**
   * Sends a `{ state, questions }` request to `POST /v1/systemone` and returns
   * the `{ answers }` response unchanged.
   */
  async ask(
    request: SystemOneRequest,
    callOptions?: SystemOneCallOptions,
  ): Promise<SystemOneAnswersResponse> {
    const payload = await this.post(request, callOptions);
    return validateAnswersResponse(payload);
  }

  private async post(
    request: SystemOneRequest,
    callOptions?: SystemOneCallOptions,
  ): Promise<unknown> {
    validateRequest(request);

    const timeoutMs = validateTimeoutMs(callOptions?.timeoutMs ?? this.timeoutMs);
    const externalSignal = callOptions?.signal ?? this.signal;

    if (externalSignal?.aborted) {
      throw new SystemOneError('SystemOne request was aborted.', {
        code: 'ABORTED',
        cause: externalSignal.reason,
      });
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
        new Error(`SystemOne request timed out after ${timeoutMs}ms`),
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
          body: JSON.stringify(request),
          signal: controller.signal,
        });
      } catch (err) {
        if (timedOut) {
          throw new SystemOneError(
            `SystemOne request timed out after ${timeoutMs}ms.`,
            { code: 'TIMEOUT', cause: err },
          );
        }
        if (externalSignal?.aborted || controller.signal.aborted) {
          throw new SystemOneError('SystemOne request was aborted.', {
            code: 'ABORTED',
            cause: err,
          });
        }
        const message = err instanceof Error ? err.message : String(err);
        throw new SystemOneError(`SystemOne network error: ${message}`, {
          code: 'NETWORK_ERROR',
          cause: err,
        });
      }

      if (!res.ok) {
        const snippet = await readErrorSnippet(res);
        const statusPart = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
        throw new SystemOneError(
          `SystemOne request failed with ${statusPart}${snippet ? `: ${snippet}` : ''}`,
          {
            code: 'HTTP_ERROR',
            status: res.status,
            responseBody: snippet,
          },
        );
      }

      let payload: unknown;
      try {
        payload = await res.json();
      } catch (err) {
        throw new SystemOneError(
          'Invalid SystemOne response: failed to parse JSON body.',
          { code: 'INVALID_RESPONSE', cause: err },
        );
      }

      return payload;
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}

/**
 * Convenience helper to send a single decision request to `POST <baseUrl>/v1/systemone`.
 */
export async function decideSystemOne<TData = Record<string, unknown>>(
  request: SystemOneRequest,
  options: SystemOneClientOptions,
): Promise<SystemOneDecision<TData>> {
  const client = new SystemOneClient(options);
  return client.decide<TData>(request);
}

/**
 * Convenience helper to send a single `{ state, questions }` request to
 * `POST <baseUrl>/v1/systemone` and return the `{ answers }` response.
 */
export async function askSystemOne(
  request: SystemOneRequest,
  options: SystemOneClientOptions,
): Promise<SystemOneAnswersResponse> {
  const client = new SystemOneClient(options);
  return client.ask(request);
}
