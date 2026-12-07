/**
 * Streamable HTTP MCP wrapper for `@agent-fabric/core/mcp`.
 *
 * `createMcpHandler` returns a Web Standard `(request: Request) => Response`
 * function suitable for a Next.js route handler (`export const POST = ...`).
 *
 * Behaviour (docs/ARCHITECTURE.md §2.5):
 * - Stateless Streamable HTTP transport (`sessionIdGenerator: undefined`) in
 *   JSON-response mode, with a fresh `McpServer` + transport per request.
 * - `POST` only; `GET`/`DELETE` (and anything else) answer `405` with
 *   `Allow: POST`.
 * - Failed authentication answers `401` with `WWW-Authenticate: Bearer`.
 * - Tool input schemas must be strict Zod objects; results are compact JSON
 *   capped by a deterministic `maxOutputChars` budget.
 * - Per-tool scope checks run before the handler is invoked.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import { DEFAULT_TENANT_ID, normalizeTenantId } from '../auth/actor.js';
import { DEFAULT_MAX_OUTPUT_CHARS, applyOutputBudget } from './budget.js';
import type { SkillProvider } from './skills.js';

/** Authentication context attached to every authorized MCP request. */
export interface McpAuthContext {
  /** Stable subject identifier used for audit records. */
  subject?: string;
  /** Scopes granted to the caller; empty means "no scoped tool access". */
  scopes: string[];
  /** How the caller authenticated (e.g. `api_key`, `af_keys`). */
  authMethod?: string;
  /** Tenant scope from the authenticated actor; defaults to `'default'`. */
  tenantId?: string;
}

/**
 * Authenticates an inbound MCP request.
 *
 * Return an `McpAuthContext` to allow the request, or `null` to reject it with
 * `401` + `WWW-Authenticate: Bearer`.
 */
export type McpAuthenticate = (
  request: Request,
) => McpAuthContext | null | Promise<McpAuthContext | null>;

/** Per-call context handed to a tool handler. */
export interface McpToolContext {
  auth: McpAuthContext;
  /** Resolved tenant scope (defaults to `'default'`). */
  tenantId: string;
  /** JSON-RPC request id, useful for correlating logs. */
  requestId: string | number;
  /** Aborted when the client cancels the request. */
  signal: AbortSignal;
}

/** A tool exposed over MCP. */
export interface McpToolDefinition<Schema extends z.ZodObject<z.ZodRawShape> = z.ZodObject<z.ZodRawShape>> {
  name: string;
  description: string;
  /** Must be a strict Zod object (unknown keys rejected). */
  inputSchema: Schema;
  /** `readOnlyHint` / `destructiveHint` are required for safe clients. */
  annotations: Pick<ToolAnnotations, 'readOnlyHint' | 'destructiveHint'> & ToolAnnotations;
  /** Scopes the caller must hold; empty/omitted means no scope requirement. */
  scopes?: readonly string[];
  /** Returned value is serialized as compact JSON and budgeted. */
  handler: (args: z.output<Schema>, context: McpToolContext) => unknown | Promise<unknown>;
}

/** Audit record emitted after each tool invocation. */
export interface McpToolAuditEvent {
  tool: string;
  subject?: string;
  authMethod?: string;
  /** Resolved tenant scope (defaults to `'default'`). */
  tenantId: string;
  scopes: string[];
  ok: boolean;
  durationMs: number;
  /** Characters returned to the client after budgeting. */
  outputChars: number;
  truncated: boolean;
  error?: string;
}

export interface McpHandlerOptions {
  /** Server name reported in `initialize`. */
  name: string;
  /** Server version reported in `initialize`. */
  version: string;
  authenticate: McpAuthenticate;
  tools: readonly McpToolDefinition[];
  /** Optional `SEP-2640` skill provider. */
  skills?: SkillProvider;
  /** Tool output budget in characters. Defaults to 24 000. */
  maxOutputChars?: number;
  /** Receives one record per tool invocation. */
  onAudit?: (event: McpToolAuditEvent) => void | Promise<void>;
}

export interface McpHandler {
  (request: Request): Promise<Response>;
}

const ALLOW_POST = 'POST';

function isStrictObjectSchema(schema: unknown): schema is z.ZodObject<z.ZodRawShape> {
  if (typeof schema !== 'object' || schema === null) return false;
  const candidate = schema as {
    _zod?: { def?: { type?: string; catchall?: { _zod?: { def?: { type?: string } } } } };
    _def?: { typeName?: string; unknownKeys?: string };
  };
  // Zod v4: `.strict()` installs a `never` catchall that rejects unknown keys.
  const v4 = candidate._zod?.def;
  if (v4) {
    if (v4.type !== 'object') return false;
    return v4.catchall?._zod?.def?.type === 'never';
  }
  // Zod v3: `.strict()` sets `unknownKeys: 'strict'`.
  const v3 = candidate._def;
  if (v3) return v3.typeName === 'ZodObject' && v3.unknownKeys === 'strict';
  return false;
}

