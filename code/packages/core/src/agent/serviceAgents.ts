/**
 * Both built-in agents of a service in one call (`@agent-fabric/core/agent`):
 * the one Assistant (`/api/assistant`), the agent definitions (`/api/agents`) and
 * the protocol and A2A addresses that are backed by the Assistant.
 * A service declares its tools and knowledge; the rest is wired here.
 */

import { assertModelRoles, type AgentRoutesModelRoles } from './piiRun.js';
import type { A2aHandler } from '../a2a/types.js';
import { createOpenAiClient, OpenAiChatModel } from '../ai/client.js';
import { defineModelRoles, type StandardModelRoleKey } from '../ai/standardRoles.js';
import { normalizeTenantId, type Actor } from '../auth/actor.js';
import type { AuditEntryInput, AuditStore } from '../auth/audit.js';
import type { CsrfConfig } from '../auth/csrf.js';
import { createRateLimiter, type AsyncRateLimiter } from '../cache/rateLimit.js';
import { apiError, PublicError } from '../ops/errors.js';
import { ConfigManager } from '../config/manager.js';
import { createDbConfigStore } from '../config/dbStore.js';
import type { SettingsSchema } from '../config/schema.js';
import type { DbClient } from '../db/client.js';
import type { McpServerRegistry } from '../mcp/serverRegistry.js';
import type { ProtocolHandler } from '../protocol/shared.js';
import { createAssistantEntryChat, createAssistantEntryRoutes } from './assistantEntryRoutes.js';
import type { AssistantRouteAction } from './assistantRoutes.js';
import { createDataAgent, dataAgentDefinition } from './dataAgent.js';
import type { DataAgentRouteAction } from './dataAgentRoutes.js';
import { createAgentDefinitionRoutes, type AgentDefinitionRouteAction } from './definitionRoutes.js';
import { createGatewayRerankEndpoint } from './knowledgeRerank.js';
import type { ServiceA2aOptions } from './serviceA2a.js';
import { createServiceProtocols } from './serviceProtocols.js';
import { SETTINGS_AGENT_DEFINITION } from './settingsAgent.js';
import type { AgentSkill, AgentTool } from './types.js';

type ThinkingLevel = 'off' | 'low' | 'medium' | 'high';

const VALID_THINKING_LEVELS = new Set<string>(['off', 'low', 'medium', 'high']);

export type ServiceAgentsAction = AssistantRouteAction | DataAgentRouteAction | AgentDefinitionRouteAction;

const DEFAULT_RATE_LIMIT = 30;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;

export interface ServiceAgentsRateLimit {
  /** Messages per actor and window; default 30. */
  limit?: number;
  /** Default 60000. */
  windowMs?: number;
  /** Defaults to an in-memory limiter, which counts per process. */
  limiter?: AsyncRateLimiter;
}

/**
 * Model roles of a service that has its own. `getSlot` says whether `pii_guard`
 * has a model and `resolveReranker` gives the `/rerank` model of `reranker`;
 * without them personal data would reach the model unnoticed and knowledge
 * would stay unranked, so both are required.
 */
export type ServiceAgentsModelRoles = AgentRoutesModelRoles;

