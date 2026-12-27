import { PublicError } from './errors.js';
import { PUBLIC_ERROR_SYMBOL } from './publicErrorMark.js';

/**
 * Bounded request body and JSON reader for `@agent-fabric/core/ops`.
 *
 * Enforces `maxBytes` before buffering the entire body into memory: oversized
 * `Content-Length` headers are rejected immediately and `ReadableStream` bodies
 * are cancelled chunk-by-chunk as soon as accumulated bytes exceed `maxBytes`.
 */

/** Default maximum JSON body size (1 MiB). */
export const DEFAULT_MAX_JSON_BYTES = 1024 * 1024;

export interface ReadBodyOptions {
  /** Maximum permitted payload size in bytes; defaults to `DEFAULT_MAX_JSON_BYTES` (1 MiB). */
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ReadJsonOptions extends ReadBodyOptions {
  /** When `true`, an empty or whitespace-only body resolves to `undefined` instead of throwing. */
  allowEmpty?: boolean;
}

/** Thrown when a request body exceeds `maxBytes` (`413 Payload Too Large`). */
export class BodyTooLargeError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status = 413 as const;
  readonly code = 'payload_too_large' as const;
  readonly maxBytes: number;
  readonly receivedBytes?: number;

  constructor(maxBytes: number, receivedBytes?: number, message?: string) {
    super(message ?? `Request body exceeds the ${maxBytes}-byte limit`);
    this.name = 'BodyTooLargeError';
    this.maxBytes = maxBytes;
    this.receivedBytes = receivedBytes;
  }
}

/** Thrown when a request body cannot be decoded as valid UTF-8 JSON (`400 Bad Request`). */
export class InvalidJsonError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status = 400 as const;
  readonly code = 'invalid_json' as const;

  constructor(message = 'Request body must be valid JSON', options?: ErrorOptions) {
    super(message, options);
    this.name = 'InvalidJsonError';
  }
}

function resolveMaxBytes(maxBytes: number | undefined): number {
  const limit = maxBytes ?? DEFAULT_MAX_JSON_BYTES;
  if (!Number.isFinite(limit) || limit < 0) {
    throw new RangeError(`maxBytes must be a non-negative finite number, received ${String(limit)}`);
  }
  return limit;
}

function parseContentLength(header: string | null): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Reads a `Request` body up to `maxBytes` without buffering oversized payloads.
 *
 * Rejects immediately on an oversized `Content-Length` header and cancels the
 * underlying `ReadableStream` on the first chunk that pushes accumulated bytes
 * past `maxBytes`.
 */
export async function readBodyWithLimit(
  request: Request,
  options: ReadBodyOptions = {},
): Promise<Uint8Array> {
  const maxBytes = resolveMaxBytes(options.maxBytes);
  const timeoutMs = options.timeoutMs ?? 30000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2147483647) {
    throw new RangeError('timeoutMs must be between 0 and 2147483647');
  }
  const declaredLength = parseContentLength(request.headers.get('content-length'));

  if (declaredLength !== undefined && declaredLength > maxBytes) {
    void request.body?.cancel().catch(() => undefined);
    throw new BodyTooLargeError(maxBytes, declaredLength);
  }

  if (request.body === null) {
    return new Uint8Array(0);
  }
  if (request.bodyUsed) throw new TypeError('Request body was already read');

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let stopped = false;
  let rejectStopped!: (reason: unknown) => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    rejectStopped = reject;
  });
  const stop = (reason: unknown): void => {
    if (stopped) return;
    stopped = true;
    rejectStopped(reason);
    void reader.cancel(reason).catch(() => undefined);
  };
  const onAbort = (): void => stop(options.signal!.reason);
  const timer = setTimeout(() => {
    stop(new PublicError(408, 'request_timeout', 'Request body timed out'));
  }, timeoutMs);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) onAbort();

  try {
    return await Promise.race([interrupted, (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const chunk = value instanceof Uint8Array
          ? value
          : new Uint8Array(value as ArrayBufferLike);
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          void reader.cancel().catch(() => undefined);
          throw new BodyTooLargeError(maxBytes, totalBytes);
        }
        chunks.push(chunk);
      }
      return concatChunks(chunks, totalBytes);
    })()]);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      /* already released or closed */
    }
  }
}

