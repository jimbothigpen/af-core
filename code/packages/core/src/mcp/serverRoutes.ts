/**
 * Web-Standard HTTP handlers for the external MCP servers of a service
 * (`@agent-fabric/core/mcp`): `GET`, `POST /api/mcp-servers`, `PATCH`,
 * `DELETE /api/mcp-servers/{id}` and `POST /api/mcp-servers/test`.
 *
 * Admins and, with `service` set, holders of a right covering
 * `<service>:config:write` manage the shared servers, everyone their own. The
 * auth value goes in and never comes out. Every write makes one audit entry.
 */

import { z } from 'zod';
import { normalizeTenantId } from '../auth/actor.js';
import { writeAuditLog, type AuditEntryInput, type AuditStore } from '../auth/audit.js';
import { assertCsrf, type CsrfConfig } from '../auth/csrf.js';
import { isPlainObject } from '../auth/util.js';
import { paginateList } from '../contract/http.js';
import { mayConfigureService } from '../contract/rights.js';
import { SafeFetchError } from '../net/safeFetch.js';
import { readJsonWithLimit } from '../ops/bodyLimit.js';
import { apiError } from '../ops/errors.js';
import type { OpenApiRoute } from '../ops/openapi.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import { json } from '../ops/response.js';
import { McpProtocolError, type McpClient } from './client.js';
import {
  effectiveMcpDefault,
  isMcpServerAdmin,
  mcpServerAccess,
  type McpServerRecord,
  type McpServerRegistry,
  type McpServerScopeName,
  type McpServerUser,
} from './serverRegistry.js';

const DEFAULT_BASE_PATH = '/api/mcp-servers';
const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const;
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const SCOPES: readonly McpServerScopeName[] = ['global_required', 'global_optional', 'user'];
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;
/** Headers the MCP transport and HTTP set themselves. */
const RESERVED_HEADERS = /^(host|content-length|content-type|accept|connection|transfer-encoding|upgrade|te|trailer|mcp-.*)$/i;

export type McpServerRouteAction = 'list' | 'create' | 'update' | 'delete' | 'test';

/** One server as the routes answer it; the form of `McpServer` in `@agent-fabric/core/ui`. */
export interface McpServerItem {
  id: string;
  name: string;
  /** Empty, like `authHeaderName` and `allowedGroups`, when the caller cannot edit the server. */
  url: string;
  enabled: boolean;
  scope: McpServerScopeName;
  defaultEnabled: boolean;
  userDefaultEnabled: boolean | null;
  effectiveDefault: boolean;
  authHeaderName: string;
  hasAuthHeader: boolean;
  allowedTools: string[];
  allowedGroups: string[];
  timeoutMs: number;
  isOwner: boolean;
  canEdit: boolean;
}

export interface McpServerRoutesOptions {
  /** `createMcpServerRegistry(db)`. */
  store: McpServerRegistry;
  /**
   * Authenticates the caller (session or API key) and checks the right for the
   * action: `null` answers 401, a `Response` is passed on (for example 403).
   */
  authorize: (request: Request, action: McpServerRouteAction) => Promise<McpServerUser | Response | null> | McpServerUser | Response | null;
  /** Receives one entry per write, without auth values or addresses' paths. */
  audit: AuditStore | ((input: AuditEntryInput) => Promise<unknown> | unknown);
  /**
   * Short lower-case service name. When given, a right covering
   * `<service>:config:write` manages the shared servers, as the admin right does.
   */
  service?: string;
  /** Defaults to `'/api/mcp-servers'`. */
  basePath?: string;
  usedBy?: string[];
  /** CSRF config for writes and tests; pass `false` to disable. Defaults to `{}`. */
  csrf?: CsrfConfig | false;
  /** Maximum JSON request body size in bytes; defaults to 64 KiB. */
  maxBodyBytes?: number;
  now?: () => Date;
  onError?: (error: unknown, context: { step: McpServerRouteAction }) => void;
}

export interface McpServerHandlers {
  list(request: Request): Promise<Response>;
  create(request: Request): Promise<Response>;
  update(request: Request, id: string): Promise<Response>;
  remove(request: Request, id: string): Promise<Response>;
  test(request: Request): Promise<Response>;
}

