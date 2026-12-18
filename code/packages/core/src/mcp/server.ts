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
 * - Opt-in lazy catalog mode and per-request tool allow-lists shape discovery
 *   without changing the enforced handler path.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { getParseErrorMessage } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { DEFAULT_TENANT_ID, normalizeTenantId } from '../auth/actor.js';
import { DEFAULT_MAX_OUTPUT_CHARS, applyOutputBudget } from './budget.js';
import {
  formatBearerWwwAuthenticate,
  validateProtectedResourceMetadataOptions,
  type ProtectedResourceMetadataOptions,
} from './prm.js';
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
 * Explicit authenticator rejection. `401` (or any status outside
 * `401 | 403 | 429 | 503`) answers the standard `401` + `WWW-Authenticate`
 * challenge; `403`, `429` and `503` are answered as-is with `Retry-After`
 * when `retryAfter` is set. Return `503` when the credential could not be
 * checked (e.g. af-keys unavailable) so clients retry instead of treating the
 * credential as invalid.
 */
export interface McpAuthRejection {
  reject: { status: number; code?: string; message?: string; retryAfter?: number };
}

/**
 * Authenticates an inbound MCP request.
 *
 * Return an `McpAuthContext` to allow the request, `null` to reject it with
 * `401` + `WWW-Authenticate: Bearer`, or an {@link McpAuthRejection} to reject
 * it with a specific status. A thrown error answers `401`.
 */
export type McpAuthenticate = (
  request: Request,
) => McpAuthContext | McpAuthRejection | null | Promise<McpAuthContext | McpAuthRejection | null>;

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

/**
 * A catalog entry for a downstream MCP gateway.
 *
 * `inputSchema` is a serialized JSON Schema; it is never converted to Zod.
 * A `validate` callback may be supplied when the downstream expects local
 * pre-validation, but the dispatch callback remains the enforcing authority.
 */
export interface LazyMcpCatalogTool {
  name: string;
  description: string;
  /** Serialized JSON Schema, trimmed for presentation when returned to clients. */
  inputSchema: Record<string, unknown>;
  annotations?: ToolAnnotations;
  scopes?: readonly string[];
  validate?: (args: unknown) => { success: true; data: Record<string, unknown> } | { success: false; error: string };
}

/** Options for {@link createLazyMcpGatewayHandler}. */
export interface LazyMcpGatewayOptions {
  /** Server name reported in `initialize`. */
  name: string;
  /** Server version reported in `initialize`. */
  version: string;
  authenticate: McpAuthenticate;
  /** Resolves a request-scoped downstream catalog. */
  catalog: (auth: McpAuthContext) => readonly LazyMcpCatalogTool[] | Promise<readonly LazyMcpCatalogTool[]>;
  /** Dispatches an authorized downstream tool call. */
  dispatch: (name: string, args: Record<string, unknown>, context: McpToolContext) => unknown | Promise<unknown>;
  /** Optional `SEP-2640` skill provider. */
  skills?: SkillProvider;
  /** Tool output budget in characters. Defaults to 24 000. */
  maxOutputChars?: number;
  /** Receives one record per tool invocation or denial. */
  onAudit?: (event: McpToolAuditEvent) => void | Promise<void>;
  /**
   * Optional RFC 9728 Protected Resource Metadata options for `401`
   * `WWW-Authenticate` challenges. Set to `false` to always emit plain `Bearer`.
   */
  protectedResourceMetadata?: ProtectedResourceMetadataOptions | boolean;
}

/** Audit record emitted for each tool invocation or denial. */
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
  /** Receives one record per tool invocation or denial. */
  onAudit?: (event: McpToolAuditEvent) => void | Promise<void>;
  /**
   * Optional RFC 9728 Protected Resource Metadata options for `401`
   * `WWW-Authenticate` challenges. Set to `false` to always emit plain `Bearer`.
   */
  protectedResourceMetadata?: ProtectedResourceMetadataOptions | boolean;
}

export interface McpHandler {
  (request: Request): Promise<Response>;
}

interface EngineTool extends LazyMcpCatalogTool {
  invoke: (args: Record<string, unknown>, context: McpToolContext) => unknown | Promise<unknown>;
  /** Set for Zod-backed tools so eager listing keeps the SDK's `execution` field. */
  execution?: { taskSupport: 'forbidden' };
}

const META_DESCRIBE = 'mcp_describe_tool';
const META_CALL = 'mcp_call_tool';
const RESERVED = new Set([META_DESCRIBE, META_CALL]);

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
        allow: 'POST',
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    },
  );
}

