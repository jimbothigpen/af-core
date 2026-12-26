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

function isRetryableError(error: unknown, externalSignal?: AbortSignal): boolean {
  if (externalSignal?.aborted) return false;
  if (error instanceof HttpStatusError) {
    return error.status === 429 || error.status === 502 || error.status === 503 || error.status === 504;
  }
  if (error instanceof SafeFetchError) {
    return error.code === 'timeout' || error.code === 'dns_failed';
  }
  if (error instanceof Error && error.name !== 'McpToolError') {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'EPIPE';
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

function parseSseJsonRpc<T>(body: string, requestId: number): JsonRpcResponse<T> {
  const events = body.split(/\r?\n\r?\n/);
  let fallback: JsonRpcResponse<T> | undefined;
  for (const block of events) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    const raw = dataLines.join('\n').trim();
    if (!raw || raw === '[DONE]') continue;
    try {
      const parsed = JSON.parse(raw) as JsonRpcResponse<T>;
      if (parsed.id === requestId) return parsed;
      if (parsed.result !== undefined || parsed.error !== undefined) fallback = parsed;
    } catch {
      // Ignore non-JSON SSE keepalive/comment payloads.
    }
  }
  if (fallback) return fallback;
  throw new Error('MCP server returned an empty or invalid SSE response');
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
        const text = await response.text();
        const parsed = contentType.includes('text/event-stream')
          ? parseSseJsonRpc<T>(text, requestId)
          : (JSON.parse(text) as JsonRpcResponse<T>);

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
        if (attempt < retries && isRetryableError(error, signal)) {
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

      for (;;) {
        const pageParams: Record<string, unknown> = cursor !== undefined
          ? { ...params, cursor }
          : (params ?? {});
        const page = await rpc<{ tools?: McpToolInfo[]; nextCursor?: string }>('tools/list', pageParams);
        if (Array.isArray(page.tools)) {
          tools.push(...page.tools);
        }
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