const refuse = (status: number, code: string, message: string, headers: Record<string, string> = {}): Response =>
  apiError(status, code, message, { headers: { ...NO_STORE_HEADERS, ...headers } });
const invalid = (message: string): Response => refuse(400, 'validation_error', message);
const notFound = (): Response => refuse(404, 'not_found', 'MCP server not found');
const forbidden = (message: string): Response => refuse(403, 'forbidden', message);

/** A refusal thrown out of the parsing of a body. */
class Refusal extends Error {
  constructor(readonly response: Response) {
    super('refused');
  }
}
const fail = (message: string): never => {
  throw new Refusal(invalid(message));
};

interface Input {
  name?: string;
  url?: string;
  scope?: McpServerScopeName;
  enabled?: boolean;
  defaultEnabled?: boolean;
  userDefaultEnabled?: boolean | null;
  allowedGroups?: string[];
  authHeaderName?: string;
  /** `''` removes the stored value. */
  authHeaderValue?: string;
  timeoutMs?: number;
  allowedTools?: string[];
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') return fail(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max || CONTROL_CHARS_RE.test(trimmed)) {
    return fail(`${field} must be at most ${max} characters without control characters`);
  }
  return trimmed;
}

const flag = (value: unknown, field: string): boolean =>
  typeof value === 'boolean' ? value : fail(`${field} must be true or false`);

function names(value: unknown, field: string, max: number): string[] {
  if (!Array.isArray(value) || value.length > max) return fail(`${field} must be a list of at most ${max} names`);
  return [...new Set(value.map((item) => text(item, field, 200)).filter(Boolean))];
}

const PARSERS: { [K in keyof Input]-?: (value: unknown) => Input[K] } = {
  name: (value) => text(value, 'name', 200),
  url: (value) => text(value, 'url', 2048),
  scope: (value) => (SCOPES.includes(value as McpServerScopeName) ? (value as McpServerScopeName) : fail(`scope must be one of ${SCOPES.join(', ')}`)),
  enabled: (value) => flag(value, 'enabled'),
  defaultEnabled: (value) => flag(value, 'defaultEnabled'),
  userDefaultEnabled: (value) => (value === null ? null : flag(value, 'userDefaultEnabled')),
  allowedGroups: (value) => names(value, 'allowedGroups', 100),
  authHeaderName: (value) => {
    const name = text(value, 'authHeaderName', 100);
    if (name && (!HEADER_NAME_RE.test(name) || RESERVED_HEADERS.test(name))) fail('authHeaderName is not an allowed header name');
    return name;
  },
  authHeaderValue: (value) => (value === null ? '' : text(value, 'authHeaderValue', 8192)),
  timeoutMs: (value) =>
    Number.isInteger(value) && (value as number) >= 1000 && (value as number) <= 120_000
      ? (value as number)
      : fail('timeoutMs must be a whole number from 1000 to 120000'),
  allowedTools: (value) => names(value, 'allowedTools', 500),
};

async function readBody(request: Request, options: McpServerRoutesOptions): Promise<Record<string, unknown>> {
  const body = await readJsonWithLimit(request, { maxBytes: options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES });
  return isPlainObject(body) ? body : fail('Request body must be a JSON object');
}

function parseInput(body: Record<string, unknown>): Input {
  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (!Object.hasOwn(PARSERS, key)) fail(`Unknown field: ${key}`);
    if (value !== undefined) input[key] = PARSERS[key as keyof Input](value);
  }
  return input as Input;
}

function toItem(server: McpServerRecord, user: McpServerUser, choice: boolean | undefined): McpServerItem {
  const { canEdit, isOwner } = mcpServerAccess(server, user);
  return {
    id: server.id,
    name: server.name,
    url: canEdit ? server.url : '',
    enabled: server.enabled,
    scope: server.scope,
    defaultEnabled: server.defaultEnabled,
    userDefaultEnabled: choice ?? null,
    effectiveDefault: effectiveMcpDefault(server, choice),
    authHeaderName: canEdit ? server.authHeaderName : '',
    hasAuthHeader: canEdit && server.encryptedAuthHeaderValue !== null,
    allowedTools: [...server.allowedTools],
    allowedGroups: canEdit ? [...server.allowedGroups] : [],
    timeoutMs: server.timeoutMs,
    isOwner,
    canEdit,
  };
}