function unauthorized(
  request: Request,
  protectedResourceMetadata?: ProtectedResourceMetadataOptions | boolean,
): Response {
  const prmOptions = protectedResourceMetadata && typeof protectedResourceMetadata === 'object'
    ? protectedResourceMetadata
    : undefined;
  let wwwAuthenticate = 'Bearer';
  if (protectedResourceMetadata !== false) {
    try {
      wwwAuthenticate = formatBearerWwwAuthenticate(prmOptions, request);
    } catch {
      // Malformed OAuth/PRM env vars (e.g. AF_OAUTH_AUTHORIZATION_SERVER without scheme)
      // must never break 401 challenges on unauthenticated MCP requests.
      wwwAuthenticate = 'Bearer';
    }
  }
  return new Response(JSON.stringify({ error: 'unauthorized', message: 'Missing or invalid bearer token' }), {
    status: 401,
    headers: {
      'www-authenticate': wwwAuthenticate,
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

const PASS_THROUGH_REJECTION_STATUSES = new Set([403, 429, 503]);

function isAuthRejection(value: McpAuthContext | McpAuthRejection): value is McpAuthRejection {
  return typeof (value as McpAuthRejection).reject === 'object' && (value as McpAuthRejection).reject !== null;
}

function rejected(
  request: Request,
  rejection: McpAuthRejection['reject'],
  protectedResourceMetadata?: ProtectedResourceMetadataOptions | boolean,
): Response {
  if (!PASS_THROUGH_REJECTION_STATUSES.has(rejection.status)) return unauthorized(request, protectedResourceMetadata);
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (rejection.retryAfter !== undefined && Number.isFinite(rejection.retryAfter)) {
    headers['retry-after'] = String(Math.max(1, Math.ceil(rejection.retryAfter)));
  } else if (rejection.status === 429 || rejection.status === 503) {
    // Always tell retrying clients when to come back.
    headers['retry-after'] = '1';
  }
  const fallback = rejection.status === 503 ? 'unavailable' : rejection.status === 429 ? 'rate_limited' : 'forbidden';
  return new Response(
    JSON.stringify({ error: rejection.code ?? fallback, message: rejection.message ?? 'Request rejected' }),
    { status: rejection.status, headers },
  );
}

function toolError(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/**
 * Removes JSON Schema regex values longer than 32 characters from a copy of a
 * serialized schema. Property keys (including a property literally named
 * `pattern`) and all runtime Zod schemas are left untouched.
 */
export function trimMcpSchemaPatterns(schema: Record<string, unknown>): Record<string, unknown> {
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (value === null || typeof value !== 'object') return value;
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === 'pattern' && typeof child === 'string' && child.length > 32) continue;
      result[key] = visit(child);
    }
    return result;
  };
  return visit(schema) as Record<string, unknown>;
}

function parseNames(raw: string | null): Set<string> | undefined {
  if (raw === null) return undefined;
  return new Set(raw.split(',').map((name) => name.trim()).filter((name) => name.length > 0));
}

/**
 * Reads per-request discovery policy. When both the query string and header
 * supply a tool list, their intersection is used; supplying either one alone
 * uses that list. An explicitly empty list means "no tools".
 */
function requestPolicy(request: Request): { lazy: boolean; allowlist?: Set<string> } {
  const url = new URL(request.url);
  const query = parseNames(url.searchParams.get('tools'));
  const header = parseNames(request.headers.get('x-mcp-tools'));
  const allowlist = query && header
    ? new Set([...query].filter((name) => header.has(name)))
    : (query ?? header);
  const lazy = url.searchParams.get('mode') === 'lazy'
    || request.headers.get('x-mcp-mode')?.toLowerCase() === 'lazy';
  return { lazy, allowlist };
}

function hasScopes(tool: LazyMcpCatalogTool, auth: McpAuthContext): boolean {
  return (tool.scopes ?? []).every((scope) => auth.scopes.includes(scope));
}

function isListed(tool: LazyMcpCatalogTool, allowlist?: Set<string>): boolean {
  return !allowlist || allowlist.has(tool.name);
}

function indexDescription(tools: readonly LazyMcpCatalogTool[]): string {
  return tools.map((tool) => `${tool.name}:${tool.description.replace(/\s+/g, ' ').trim()}`).join('\n');
}

function describeTools(tools: readonly LazyMcpCatalogTool[]): Record<string, unknown>[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations,
  }));
}

/**
 * Lists eager tools exactly as `McpServer.registerTool` would, with only long
 * `pattern` strings removed. Keeping this shape identical means adding lazy
 * mode cannot change existing clients' eager output.
 */
function listEagerTools(tools: readonly EngineTool[]): Record<string, unknown>[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations,
    execution: tool.execution,
  }));
}

/**
 * Shared request pipeline for eager handlers and lazy downstream gateways.
 * All authorization, budgeting, auditing, tenant, and cancellation behaviour
 * lives here so lazy mode cannot bypass it.
 */
