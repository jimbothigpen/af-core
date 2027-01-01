/**
 * Standards-compliant Streamable HTTP MCP client for `@agent-fabric/core/mcp`.
 *
 * Uses `safeFetch` for SSRF-guarded outbound requests, response size capping,
 * and request timeouts, and satisfies `McpToolClient` for `loadMcpTools`.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import {
  Client,
  StreamableHTTPClientTransport,
  LOG_LEVEL_META_KEY,
  SdkError,
  SdkErrorCode,
  UnsupportedProtocolVersionError,
  isJSONRPCRequest,
  isJSONRPCResponse,
  parseJSONRPCMessage,
} from '@modelcontextprotocol/client';
import {
  CROSS_ORIGIN_ALLOWED_HEADERS,
  DEFAULT_MAX_REDIRECTS,
  SafeFetchError,
  assertPublicUrl,
  assertRedirectAllowed,
  resolveTargets,
  safeFetch,
  type SafeFetchOptions,
} from '../net/safeFetch.js';
import { isPlainObject } from '../auth/util.js';

export const DEFAULT_MCP_CLIENT_TIMEOUT_MS = 30_000;
export const DEFAULT_MCP_CLIENT_MAX_RESULT_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MCP_CLIENT_RETRIES = 0;

/** How much of an answer's body an error keeps. */
const ERROR_BODY_BYTES = 4096;
/** The protocol version of a client that never says hello to its server. */
const STATELESS_PROTOCOL_VERSION = '2025-06-18';

export interface McpContentItem {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface McpCallToolParams {
  name: string;
  arguments?: Record<string, unknown>;
}

export interface McpCallToolResult {
  content?: McpContentItem[];
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

export interface McpResourceInfo {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface McpResourceTemplateInfo {
  uriTemplate: string;
  name: string;
  description?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface McpResourceContents {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  [key: string]: unknown;
}

export interface McpReadResourceResult {
  contents: McpResourceContents[];
  [key: string]: unknown;
}

export interface McpRequestOptions {
  signal?: AbortSignal;
}

/** The `body_too_large` error of this client: a `SafeFetchError` that says how far it got. */
export interface McpBodyTooLargeError extends SafeFetchError {
  /** HTTP status of the answer that was too large. */
  readonly status: number;
  /** Body bytes read when the limit was passed. */
  readonly bytesRead: number;
}

export interface McpClientOptions {
  /** Target MCP endpoint URL. */
  url: string;
  /** Optional Bearer token or sync/async provider sent in `Authorization`. */
  token?: string | (() => string | Promise<string>);
  /** Per-request timeout in milliseconds (default 30 000). */
  timeoutMs?: number;
  /** Maximum HTTP response body size in bytes (default 1 MiB); 0 means no limit. */
  maxResultBytes?: number;
  /**
   * `'auto'` (default) negotiates with the server, keeps the session it gives and opens an expired
   * one again, once. `'stateless'` sends each request alone: no handshake and no session id.
   */
  session?: 'auto' | 'stateless';
  /** Redirects followed per request (default 5); 0 refuses a redirect. */
  maxRedirects?: number;
  /**
   * Sends the requests in place of `safeFetch`'s own connection. The URL, port and address checks of
   * `safeFetch` run before it for every request and redirect. It resolves the name a second time
   * itself, so the address that was checked is not pinned (DNS rebinding).
   */
  fetch?: typeof fetch;
  /** SSRF egress policy forwarded to `safeFetch`. */
  egress?: SafeFetchOptions['egress'];
  /** Gives the `OUTBOUND_*` variables; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /**
   * Gives the addresses of a name in place of DNS, for every address check of every request and
   * redirect. The `egress` rules apply to what it returns.
   */
  resolve?: SafeFetchOptions['resolve'];
  /** What the server is told about the client (default `@agent-fabric/core`). */
  clientInfo?: { name: string; version: string };
  /** Number of retries on transient transport/5xx/429 failures (default 0). */
  retries?: number;
  maxPages?: number;
  maxTools?: number;
  /** Extra headers merged into every request. */
  headers?: Record<string, string>;
  /** Extra allowed ports (defaults to 80, 443, and the configured `url` port). */
  allowedPorts?: Iterable<number | string>;
  /** Optional host allow-list forwarded to `safeFetch`. */
  allowedHosts?: Iterable<string>;
}

/** A partial message a tool server sent while the tool was working. */
export type McpToolMessage =
  | { type: 'progress'; params: { progress: number; total?: number; message?: string; [key: string]: unknown } }
  | { type: 'log'; params: { level: string; logger?: string; data?: unknown; [key: string]: unknown } };

/** One item of a streamed tool call: the messages as they come, then the result. */
export type McpToolStreamEvent = McpToolMessage | { type: 'result'; result: McpCallToolResult };

export type McpLogLevel =
  'debug' | 'info' | 'notice' | 'warning' | 'error' | 'critical' | 'alert' | 'emergency';

export interface McpCallToolOptions {
  signal?: AbortSignal;
  /**
   * Gets progress and log messages as they come, and asks the server for progress. An error
   * thrown here ends the call with that error. After the first message the call is not repeated.
   */
  onMessage?: (message: McpToolMessage) => void;
  /**
   * Log level asked of a server on protocol 2026-07-28 or later, which sends no log messages
   * without one. Older servers decide themselves.
   */
  logLevel?: McpLogLevel;
}

export interface McpCallToolStreamOptions extends McpCallToolOptions {
  /** Answer with an async sequence of messages that ends with the result. */
  stream: true;
}

export interface McpClient {
  listTools(params?: Record<string, unknown>, options?: McpRequestOptions): Promise<{ tools: McpToolInfo[] }>;
  callTool(
    params: McpCallToolParams,
    resultSchema?: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<McpCallToolResult>;
  /** Ends the session with the server, if one was opened. A later call opens a new one. */
  close?(): Promise<void>;
}

/** The client made by `createMcpClient`: `McpClient` that can also stream a tool call. */
export interface McpLiveClient extends McpClient {
  listTools(params?: Record<string, unknown>, options?: McpRequestOptions): Promise<{ tools: McpToolInfo[] }>;
  listResources(params?: Record<string, unknown>, options?: McpRequestOptions): Promise<{ resources: McpResourceInfo[] }>;
  listResourceTemplates(
    params?: Record<string, unknown>,
    options?: McpRequestOptions,
  ): Promise<{ resourceTemplates: McpResourceTemplateInfo[] }>;
  readResource(params: { uri: string }, options?: McpRequestOptions): Promise<McpReadResourceResult>;
  /**
   * Sends a method that has no function of its own, such as `skills/get`, and returns the result as
   * the server sent it. Every method but `tools/call` is retried as a read is.
   */
  request(method: string, params?: Record<string, unknown>, options?: McpRequestOptions): Promise<unknown>;
  /**
   * Calls a tool and returns its `structuredContent`, else its first `text` content item parsed as
   * JSON. Throws `McpProtocolError` when there is neither or the text is not JSON.
   */
  callToolJson<T = unknown>(name: string, args?: Record<string, unknown>, options?: McpCallToolOptions): Promise<T>;
  callTool(params: McpCallToolParams, options: McpCallToolStreamOptions): AsyncIterable<McpToolStreamEvent>;
  callTool(
    params: McpCallToolParams,
    resultSchema: unknown,
    options: McpCallToolStreamOptions,
  ): AsyncIterable<McpToolStreamEvent>;
  callTool(params: McpCallToolParams, options: McpCallToolOptions): Promise<McpCallToolResult>;
  callTool(
    params: McpCallToolParams,
    resultSchema?: unknown,
    options?: McpCallToolOptions,
  ): Promise<McpCallToolResult>;
}

/** Error thrown when an MCP tool call returns `isError: true`. */
export class McpToolError extends Error {
  readonly toolName: string;
  readonly content?: McpContentItem[];
  readonly structuredContent?: unknown;

