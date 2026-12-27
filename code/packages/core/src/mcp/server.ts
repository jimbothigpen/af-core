/**
 * Streamable HTTP MCP wrapper for `@agent-fabric/core/mcp`.
 *
 * `createMcpHandler` returns a Web Standard `(request: Request) => Response`
 * function suitable for a Next.js route handler (`export const POST = ...`).
 *
 * Behaviour (docs/ARCHITECTURE.md §2.5):
 * - Modern per-request MCP and stateless legacy Streamable HTTP serving,
 *   with legacy single-message responses preserved as JSON.
 * - `POST` only; `GET`/`DELETE` (and anything else) answer `405` with
 *   `Allow: POST`.
 * - Failed authentication answers `401` with `WWW-Authenticate: Bearer`.
 * - Tool input schemas must be strict Zod objects; results are compact JSON
 *   capped by a deterministic `maxOutputChars` budget.
 * - Per-tool scope checks run before the handler is invoked.
 * - Optional `toolPrefix` enforces one name prefix per service, and per-tool
 *   `formerNames` keep renamed tools callable without listing the old names.
 * - Listed input schemas are JSON Schema 2020-12 (the MCP default dialect)
 *   without `$schema` or the safe-integer bounds Zod adds to integers.
 * - Opt-in lazy catalog mode and per-request tool allow-lists shape discovery
 *   without changing the enforced handler path.
 * - In development, `createMcpHandler` warns about tools that break
 *   `mcpContract`; `errorForm: 'contract'` answers refusals in core's error form.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { CallToolResult, ToolAnnotations, Tool } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { DEFAULT_TENANT_ID, normalizeTenantId } from '../auth/actor.js';
import {
  lintListAnswer,
  lintTools,
  type McpLintFinding,
  type McpLintOptions,
} from '../contract/mcp.js';
import { createRateLimiter, type AsyncRateLimiter } from '../cache/rateLimit.js';
import { getEnvBool, getEnvOrFile } from '../config/env.js';
import { readBodyWithLimit } from '../ops/bodyLimit.js';
import { apiError, errorCodes, publicError, type CommonErrorCode, type ErrorLogger } from '../ops/errors.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import { createLogger, redactSensitiveFields, type Logger } from '../ops/logger.js';
import { DEFAULT_MAX_OUTPUT_CHARS, MIN_OUTPUT_BUDGET_CHARS, applyOutputBudget } from './budget.js';
import {
  formatBearerWwwAuthenticate,
  validateProtectedResourceMetadataOptions,
  type ProtectedResourceMetadataOptions,
} from './prm.js';
import { createAuthenticatedMcpProtocol, DEFAULT_MCP_LIST_TTL_MS } from './protocol.js';
import { createMcpEventsController, type McpEventDefinition, type McpEventOptions } from './events.js';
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
  /** Optional key identifier filled by `authenticate` for key-based auth. */
  keyId?: string;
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
 * it with a specific status. A thrown `PublicError` keeps its status; any other
 * thrown error answers `503` (`authentication_unavailable`) with `Retry-After: 5`
 * and is logged.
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
  /**
   * Earlier names of this tool. `tools/call` and allow-lists still accept them;
   * `tools/list` never shows them. They need not match `toolPrefix`.
   */
  formerNames?: readonly string[];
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
  /** Earlier names still accepted by calls and allow-lists, never listed. */
  formerNames?: readonly string[];
  description: string;
  /** Serialized JSON Schema, trimmed for presentation when returned to clients. */
  inputSchema: Record<string, unknown>;
  annotations?: ToolAnnotations;
  scopes?: readonly string[];
  validate?: (args: unknown) => { success: true; data: Record<string, unknown> } | { success: false; error: string };
}

/** Matcher for checking whether granted scopes satisfy a required tool scope. */
export type McpScopeMatcher = (
  grantedScopes: readonly string[],
  requiredScope: string,
  auth?: McpAuthContext,
) => boolean;

/** Configuration for {@link createScopeMatcher}. */
export interface McpScopeMatcherOptions {
  /** Map of granted scope -> additional implied scopes. */
  aliases?: Record<string, readonly string[]>;
  /** Scopes that grant access to all tools; defaults to `['admin', '*']`. */
  adminScopes?: readonly string[];
}

/** Rate-limit configuration for MCP handlers. */
export interface McpRateLimitOptions {
  /** Rate limiter instance; defaults to an in-memory limiter per handler. */
  limiter?: AsyncRateLimiter;
  /** Maximum requests per window (must be a positive integer). */
  limit: number;
  /** Window duration in milliseconds (must be a positive integer). */
  windowMs: number;
  /** Optional key builder; defaults to `mcp:<tenantId>:<subject>`. */
  key?: (request: Request, auth: McpAuthContext) => string;
}

/** Maps an unexpected error into a safe HTTP `Response`. */
export type McpErrorMapper = (error: unknown, request: Request) => Response | Promise<Response>;