function makeGatewayHandler(options: LazyMcpGatewayOptions): McpHandler {
  if (options.protectedResourceMetadata && typeof options.protectedResourceMetadata === 'object') {
    validateProtectedResourceMetadataOptions(options.protectedResourceMetadata);
  }
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;

  return async function mcpHandler(request: Request): Promise<Response> {
    if (request.method !== 'POST') return methodNotAllowed();

    let authResult: McpAuthContext | McpAuthRejection | null;
    try {
      authResult = await options.authenticate(request);
    } catch {
      return unauthorized(request, options.protectedResourceMetadata);
    }
    if (!authResult) return unauthorized(request, options.protectedResourceMetadata);
    if (isAuthRejection(authResult)) return rejected(request, authResult.reject, options.protectedResourceMetadata);
    const auth: McpAuthContext = authResult;

    const policy = requestPolicy(request);
    const catalog = await options.catalog(auth);
    const tools = new Map<string, EngineTool>();
    for (const tool of catalog) {
      if (!tool.name || RESERVED.has(tool.name) || tools.has(tool.name)) {
        throw new Error(`Invalid or duplicate MCP tool name ${JSON.stringify(tool.name)}`);
      }
      tools.set(tool.name, {
        ...tool,
        inputSchema: trimMcpSchemaPatterns(tool.inputSchema),
        invoke: (args, context) => options.dispatch(tool.name, args, context),
      });
    }

    // Allow-lists constrain every path. Scopes constrain discovery in lazy mode;
    // invocation always re-checks them inside `execute` so denials are audited.
    const listed = [...tools.values()].filter((tool) => isListed(tool, policy.allowlist));
    const discoverable = policy.lazy ? listed.filter((tool) => hasScopes(tool, auth)) : listed;
    const tenantId = normalizeTenantId(auth.tenantId ?? DEFAULT_TENANT_ID);

    const auditDenied = (tool: EngineTool, message: string, startedAt: number): Promise<void> =>
      Promise.resolve(options.onAudit?.({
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
      }));

    const execute = async (tool: EngineTool, args: unknown, extra: McpToolContext): Promise<CallToolResult> => {
      const startedAt = Date.now();
      if (!isListed(tool, policy.allowlist)) {
        const message = `Tool ${tool.name} is not allowed`;
        await auditDenied(tool, message, startedAt);
        return toolError(message);
      }
      // Validation runs before scope checks so eager denials match the SDK,
      // which validates arguments before invoking the registered callback.
      const parsed = tool.validate?.(args);
      if (parsed && !parsed.success) {
        const message = new McpError(
          ErrorCode.InvalidParams,
          `Input validation error: Invalid arguments for tool ${tool.name}: ${parsed.error}`,
        ).message;
        await auditDenied(tool, message, startedAt);
        return toolError(message);
      }
      const missing = (tool.scopes ?? []).filter((scope) => !auth!.scopes.includes(scope));
      if (missing.length > 0) {
        const message = `Missing required scope(s): ${missing.join(', ')}`;
        await auditDenied(tool, message, startedAt);
        return toolError(message);
      }
      try {
        const raw = await tool.invoke(
          parsed?.success ? parsed.data : (args ?? {}) as Record<string, unknown>,
          extra,
        );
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
        await auditDenied(tool, message, startedAt);
        return toolError(message);
      }
    };

    const server = new McpServer({ name: options.name, version: options.version });
    options.skills?.register(server, { scopes: auth.scopes });
    const lowLevel = server.server;
    lowLevel.registerCapabilities({ tools: { listChanged: true } });

    lowLevel.setRequestHandler(ListToolsRequestSchema, () => {
      if (!policy.lazy) return { tools: listEagerTools(listed) };
      return {
        tools: [
          {
            name: META_DESCRIBE,
            description: `Describe authorized tools. ${indexDescription(discoverable)}`,
            inputSchema: {
              type: 'object',
              properties: {
                names: { type: 'array', items: { type: 'string' } },
                name: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
          {
            name: META_CALL,
            description: 'Call one authorized tool by name.',
            inputSchema: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                arguments: { type: 'object', additionalProperties: true },
              },
              required: ['name'],
              additionalProperties: false,
            },
          },
        ],
      };
    });

    lowLevel.setRequestHandler(CallToolRequestSchema, async (rpc, extra) => {
      const context: McpToolContext = {
        auth: { ...auth, tenantId },
        tenantId,
        requestId: extra.requestId,
        signal: extra.signal,
      };
      const name = rpc.params.name;
      const args = rpc.params.arguments ?? {};

      if (!policy.lazy) {
        const tool = tools.get(name);
        if (!tool) return toolError(new McpError(ErrorCode.InvalidParams, `Tool ${name} not found`).message);
        return execute(tool, args, context);
      }

      if (name === META_DESCRIBE) {
        if (typeof args !== 'object' || args === null || Array.isArray(args)
          || Object.keys(args).some((key) => key !== 'name' && key !== 'names')) {
          return toolError('Invalid arguments for mcp_describe_tool');
        }
        const names: string[] = [];
        if (typeof args.name === 'string') names.push(args.name);
        if (args.names !== undefined) {
          if (!Array.isArray(args.names) || !args.names.every((item) => typeof item === 'string')) {
            return toolError('Invalid arguments for mcp_describe_tool');
          }
          names.push(...(args.names as string[]));
        }
        if (names.length === 0) return toolError('Provide name or names');
        const requested = new Set(names);
        const described = new Map<string, LazyMcpCatalogTool>();
        for (const requestedName of requested) {
          const tool = discoverable.find((candidate) => candidate.name === requestedName);
          if (!tool) return toolError('Tool not found or forbidden');
          described.set(requestedName, tool);
        }
        return { content: [{ type: 'text', text: JSON.stringify(describeTools([...described.values()])) }] };
      }

      if (name === META_CALL) {
        if (typeof args !== 'object' || args === null || Array.isArray(args)
          || Object.keys(args).some((key) => key !== 'name' && key !== 'arguments')
          || typeof args.name !== 'string'
          || (args.arguments !== undefined
            && (typeof args.arguments !== 'object' || args.arguments === null || Array.isArray(args.arguments)))) {
          return toolError('Invalid arguments for mcp_call_tool');
        }
        const tool = tools.get(args.name);
        if (!tool) return toolError('Tool not found or forbidden');
        return execute(tool, args.arguments ?? {}, context);
      }

      return toolError(`Tool ${name} not found`);
    });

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
          extra: { authMethod: auth.authMethod, tenantId },
        },
      });
    } finally {
      // Stateless: the transport cannot be reused, so release it per request.
      await server.close().catch(() => undefined);
    }
  };
}

