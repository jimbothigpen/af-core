/**
 * Web-Standard HTTP handlers for built-in agent definitions
 * (`@agent-fabric/core/agent`): `GET /api/agents` and `PATCH /api/agents/{key}`.
 *
 * Reading and writing require the admin right or, with `service` set, a right
 * covering `<service>:config:write`, whether the caller authenticates with a
 * session or an API key. Changes are stored through core's settings
 * store and recorded in the audit log.
 */

import { z } from 'zod';
import { createActor, normalizeTenantId, type Actor } from '../auth/actor.js';
import { writeAuditLog, type AuditEntryInput, type AuditStore } from '../auth/audit.js';
import { assertCsrf, type CsrfConfig } from '../auth/csrf.js';
import { isPlainObject } from '../auth/util.js';
import { mayConfigureService } from '../contract/rights.js';
import { readJsonWithLimit } from '../ops/bodyLimit.js';
import { apiError } from '../ops/errors.js';
import type { OpenApiRoute } from '../ops/openapi.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import { json } from '../ops/response.js';
import {
  MAX_AGENT_ADDITIONAL_INSTRUCTIONS_LENGTH,
  createBuiltInAgentRegistry,
  type AgentDefinitionSettingsStore,
  type BuiltInAgentDefinition,
  type BuiltInAgentRegistry,
  type BuiltInAgentUpdate,
  type ValidateBuiltInAgentsOptions,
} from './definitions.js';

const DEFAULT_BASE_PATH = '/api/agents';
const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const;
const SERVICE_UNAVAILABLE = 'Agent definitions service unavailable';
const ALLOWED_PATCH_KEYS = new Set(['enabled', 'additionalInstructions']);

export type AgentDefinitionRouteAction = 'read' | 'update';

export type AgentDefinitionAuthorize = (
  request: Request,
  action: AgentDefinitionRouteAction,
) => Promise<Actor | Response | boolean | null> | Actor | Response | boolean | null;

export interface AgentDefinitionRoutesOptions extends ValidateBuiltInAgentsOptions {
  /** Pre-built registry; if omitted, one is created from `agents` and `settings`. */
  registry?: BuiltInAgentRegistry;
  agents?: readonly BuiltInAgentDefinition[];
  settings?: AgentDefinitionSettingsStore;
  settingKey?: (key: string) => string;
  /** Authenticates the caller (session or API key); see `service` for who gets through. */
  authorize: AgentDefinitionAuthorize;
  /** Receives one `agent.definition.update` entry per write. */
  audit?: AuditStore | ((input: AuditEntryInput) => Promise<unknown> | unknown);
  /**
   * Short lower-case service name. When given, a right covering
   * `<service>:config:write` is enough, as is the admin right.
   */
  service?: string;
  /** Defaults to `'/api/agents'`. */
  basePath?: string;
  /** CSRF config for `PATCH`; pass `false` to disable. Defaults to `{}`. */
  csrf?: CsrfConfig | false;
  /** Maximum JSON request body size in bytes; defaults to `DEFAULT_MAX_JSON_BYTES`. */
  maxBodyBytes?: number;
  now?: () => Date;
  onError?: (error: unknown, context: { step: AgentDefinitionRouteAction }) => void;
}

export interface AgentDefinitionHandlers {
  list(request: Request): Promise<Response>;
  update(request: Request, key: string): Promise<Response>;
  collection(request: Request): Promise<Response>;
  item(request: Request, key: string): Promise<Response>;
}

const invalid = (message: string): Response =>
  apiError(400, 'validation_error', message, { headers: NO_STORE_HEADERS });

function report(
  options: AgentDefinitionRoutesOptions,
  error: unknown,
  step: AgentDefinitionRouteAction,
): void {
  try {
    options.onError?.(error, { step });
  } catch {
    // A failing onError hook must not alter the response.
  }
}

function errorResponse(
  options: AgentDefinitionRoutesOptions,
  error: unknown,
  step: AgentDefinitionRouteAction,
): Response {
  report(options, error, step);
  if (isPublicError(error)) {
    return apiError(error.status, error.code, error.message, {
      retryAfter: error.retryAfter,
      headers: NO_STORE_HEADERS,
    });
  }
  return apiError(503, 'service_unavailable', SERVICE_UNAVAILABLE, { headers: NO_STORE_HEADERS });
}

async function authorizeAdmin(
  request: Request,
  options: AgentDefinitionRoutesOptions,
  action: AgentDefinitionRouteAction,
): Promise<Actor | Response> {
  const result = await options.authorize(request, action);
  if (result instanceof Response) return result;
  if (result === null || result === undefined) {
    return apiError(401, 'unauthorized', 'Authentication required', { headers: NO_STORE_HEADERS });
  }
  const actor = result === true ? createActor({ subject: 'admin', roles: ['admin'] }) : result || null;
  return actor !== null && mayConfigureService(actor, options.service)
    ? actor
    : apiError(403, 'forbidden', 'Admin right required', { headers: NO_STORE_HEADERS });
}