/** Options for {@link createLazyMcpGatewayHandler}. */
export interface LazyMcpGatewayOptions {
  /** Server name reported in `initialize`. */
  name: string;
  /** Server version reported in `initialize`. */
  version: string;
  /** Enables or disables the MCP endpoint; defaults to `MCP_ENABLED` (true). */
  enabled?: boolean | (() => boolean);
  authenticate: McpAuthenticate;
  /** Resolves a request-scoped downstream catalog. */
  catalog: (auth: McpAuthContext) => readonly LazyMcpCatalogTool[] | Promise<readonly LazyMcpCatalogTool[]>;
  /** Dispatches an authorized downstream tool call. */
  dispatch: (name: string, args: Record<string, unknown>, context: McpToolContext) => unknown | Promise<unknown>;
  /** Custom scope matcher or alias config; defaults to exact + `admin`/`*` wildcard. */
  scopeMatcher?: McpScopeMatcher | McpScopeMatcherOptions;
  /** Optional request rate limit enforced after authentication. */
  rateLimit?: McpRateLimitOptions;
  /** Maximum request body size in bytes (`413` on overflow). Defaults to 4 MiB; `0` or `Infinity` disables the limit. */
  maxBodyBytes?: number;
  /** Private `tools/list` cache hint TTL in milliseconds. Defaults to `60000` (`DEFAULT_MCP_LIST_TTL_MS`). */
  listTtlMs?: number;
  /**
   * Maximum number of open subscriptions/listen streams of one handler in one
   * process, counted over all callers (NOT per session); defaults to
   * `@modelcontextprotocol/server`'s default.
   */
  maxSubscriptions?: number;
  /** Optional stream and subscription options for SEP-3415 events. */
  eventOptions?: McpEventOptions;
  /** Optional SEP-3415 event definitions offered on protocol `2026-07-28`. */
  events?: readonly McpEventDefinition<unknown, unknown>[];
  /**
   * Allow-list of `Origin` header values (`403` when present and unlisted), or `'any'` to disable the check.
   * Defaults to the origin of `PUBLIC_URL` when set, else the request's own origin.
   */
  allowedOrigins?: readonly string[] | 'any';
  /** Maps uncaught request/tool errors to safe responses; defaults to `publicError`. */
  errorMapper?: McpErrorMapper;
  /** Optional logger for audit hook failures and default error mapping. */
  logger?: ErrorLogger;
  /** Optional `SEP-2640` skill provider. */
  skills?: SkillProvider;
  /** Tool output budget in characters. Defaults to 24 000. */
  maxOutputChars?: number;
  /**
   * Text of a refused tool call: `'message'` (default) is the message alone,
   * `'contract'` is core's error form `{ error, message }` as JSON.
   */
  errorForm?: 'message' | 'contract';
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
  /** Current tool name. */
  tool: string;
  /** Set only when the call used one of the tool's former names. */
  formerName?: string;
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
  /** Enables or disables the MCP endpoint; defaults to `MCP_ENABLED` (true). */
  enabled?: boolean | (() => boolean);
  authenticate: McpAuthenticate;
  tools: readonly McpToolDefinition[];
  /**
   * When set, every tool name must start with `<toolPrefix>_`, or building the
   * handler throws. Use the service's short name (e.g. `msgs` for `af-msgs`).
   */
  toolPrefix?: string;
  /**
   * Warns through `logger` about tools that break `mcpContract`. Defaults to on
   * when `NODE_ENV` is `development`; an object sets the limits and ignored
   * rules. The short service name is `toolPrefix`, else `name` without `af-`.
   */
  lint?: boolean | McpLintOptions;
  /** Custom scope matcher or alias config; defaults to exact + `admin`/`*` wildcard. */
  scopeMatcher?: McpScopeMatcher | McpScopeMatcherOptions;
  /** Optional request rate limit enforced after authentication. */
  rateLimit?: McpRateLimitOptions;
  /** Maximum request body size in bytes (`413` on overflow). Defaults to 4 MiB; `0` or `Infinity` disables the limit. */
  maxBodyBytes?: number;
  /** Private `tools/list` cache hint TTL in milliseconds. Defaults to `60000` (`DEFAULT_MCP_LIST_TTL_MS`). */
  listTtlMs?: number;
  /**
   * Maximum number of open subscriptions/listen streams of one handler in one
   * process, counted over all callers (NOT per session); defaults to
   * `@modelcontextprotocol/server`'s default.
   */
  maxSubscriptions?: number;
  /** Optional stream and subscription options for SEP-3415 events. */
  eventOptions?: McpEventOptions;
  /** Optional SEP-3415 event definitions offered on protocol `2026-07-28`. */
  events?: readonly McpEventDefinition<unknown, unknown>[];
  /**
   * Allow-list of `Origin` header values (`403` when present and unlisted), or `'any'` to disable the check.
   * Defaults to the origin of `PUBLIC_URL` when set, else the request's own origin.
   */
  allowedOrigins?: readonly string[] | 'any';
  /** Maps uncaught request/tool errors to safe responses; defaults to `publicError`. */
  errorMapper?: McpErrorMapper;
  /** Optional logger for audit hook failures and default error mapping. */
  logger?: ErrorLogger;
  /** Optional `SEP-2640` skill provider. */
  skills?: SkillProvider;
  /** Tool output budget in characters. Defaults to 24 000. */
  maxOutputChars?: number;
  /**
   * Text of a refused tool call: `'message'` (default) is the message alone,
   * `'contract'` is core's error form `{ error, message }` as JSON.
   */
  errorForm?: 'message' | 'contract';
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
const DEFAULT_MCP_MAX_BODY_BYTES = 4 * 1024 * 1024;
/** Tool names the MCP specification allows. Model services refuse a whole request for one other name. */
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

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

const DEFAULT_ADMIN_SCOPES = ['admin', '*'] as const;

let defaultMcpLogger: Logger | undefined;

function getDefaultMcpLogger(): Logger {
  defaultMcpLogger ??= createLogger('af-core-mcp');
  return defaultMcpLogger;
}

/**
 * Builds an {@link McpScopeMatcher} that grants exact matches, `admin`/`*`
 * super-scopes, and any configured scope aliases.
 */
export function createScopeMatcher(options: McpScopeMatcherOptions = {}): McpScopeMatcher {
  const adminScopes = new Set(options.adminScopes ?? DEFAULT_ADMIN_SCOPES);
  const aliases = options.aliases ?? {};
  return (grantedScopes, requiredScope) => {
    for (const granted of grantedScopes) {
      if (granted === requiredScope || adminScopes.has(granted)) return true;
      const implied = Object.hasOwn(aliases, granted) ? aliases[granted] : undefined;
      if (implied?.some((scope) => scope === requiredScope || adminScopes.has(scope))) {
        return true;
      }
    }
    return false;
  };
}

/** Default scope matcher: exact match plus `admin` and `*` super-scopes. */
export const defaultScopeMatcher: McpScopeMatcher = createScopeMatcher();

function resolveScopeMatcher(option?: McpScopeMatcher | McpScopeMatcherOptions): McpScopeMatcher {
  if (typeof option === 'function') return option;
  if (option && typeof option === 'object') return createScopeMatcher(option);
  return defaultScopeMatcher;
}

function isMcpEnabled(enabled?: boolean | (() => boolean)): boolean {
  if (typeof enabled === 'function') return Boolean(enabled());
  if (typeof enabled === 'boolean') return enabled;
  return getEnvBool('MCP_ENABLED', true);
}

function resolveDefaultAllowedOrigin(request: Request, onMissingPublicUrl?: () => void): string | null {
  const publicUrl = getEnvOrFile('PUBLIC_URL')?.trim();
  if (!publicUrl) onMissingPublicUrl?.();
  const candidate = publicUrl || request.url;
  try {
    const origin = new URL(candidate).origin;
    return origin && origin !== 'null' ? origin : null;
  } catch {
    return null;
  }
}

function checkAllowedOrigin(
  request: Request,
  allowedOrigins: readonly string[] | 'any' | undefined,
  onMissingPublicUrl?: () => void,
): Response | null {
  if (allowedOrigins === 'any') return null;
  const rawOrigin = request.headers.get('origin');
  if (rawOrigin === null) return null;
  let origin: string | null = null;
  try {
    origin = new URL(rawOrigin).origin;
  } catch {
    origin = null;
  }
  if (!origin || origin === 'null') {
    return apiError(403, 'forbidden_origin', 'Origin is not allowed');
  }
  if (allowedOrigins === undefined) {
    const defaultOrigin = resolveDefaultAllowedOrigin(request, onMissingPublicUrl);
    return defaultOrigin && origin === defaultOrigin
      ? null
      : apiError(403, 'forbidden_origin', 'Origin is not allowed');
  }
  const allowed = new Set<string>();
  let allowAll = false;
  for (const entry of allowedOrigins) {
    if (entry === '*') {
      allowAll = true;
      break;
    }
    try {
      allowed.add(new URL(entry).origin);
    } catch {
      /* ignore invalid configured origin */
    }
  }
  if (allowAll || allowed.has(origin)) return null;
  return apiError(403, 'forbidden_origin', 'Origin is not allowed');
}

function budgetedToolError(message: string, maxOutputChars: number): CallToolResult {
  const budget = applyOutputBudget(message, maxOutputChars);
  return { content: [{ type: 'text', text: budget.text }], isError: true };
}

interface Refusal {
  error: string;
  message: string;
  requestId?: string;
}

/** Core's error form within the budget: a long message is cut, the code stays. */
function contractErrorText(refusal: Refusal, maxOutputChars: number): string {
  const full = JSON.stringify(refusal);
  if (full.length <= maxOutputChars) return full;
  const cut = (kept: number): string =>
    JSON.stringify({ ...refusal, message: refusal.message.slice(0, kept), truncated: true });
  let low = 0;
  let high = refusal.message.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (cut(mid).length <= maxOutputChars) low = mid;
    else high = mid - 1;
  }
  return cut(low);
}