interface Call {
  user: McpServerUser;
  tenantId: string;
}

function report(options: McpServerRoutesOptions, error: unknown, step: McpServerRouteAction): void {
  try {
    options.onError?.(error, { step });
  } catch {
    // A failing onError hook must not alter the response.
  }
}

/** The settings right counts as the admin right for the server access rules. */
function withSettingsRight(user: McpServerUser, service: string | undefined): McpServerUser {
  if (isMcpServerAdmin(user) || !mayConfigureService(user, service)) return user;
  return { ...user, roles: [...(user.roles ?? []), 'admin'] };
}

/** Authorizes, checks CSRF for everything but the list, and maps every failure. */
async function handle(
  request: Request,
  options: McpServerRoutesOptions,
  step: McpServerRouteAction,
  run: (call: Call) => Promise<Response>,
): Promise<Response> {
  try {
    const user = await options.authorize(request, step);
    if (user instanceof Response) return user;
    if (!user) return refuse(401, 'unauthorized', 'Authentication required');
    if (step !== 'list' && options.csrf !== false) assertCsrf(request, options.csrf ?? {});
    return await run({ user: withSettingsRight(user, options.service), tenantId: normalizeTenantId(user.tenantId) });
  } catch (error) {
    if (error instanceof Refusal) return error.response;
    report(options, error, step);
    if (isPublicError(error)) return refuse(error.status, error.code, error.message);
    return refuse(503, 'service_unavailable', 'MCP server registry unavailable');
  }
}

async function record(
  options: McpServerRoutesOptions,
  { user, tenantId }: Call,
  action: 'create' | 'update' | 'delete',
  server: McpServerRecord,
  fields: string[],
): Promise<void> {
  const entry: AuditEntryInput = {
    actor: user.subject ?? null,
    authMethod: user.authMethod ?? null,
    resourceType: 'mcp_server',
    resourceId: server.id,
    action: `mcp_server.${action}`,
    summary: `${{ create: 'Added', update: 'Changed', delete: 'Removed' }[action]} MCP server ${server.name}`,
    // Field names only: values may hold secrets, and so may the path or query of an address.
    detail: { name: server.name, scope: server.scope, fields },
    tenantId,
  };
  try {
    if (typeof options.audit === 'function') await options.audit(entry);
    else await writeAuditLog(entry, { store: options.audit, now: options.now });
  } catch (error) {
    // The change is saved; a failed answer would claim otherwise.
    report(options, error, action);
  }
}

/** The server, if the caller can see it; another user's own server does not exist for the caller. */
async function find(options: McpServerRoutesOptions, call: Call, id: string): Promise<McpServerRecord> {
  const server = await options.store.get(call.tenantId, id);
  if (!server || !mcpServerAccess(server, call.user).visible) throw new Refusal(notFound());
  return server;
}

async function choiceOf(options: McpServerRoutesOptions, call: Call, id: string): Promise<boolean | undefined> {
  return call.user.subject ? (await options.store.choices(call.tenantId, call.user.subject)).get(id) : undefined;
}

function assertChoice(user: McpServerUser, scope: McpServerScopeName, choice: boolean | null | undefined): void {
  if (choice === undefined) return;
  if (!user.subject) throw new Refusal(forbidden('A choice needs a signed-in user'));
  if (scope === 'global_required' && choice !== null) fail('A required server cannot be switched off or on');
}

function list(request: Request, options: McpServerRoutesOptions): Promise<Response> {
  return handle(request, options, 'list', async (call) => {
    const chosen = call.user.subject ? await options.store.choices(call.tenantId, call.user.subject) : new Map<string, boolean>();
    const items = (await options.store.list(call.tenantId))
      .filter((server) => mcpServerAccess(server, call.user).visible)
      .map((server) => toItem(server, call.user, chosen.get(server.id)));
    return json({ ...paginateList(items, new URL(request.url).searchParams), usedBy: options.usedBy ?? [] }, 200, NO_STORE_HEADERS);
  });
}