  constructor(
    message: string,
    details: {
      toolName: string;
      content?: McpContentItem[];
      structuredContent?: unknown;
    },
  ) {
    super(message);
    this.name = 'McpToolError';
    this.toolName = details.toolName;
    this.content = details.content;
    this.structuredContent = details.structuredContent;
  }
}

/** What the server answered, as far as an error keeps it. */
interface Answer {
  status?: number;
  /** The first bytes of the body. */
  body?: string;
  retryAfter?: string;
}

/**
 * The server's answer was not usable: not MCP, or refused with an HTTP status. `body` is what the
 * server sent (its first 4 KiB). It can hold secrets, so it is left out of logs and JSON; the client
 * never logs it.
 */
export class McpProtocolError extends Error {
  declare readonly status?: number;
  declare readonly body?: string;
  /** The `Retry-After` header as it came. */
  declare readonly retryAfter?: string;

  constructor(message: string, answer: Answer = {}) {
    super(message);
    this.name = 'McpProtocolError';
    for (const key of ['status', 'body', 'retryAfter'] as const) {
      Object.defineProperty(this, key, { value: answer[key], enumerable: false });
    }
  }
}

// Servers differ in small details; the checks that matter to callers are in listTools and callTool.
const looseResultSchema = z.looseObject({});

class HttpStatusError extends McpProtocolError {
  declare readonly status: number;
  /** JSON-RPC error code in the body of a 400 answer. */
  rpcCode?: number;
  readonly retryAfterMs?: number;