async function extractError(response: Response): Promise<Refusal> {
  const fallback = response.status >= 500 ? 'internal_error' : 'invalid_request';
  const text = await response.text();
  if (!text) return { error: fallback, message: 'Internal error' };
  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown; requestId?: unknown };
    if (typeof parsed.message === 'string' && parsed.message.length > 0) {
      return {
        error: typeof parsed.error === 'string' ? parsed.error : fallback,
        message: parsed.message,
        ...(typeof parsed.requestId === 'string' ? { requestId: parsed.requestId } : {}),
      };
    }
  } catch {
    /* not JSON */
  }
  return { error: fallback, message: text };
}

/** Checks of the contract that need a call: what a tool answers and how it refuses. */
interface CallLint {
  answer(name: string, value: unknown): void;
  error(name: string, error: unknown): void;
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

const SCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependencies']);
const SCHEMA_DATA_KEYS = new Set(['default', 'const', 'enum', 'examples']);

/**
 * The input schema as clients see it: long patterns trimmed, the safe-integer
 * bounds of unbounded integers removed, and `$schema` left out. `$schema` stays
 * only on a downstream schema whose keywords would mean something else under
 * 2020-12, the MCP default dialect. Runtime validation is not affected.
 */
function presentInputSchema(schema: Record<string, unknown>): Record<string, unknown> {
  let needsDialect = false;
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (node === null || typeof node !== 'object') return node;
    const source = node as Record<string, unknown>;
    if (Array.isArray(source.items) || 'additionalItems' in source || 'dependencies' in source
      || typeof source.exclusiveMinimum === 'boolean' || typeof source.exclusiveMaximum === 'boolean') {
      needsDialect = true;
    }
    const integer = source.type === 'integer' || (Array.isArray(source.type) && source.type.includes('integer'));
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(source)) {
      if (integer && key === 'minimum' && child === Number.MIN_SAFE_INTEGER) continue;
      if (integer && key === 'maximum' && child === Number.MAX_SAFE_INTEGER) continue;
      if (SCHEMA_DATA_KEYS.has(key)) result[key] = child;
      else if (SCHEMA_MAP_KEYS.has(key) && child !== null && typeof child === 'object') {
        result[key] = Object.fromEntries(Object.entries(child).map(([name, entry]) => [name, visit(entry)]));
      } else result[key] = visit(child);
    }
    return result;
  };
  const { $schema, ...rest } = trimMcpSchemaPatterns(schema);
  const presented = visit(rest) as Record<string, unknown>;
  return needsDialect && $schema !== undefined ? { $schema, ...presented } : presented;
}