export interface ServiceAgentsOptions {
  /** Service name, with or without `af-`; tool rights use the short name, e.g. `wiki:data:read`. */
  service: string;
  /** The service's own tools for the data agent, each declaring the `right` it needs. */
  tools: readonly AgentTool[];
  /** SEP-2640 skills of the data agent. */
  knowledge?: readonly AgentSkill[];
  db: DbClient;
  /**
   * As for `createAssistantRoutes`: the Assistant offers the read tools of the
   * person's saved MCP servers, on every address it answers. The data agent
   * needs `<service>:data:read` for them.
   */
  mcpServers?: McpServerRegistry;
  settings: { schema: SettingsSchema; manager: ConfigManager };
  auth: {
    /** Returns the current actor of the request, for every address of both agents. */
    authorize: (
      request: Request,
      action: ServiceAgentsAction,
    ) => Promise<Actor | Response | boolean | null> | Actor | Response | boolean | null;
    csrf?: CsrfConfig | false;
  };
  audit: AuditStore | ((input: AuditEntryInput) => Promise<unknown> | unknown);
  /**
   * For a service with its own model providers. By default the standard model
   * roles are read from the saved settings in `db` and from `env`, and a model
   * is reached with `OPENAI_BASE_URL` / `OPENAI_API_KEY`; a saved target that
   * names a provider is skipped.
   */
  modelRoles?: ServiceAgentsModelRoles;
  /**
   * Optional thinking level for models built by core (`'off' | 'low' | 'medium' | 'high'`).
   * Cannot be used together with `modelRoles` (configure `getThinkingLevel` on `ModelRegistry` instead).
   */
  thinkingLevel?: ThinkingLevel;
  env?: NodeJS.ProcessEnv;
  /**
   * Public base URL named in the A2A agent card. Defaults to `PUBLIC_URL`, else
   * the origin of the card request (served uncached then).
   */
  publicUrl?: string;
  /**
   * Version named in the A2A agent card. Defaults to the service's own version
   * (`SERVICE_VERSION`, `BUILD_VERSION`, else `package.json`), else `1.0.0`.
   */
  version?: string;
  /**
   * The service's own A2A skills and JSON-RPC methods at `/api/a2a`, beside the
   * Assistant skill. Each declares the right it needs and is listed in the agent
   * card. Throws at once for a name core already uses.
   */
  a2a?: ServiceA2aOptions;
  /**
   * Limit of the messages that reach a model, per actor, over the Assistant,
   * chat completions, AG-UI and A2A together; over it the answer is `429`.
   * `false` turns it off.
   */
  rateLimit?: ServiceAgentsRateLimit | false;
  onError?: (error: unknown, context: { step: ServiceAgentsAction }) => void;
}

export interface ServiceAgents {
  /** Serves `/api/assistant/*`. */
  assistant: (request: Request) => Promise<Response>;
  /** Serves `/api/agents` and `/api/agents/{key}`. */
  agents: (request: Request) => Promise<Response>;
  /** Serves `POST /api/v1/chat/completions`. */
  chatCompletions: ProtocolHandler;
  /** Serves `GET /api/v1/models`. */
  models: ProtocolHandler;
  /** Serves `GET` and `POST /api/ag-ui`. */
  agui: ProtocolHandler;
  /** Serves `POST /api/a2a`. */
  a2a: A2aHandler;
  /** Serves `GET /.well-known/agent-card.json`. */
  agentCard: A2aHandler;
}

/**
 * The standard model roles as saved in the database. A settings manager with a
 * schema refuses the undeclared role keys, so they are read without one.
 */
function savedModelRoles(
  service: string,
  db: DbClient,
  env: NodeJS.ProcessEnv,
  thinkingLevel?: ThinkingLevel,
) {
  const saved = new ConfigManager({ store: createDbConfigStore(db), env });
  const roles = defineModelRoles(service, {
    env,
    settings: saved,
  });
  const modelOptions = thinkingLevel !== undefined ? { thinkingLevel } : undefined;
  return {
    load: () => saved.load(),
    getSlot: (role: string) => roles.getSlot(role as StandardModelRoleKey),
    resolveRole: (role: string) => {
      if (role === 'reranker') return undefined;
      return roles.resolveRole(role as StandardModelRoleKey, {
        createModel: (target) =>
          target.providerId ? undefined : new OpenAiChatModel(createOpenAiClient({ env }), target.modelKey, modelOptions),
      });
    },
    resolveReranker: () => {
      const slot = roles.getSlot('reranker');
      if (!slot.enabled || slot.error || slot.targets.length === 0) return undefined;
      return createGatewayRerankEndpoint(slot.targets, env);
    },
  };
}