const queues = new WeakMap<BuiltInAgentRegistry, Promise<unknown>>();

function inTurn<T>(registry: BuiltInAgentRegistry, task: () => Promise<T>): Promise<T> {
  const result = (queues.get(registry) ?? Promise.resolve()).then(task);
  queues.set(registry, result.catch(() => undefined));
  return result;
}

function parsePatchBody(body: Record<string, unknown>): BuiltInAgentUpdate | Response {
  const keys = Object.keys(body);
  for (const field of keys) {
    if (!ALLOWED_PATCH_KEYS.has(field)) {
      return invalid(`Unknown field "${field}"`);
    }
  }
  if (keys.length === 0) {
    return invalid('At least one of "enabled" or "additionalInstructions" must be provided');
  }

  const patch: BuiltInAgentUpdate = {};
  if ('enabled' in body) {
    if (typeof body.enabled !== 'boolean') {
      return invalid('"enabled" must be a boolean');
    }
    patch.enabled = body.enabled;
  }
  if ('additionalInstructions' in body) {
    const raw = body.additionalInstructions;
    if (raw !== null && typeof raw !== 'string') {
      return invalid('"additionalInstructions" must be a string or null');
    }
    if (typeof raw === 'string' && raw.length > MAX_AGENT_ADDITIONAL_INSTRUCTIONS_LENGTH) {
      return invalid(
        `"additionalInstructions" must be at most ${MAX_AGENT_ADDITIONAL_INSTRUCTIONS_LENGTH} characters`,
      );
    }
    patch.additionalInstructions = raw;
  }
  return patch;
}

async function recordAudit(
  options: AgentDefinitionRoutesOptions,
  actor: Actor,
  key: string,
  patch: BuiltInAgentUpdate,
): Promise<void> {
  if (!options.audit) return;
  const entry: AuditEntryInput = {
    actor: actor.subject ?? null,
    authMethod: actor.authMethod ?? null,
    resourceType: 'agent',
    resourceId: key,
    action: 'agent.definition.update',
    summary: `Updated built-in agent "${key}"`,
    detail: {
      key,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.additionalInstructions !== undefined
        ? { hasAdditionalInstructions: patch.additionalInstructions !== null && patch.additionalInstructions !== '' }
        : {}),
    },
    tenantId: normalizeTenantId(actor.tenantId),
  };
  if (typeof options.audit === 'function') await options.audit(entry);
  else await writeAuditLog(entry, { store: options.audit, now: options.now });
}

function resolveRegistry(options: AgentDefinitionRoutesOptions): BuiltInAgentRegistry {
  if (options.registry) {
    return options.registry;
  }
  if (!options.agents) {
    throw new Error('createAgentDefinitionRoutes requires either "registry" or "agents"');
  }
  return createBuiltInAgentRegistry({
    agents: options.agents,
    availableTools: options.availableTools,
    modelRoles: options.modelRoles,
    settings: options.settings,
    settingKey: options.settingKey,
  });
}

async function listAgents(
  request: Request,
  options: AgentDefinitionRoutesOptions,
  registry: BuiltInAgentRegistry,
): Promise<Response> {
  try {
    const actor = await authorizeAdmin(request, options, 'read');
    if (actor instanceof Response) return actor;
    await registry.load();
    return json({ agents: registry.list() }, 200, NO_STORE_HEADERS);
  } catch (error) {
    return errorResponse(options, error, 'read');
  }
}

async function updateAgent(
  request: Request,
  options: AgentDefinitionRoutesOptions,
  registry: BuiltInAgentRegistry,
  key: string,
): Promise<Response> {
  try {
    const actor = await authorizeAdmin(request, options, 'update');
    if (actor instanceof Response) return actor;
    if (options.csrf !== false) assertCsrf(request, options.csrf ?? {});

    if (!registry.getDefinition(key)) {
      return apiError(404, 'not_found', `Unknown built-in agent "${key}"`, {
        headers: NO_STORE_HEADERS,
      });
    }

    const body = await readJsonWithLimit(request, { maxBytes: options.maxBodyBytes });
    if (!isPlainObject(body)) return invalid('Request body must be a JSON object');

    const patch = parsePatchBody(body);
    if (patch instanceof Response) return patch;

    return await inTurn(registry, async () => {
      await registry.load();
      const updated = await registry.update(key, patch);
      try {
        await recordAudit(options, actor, key, patch);
      } catch (error) {
        report(options, error, 'update');
      }
      return json(updated, 200, NO_STORE_HEADERS);
    });
  } catch (error) {
    return errorResponse(options, error, 'update');
  }
}