/**
 * Maps every former name to its current name. Throws when a former name is
 * empty, reserved, or equal to any other current or former name, unless
 * `onInvalid` is supplied to skip and log bad downstream names.
 */
function indexFormerNames(
  tools: ReadonlyMap<string, { formerNames?: readonly string[] }>,
  onInvalid?: (name: string, reason: string) => void,
): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const [name, tool] of tools) {
    for (const former of tool.formerNames ?? []) {
      const where = `${JSON.stringify(former)} (former name of ${JSON.stringify(name)})`;
      if (!former) {
        if (onInvalid) {
          onInvalid(former, 'empty_former_name');
          continue;
        }
        throw new Error(`Empty MCP tool name ${where}`);
      }
      if (RESERVED.has(former)) {
        if (onInvalid) {
          onInvalid(former, 'reserved_former_name');
          continue;
        }
        throw new Error(`Reserved MCP tool name ${where}`);
      }
      if (tools.has(former) || aliases.has(former)) {
        if (onInvalid) {
          onInvalid(former, 'duplicate_former_name');
          continue;
        }
        throw new Error(`Duplicate MCP tool name ${where}`);
      }
      aliases.set(former, name);
    }
  }
  return aliases;
}

function parseNames(raw: string | null): Set<string> | undefined {
  if (raw === null) return undefined;
  return new Set(raw.split(',').map((name) => name.trim()).filter((name) => name.length > 0));
}

/**
 * Reads per-request discovery policy: the tool lists of the query string and
 * the header (those that were supplied), and whether lazy mode is on.
 */
function requestPolicy(request: Request): { lazy: boolean; lists: Set<string>[] } {
  const url = new URL(request.url);
  const query = parseNames(url.searchParams.get('tools'));
  const header = parseNames(request.headers.get('x-mcp-tools'));
  const lazy = url.searchParams.get('mode') === 'lazy'
    || request.headers.get('x-mcp-mode')?.toLowerCase() === 'lazy';
  return { lazy, lists: [query, header].filter((list) => list !== undefined) };
}

/**
 * Combines the supplied tool lists. Former names count as their current name;
 * two lists intersect; an explicitly empty list means "no tools".
 */
function resolveAllowlist(lists: Set<string>[], aliases: ReadonlyMap<string, string>): Set<string> | undefined {
  const [first, ...others] = lists.map((list) => new Set([...list].map((name) => aliases.get(name) ?? name)));
  return first && new Set([...first].filter((name) => others.every((list) => list.has(name))));
}

function hasScopes(tool: LazyMcpCatalogTool, auth: McpAuthContext, scopeMatcher: McpScopeMatcher): boolean {
  return (tool.scopes ?? []).every((scope) => scopeMatcher(auth.scopes, scope, auth));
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
function listEagerTools(tools: readonly EngineTool[], maxOutputChars: number): Tool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description:
      tool.description.length > maxOutputChars
        ? applyOutputBudget(tool.description, maxOutputChars).text
        : tool.description,
    inputSchema: tool.inputSchema as Tool['inputSchema'],
    annotations: tool.annotations,
    execution: tool.execution,
  }));
}

function assertNonNegativeIntegerOption(
  name: 'listTtlMs' | 'maxSubscriptions' | 'recheckAuthMs',
  value: unknown,
): void {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`MCP option "${name}" must be a non-negative integer`);
  }
}

function assertPositiveIntegerOption(
  name: 'maxBodyBytes' | 'rateLimit.limit' | 'rateLimit.windowMs',
  value: unknown,
): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new TypeError(`MCP option "${name}" must be a positive integer`);
  }
}

function assertAllowedOriginsOption(allowedOrigins: unknown): void {
  if (allowedOrigins === 'any') return;
  if (!Array.isArray(allowedOrigins)) {
    throw new TypeError('MCP option "allowedOrigins" must be an array or "any"');
  }
  for (const entry of allowedOrigins) {
    if (typeof entry !== 'string') {
      throw new TypeError(`MCP option "allowedOrigins" contains an invalid origin: ${String(entry)}`);
    }
    if (entry === '*') continue;
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new TypeError(`MCP option "allowedOrigins" contains an invalid origin: ${entry}`);
    }
    if (!parsed.host || parsed.origin === 'null') {
      throw new TypeError(`MCP option "allowedOrigins" contains an invalid origin: ${entry}`);
    }
  }
}