/** Throws `429` once an actor is over the limit. */
function modelCallLimit(service: string, options: ServiceAgentsRateLimit) {
  const { limit = DEFAULT_RATE_LIMIT, windowMs = DEFAULT_RATE_LIMIT_WINDOW_MS } = options;
  for (const [name, value] of Object.entries({ limit, windowMs })) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`createServiceAgents option "rateLimit.${name}" must be a positive integer`);
    }
  }
  const limiter = options.limiter ?? createRateLimiter();
  return async (actor: Actor): Promise<void> => {
    const key = `agents:${service}:${normalizeTenantId(actor.tenantId)}:${actor.subject ?? 'admin'}`;
    const decision = await limiter.check(key, { limit, windowMs });
    if (!decision.allowed) {
      throw new PublicError(429, 'rate_limited', 'Too many requests', {
        retryAfter: decision.info?.retryAfter ?? Math.ceil(windowMs / 1000),
      });
    }
  };
}

/**
 * Mounts the settings agent and the data agent of a service. Throws at once
 * (`DataAgentToolError`) for a tool the data agent may not have, and
 * (`TypeError`) for `modelRoles` without `getSlot` or `resolveReranker`.
 */
export function createServiceAgents(options: ServiceAgentsOptions): ServiceAgents {
  const { tools, knowledge, db, audit, onError, mcpServers } = options;
  const service = options.service.trim().replace(/^af-/, '');
  const { schema, manager } = options.settings;
  const { authorize, csrf } = options.auth;
  const env = options.env ?? process.env;
  if (options.thinkingLevel !== undefined && !VALID_THINKING_LEVELS.has(options.thinkingLevel)) {
    throw new TypeError(`createServiceAgents option "thinkingLevel" must be one of 'off', 'low', 'medium', 'high'`);
  }
  if (options.thinkingLevel !== undefined && options.modelRoles) {
    throw new TypeError(
      'createServiceAgents option "thinkingLevel" cannot be used with "modelRoles"; configure getThinkingLevel on ModelRegistry instead',
    );
  }
  if (options.modelRoles) {
    assertModelRoles('createServiceAgents', options.modelRoles, ['getSlot', 'resolveReranker']);
  }
  const saved = options.modelRoles ? undefined : savedModelRoles(options.service, db, env, options.thinkingLevel);
  const modelRoles = options.modelRoles ?? saved!;

  // Checks the tools now, not at the first message.
  createDataAgent({ service, tools, actor: {}, modelRoles });

  const beforeModelCall =
    options.rateLimit === false ? undefined : modelCallLimit(service, options.rateLimit ?? {});

  const shared = { db, modelRoles, authorize, audit, csrf, service, onError };
  const entryOptions = {
    settings: { ...shared, schema, manager, env, mcpServers },
    data: { ...shared, tools, knowledge, agentSettings: manager },
  };
  const entry = createAssistantEntryRoutes({
    settings: { ...entryOptions.settings, beforeModelCall },
    data: { ...entryOptions.data, beforeModelCall },
  });

  const protocols = createServiceProtocols({
    service,
    authorize: (request) => authorize(request, 'chat'),
    csrf,
    publicUrl: options.publicUrl,
    version: options.version,
    a2a: options.a2a,
    env,
    onError,
    beforeModelCall,
    chat: async (actor, request, history, counted, meter) => {
      await saved?.load();
      // The caller is already authorised; the agents check rights and CSRF again.
      const as = {
        authorize: () => actor,
        beforeModelCall: counted ? undefined : beforeModelCall,
        modelRoles: meter ? meter.wrap(modelRoles) : modelRoles,
      };
      return createAssistantEntryChat({
        settings: { ...entryOptions.settings, ...as },
        data: { ...entryOptions.data, ...as },
      })(request, history);
    },
  });

  return {
    assistant: async (request) => {
      try {
        await saved?.load();
      } catch (error) {
        onError?.(error, { step: 'chat' });
        return apiError(503, 'service_unavailable', 'Assistant service unavailable', {
          headers: { 'cache-control': 'no-store' },
        });
      }
      return entry(request);
    },
    agents: createAgentDefinitionRoutes({
      agents: [SETTINGS_AGENT_DEFINITION, dataAgentDefinition({ service, tools })],
      settings: manager,
      service,
      authorize,
      audit,
      csrf,
      onError,
    }),
    ...protocols,
  };
}