function methodNotAllowed(): Response {
  return new Response(
    JSON.stringify({ error: 'method_not_allowed', message: 'Only POST is supported on the MCP endpoint.' }),
    {
      status: 405,
      headers: {
        allow: ALLOW_POST,
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    },
  );
}

function unauthorized(message = 'Missing or invalid bearer token'): Response {
  return new Response(JSON.stringify({ error: 'unauthorized', message }), {
    status: 401,
    headers: {
      'www-authenticate': 'Bearer',
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function toolError(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/**
 * Creates a Web Standard MCP request handler.
 *
 * @example
 * ```ts
 * const mcp = createMcpHandler({
 *   name: 'af-rsch',
 *   version: '1.0.0',
 *   authenticate: (req) => authenticateApiKey(req, { service: 'af-rsch' }),
 *   tools: [searchTool],
 * });
 * export const POST = mcp;
 * ```
 */
export function createMcpHandler(options: McpHandlerOptions): McpHandler {
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const tools = new Map<string, McpToolDefinition>();
  for (const tool of options.tools) {
    if (tools.has(tool.name)) throw new Error(`Duplicate MCP tool name ${JSON.stringify(tool.name)}`);
    if (!isStrictObjectSchema(tool.inputSchema)) {
      throw new Error(
        `MCP tool ${JSON.stringify(tool.name)} must declare a strict Zod object input schema (use z.object({...}).strict())`,
      );
    }
    tools.set(tool.name, tool);
  }

  const buildServer = (auth: McpAuthContext): McpServer => {
    const server = new McpServer({ name: options.name, version: options.version });
    const tenantId = normalizeTenantId(auth.tenantId ?? DEFAULT_TENANT_ID);

    for (const tool of tools.values()) {
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: tool.annotations,
        },
        async (args, extra) => {
          const startedAt = Date.now();
          const required = tool.scopes ?? [];
          const missing = required.filter((scope) => !auth.scopes.includes(scope));
          if (missing.length > 0) {
            const message = `Missing required scope(s): ${missing.join(', ')}`;
            await options.onAudit?.({
              tool: tool.name,
              subject: auth.subject,
              authMethod: auth.authMethod,
              tenantId,
              scopes: auth.scopes,
              ok: false,
              durationMs: Date.now() - startedAt,
              outputChars: 0,
              truncated: false,
              error: message,
            });
            return toolError(message);
          }

          try {
            const raw = await tool.handler(args as never, {
              auth: { ...auth, tenantId },
              tenantId,
              requestId: extra.requestId,
              signal: extra.signal,
            });
            const budget = applyOutputBudget(raw, maxOutputChars);
            await options.onAudit?.({
              tool: tool.name,
              subject: auth.subject,
              authMethod: auth.authMethod,
              tenantId,
              scopes: auth.scopes,
              ok: true,
              durationMs: Date.now() - startedAt,
              outputChars: budget.text.length,
              truncated: budget.truncated,
            });
            return { content: [{ type: 'text', text: budget.text }] };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await options.onAudit?.({
              tool: tool.name,
              subject: auth.subject,
              authMethod: auth.authMethod,
              tenantId,
              scopes: auth.scopes,
              durationMs: Date.now() - startedAt,
              ok: false,
              outputChars: 0,
              truncated: false,
              error: message,
            });
            return toolError(message);
          }
        },
      );
    }

    options.skills?.register(server);
    return server;
  };

  return async function mcpHandler(request: Request): Promise<Response> {
    if (request.method !== 'POST') return methodNotAllowed();

    let auth: McpAuthContext | null;
    try {
      auth = await options.authenticate(request);
    } catch {
      return unauthorized();
    }
    if (!auth) return unauthorized();

    const server = buildServer(auth);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    try {
      await server.connect(transport);
      return await transport.handleRequest(request, {
        authInfo: {
          token: '',
          clientId: auth.subject ?? 'anonymous',
          scopes: auth.scopes,
          extra: { authMethod: auth.authMethod, tenantId: normalizeTenantId(auth.tenantId ?? DEFAULT_TENANT_ID) },
        },
      });
    } finally {
      // Stateless: the transport cannot be reused, so release it per request.
      await server.close().catch(() => undefined);
    }
  };
}