function validateGatewayOptions(options: LazyMcpGatewayOptions): void {
  assertNonNegativeIntegerOption('listTtlMs', options.listTtlMs);
  assertNonNegativeIntegerOption('maxSubscriptions', options.maxSubscriptions);
  assertNonNegativeIntegerOption('maxSubscriptions', options.eventOptions?.maxSubscriptions);
  assertNonNegativeIntegerOption('recheckAuthMs', options.eventOptions?.recheckAuthMs);

  if (options.maxOutputChars !== undefined) {
    if (
      typeof options.maxOutputChars !== 'number'
      || !Number.isInteger(options.maxOutputChars)
      || options.maxOutputChars < MIN_OUTPUT_BUDGET_CHARS
    ) {
      throw new TypeError(
        `MCP option "maxOutputChars" must be an integer >= ${MIN_OUTPUT_BUDGET_CHARS}`,
      );
    }
  }

  if (
    options.maxBodyBytes !== undefined
    && options.maxBodyBytes !== 0
    && options.maxBodyBytes !== Number.POSITIVE_INFINITY
  ) {
    assertPositiveIntegerOption('maxBodyBytes', options.maxBodyBytes);
  }

  if (options.rateLimit !== undefined) {
    if (typeof options.rateLimit !== 'object' || options.rateLimit === null) {
      throw new TypeError('MCP option "rateLimit" must be an object');
    }
    assertPositiveIntegerOption('rateLimit.limit', options.rateLimit.limit);
    assertPositiveIntegerOption('rateLimit.windowMs', options.rateLimit.windowMs);
  }

  if (options.allowedOrigins !== undefined) {
    assertAllowedOriginsOption(options.allowedOrigins);
  }

  if (options.eventOptions?.webhooks !== undefined
    && typeof options.eventOptions.webhooks.isStillAllowed !== 'function') {
    throw new TypeError('eventOptions.webhooks.isStillAllowed is required when webhooks are enabled');
  }
  if (options.protectedResourceMetadata && typeof options.protectedResourceMetadata === 'object') {
    validateProtectedResourceMetadataOptions(options.protectedResourceMetadata);
  }
}

/**
 * Keeps the requests of a call alive while its timers and promises run. In Node.js 22 a request
 * that is garbage collected no longer passes on the abort of its caller, and an event stream or
 * a tool call would go on after the client has left.
 */
const liveRequests = new AsyncLocalStorage<readonly Request[]>();

/**
 * Shared request pipeline for eager handlers and lazy downstream gateways.
 * All authorization, budgeting, auditing, tenant, and cancellation behaviour
 * lives here so lazy mode cannot bypass it.
 */