/** Creates bound Web-Standard handlers for `GET /api/agents` and `PATCH /api/agents/{key}`. */
export function createAgentDefinitionHandlers(
  options: AgentDefinitionRoutesOptions,
): AgentDefinitionHandlers {
  const registry = resolveRegistry(options);
  return {
    list: (request) => listAgents(request, options, registry),
    update: (request, key) => updateAgent(request, options, registry, key),
    async collection(request) {
      if (request.method === 'GET') return listAgents(request, options, registry);
      return apiError(405, 'method_not_allowed', 'Method not allowed', {
        headers: { ...NO_STORE_HEADERS, allow: 'GET' },
      });
    },
    async item(request, key) {
      if (request.method === 'PATCH') return updateAgent(request, options, registry, key);
      return apiError(405, 'method_not_allowed', 'Method not allowed', {
        headers: { ...NO_STORE_HEADERS, allow: 'PATCH' },
      });
    },
  };
}

/** Single Web-Standard router for `GET <basePath>` and `PATCH <basePath>/{key}`. */
export function createAgentDefinitionRoutes(
  options: AgentDefinitionRoutesOptions,
): (request: Request) => Promise<Response> {
  const basePath = (options.basePath ?? DEFAULT_BASE_PATH).replace(/\/+$/, '');
  const handlers = createAgentDefinitionHandlers(options);

  return async (request) => {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '');
    if (pathname === basePath) {
      return handlers.collection(request);
    }
    if (pathname.startsWith(`${basePath}/`)) {
      const rest = pathname.slice(basePath.length + 1);
      if (rest && !rest.includes('/')) {
        let key: string;
        try {
          key = decodeURIComponent(rest);
        } catch {
          return apiError(400, 'validation_error', 'Invalid agent key encoding', {
            headers: NO_STORE_HEADERS,
          });
        }
        return handlers.item(request, key);
      }
    }
    return apiError(404, 'not_found', 'Not found', { headers: NO_STORE_HEADERS });
  };
}

export interface AgentDefinitionOpenApiOptions {
  basePath?: string;
  cookieSecuritySchemeName?: string;
  bearerSecuritySchemeName?: string;
}

/** OpenAPI 3.1.0 descriptions of the addresses served by {@link createAgentDefinitionRoutes}. */
export function buildAgentDefinitionOpenApiRoutes(
  options: AgentDefinitionOpenApiOptions = {},
): OpenApiRoute[] {
  const basePath = (options.basePath ?? DEFAULT_BASE_PATH).replace(/\/+$/, '');
  const security = [
    { [options.bearerSecuritySchemeName?.trim() || 'bearerAuth']: [] },
    { [options.cookieSecuritySchemeName?.trim() || 'cookieAuth']: [] },
  ];
  const errorSchema = z.object({
    error: z.string(),
    message: z.string().optional(),
    requestId: z.string().optional(),
  });
  const agentViewSchema = z.object({
    key: z.string(),
    name: z.string(),
    description: z.string(),
    role: z.enum(['settings', 'data', 'maintenance']),
    modelRole: z.string(),
    instructions: z.string(),
    tools: z.array(z.string()),
    requiredRight: z.string(),
    version: z.number().int().min(1),
    enabled: z.boolean(),
    additionalInstructions: z.string(),
    source: z.literal('built-in'),
  });
  const refusals = (...codes: Array<[number, string]>) =>
    Object.fromEntries(codes.map(([status, description]) => [status, { description, schema: errorSchema }]));
  const common: Array<[number, string]> = [
    [401, 'Unauthorized'],
    [403, 'Forbidden'],
    [503, 'Service Unavailable'],
  ];

  return [
    {
      method: 'GET',
      path: basePath,
      operationId: 'listBuiltInAgents',
      summary: 'List built-in agents, their enabled state, and additional instructions (admins only)',
      tags: ['Agents'],
      security,
      responses: {
        200: {
          description: 'Built-in agent definitions and their current adjustments',
          schema: z.object({ agents: z.array(agentViewSchema) }),
        },
        ...refusals(...common),
      },
    },
    {
      method: 'PATCH',
      path: `${basePath}/{key}`,
      operationId: 'updateBuiltInAgent',
      summary: 'Enable/disable a built-in agent or set its additional instructions (admins only)',
      tags: ['Agents'],
      security,
      params: z.object({
        key: z.string().min(1).describe('Built-in agent key'),
      }),
      requestBody: z.object({
        enabled: z.boolean().optional(),
        additionalInstructions: z
          .string()
          .max(MAX_AGENT_ADDITIONAL_INSTRUCTIONS_LENGTH)
          .nullable()
          .optional(),
      }),
      responses: {
        200: { description: 'Updated built-in agent state', schema: agentViewSchema },
        ...refusals(...common, [400, 'Bad Request'], [404, 'Not Found'], [409, 'Conflict'], [413, 'Payload Too Large']),
      },
    },
  ];
}