/**
 * Creates a reusable lazy MCP gateway over serialized downstream catalogs.
 *
 * Dynamic catalogs are supplied as JSON Schema + dispatch callbacks and are
 * never converted back into Zod; `createMcpHandler` itself uses this wrapper.
 *
 * @example
 * ```ts
 * const gateway = createLazyMcpGatewayHandler({
 *   name: 'keys-gateway',
 *   version: '1.0.0',
 *   authenticate: authenticateRequest,
 *   catalog: async (auth) => loadDownstreamCatalog(auth),
 *   dispatch: (name, args, context) => callDownstream(name, args, context),
 * });
 * export const POST = gateway;
 * ```
 */
export function createLazyMcpGatewayHandler(options: LazyMcpGatewayOptions): McpHandler {
  return makeGatewayHandler(options);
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
  const tools = new Map<string, McpToolDefinition>();
  for (const tool of options.tools) {
    if (tools.has(tool.name)) throw new Error(`Duplicate MCP tool name ${JSON.stringify(tool.name)}`);
    if (RESERVED.has(tool.name)) throw new Error(`Reserved MCP tool name ${JSON.stringify(tool.name)}`);
    if (!isStrictObjectSchema(tool.inputSchema)) {
      throw new Error(
        `MCP tool ${JSON.stringify(tool.name)} must declare a strict Zod object input schema (use z.object({...}).strict())`,
      );
    }
    tools.set(tool.name, tool);
  }

  return makeGatewayHandler({
    name: options.name,
    version: options.version,
    authenticate: options.authenticate,
    skills: options.skills,
    maxOutputChars: options.maxOutputChars,
    onAudit: options.onAudit,
    protectedResourceMetadata: options.protectedResourceMetadata,
    catalog: () => [...tools.values()].map((tool) => ({
      name: tool.name,
      description: tool.description,
      // Match the SDK's own listing serializer (draft-07, strict unions) so
      // eager clients see the same schema they saw before lazy mode existed.
      inputSchema: trimMcpSchemaPatterns(
        toJsonSchemaCompat(tool.inputSchema, { strictUnions: true, pipeStrategy: 'input' }),
      ),
      annotations: tool.annotations,
      scopes: tool.scopes,
      execution: { taskSupport: 'forbidden' as const },
      validate: (args: unknown) => {
        const result = tool.inputSchema.safeParse(args);
        return result.success
          ? { success: true as const, data: result.data as Record<string, unknown> }
          : { success: false as const, error: getParseErrorMessage(result.error) };
      },
      invoke: (args: Record<string, unknown>, context: McpToolContext) => tool.handler(args as never, context),
    })),
    dispatch: async (name, args, context) => tools.get(name)!.handler(args as never, context),
  });
}