/**
 * Reads and parses a JSON `Request` body up to `maxBytes`.
 *
 * Enforces `maxBytes` pre-buffering via {@link readBodyWithLimit} before
 * decoding UTF-8 or invoking `JSON.parse`.
 */
export async function readJsonWithLimit<T = unknown>(
  request: Request,
  options: ReadJsonOptions = {},
): Promise<T> {
  const bytes = await readBodyWithLimit(request, options);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new InvalidJsonError('Request body must be valid UTF-8 JSON', { cause: error });
  }

  if (text.trim() === '') {
    if (options.allowEmpty) return undefined as T;
    throw new InvalidJsonError('Request body is empty');
  }

  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new InvalidJsonError('Request body must be valid JSON', { cause: error });
  }
}

/** Minimal zod-compatible schema shape accepted by {@link parseJsonBody}. */
export interface JsonBodySchema<T> {
  safeParse(input: unknown):
    | { success: true; data: T }
    | { success: false; error?: unknown };
}

function isJsonMediaType(header: string | null): boolean {
  const mediaType = header?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!mediaType) return false;
  if (mediaType === 'application/json') return true;
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+\+json$/.test(mediaType);
}

const MAX_VALIDATION_PATHS = 10;
const MAX_VALIDATION_PATH_LEN = 100;

function sanitizePath(raw: string): string {
  // Strip ASCII control characters so caller-controlled keys cannot inject newlines/ANSI escapes.
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ');
  return cleaned.length > MAX_VALIDATION_PATH_LEN
    ? `${cleaned.slice(0, MAX_VALIDATION_PATH_LEN)}…`
    : cleaned;
}

function validationFieldPaths(error: unknown): string[] {
  if (typeof error !== 'object' || error === null) return [];
  const issues = (error as { issues?: unknown }).issues;
  if (!Array.isArray(issues)) return [];
  const seen = new Set<string>();
  const shown: string[] = [];
  for (const issue of issues) {
    if (typeof issue !== 'object' || issue === null) continue;
    const path = (issue as { path?: unknown }).path;
    if (!Array.isArray(path) || path.length === 0) continue;
    const joined = sanitizePath(path.map((segment) => String(segment)).join('.'));
    if (!joined || seen.has(joined)) continue;
    seen.add(joined);
    if (shown.length < MAX_VALIDATION_PATHS) {
      shown.push(joined);
    }
  }
  const extra = seen.size - shown.length;
  if (extra > 0) {
    shown.push(`and ${extra} more`);
  }
  return shown;
}

/**
 * Parses a JSON `Request` body with a schema that exposes `safeParse` (zod).
 *
 * Requires an `application/json` or `+json` Content-Type (`415`), reuses the
 * bounded JSON reader (`413`/`400 invalid_json`), and rejects schema failures
 * with `400 invalid_request` naming only the failing field paths.
 */
export async function parseJsonBody<T>(
  request: Request,
  schema: JsonBodySchema<T>,
  options: ReadBodyOptions = {},
): Promise<T> {
  if (!isJsonMediaType(request.headers.get('content-type'))) {
    throw new PublicError(415, 'unsupported_media_type', 'Content-Type must be application/json');
  }
  const input = await readJsonWithLimit(request, options);
  const result = schema.safeParse(input);
  if (!result.success) {
    const paths = validationFieldPaths(result.error);
    const message = paths.length > 0
      ? `Invalid request body: ${paths.join(', ')}`
      : 'Invalid request body';
    throw new PublicError(400, 'invalid_request', message);
  }
  return result.data;
}
