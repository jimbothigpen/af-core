import { randomUUID } from 'node:crypto';
import { PUBLIC_ERROR_SYMBOL } from './publicErrorMark.js';
import { createLogger, redactSensitiveFields, type Logger } from './logger.js';
import { json } from './response.js';

/**
 * Standard API error helpers for `@agent-fabric/core/ops`.
 *
 * `PublicError` represents safe, caller-facing HTTP errors. `publicError()`
 * passes marked errors through and converts every other thrown value into
 * a `500` `{ error: 'internal_error', message: 'Internal error', requestId }`
 * response while logging the redacted detail with the same `requestId`.
 */

export interface PublicErrorOptions extends ErrorOptions {
  /** Optional `Retry-After` delay in seconds (e.g. for `429` or `503`). */
  retryAfter?: number;
}

/** An error whose status, code, and message are safe to return to HTTP callers. */
export class PublicError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: number;

  constructor(
    status: number,
    code: string,
    message: string,
    options?: PublicErrorOptions,
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'PublicError';
    this.status = status;
    this.code = code;
    if (options?.retryAfter !== undefined) {
      this.retryAfter = options.retryAfter;
    }
  }
}

export interface ApiErrorOptions {
  /** Optional `Retry-After` delay in seconds. */
  retryAfter?: number;
  /** Additional legacy field names to populate with `message`. */
  legacyFields?: readonly string[];
  /** Optional correlation identifier included in the JSON body. */
  requestId?: string;
  /** Extra response headers. `Cache-Control: no-store` is always enforced. */
  headers?: HeadersInit;
}

export interface ErrorLogger {
  error(msg: string, fields?: Record<string, unknown>): void;
}

export interface PublicErrorHandlerOptions {
  /** Logger for unexpected (non-`PublicError`) failures. */
  logger?: ErrorLogger;
  /** Optional correlation identifier; generated with `randomUUID()` when omitted on 500s. */
  requestId?: string;
  /** Additional legacy field names to populate with the public `message`. */
  legacyFields?: readonly string[];
  /** Extra response headers. `Cache-Control: no-store` is always enforced. */
  headers?: HeadersInit;
  /** Custom log message for unexpected errors; defaults to `'Unhandled error'`. */
  logMessage?: string;
}

let defaultErrorLogger: Logger | undefined;

function getDefaultErrorLogger(): Logger {
  defaultErrorLogger ??= createLogger('af-core');
  return defaultErrorLogger;
}

/** Builds a non-cached JSON error `Response` with `{ error, message }`. */
export function apiError(
  status: number,
  code: string,
  message: string,
  options?: ApiErrorOptions,
): Response {
  const body: Record<string, unknown> = {
    error: code,
    message,
  };
  if (options?.requestId !== undefined) {
    body.requestId = options.requestId;
  }
  if (options?.legacyFields) {
    for (const field of options.legacyFields) {
      body[field] = message;
    }
  }

  const headers = new Headers(options?.headers);
  headers.set('cache-control', 'no-store');
  if (options?.retryAfter !== undefined && Number.isFinite(options.retryAfter)) {
    headers.set('retry-after', String(Math.max(1, Math.ceil(options.retryAfter))));
  }

  return json(body, status, headers);
}

interface CallerFacingError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: number;
}

function isCallerFacingError(err: unknown): err is CallerFacingError {
  return (
    err instanceof Error &&
    PUBLIC_ERROR_SYMBOL in err &&
    err[PUBLIC_ERROR_SYMBOL] === true &&
    'status' in err && typeof err.status === 'number' &&
    Number.isInteger(err.status) && err.status >= 400 && err.status <= 599 &&
    'code' in err && typeof err.code === 'string'
  );
}

/**
 * Converts an unknown thrown value into a safe HTTP `Response`.
 *
 * Errors carrying `PUBLIC_ERROR_SYMBOL = true` are returned with their
 * `status`, `code`, `message`, and optional `retryAfter`; all other errors
 * produce a `500` `internal_error` response with a `requestId` while logging
 * the redacted detail.
 */
export function publicError(
  err: unknown,
  options?: PublicErrorHandlerOptions,
): Response {
  if (isCallerFacingError(err)) {
    const retryAfter = typeof err.retryAfter === 'number' ? err.retryAfter : undefined;
    return apiError(err.status, err.code, err.message, {
      retryAfter,
      legacyFields: options?.legacyFields,
      requestId: options?.requestId,
      headers: options?.headers,
    });
  }

  const requestId = options?.requestId || randomUUID();
  const logger = options?.logger ?? getDefaultErrorLogger();
  logger.error(options?.logMessage ?? 'Unhandled error', {
    requestId,
    error: redactSensitiveFields(err),
  });

  return apiError(500, 'internal_error', 'Internal error', {
    requestId,
    legacyFields: options?.legacyFields,
    headers: options?.headers,
  });
}