  constructor(answer: Answer & { status: number }) {
    super(`MCP server responded with HTTP ${answer.status}`, answer);
    this.name = 'HttpStatusError';
    this.retryAfterMs = parseRetryAfterMs(answer.retryAfter ?? null);
  }
}

function bodyTooLarge(limit: number, status: number, bytesRead: number): McpBodyTooLargeError {
  return Object.assign(new SafeFetchError('body_too_large', `Response exceeded ${limit} bytes`), { status, bytesRead });
}

type CheckedFetchOptions = Pick<SafeFetchOptions,
  'method' | 'body' | 'egress' | 'env' | 'resolve' | 'allowedPorts' | 'allowedHosts' | 'onResponseChunk' | 'signal'>
  & { headers: Record<string, string>; timeoutMs: number; maxRedirects: number };

/**
 * `safeFetch` with a `fetch` of the caller: the same checks of URL, port and addresses before every
 * request and redirect, the same time limit, and the body read through `onResponseChunk`.
 */
async function checkedFetch(send: typeof fetch, rawUrl: string, options: CheckedFetchOptions): Promise<Response> {
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new SafeFetchError('timeout', `Request timed out after ${options.timeoutMs}ms`)),
    options.timeoutMs,
  );
  timer.unref?.();
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  // The given fetch may ignore the signal.
  const bounded = <T>(work: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
  try {
    const { allowedPorts, allowedHosts, egress, env, resolve } = options;
    let url = assertPublicUrl(rawUrl, { allowedPorts });
    let method = (options.method ?? 'GET').toUpperCase();
    let body = options.body;
    let headers = options.headers;
    for (let hop = 0; hop <= options.maxRedirects; hop += 1) {
      await bounded(resolveTargets(url, { egress, env, allowedHosts, resolve }));
      signal.throwIfAborted();
      const response = await bounded(send(url.href, {
        method, headers, body: body as BodyInit | undefined, redirect: 'manual', signal,
      }));
      if (response.redirected || response.type === 'opaqueredirect') {
        void response.body?.cancel().catch(() => {});
        throw new SafeFetchError('invalid_redirect', 'The given fetch must not follow redirects itself');
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        void response.body?.cancel().catch(() => {});
        const location = response.headers.get('location');
        if (!location) throw new SafeFetchError('invalid_redirect', 'Redirect response is missing Location');
        const next = assertPublicUrl(new URL(location, url).toString(), { allowedPorts });
        assertRedirectAllowed(url, next);
        if (next.origin !== url.origin) {
          headers = Object.fromEntries(Object.entries(headers)
            .filter(([name]) => CROSS_ORIGIN_ALLOWED_HEADERS.includes(name.toLowerCase())));
        }
        if (response.status === 303 || (response.status !== 307 && response.status !== 308 && method === 'POST')) {
          method = 'GET';
          body = undefined;
        }
        url = next;
        continue;
      }
      const chunks: Uint8Array[] = [];
      const reader = response.body?.getReader();
      try {
        while (reader) {
          const { done, value } = await bounded(reader.read());
          if (done) break;
          chunks.push(value);
          options.onResponseChunk?.(value, response.headers, response.status);
        }
      } catch (error) {
        void reader?.cancel().catch(() => {});
        throw error;
      }
      const empty = [204, 205, 304].includes(response.status) || method === 'HEAD';
      return new Response(empty ? null : new Uint8Array(Buffer.concat(chunks)), {
        status: response.status,
        headers: response.headers,
      });
    }
    throw new SafeFetchError('too_many_redirects', `Exceeded ${options.maxRedirects} redirects`);
  } finally {
    clearTimeout(timer);
  }
}

function resolveAllowedPorts(rawUrl: string, explicit?: Iterable<number | string>): Iterable<number | string> {
  if (explicit !== undefined) return explicit;
  const ports = new Set<number | string>([80, 443]);
  try {
    const parsed = new URL(rawUrl);
    if (parsed.port) ports.add(parsed.port);
  } catch {
    // Let safeFetch report invalid_url with its standard SafeFetchError.
  }
  return ports;
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 10_000);
  return undefined;
}

function isRetryableError(error: unknown, method: string, externalSignal?: AbortSignal): boolean {
  if (externalSignal?.aborted) return false;
  const isCall = method === 'tools/call';
  if (error instanceof HttpStatusError) {
    return error.status === 429 || error.status === 503 || (!isCall && (error.status === 502 || error.status === 504));
  }
  if (error instanceof SafeFetchError) {
    return error.code === 'dns_failed' || (!isCall && error.code === 'timeout');
  }
  if (error instanceof Error && error.name !== 'McpToolError') {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN'
      || (!isCall && (code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EPIPE'));
  }
  return false;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Where the messages of one call go. */
interface LiveCall {
  onMessage(message: McpToolMessage): unknown;
  /** True once a message was passed on: the call must not be repeated. */
  delivered: boolean;
}

/** The progress or log message in a server notification, if it is one. */
function toToolMessage(message: unknown, requestId: unknown): McpToolMessage | undefined {
  if (!isPlainObject(message) || !isPlainObject(message.params)) return undefined;
  if (message.method === 'notifications/progress') {
    const { progressToken, ...params } = message.params;
    if (progressToken !== requestId || typeof params.progress !== 'number') return undefined;
    return { type: 'progress', params: params as { progress: number } };
  }
  if (message.method === 'notifications/message' && typeof message.params.level === 'string') {
    return { type: 'log', params: message.params as { level: string } };
  }
  return undefined;
}

/**
 * Turns a call that reports through a callback into an async sequence. The call starts with the
 * first read; leaving the sequence early aborts it.
 */
async function* streamCall(
  options: McpCallToolStreamOptions,
  call: (options: McpCallToolOptions) => Promise<McpCallToolResult>,
): AsyncGenerator<McpToolStreamEvent, void, undefined> {
  const queue: McpToolMessage[] = [];
  const left = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, left.signal]) : left.signal;
  let wake = () => {};
  let outcome: { result: McpCallToolResult } | { error: unknown } | undefined;
  void call({
    signal,
    logLevel: options.logLevel,
    onMessage: (message) => {
      queue.push(message);
      wake();
      return options.onMessage?.(message);
    },
  }).then(
    (result) => { outcome = { result }; wake(); },
    (error: unknown) => { outcome = { error }; wake(); },
  );
  try {
    for (;;) {
      options.signal?.throwIfAborted();
      const next = queue.shift();
      if (next) {
        yield next;
        continue;
      }
      if (outcome) break;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
    if ('error' in outcome) throw outcome.error;
    yield { type: 'result', result: outcome.result };
  } finally {
    left.abort();
  }
}

function extractToolErrorMessage(toolName: string, result: McpCallToolResult): string {
  const text = (result.content ?? [])
    .filter((item) => item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text as string)
    .join('\n');
  if (text.length > 0) return text;
  if (result.structuredContent !== undefined) {
    const serialized = JSON.stringify(result.structuredContent);
    if (serialized) return serialized;
  }
  return `MCP tool ${toolName} returned an error`;
}

/**
 * Creates a Streamable HTTP MCP client backed by `safeFetch`.
 */
export function createMcpClient(options: McpClientOptions): McpLiveClient {
  const timeoutMs = options.timeoutMs ?? DEFAULT_MCP_CLIENT_TIMEOUT_MS;
  const maxResultBytes = options.maxResultBytes ?? DEFAULT_MCP_CLIENT_MAX_RESULT_BYTES;
  const retries = options.retries ?? DEFAULT_MCP_CLIENT_RETRIES;
  const maxPages = options.maxPages ?? 100;
  const maxTools = options.maxTools ?? 1000;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const session = options.session ?? 'auto';
  const stateless = session === 'stateless';
  if (session !== 'auto' && !stateless) throw new RangeError("session must be 'auto' or 'stateless'");
  if (!Number.isSafeInteger(maxRedirects) || maxRedirects < 0) {
    throw new RangeError('maxRedirects must be a non-negative safe integer');
  }
  for (const [name, value] of Object.entries({ maxPages, maxTools })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer`);
  }
  const allowedPorts = resolveAllowedPorts(options.url, options.allowedPorts);

  const exhaustedFetchErrors = new WeakSet<object>();
  interface Seen {
    answer?: Answer;
    refusal?: HttpStatusError;
  }
  interface RequestContext {
    signal?: AbortSignal;
    fail(error: unknown): void;
    id?: string | number;
    done?: boolean;
    /** An answer to this request has arrived. */
    answered?: boolean;
    /** False while the connection is being negotiated. */
    connected?: boolean;
    /** Set when the caller wants the messages of this call. */
    live?: LiveCall;
    /** The last answer to the requests of this call, shared with the contexts made from it. */
    seen?: Seen;
    stops: Set<() => void>;
  }
  const callSignals = new AsyncLocalStorage<RequestContext>();
  const sdkTimeout = Math.min(2 ** 31 - 1, (retries + 2) * timeoutMs + retries * 10_000);
  let connection: Promise<{ client: Client; transport: StreamableHTTPClientTransport }> | undefined;

  const baseHeaders: Record<string, string> = {
    ...options.headers,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  const tokenOption = options.token;

  async function resolveToken(): Promise<string | undefined> {
    if (typeof tokenOption === 'function') return await tokenOption();
    return tokenOption;
  }

  function normalizeProtocolError(error: unknown, answer?: Answer): unknown {
    const invalid = (message = 'MCP server returned an invalid protocol response') => new McpProtocolError(message, answer);
    if (error instanceof SdkError) {
      if (error.code === SdkErrorCode.UnsupportedResultType && isPlainObject(error.data) && error.data.resultType === 'input_required') {
        return invalid('MCP input_required cannot be fulfilled: this client cannot ask for interactive input');
      }
      if (error.code === SdkErrorCode.InvalidResult || error.code === SdkErrorCode.ClientHttpUnexpectedContent) {
        return invalid();
      }
      if (error.cause !== undefined) return normalizeProtocolError(error.cause, answer);
    }
    if (error instanceof SyntaxError || (error instanceof Error && error.name === 'ZodError')) {
      return invalid();
    }
    // Errors raised while the answer was read do not know it.
    if (error instanceof McpProtocolError && error.status === undefined) return invalid(error.message);
    return error;
  }

  async function policyFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    if (init?.method === 'GET') return new Response(null, { status: 405 });
    const message = typeof init?.body === 'string' ? parseJSONRPCMessage(JSON.parse(init.body)) : undefined;
    const method = message && 'method' in message ? message.method : '';
    // Stateless: the SDK's handshake is answered here and never reaches the server.
    if (stateless && method === 'initialize' && message && 'id' in message) {
      return Response.json({ jsonrpc: '2.0', id: message.id, result: {
        protocolVersion: STATELESS_PROTOCOL_VERSION, capabilities: {}, serverInfo: { name: 'stateless', version: '0' },
      } });
    }
    if (stateless && method === 'notifications/initialized') return new Response(null, { status: 202 });
    let retried401 = false;
    let overrideToken: string | undefined;
    let hasOverrideToken = false;
    for (let attempt = 0; ; ) {
      const currentToken = hasOverrideToken ? overrideToken : await resolveToken();
      hasOverrideToken = false;
      const seen = callSignals.getStore()?.seen;
      if (seen) seen.answer = seen.refusal = undefined;
      try {
        return await policyFetchOnce(input, init, currentToken, message);
      } catch (error) {
        const signal = callSignals.getStore()?.signal;
        if (
          !retried401
          && !signal?.aborted
          && error instanceof HttpStatusError
          && error.status === 401
          && typeof tokenOption === 'function'
        ) {
          retried401 = true;
          const nextToken = await tokenOption();
          if (nextToken !== currentToken) {
            overrideToken = nextToken;
            hasOverrideToken = true;
            continue;
          }
        }
        if (attempt >= retries || !isRetryableError(error, method, signal)) {
          if (error instanceof Error) exhaustedFetchErrors.add(error);
          throw error;
        }
        attempt += 1;
        await sleep(error instanceof HttpStatusError && error.retryAfterMs !== undefined
          ? error.retryAfterMs : Math.min(100 * 2 ** (attempt - 1), 2000), signal);
      }
    }
  }

  async function policyFetchOnce(
    input: string | URL | Request,
    init?: RequestInit,
    token?: string,
    message?: ReturnType<typeof parseJSONRPCMessage>,
  ): Promise<Response> {
    const context = callSignals.getStore();
    const headers = new Headers(baseHeaders);
    if (token !== undefined && token !== '') {
      headers.set('authorization', `Bearer ${token}`);
    }
    new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
    const controller = new AbortController();
    const signals = [controller.signal, init?.signal, context?.signal].filter((value): value is AbortSignal => !!value);
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let streaming = false;
    let stopped = false;
    let resolveResponse!: (response: Response) => void;
    let rejectResponse!: (error: unknown) => void;
    const responsePromise = new Promise<Response>((resolve, reject) => {
      resolveResponse = resolve;
      rejectResponse = reject;
    });
    const stop = () => {
      if (stopped) return;
      stopped = true;
      streamController?.close();
      controller.abort();
      context?.stops.delete(stop);
      rejectResponse(new SafeFetchError('aborted', 'Request was aborted'));
    };
    context?.stops.add(stop);
    const limit = maxResultBytes === 0 ? Number.POSITIVE_INFINITY : maxResultBytes;
    let bytesRead = 0;
    let head = Buffer.alloc(0);
    // The SDK would send a session id back.
    const forSdk = (given: Headers): Headers => {
      const kept = new Headers(given);
      if (stateless) kept.delete('mcp-session-id');
      return kept;
    };
    const onResponseChunk = (chunk: Uint8Array, responseHeaders: Headers, status: number): boolean => {
      // Counted here, not by `safeFetch`, so that the error can say the status.
      bytesRead += chunk.byteLength;
      if (bytesRead > limit) throw bodyTooLarge(limit, status, bytesRead);
      if (head.length < ERROR_BODY_BYTES) {
        head = Buffer.concat([head, chunk.subarray(0, ERROR_BODY_BYTES - head.length)]);
        if (context?.seen) context.seen.answer = { status, body: head.toString('utf8') };
      }
      if (status < 200 || status >= 300 || !responseHeaders.get('content-type')?.toLowerCase().includes('text/event-stream')) return false;
      if (!streaming) {
        streaming = true;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) { streamController = controller; },
          cancel() { controller.abort(); },
        });
        resolveResponse(new Response(stream, { status, headers: forSdk(responseHeaders) }));
      }
      if (!stopped) streamController!.enqueue(new Uint8Array(chunk));
      return false;
    };
    const url = input instanceof Request ? input.url : String(input);
    const request = {
      method: init?.method,
      headers: Object.fromEntries(headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
      timeoutMs,
      maxRedirects,
      egress: options.egress,
      env: options.env,
      resolve: options.resolve,
      allowedPorts,
      allowedHosts: options.allowedHosts,
      signal: AbortSignal.any(signals),
      onResponseChunk,
    };
    void (options.fetch
      ? checkedFetch(options.fetch, url, request)
      : safeFetch(url, { ...request, maxBytes: Number.POSITIVE_INFINITY })
    ).then(async (response) => {
      if (streaming) {
        if (!stopped) { stopped = true; streamController!.close(); }
        return;
      }
      const answer: Answer & { status: number } = {
        status: response.status,
        body: head.toString('utf8'),
        retryAfter: response.headers.get('retry-after') ?? undefined,
      };
      if (context?.seen) context.seen.answer = answer;
      if (!response.ok) {
        const refused = new HttpStatusError(answer);
        if (context?.seen) context.seen.refusal = refused;
        // An older server may answer 404 to the method it does not know: an empty 400 lets the SDK
        // go on to `initialize`. With a session, a 404 says that the session is unknown.
        if (response.status === 404 && message && 'method' in message && message.method === 'server/discover'
          && 'id' in message && !headers.has('mcp-session-id')) {
          const body: unknown = await response.json().catch(() => undefined);
          // An error without a request has id null; any other id belongs to another request.
          if (isPlainObject(body) && body.id !== undefined && body.id !== null && body.id !== message.id) throw refused;
          resolveResponse(new Response(null, { status: 400 }));
          return;
        }
        if (response.status === 400) {
          let rpcCode: number | undefined;
          try {
            // Read loosely: servers answer a refused request with id null.
            const body: unknown = await response.clone().json();
            if (isPlainObject(body) && isPlainObject(body.error) && typeof body.error.code === 'number') rpcCode = body.error.code;
            if (rpcCode === -32022 && !stateless) {
              resolveResponse(new Response(await response.text(), { status: 200, headers: forSdk(response.headers) }));
              return;
            }
          } catch {}
          // While connecting, an empty 400 lets the SDK try the older protocol.
          if (!context?.connected) {
            resolveResponse(new Response(null, { status: 400 }));
            return;
          }
          refused.rpcCode = rpcCode;
          throw refused;
        }
        throw refused;
      }
      if (!response.headers.get('content-type') && response.status === 200) {
        const responseHeaders = new Headers(response.headers);
        responseHeaders.set('content-type', 'application/json');
        response = new Response(await response.text(), { status: 200, headers: responseHeaders });
      }
      response = new Response(response.body, { status: response.status, headers: forSdk(response.headers) });
      if (response.headers.get('content-type')?.toLowerCase().includes('application/json') && response.status !== 202) {
        parseJSONRPCMessage(await response.clone().json());
      }
      resolveResponse(response);
    }).catch((error: unknown) => {
      if (stopped) return;
      if (streaming) {
        stopped = true;
        streamController!.error(error);
      }
      if (streaming) context?.fail(error);
      rejectResponse(error);
    });
    return responsePromise;
  }

  function getConnection(): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
    if (!connection) {
      const seen: Seen = {};
      connection = callSignals.run({ fail() {}, seen, stops: new Set() }, async () => {
        const client = new Client(options.clientInfo ?? { name: '@agent-fabric/core', version: '0.0.0' }, {
          versionNegotiation: { mode: stateless ? 'legacy' : 'auto' },
          inputRequired: { autoFulfill: false },
        });
        const transport = new StreamableHTTPClientTransport(new URL(options.url), {
          fetch: policyFetch,
          reconnectionOptions: {
            maxRetries: 0, maxReconnectionDelay: 1000, initialReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1,
          },
        });
        const send = transport.send.bind(transport);
        const wrappedMessages = new WeakSet<NonNullable<typeof transport.onmessage>>();
        let receive: typeof transport.onmessage;
        Object.defineProperty(transport, 'onmessage', {
          configurable: true,
          get: () => receive,
          set: (handler: typeof transport.onmessage) => {
            if (handler && wrappedMessages.has(handler)) { receive = handler; return; }
            receive = handler === undefined ? undefined : (message) => {
              if (isJSONRPCResponse(message)) {
                const context = callSignals.getStore();
                if (context?.done) return;
                if (context?.id !== undefined && message.id !== context.id) {
                  context.fail(new McpProtocolError('MCP response id does not match request id'));
                  for (const stop of context.stops) stop();
                  return;
                }
                if (context) context.answered = true;
                handler(message);
                if (context) for (const stop of context.stops) stop();
                return;
              }
              const context = callSignals.getStore();
              const live = context?.live;
              const toolMessage = live && context.id !== undefined ? toToolMessage(message, context.id) : undefined;
              if (!context || !live || !toolMessage) {
                handler(message);
                return;
              }
              // Progress stays here: the SDK has nothing to do with it and fails on a late one.
              if (toolMessage.type === 'log') handler(message);
              if (context.done || context.signal?.aborted) return;
              live.delivered = true;
              const refuse = (error: unknown) => {
                if (context.done) return;
                context.fail(error);
                for (const stop of context.stops) stop();
              };
              try {
                const pending = live.onMessage(toolMessage);
                if (pending instanceof Promise) pending.catch(refuse);
              } catch (error) {
                refuse(error);
              }
            };
            if (receive) wrappedMessages.add(receive);
          },
        });
        transport.send = async (message, sendOptions) => {
          const parent = callSignals.getStore();
          if (isJSONRPCRequest(message)) {
            const context: RequestContext = { signal: parent?.signal, fail: parent?.fail ?? (() => {}), id: message.id, connected: parent?.connected, live: parent?.live, seen: parent?.seen, stops: new Set() };
            const stop = () => {
              context.done = true;
              for (const close of context.stops) close();
            };
            parent?.stops.add(stop);
            try {
              await callSignals.run(context, () => send(message, {
                ...sendOptions,
                onRequestStreamEnd: () => {
                  sendOptions?.onRequestStreamEnd?.();
                  if (!context.done && !context.answered) context.fail(new McpProtocolError('MCP server returned an empty or invalid SSE response'));
                },
              }));
            } catch (error) {
              stop();
              throw error;
            }
          } else {
            await callSignals.run({ signal: parent?.signal, fail() {}, seen: parent?.seen, stops: new Set() }, () => send(message, sendOptions));
          }
        };
        let receiveError: typeof transport.onerror;
        Object.defineProperty(transport, 'onerror', {
          configurable: true,
          get: () => receiveError,
          set: (handler: typeof transport.onerror) => {
            receiveError = handler === undefined ? undefined : (error) => {
              if (error instanceof SafeFetchError || !(isPlainObject(error) && typeof error.status === 'number')) {
                const context = callSignals.getStore();
                if (context && !context.done) {
                  context.fail(error);
                  for (const stop of context.stops) stop();
                }
              }
              handler(error);
            };
          },
        });
        try {
          await client.connect(transport, { timeout: sdkTimeout });
          return { client, transport };
        } catch (error) {
          await client.close().catch(() => {});
          throw seen.refusal ?? normalizeProtocolError(error, seen.answer);
        }
      });
      const current = connection;
      void current.catch(() => { if (connection === current) connection = undefined; });
    }
    return connection;
  }

  async function rpc<T>(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    live?: LiveCall,
    seen: Seen = {},
  ): Promise<T> {
    let lastError: unknown;
    let used: ReturnType<typeof getConnection> | undefined;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const invoke = async (): Promise<T> => {
          let fail!: (error: unknown) => void;
          const failure = new Promise<never>((_, reject) => { fail = reject; });
          signal?.throwIfAborted();
          const context: RequestContext = { signal, fail, live, seen, stops: new Set() };
          const onAbort = () => {
            fail(signal?.reason);
            for (const stop of context.stops) stop();
          };
          signal?.addEventListener('abort', onAbort, { once: true });
          try {
            return await callSignals.run(context, () => Promise.race([
              (async () => {
                signal?.throwIfAborted();
                used = getConnection();
                const { client } = await used;
                signal?.throwIfAborted();
                context.connected = true;
                return await client.request({ method, params }, looseResultSchema, {
                  // `onprogress` makes the SDK send a progress token; the messages are read above.
                  signal, timeout: sdkTimeout, ...(live ? { onprogress: () => {} } : {}),
                }) as T;
              })(),
              failure,
            ]));
          } finally {
            signal?.removeEventListener('abort', onAbort);
            context.done = true;
            for (const stop of context.stops) stop();
          }
        };
        let result: T;
        try {
          result = await invoke();
        } catch (error) {
          if (live?.delivered || stateless) throw error;
          // The server was restarted (404: session unknown) or replaced by an older version (400, -32000):
          // it has not run the request, so negotiate again and repeat it once.
          const hadSession = error instanceof HttpStatusError && error.status === 404
            && (await used?.catch(() => undefined))?.transport.sessionId !== undefined;
          const serverReplaced = error instanceof HttpStatusError
            && ((error.status === 404 && hadSession) || (error.status === 400 && error.rpcCode === -32000));
          if (!serverReplaced && !(error instanceof UnsupportedProtocolVersionError)
            && !(isPlainObject(error) && error.code === -32022)) throw error;
          // Another call may have opened a new one already. The old one is only dropped: closing it
          // would end the calls still waiting on it before they can be repeated.
          if (connection === used) connection = undefined;
          result = await invoke();
        }
        if (isPlainObject(result) && result.resultType === 'input_required') {
          throw new McpProtocolError(`MCP ${method} requires input_required; interactive input cannot be requested by this client`, seen.answer);
        }
        return result;
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        lastError = error;
        if (attempt < retries && !live?.delivered && !(error instanceof Error && exhaustedFetchErrors.has(error))
          && isRetryableError(error, method, signal)) {
          const delayMs = error instanceof HttpStatusError && error.retryAfterMs !== undefined
            ? error.retryAfterMs
            : Math.min(100 * 2 ** attempt, 2000);
          await sleep(delayMs, signal);
          continue;
        }
        throw normalizeProtocolError(error, seen.answer);
      }
    }
    throw normalizeProtocolError(lastError);
  }

  /** Reads every page of a list method. `maxTools` bounds the entries of any list. */
  async function listAll<T>(
    name: string,
    method: string,
    key: string,
    params: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
  ): Promise<T[]> {
    const items: T[] = [];
    const seenCursors = new Set<string>();
    let cursor = typeof params?.cursor === 'string' ? params.cursor : undefined;

    for (let pageNumber = 0; ; pageNumber += 1) {
      if (pageNumber >= maxPages) throw new McpProtocolError(`MCP ${name} exceeded maxPages (${maxPages})`);
      const pageParams: Record<string, unknown> = cursor !== undefined
        ? { ...params, cursor }
        : (params ?? {});
      const seen: Seen = {};
      const page = await rpc<Record<string, unknown>>(method, pageParams, signal, undefined, seen);
      const found = page[key];
      if (!Array.isArray(found)) throw new McpProtocolError(`MCP ${method} result must contain a ${key} array`, seen.answer);
      if (items.length + found.length > maxTools) throw new McpProtocolError(`MCP ${name} exceeded maxTools (${maxTools})`);
      items.push(...found as T[]);
      if (typeof page.nextCursor !== 'string' || page.nextCursor.length === 0) return items;
      if (seenCursors.has(page.nextCursor)) {
        throw new Error(`MCP server returned a duplicate pagination cursor: ${page.nextCursor}`);
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  }

  return {
    async close() {
      const current = connection;
      connection = undefined;
      const opened = await current?.catch(() => undefined);
      if (!opened) return;
      // A server may refuse to end a session.
      await opened.transport.terminateSession().catch(() => {});
      await opened.client.close().catch(() => {});
    },

    async listTools(params?: Record<string, unknown>, { signal }: McpRequestOptions = {}) {
      return { tools: await listAll<McpToolInfo>('listTools', 'tools/list', 'tools', params, signal) };
    },

    async listResources(params?: Record<string, unknown>, { signal }: McpRequestOptions = {}) {
      return { resources: await listAll<McpResourceInfo>('listResources', 'resources/list', 'resources', params, signal) };
    },

    async listResourceTemplates(params?: Record<string, unknown>, { signal }: McpRequestOptions = {}) {
      return {
        resourceTemplates: await listAll<McpResourceTemplateInfo>(
          'listResourceTemplates', 'resources/templates/list', 'resourceTemplates', params, signal),
      };
    },

    async readResource(params: { uri: string }, { signal }: McpRequestOptions = {}) {
      const seen: Seen = {};
      const result = await rpc<McpReadResourceResult>('resources/read', { uri: params.uri }, signal, undefined, seen);
      if (!Array.isArray(result.contents)
        || result.contents.some((item) => !isPlainObject(item) || typeof item.uri !== 'string')) {
        throw new McpProtocolError('MCP resources/read result must contain a contents array', seen.answer);
      }
      return result;
    },

    async request(method: string, params: Record<string, unknown> = {}, { signal }: McpRequestOptions = {}) {
      return rpc<unknown>(method, params, signal);
    },

    callTool,
    callToolJson,
  };

  function callTool(params: McpCallToolParams, options: McpCallToolStreamOptions): AsyncIterable<McpToolStreamEvent>;
  function callTool(
    params: McpCallToolParams,
    resultSchema: unknown,
    options: McpCallToolStreamOptions,
  ): AsyncIterable<McpToolStreamEvent>;
  function callTool(params: McpCallToolParams, options: McpCallToolOptions): Promise<McpCallToolResult>;
  function callTool(
    params: McpCallToolParams,
    resultSchema?: unknown,
    options?: McpCallToolOptions,
  ): Promise<McpCallToolResult>;
  function callTool(
    params: McpCallToolParams,
    resultSchemaOrOptions?: unknown,
    callOptions?: McpCallToolOptions | McpCallToolStreamOptions,
  ): Promise<McpCallToolResult> | AsyncIterable<McpToolStreamEvent> {
    // Options may stand in the second place; a result schema has none of these keys.
    const given = callOptions
      ?? (isPlainObject(resultSchemaOrOptions)
        && ['signal', 'onMessage', 'stream', 'logLevel'].some((key) => key in resultSchemaOrOptions)
        ? resultSchemaOrOptions as McpCallToolOptions
        : {});
    if ((given as Partial<McpCallToolStreamOptions>).stream === true) {
      return streamCall(given as McpCallToolStreamOptions, (inner) => runTool(params, inner));
    }
    return runTool(params, given);
  }

  async function callToolJson<T = unknown>(
    name: string,
    args?: Record<string, unknown>,
    options: McpCallToolOptions = {},
  ): Promise<T> {
    const result = await runTool({ name, arguments: args }, options);
    if (result.structuredContent !== undefined) return result.structuredContent as T;
    const text = result.content?.find((item) => item.type === 'text')?.text;
    if (typeof text !== 'string') {
      throw new McpProtocolError('MCP tools/call result has no structuredContent or text content');
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      // The parse error quotes the text, which may be private, so it is not passed on.
      throw new McpProtocolError('MCP tools/call text content is not valid JSON');
    }
  }

  async function runTool(params: McpCallToolParams, callOptions: McpCallToolOptions): Promise<McpCallToolResult> {
    const { signal, onMessage, logLevel } = callOptions;
    let thrown: { error: unknown } | undefined;
    // A consumer's own error reaches the caller as it is, not as a protocol error.
    const live: LiveCall | undefined = onMessage && {
      delivered: false,
      onMessage(message) {
        const keep = (error: unknown): never => {
          thrown ??= { error };
          throw error;
        };
        try {
          const pending: unknown = onMessage(message);
          return pending instanceof Promise ? pending.catch(keep) : pending;
        } catch (error) {
          return keep(error);
        }
      },
    };
    let result: McpCallToolResult;
    try {
      result = await rpc<McpCallToolResult>(
        'tools/call',
        {
          name: params.name,
          arguments: params.arguments ?? {},
          ...(logLevel ? { _meta: { [LOG_LEVEL_META_KEY]: logLevel } } : {}),
        },
        signal,
        live,
      );
      if (thrown) throw thrown.error;
    } catch (error) {
      if (thrown && !signal?.aborted) throw thrown.error;
      throw error;
    }

    if (result.content !== undefined && (!Array.isArray(result.content)
      || result.content.some((item) => !isPlainObject(item) || typeof item.type !== 'string'))) {
      throw new McpProtocolError('MCP tools/call content must be an array of content objects');
    }
    if (result.isError) {
      throw new McpToolError(extractToolErrorMessage(params.name, result), {
        toolName: params.name,
        content: result.content,
        structuredContent: result.structuredContent,
      });
    }

    return result;
  }
}