function create(request: Request, options: McpServerRoutesOptions): Promise<Response> {
  return handle(request, options, 'create', async (call) => {
    const body = await readBody(request, options);
    const input = parseInput(body);
    const scope = input.scope ?? 'user';
    if (scope !== 'user' && !isMcpServerAdmin(call.user)) return forbidden('Only admins add shared servers');
    if (scope === 'user' && !call.user.subject) return forbidden('A personal server needs a signed-in user');
    if (!input.name) return invalid('name is required');
    if (!input.url) return invalid('url is required');
    assertChoice(call.user, scope, input.userDefaultEnabled);
    await options.store.assertAddress(input.url);
    const value = input.authHeaderValue ?? '';
    const server = await options.store.insert({
      tenantId: call.tenantId,
      name: input.name,
      url: input.url,
      scope,
      ownerSubject: scope === 'user' ? call.user.subject! : null,
      enabled: input.enabled ?? true,
      defaultEnabled: scope === 'global_required' || (input.defaultEnabled ?? true),
      authHeaderName: input.authHeaderName || (value ? 'Authorization' : ''),
      encryptedAuthHeaderValue: value ? options.store.encrypt(value) : null,
      allowedTools: input.allowedTools ?? [],
      allowedGroups: scope === 'user' ? [] : (input.allowedGroups ?? []),
      timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    const choice = input.userDefaultEnabled ?? undefined;
    if (choice !== undefined) await options.store.setChoice(call.tenantId, call.user.subject!, server.id, choice);
    await record(options, call, 'create', server, Object.keys(body));
    return json(toItem(server, call.user, choice), 201, NO_STORE_HEADERS);
  });
}

function update(request: Request, id: string, options: McpServerRoutesOptions): Promise<Response> {
  return handle(request, options, 'update', async (call) => {
    const body = await readBody(request, options);
    const { userDefaultEnabled: choice, authHeaderValue: value, ...patch } = parseInput(body);
    const existing = await find(options, call, id);
    const { canEdit } = mcpServerAccess(existing, call.user);
    const edits = Object.keys(patch).length > 0 || value !== undefined;
    if (edits && !canEdit) return forbidden('You cannot change this server');

    const scope = patch.scope ?? existing.scope;
    if (scope !== existing.scope && !isMcpServerAdmin(call.user)) return forbidden('Only admins change the scope');
    if (scope === 'user' && existing.scope !== 'user' && !call.user.subject) return forbidden('A personal server needs a signed-in user');
    if (patch.name === '') return invalid('name is required');
    if (patch.url === '') return invalid('url is required');
    assertChoice(call.user, scope, choice);

    let server = existing;
    if (edits) {
      if (patch.url !== undefined && patch.url !== existing.url) {
        await options.store.assertAddress(patch.url);
        // A stored value goes only to the origin it was entered for.
        if (value === undefined && existing.encryptedAuthHeaderValue && new URL(patch.url).origin !== new URL(existing.url).origin) {
          return invalid('Enter the header value again for a new address');
        }
      }
      server = {
        ...existing,
        ...patch,
        scope,
        ownerSubject: scope === 'user' ? (existing.ownerSubject ?? call.user.subject!) : null,
      };
      if (scope === 'user') server.allowedGroups = [];
      if (scope === 'global_required') server.defaultEnabled = true;
      if (value !== undefined) server.encryptedAuthHeaderValue = value ? options.store.encrypt(value) : null;
      if (server.encryptedAuthHeaderValue && !server.authHeaderName) server.authHeaderName = 'Authorization';
      await options.store.save(server);
      // The owner's switch of a personal server replaces an earlier choice.
      if (scope === 'user' && patch.defaultEnabled !== undefined && choice === undefined && call.user.subject) {
        await options.store.setChoice(call.tenantId, call.user.subject, id, null);
      }
    }
    if (choice !== undefined) await options.store.setChoice(call.tenantId, call.user.subject!, server.id, choice);
    if (edits || choice !== undefined) await record(options, call, 'update', server, Object.keys(body));
    return json(toItem(server, call.user, await choiceOf(options, call, server.id)), 200, NO_STORE_HEADERS);
  });
}

function remove(request: Request, id: string, options: McpServerRoutesOptions): Promise<Response> {
  return handle(request, options, 'delete', async (call) => {
    const server = await find(options, call, id);
    if (!mcpServerAccess(server, call.user).canEdit) return forbidden('You cannot remove this server');
    if (!(await options.store.remove(call.tenantId, server.id))) return notFound();
    await record(options, call, 'delete', server, []);
    return json({ id: server.id, deleted: true }, 200, NO_STORE_HEADERS);
  });
}

/** What may be said about a failed connection: the other server's own words are not repeated. */
function connectionFailure(error: unknown): string {
  const status = error instanceof Error ? /HTTP (\d{3})/.exec(error.message)?.[1] : undefined;
  if (error instanceof SafeFetchError || (error instanceof McpProtocolError && !status)) return error.message;
  return status ? `The MCP server answered HTTP ${status}` : 'Could not connect to the MCP server';
}

async function probe(client: McpClient): Promise<{ ok: boolean; message: string; tools: Array<{ name: string; description: string; isReadOnly: boolean }> }> {
  try {
    const { tools } = await client.listTools();
    return {
      ok: true,
      message: `Connected: ${tools.length} tool${tools.length === 1 ? '' : 's'}`,
      tools: tools.map((tool) => ({
        name: tool.name,
        description: (tool.description ?? '').slice(0, 2000),
        isReadOnly: tool.annotations?.readOnlyHint === true,
      })),
    };
  } catch (error) {
    return { ok: false, message: connectionFailure(error), tools: [] };
  }
}

function test(request: Request, options: McpServerRoutesOptions): Promise<Response> {
  return handle(request, options, 'test', async (call) => {
    const body = await readBody(request, options);
    let client: McpClient;
    if (body.id !== undefined) {
      if (typeof body.id !== 'string' || Object.keys(body).length !== 1) return invalid('Send either id alone or the values to test');
      const server = await find(options, call, body.id);
      if (!mcpServerAccess(server, call.user).canEdit) return forbidden('You cannot test this server');
      await options.store.assertAddress(server.url);
      // A test shows every tool the server offers, also those not ticked.
      client = options.store.connect({ ...server, allowedTools: [] });
    } else {
      const input = parseInput(body);
      if (!input.url) return invalid('url is required');
      await options.store.assertAddress(input.url);
      client = options.store.connectWith({
        url: input.url,
        authHeaderName: input.authHeaderName ?? '',
        authHeaderValue: input.authHeaderValue ?? '',
        timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
    }
    return json(await probe(client), 200, NO_STORE_HEADERS);
  });
}

/** Creates bound Web-Standard handlers for the MCP server addresses. */
export function createMcpServerHandlers(options: McpServerRoutesOptions): McpServerHandlers {
  return {
    list: (request) => list(request, options),
    create: (request) => create(request, options),
    update: (request, id) => update(request, id, options),
    remove: (request, id) => remove(request, id, options),
    test: (request) => test(request, options),
  };
}

const methodNotAllowed = (allow: string): Response => refuse(405, 'method_not_allowed', 'Method not allowed', { allow });

/** Single Web-Standard router for every MCP server address under `basePath`. */
export function createMcpServerRoutes(options: McpServerRoutesOptions): (request: Request) => Promise<Response> {
  const basePath = (options.basePath ?? DEFAULT_BASE_PATH).replace(/\/+$/, '');
  const handlers = createMcpServerHandlers(options);
  return async (request) => {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '');
    const unknown = () => refuse(404, 'not_found', 'Not found');
    if (pathname === basePath) {
      if (request.method === 'GET') return handlers.list(request);
      if (request.method === 'POST') return handlers.create(request);
      return methodNotAllowed('GET, POST');
    }
    if (!pathname.startsWith(`${basePath}/`)) return unknown();
    const segment = pathname.slice(basePath.length + 1);
    if (segment.includes('/')) return unknown();
    if (segment === 'test') return request.method === 'POST' ? handlers.test(request) : methodNotAllowed('POST');
    let id: string;
    try {
      id = decodeURIComponent(segment);
    } catch {
      return notFound();
    }
    if (request.method === 'PATCH') return handlers.update(request, id);
    if (request.method === 'DELETE') return handlers.remove(request, id);
    return methodNotAllowed('PATCH, DELETE');
  };
}

export interface McpServerOpenApiOptions {
  basePath?: string;
  cookieSecuritySchemeName?: string;
  bearerSecuritySchemeName?: string;
}

/** OpenAPI descriptions of the addresses served by {@link createMcpServerRoutes}. */
export function buildMcpServerOpenApiRoutes(options: McpServerOpenApiOptions = {}): OpenApiRoute[] {
  const path = (options.basePath ?? DEFAULT_BASE_PATH).replace(/\/+$/, '');
  const security = [
    { [options.bearerSecuritySchemeName?.trim() || 'bearerAuth']: [] },
    { [options.cookieSecuritySchemeName?.trim() || 'cookieAuth']: [] },
  ];
  const scope = z.enum(['global_required', 'global_optional', 'user']);
  const item = z.object({
    id: z.string(),
    name: z.string(),
    url: z.string(),
    enabled: z.boolean(),
    scope,
    defaultEnabled: z.boolean(),
    userDefaultEnabled: z.boolean().nullable(),
    effectiveDefault: z.boolean(),
    authHeaderName: z.string(),
    hasAuthHeader: z.boolean(),
    allowedTools: z.array(z.string()),
    allowedGroups: z.array(z.string()),
    timeoutMs: z.number(),
    isOwner: z.boolean(),
    canEdit: z.boolean(),
  });
  const input = z.object({
    name: z.string().max(200),
    url: z.string().max(2048),
    scope: scope.optional(),
    enabled: z.boolean().optional(),
    defaultEnabled: z.boolean().optional(),
    userDefaultEnabled: z.boolean().nullable().optional(),
    allowedGroups: z.array(z.string()).max(100).optional(),
    authHeaderName: z.string().max(100).optional(),
    authHeaderValue: z.string().max(8192).optional(),
    timeoutMs: z.number().int().min(1000).max(120_000).optional(),
    allowedTools: z.array(z.string()).max(500).optional(),
  });
  const errorSchema = z.object({ error: z.string(), message: z.string().optional() });
  const refusals = (...codes: Array<[number, string]>) =>
    Object.fromEntries(
      [[401, 'Unauthorized'], [403, 'Forbidden'], [503, 'Service Unavailable'], ...codes].map(([status, description]) => [
        status as number,
        { description: description as string, schema: errorSchema },
      ]),
    );
  const bad: [number, string] = [400, 'Bad Request'];
  const missing: [number, string] = [404, 'Not Found'];
  const large: [number, string] = [413, 'Payload Too Large'];
  const id = [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }] as const;
  const common = { tags: ['MCP servers'], security };
  return [
    {
      ...common,
      method: 'GET',
      path,
      operationId: 'listMcpServers',
      summary: 'List the own and the usable shared MCP servers; auth values are never returned',
      query: z.object({ limit: z.number().int().min(1).optional(), cursor: z.string().optional() }),
      responses: {
        200: { description: 'The servers', schema: z.object({ items: z.array(item), nextCursor: z.string().nullable(), usedBy: z.array(z.string()) }) },
        ...refusals(bad),
      },
    },
    {
      ...common,
      method: 'POST',
      path,
      operationId: 'createMcpServer',
      summary: 'Add an MCP server; shared scopes need the admin right',
      requestBody: input,
      responses: { 201: { description: 'The new server', schema: item }, ...refusals(bad, large) },
    },
    {
      ...common,
      method: 'POST',
      path: `${path}/test`,
      operationId: 'testMcpServer',
      summary: 'List the tools of a stored server (id) or of the sent values, without saving',
      requestBody: z.union([z.object({ id: z.string() }), input.partial().required({ url: true })]),
      responses: {
        200: {
          description: 'Whether the server answered, and its tools',
          schema: z.object({
            ok: z.boolean(),
            message: z.string(),
            tools: z.array(z.object({ name: z.string(), description: z.string(), isReadOnly: z.boolean() })),
          }),
        },
        ...refusals(bad, missing, large),
      },
    },
    {
      ...common,
      method: 'PATCH',
      path: `${path}/{id}`,
      operationId: 'updateMcpServer',
      summary: "Change a server; userDefaultEnabled alone stores the caller's own choice",
      parameters: id,
      requestBody: input.partial(),
      responses: { 200: { description: 'The server after the change', schema: item }, ...refusals(bad, missing, large) },
    },
    {
      ...common,
      method: 'DELETE',
      path: `${path}/{id}`,
      operationId: 'deleteMcpServer',
      summary: 'Remove a server and every choice about it',
      parameters: id,
      responses: {
        200: { description: 'Removed', schema: z.object({ id: z.string(), deleted: z.boolean() }) },
        ...refusals(missing),
      },
    },
  ];
}