function makeGatewayHandler(options: LazyMcpGatewayOptions, callLint?: CallLint): McpHandler {
  validateGatewayOptions(options);
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const scopeMatcher = resolveScopeMatcher(options.scopeMatcher);
  const refused = (code: CommonErrorCode, message: string): CallToolResult =>
    options.errorForm === 'contract'
      ? { content: [{ type: 'text', text: contractErrorText({ error: code, message }, maxOutputChars) }], isError: true }
      : budgetedToolError(message, maxOutputChars);
  const limiter = options.rateLimit ? (options.rateLimit.limiter ?? createRateLimiter()) : undefined;
  const logger = options.logger ?? getDefaultMcpLogger();
  let warnedMissingPublicUrl = false;
  const warnMissingPublicUrl = (): void => {
    if (warnedMissingPublicUrl) return;
    warnedMissingPublicUrl = true;
    const message =
      'MCP Origin check has no PUBLIC_URL or allowedOrigins configured and is falling back to the request Host header; set PUBLIC_URL in production';
    const warn = (logger as Partial<Logger>).warn;
    if (typeof warn === 'function') {
      warn.call(logger, message);
    } else {
      console.warn(message);
    }
  };
  const loggedBadToolNames = new Set<string>();
  const logBadToolName = (name: unknown, reason: string): void => {
    const key = String(name).slice(0, 200);
    if (loggedBadToolNames.has(key)) return;
    loggedBadToolNames.add(key);
    logger.error('Skipping MCP tool with invalid or duplicate name', { name: key, reason });
  };
  const mapError: McpErrorMapper = async (error, request) => {
    try {
      return await (options.errorMapper
        ? options.errorMapper(error, request)
        : publicError(error, { logger }));
    } catch (mapperError) {
      logger.error('MCP error mapper failed', { error: redactSensitiveFields(mapperError) });
      return apiError(500, 'internal_error', 'Internal error');
    }
  };

  const emitAudit = async (event: McpToolAuditEvent): Promise<void> => {
    if (!options.onAudit) return;
    try {
      await options.onAudit(event);
    } catch (auditError) {
      logger.error('MCP audit hook failed', {
        tool: event.tool,
        error: redactSensitiveFields(auditError),
      });
    }
  };

  const eventsController = options.events && options.events.length > 0
    ? createMcpEventsController({
      events: options.events,
      maxSubscriptions: options.maxSubscriptions,
      eventOptions: options.eventOptions,
      authenticate: options.authenticate,
      logger,
      scopeMatcher,
      onAudit: emitAudit,
    })
    : undefined;

  const serveProtocol = createAuthenticatedMcpProtocol(async (auth, effectiveRequest) => {
    const tenantId = normalizeTenantId(auth.tenantId ?? DEFAULT_TENANT_ID);
    const policy = requestPolicy(effectiveRequest);
    const catalog = await options.catalog(auth);
    const tools = new Map<string, EngineTool>();
    for (const tool of catalog) {
      if (typeof tool.name !== 'string' || !tool.name) {
        logBadToolName(tool.name, 'empty');
        continue;
      }
      if (!TOOL_NAME_PATTERN.test(tool.name)) {
        logBadToolName(tool.name, 'invalid');
        continue;
      }
      if (RESERVED.has(tool.name)) {
        logBadToolName(tool.name, 'reserved');
        continue;
      }
      if (tools.has(tool.name)) {
        logBadToolName(tool.name, 'duplicate');
        continue;
      }
      tools.set(tool.name, {
        ...tool,
        inputSchema: presentInputSchema(tool.inputSchema),
        invoke: (args, context) => options.dispatch(tool.name, args, context),
      });
    }

    const aliases = indexFormerNames(tools, (former, reason) => logBadToolName(former, reason));
    const allowlist = resolveAllowlist(policy.lists, aliases);
    // Looks a tool up by current or former name.
    const resolve = (name: string): { tool: EngineTool; formerName?: string } | undefined => {
      const current = aliases.get(name);
      const tool = tools.get(current ?? name);
      return tool && { tool, ...(current === undefined ? {} : { formerName: name }) };
    };

    // Allow-lists constrain every path. Scopes constrain discovery in lazy mode;
    // invocation always re-checks them inside `execute` so denials are audited.
    const listed = [...tools.values()].filter((tool) => isListed(tool, allowlist));
    const discoverable = policy.lazy ? listed.filter((tool) => hasScopes(tool, auth, scopeMatcher)) : listed;

    const auditDenied = (
      tool: EngineTool,
      formerName: string | undefined,
      message: string,
      startedAt: number,
    ): Promise<void> =>
      emitAudit({
        tool: tool.name,
        ...(formerName === undefined ? {} : { formerName }),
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

    const execute = async (
      { tool, formerName }: { tool: EngineTool; formerName?: string },
      args: unknown,
      extra: McpToolContext,
    ): Promise<CallToolResult> => {
      const startedAt = Date.now();
      if (!isListed(tool, allowlist)) {
        const message = `Tool ${tool.name} is not allowed`;
        await auditDenied(tool, formerName, message, startedAt);
        return refused('forbidden', message);
      }
      // Validation runs before scope checks so eager denials match the SDK,
      // which validates arguments before invoking the registered callback.
      const parsed = tool.validate?.(args);
      if (parsed && !parsed.success) {
        const message = `MCP error ${ProtocolErrorCode.InvalidParams}: Input validation error: Invalid arguments for tool ${tool.name}: ${parsed.error}`;
        await auditDenied(tool, formerName, message, startedAt);
        return refused('invalid_request', message);
      }
      const missing = (tool.scopes ?? []).filter((scope) => !scopeMatcher(auth.scopes, scope, auth));
      if (missing.length > 0) {
        const message = `Missing required scope(s): ${missing.join(', ')}`;
        await auditDenied(tool, formerName, message, startedAt);
        return refused('forbidden', message);
      }
      try {
        const raw = await tool.invoke(
          parsed?.success ? parsed.data : (args ?? {}) as Record<string, unknown>,
          extra,
        );
        callLint?.answer(tool.name, raw);
        const budget = applyOutputBudget(raw, maxOutputChars);
        await emitAudit({
          tool: tool.name,
          ...(formerName === undefined ? {} : { formerName }),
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
        callLint?.error(tool.name, error);
        const rawMessage = error instanceof Error ? error.message : String(error);
        const mappedResponse = await mapError(error, effectiveRequest);
        const safe = await extractError(mappedResponse);
        await auditDenied(tool, formerName, rawMessage, startedAt);
        return options.errorForm === 'contract'
          ? { content: [{ type: 'text', text: contractErrorText(safe, maxOutputChars) }], isError: true }
          : budgetedToolError(safe.message, maxOutputChars);
      }
    };

    const server = new McpServer({ name: options.name, version: options.version }, {
      cacheHints: { 'tools/list': { ttlMs: options.listTtlMs ?? DEFAULT_MCP_LIST_TTL_MS, cacheScope: 'private' } },
      ...(eventsController ? { extensions: [eventsController.extension] } : {}),
    });
    eventsController?.installEventsAuthMiddleware(server, { ...auth, tenantId });
    options.skills?.register(server, {
      scopes: auth.scopes,
      scopeMatcher,
      auth,
      tenantId,
      onAudit: emitAudit,
    });
    const lowLevel = server.server;
    lowLevel.registerCapabilities({ tools: { listChanged: true } });

    lowLevel.setRequestHandler('tools/list', (): { tools: Tool[] } => {
      if (!policy.lazy) return { tools: listEagerTools(listed, maxOutputChars) };
      const describeSummary = `Describe authorized tools. ${indexDescription(discoverable)}`;
      return {
        tools: [
          {
            name: META_DESCRIBE,
            description:
              describeSummary.length > maxOutputChars
                ? applyOutputBudget(describeSummary, maxOutputChars).text
                : describeSummary,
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

    lowLevel.setRequestHandler('tools/call', async (rpc, extra) => {
      const context: McpToolContext = {
        auth: { ...auth, tenantId },
        tenantId,
        requestId: extra.mcpReq.id,
        signal: AbortSignal.any([extra.mcpReq.signal, effectiveRequest.signal]),
      };
      const name = rpc.params.name;
      const args = rpc.params.arguments ?? {};

      if (!policy.lazy) {
        const found = resolve(name);
        if (!found) {
          return refused('not_found', `MCP error ${ProtocolErrorCode.InvalidParams}: Tool ${name} not found`);
        }
        return execute(found, args, context);
      }

      if (name === META_DESCRIBE) {
        if (typeof args !== 'object' || args === null || Array.isArray(args)
          || Object.keys(args).some((key) => key !== 'name' && key !== 'names')) {
          return refused('invalid_request', 'Invalid arguments for mcp_describe_tool');
        }
        const names: string[] = [];
        if (typeof args.name === 'string') names.push(args.name);
        if (args.names !== undefined) {
          if (!Array.isArray(args.names) || !args.names.every((item) => typeof item === 'string')) {
            return refused('invalid_request', 'Invalid arguments for mcp_describe_tool');
          }
          names.push(...(args.names as string[]));
        }
        if (names.length === 0) return refused('invalid_request', 'Provide name or names');
        const requested = new Set(names);
        const described = new Map<string, LazyMcpCatalogTool>();
        for (const requestedName of requested) {
          const currentName = aliases.get(requestedName) ?? requestedName;
          const tool = discoverable.find((candidate) => candidate.name === currentName);
          if (!tool) return refused('not_found', 'Tool not found or forbidden');
          described.set(currentName, tool);
        }
        const budget = applyOutputBudget(describeTools([...described.values()]), maxOutputChars);
        return { content: [{ type: 'text', text: budget.text }] };
      }

      if (name === META_CALL) {
        if (typeof args !== 'object' || args === null || Array.isArray(args)
          || Object.keys(args).some((key) => key !== 'name' && key !== 'arguments')
          || typeof args.name !== 'string'
          || (args.arguments !== undefined
            && (typeof args.arguments !== 'object' || args.arguments === null || Array.isArray(args.arguments)))) {
          return refused('invalid_request', 'Invalid arguments for mcp_call_tool');
        }
        const found = resolve(args.name);
        if (!found) return refused('not_found', 'Tool not found or forbidden');
        return execute(found, args.arguments ?? {}, context);
      }

      return refused('not_found', `Tool ${name} not found`);
    });

    return server;
  }, { maxSubscriptions: options.maxSubscriptions, maxBodyBytes: options.maxBodyBytes });

  const mcpHandler: McpHandler = async function mcpHandler(request: Request): Promise<Response> {
    if (!isMcpEnabled(options.enabled)) {
      return apiError(404, 'mcp_disabled', 'MCP endpoint is disabled');
    }

    const originDenied = checkAllowedOrigin(request, options.allowedOrigins, warnMissingPublicUrl);
    if (originDenied) return originDenied;

    if (request.method !== 'POST') return methodNotAllowed();

    const internalAuth = eventsController?.getInternalAuth(request);
    let auth: McpAuthContext;
    if (internalAuth) {
      auth = internalAuth;
    } else {
      let authResult: McpAuthContext | McpAuthRejection | null;
      try {
        authResult = await options.authenticate(request);
      } catch (authError) {
        if (authError instanceof Error && isPublicError(authError)) {
          return publicError(authError, { logger });
        }
        logger.error('MCP authentication failed', { error: redactSensitiveFields(authError) });
        return apiError(503, 'authentication_unavailable', 'Authentication unavailable', {
          retryAfter: 5,
        });
      }
      if (!authResult) return unauthorized(request, options.protectedResourceMetadata);
      if (isAuthRejection(authResult)) return rejected(request, authResult.reject, options.protectedResourceMetadata);
      auth = authResult;
    }
    const tenantId = normalizeTenantId(auth.tenantId ?? DEFAULT_TENANT_ID);

    try {
      if (!internalAuth && options.rateLimit && limiter) {
        const rateKey = options.rateLimit.key
          ? options.rateLimit.key(request, auth)
          : `mcp:${tenantId}:${auth.subject ?? 'anonymous'}`;
        const decision = await limiter.check(rateKey, {
          limit: options.rateLimit.limit,
          windowMs: options.rateLimit.windowMs,
        });
        if (!decision.allowed) {
          return apiError(429, 'rate_limited', 'Rate limit exceeded', {
            retryAfter: decision.info?.retryAfter ?? 1,
          });
        }
      }

      const maxBodyBytes = options.maxBodyBytes === undefined
        ? DEFAULT_MCP_MAX_BODY_BYTES
        : (options.maxBodyBytes === 0 || options.maxBodyBytes === Number.POSITIVE_INFINITY
          ? undefined
          : options.maxBodyBytes);
      let effectiveRequest = request;
      if (maxBodyBytes !== undefined) {
        const bytes = await readBodyWithLimit(request, { maxBytes: maxBodyBytes });
        effectiveRequest = new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body: new Uint8Array(bytes),
          signal: request.signal,
        });
      }

      const resolvedAuth = { ...auth, tenantId };
      const serve = () => liveRequests.run(
        [request, effectiveRequest],
        () => serveProtocol(effectiveRequest, resolvedAuth),
      );
      return eventsController
        ? await eventsController.runWithAuth(resolvedAuth, serve, effectiveRequest, internalAuth !== undefined)
        : await serve();
    } catch (error) {
      return await mapError(error, request);
    }
  };
  eventsController?.startWebhookResume(mcpHandler, () => isMcpEnabled(options.enabled));
  return mcpHandler;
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
 * Warns about the tools that break `mcpContract` and returns the checks that
 * need a call; `undefined` when linting is off. Each warning is logged once.
 */
function lintAtBuild(
  options: McpHandlerOptions,
  tools: ReadonlyMap<string, McpToolDefinition>,
): CallLint | undefined {
  const enabled = options.lint ?? process.env.NODE_ENV === 'development';
  if (enabled === false) return undefined;
  const lint = typeof enabled === 'object' ? enabled : {};
  const logger = (options.logger ?? getDefaultMcpLogger()) as Partial<Logger>;
  const seen = new Set<string>();
  const report = ({ tool, rule, message }: McpLintFinding): void => {
    if (lint.ignore?.includes(rule)) return;
    const text = `MCP tool ${tool} breaks the contract (${rule}): ${message}`;
    if (seen.has(text)) return;
    seen.add(text);
    if (typeof logger.warn === 'function') logger.warn(text);
    else console.warn(text);
  };
  lintTools([...tools.values()], options.toolPrefix ?? options.name, lint).forEach(report);

  const codes = lint.errorCodes ?? errorCodes;
  return {
    answer(name, value) {
      const message = lintListAnswer(tools.get(name)!, value);
      if (message) report({ tool: name, rule: 'list', message });
    },
    error(name, error) {
      if (!(error instanceof Error) || !isPublicError(error)) return;
      const { code } = error as Error & { code: string };
      if (!Object.hasOwn(codes, code) && !Object.hasOwn(errorCodes, code)) {
        report({ tool: name, rule: 'errors', message: `refusal code "${code}" is not in errorCodes` });
      }
    },
  };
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
  const { toolPrefix } = options;
  if (toolPrefix === '') throw new Error('MCP toolPrefix must not be empty; omit it to skip the name check');
  for (const tool of options.tools) {
    if (typeof tool.name !== 'string' || !tool.name) {
      throw new Error(`Empty MCP tool name ${JSON.stringify(tool.name)}`);
    }
    if (toolPrefix !== undefined && !tool.name.startsWith(`${toolPrefix}_`)) {
      throw new Error(
        `MCP tool name ${JSON.stringify(tool.name)} must start with ${JSON.stringify(`${toolPrefix}_`)} (toolPrefix ${JSON.stringify(toolPrefix)})`,
      );
    }
    if (!TOOL_NAME_PATTERN.test(tool.name)) {
      throw new Error(
        `Invalid MCP tool name ${JSON.stringify(tool.name)}: use 1 to 128 letters, digits, "_", "-" or "."`,
      );
    }
    if (tools.has(tool.name)) throw new Error(`Duplicate MCP tool name ${JSON.stringify(tool.name)}`);
    if (RESERVED.has(tool.name)) throw new Error(`Reserved MCP tool name ${JSON.stringify(tool.name)}`);
    if (!isStrictObjectSchema(tool.inputSchema)) {
      throw new Error(
        `MCP tool ${JSON.stringify(tool.name)} must declare a strict Zod object input schema (use z.object({...}).strict())`,
      );
    }
    tools.set(tool.name, tool);
  }
  indexFormerNames(tools);
  const callLint = lintAtBuild(options, tools);

  return makeGatewayHandler({
    name: options.name,
    version: options.version,
    enabled: options.enabled,
    authenticate: options.authenticate,
    scopeMatcher: options.scopeMatcher,
    rateLimit: options.rateLimit,
    maxBodyBytes: options.maxBodyBytes,
    listTtlMs: options.listTtlMs,
    maxSubscriptions: options.maxSubscriptions,
    eventOptions: options.eventOptions,
    events: options.events,
    allowedOrigins: options.allowedOrigins,
    errorMapper: options.errorMapper,
    logger: options.logger,
    skills: options.skills,
    maxOutputChars: options.maxOutputChars,
    errorForm: options.errorForm,
    onAudit: options.onAudit,
    protectedResourceMetadata: options.protectedResourceMetadata,
    catalog: () => [...tools.values()].map((tool) => ({
      name: tool.name,
      formerNames: tool.formerNames,
      description: tool.description,
      // The SDK's listing serializer, targeting 2020-12: the listed schema
      // carries no `$schema`, so clients read it as the MCP default dialect.
      inputSchema: z.toJSONSchema(tool.inputSchema, { io: 'input', target: 'draft-2020-12' }),
      annotations: tool.annotations,
      scopes: tool.scopes,
      execution: { taskSupport: 'forbidden' as const },
      validate: (args: unknown) => {
        const result = tool.inputSchema.safeParse(args);
        if (result.success) return { success: true as const, data: result.data as Record<string, unknown> };
        return {
          success: false as const,
          error: result.error.issues.map((issue) => {
            const path = issue.path.reduce<string>((text, segment, index) => {
              if (index === 0) return String(segment);
              return typeof segment === 'number' ? `${text}[${segment}]` : `${text}.${String(segment)}`;
            }, '');
            return path ? `${issue.message} at ${path}` : issue.message;
          }).join('\n'),
        };
      },
      invoke: (args: Record<string, unknown>, context: McpToolContext) => tool.handler(args as never, context),
    })),
    dispatch: async (name, args, context) => tools.get(name)!.handler(args as never, context),
  }, callLint);
}
