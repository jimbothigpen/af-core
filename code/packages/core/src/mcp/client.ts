/**
 * Standards-compliant Streamable HTTP MCP client for `@agent-fabric/core/mcp`.
 *
 * Uses `safeFetch` for SSRF-guarded outbound requests, response size capping,
 * and request timeouts, and satisfies `McpToolClient` for `loadMcpTools`.
 */

import { SafeFetchError, safeFetch, type SafeFetchOptions } from '../net/safeFetch.js';

export const DEFAULT_MCP_CLIENT_TIMEOUT_MS = 30_000;
export const DEFAULT_MCP_CLIENT_MAX_RESULT_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MCP_CLIENT_RETRIES = 0;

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

export interface McpClientOptions {
  /** Target MCP endpoint URL. */
  url: string;
  /** Optional Bearer token sent in `Authorization`. */
  token?: string;
  /** Per-request timeout in milliseconds (default 30 000). */
  timeoutMs?: number;
  /** Maximum HTTP response body size in bytes (default 1 MiB). */
  maxResultBytes?: number;
  /** SSRF egress policy forwarded to `safeFetch`. */
  egress?: SafeFetchOptions['egress'];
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

export interface McpClient {
  listTools(params?: Record<string, unknown>): Promise<{ tools: McpToolInfo[] }>;
  callTool(
    params: McpCallToolParams,
    resultSchema?: unknown,
    options?: { signal?: AbortSignal },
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

export class McpProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpProtocolError';
  }
}

class HttpStatusError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;

  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'HttpStatusError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

interface JsonRpcResponse<T> {
  jsonrpc?: string;
  id?: string | number | null;
  result?: T;
  error?: { code?: number; message?: string; data?: unknown };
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

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new McpProtocolError('MCP server returned invalid JSON');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateResponse<T>(value: unknown, requestId: number): JsonRpcResponse<T> {
  if (!isRecord(value)) throw new McpProtocolError('MCP response must be an object');
  if (value.id !== requestId) throw new McpProtocolError('MCP response id does not match request id');
  if (value.jsonrpc !== '2.0') throw new McpProtocolError('MCP response has invalid JSON-RPC version');
  if (value.error !== undefined) {
    if (!isRecord(value.error) || typeof value.error.code !== 'number' || typeof value.error.message !== 'string'
      || value.result !== undefined) throw new McpProtocolError('MCP response has invalid error');
  } else if (!isRecord(value.result)) {
    throw new McpProtocolError('MCP response result must be an object');
  }
  return value as JsonRpcResponse<T>;
}

function createSseParser<T>(requestId: number) {
  const decoder = new TextDecoder();
  let pending = '';
  return (chunk: Uint8Array): JsonRpcResponse<T> | undefined => {
    pending += decoder.decode(chunk, { stream: true });
    for (;;) {
      const boundary = /\r?\n\r?\n/.exec(pending);
      if (!boundary) return undefined;
      const block = pending.slice(0, boundary.index);
      pending = pending.slice(boundary.index + boundary[0].length);
      const raw = block.split(/\r?\n/).filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart()).join('\n').trim();
      if (!raw || raw === '[DONE]') continue;
      const value = parseJson(raw);
      if (isRecord(value) && value.method !== undefined && value.id === undefined
        && value.result === undefined && value.error === undefined) continue;
      return validateResponse<T>(value, requestId);
    }
  };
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
 * Creates a stateless Streamable HTTP MCP client backed by `safeFetch`.
 */
export function createMcpClient(options: McpClientOptions): McpClient {
  const timeoutMs = options.timeoutMs ?? DEFAULT_MCP_CLIENT_TIMEOUT_MS;
  const maxResultBytes = options.maxResultBytes ?? DEFAULT_MCP_CLIENT_MAX_RESULT_BYTES;
  const retries = options.retries ?? DEFAULT_MCP_CLIENT_RETRIES;
  const maxPages = options.maxPages ?? 100;
  const maxTools = options.maxTools ?? 1000;
  for (const [name, value] of Object.entries({ maxPages, maxTools })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer`);
  }
  const allowedPorts = resolveAllowedPorts(options.url, options.allowedPorts);

  let nextId = 1;

  const baseHeaders: Record<string, string> = {
    ...options.headers,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (options.token !== undefined && options.token !== '') {
    baseHeaders.authorization = `Bearer ${options.token}`;
  }

  async function rpc<T>(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const requestId = nextId++;
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: requestId,
      method,
      params,
    });

    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        let sseResponse: JsonRpcResponse<T> | undefined;
        const parseSse = createSseParser<T>(requestId);
        const response = await safeFetch(options.url, {
          method: 'POST',
          headers: baseHeaders,
          body,
          timeoutMs,
          maxBytes: maxResultBytes,
          egress: options.egress,
          allowedPorts,
          allowedHosts: options.allowedHosts,
          signal,
          onResponseChunk: (chunk, headers, status) => {
            if (status < 200 || status >= 300 || !headers.get('content-type')?.toLowerCase().includes('text/event-stream')) return false;
            sseResponse = parseSse(chunk);
            return sseResponse !== undefined;
          },
        });

        if (!response.ok) {
          const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
          throw new HttpStatusError(
            response.status,
            `MCP server responded with HTTP ${response.status}`,
            retryAfterMs,
          );
        }

        const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
        const parsed = contentType.includes('text/event-stream')
          ? sseResponse
          : validateResponse<T>(parseJson(await response.text()), requestId);
        if (!parsed) throw new McpProtocolError('MCP server returned an empty or invalid SSE response');

        if (parsed.error) {
          const err = new Error(parsed.error.message ?? `MCP JSON-RPC error ${parsed.error.code ?? 'unknown'}`);
          (err as { code?: number }).code = parsed.error.code;
          throw err;
        }
        if (parsed.result === undefined) {
          throw new Error(`MCP response for ${method} is missing result`);
        }
        return parsed.result;
      } catch (error) {
        lastError = error;
        if (attempt < retries && isRetryableError(error, method, signal)) {
          const delayMs = error instanceof HttpStatusError && error.retryAfterMs !== undefined
            ? error.retryAfterMs
            : Math.min(100 * 2 ** attempt, 2000);
          await sleep(delayMs, signal);
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  return {
    async listTools(params?: Record<string, unknown>): Promise<{ tools: McpToolInfo[] }> {
      const tools: McpToolInfo[] = [];
      const seenCursors = new Set<string>();
      let cursor = typeof params?.cursor === 'string' ? params.cursor : undefined;

      for (let pageNumber = 0; ; pageNumber += 1) {
        if (pageNumber >= maxPages) throw new McpProtocolError(`MCP listTools exceeded maxPages (${maxPages})`);
        const pageParams: Record<string, unknown> = cursor !== undefined
          ? { ...params, cursor }
          : (params ?? {});
        const page = await rpc<{ tools?: McpToolInfo[]; nextCursor?: string }>('tools/list', pageParams);
        if (!Array.isArray(page.tools)) throw new McpProtocolError('MCP tools/list result must contain a tools array');
        if (tools.length + page.tools.length > maxTools) throw new McpProtocolError(`MCP listTools exceeded maxTools (${maxTools})`);
        tools.push(...page.tools);
        if (typeof page.nextCursor === 'string' && page.nextCursor.length > 0) {
          if (seenCursors.has(page.nextCursor)) {
            throw new Error(`MCP server returned a duplicate pagination cursor: ${page.nextCursor}`);
          }
          seenCursors.add(page.nextCursor);
          cursor = page.nextCursor;
          continue;
        }
        break;
      }

      return { tools };
    },

    async callTool(
      params: McpCallToolParams,
      _resultSchema?: unknown,
      callOptions?: { signal?: AbortSignal },
    ): Promise<McpCallToolResult> {
      const result = await rpc<McpCallToolResult>(
        'tools/call',
        {
          name: params.name,
          arguments: params.arguments ?? {},
        },
        callOptions?.signal,
      );

      if (result.content !== undefined && (!Array.isArray(result.content)
        || result.content.some((item) => !isRecord(item) || typeof item.type !== 'string'))) {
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
    },
  };
}
