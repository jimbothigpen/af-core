/**
 * Both built-in agents of a service in one call (`@agent-fabric/core/agent`):
 * the one Assistant (`/api/assistant`), the agent definitions (`/api/agents`) and
 * the protocol and A2A addresses that are backed by the Assistant.
 * A service declares its tools and knowledge; the rest is wired here.
 */

import type { A2aHandler } from '../a2a/types.js';
import { createOpenAiClient, OpenAiChatModel } from '../ai/client.js';
import type { RoleCatalogue } from '../ai/roleSettings.js';
import { defineModelRoles, type StandardModelRoleKey } from '../ai/standardRoles.js';
import type { Actor } from '../auth/actor.js';
import type { AuditEntryInput, AuditStore } from '../auth/audit.js';
import type { CsrfConfig } from '../auth/csrf.js';
import { apiError } from '../ops/errors.js';
import { ConfigManager } from '../config/manager.js';
import { createDbConfigStore } from '../config/dbStore.js';
import type { SettingsSchema } from '../config/schema.js';
import type { DbClient } from '../db/client.js';
import type { ProtocolHandler } from '../protocol/shared.js';
import { createAssistantEntryChat, createAssistantEntryRoutes } from './assistantEntryRoutes.js';
import type { AssistantRouteAction } from './assistantRoutes.js';
import { createDataAgent, dataAgentDefinition } from './dataAgent.js';
import type { DataAgentRouteAction } from './dataAgentRoutes.js';
import { createAgentDefinitionRoutes, type AgentDefinitionRouteAction } from './definitionRoutes.js';
import { createServiceProtocols } from './serviceProtocols.js';
import { SETTINGS_AGENT_DEFINITION } from './settingsAgent.js';
import type { AgentSkill, AgentTool } from './types.js';

export type ServiceAgentsAction = AssistantRouteAction | DataAgentRouteAction | AgentDefinitionRouteAction;

export interface ServiceAgentsOptions {
  /** Service name, with or without `af-`; tool rights use the short name, e.g. `wiki:data:read`. */
  service: string;
  /** The service's own tools for the data agent, each declaring the `right` it needs. */
  tools: readonly AgentTool[];
  /** SEP-2640 skills of the data agent. */
  knowledge?: readonly AgentSkill[];
  db: DbClient;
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
  modelRoles?: Pick<RoleCatalogue<string>, 'resolveRole'>;
  env?: NodeJS.ProcessEnv;
  /**
   * Public base URL named in the A2A agent card. Defaults to `PUBLIC_URL`, else
   * the origin of the card request (served uncached then).
   */
  publicUrl?: string;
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
function savedModelRoles(service: string, db: DbClient, env: NodeJS.ProcessEnv) {
  const saved = new ConfigManager({ store: createDbConfigStore(db), env });
  const roles = defineModelRoles(service, {
    env,
    settings: saved,
  });
  return {
    load: () => saved.load(),
    resolveRole: (role: string) =>
      roles.resolveRole(role as StandardModelRoleKey, {
        createModel: (target) =>
          target.providerId ? undefined : new OpenAiChatModel(createOpenAiClient({ env }), target.modelKey),
      }),
  };
}

/**
 * Mounts the settings agent and the data agent of a service. Throws at once
 * (`DataAgentToolError`) for a tool the data agent may not have.
 */
export function createServiceAgents(options: ServiceAgentsOptions): ServiceAgents {
  const { tools, knowledge, db, audit, onError } = options;
  const service = options.service.trim().replace(/^af-/, '');
  const { schema, manager } = options.settings;
  const { authorize, csrf } = options.auth;
  const env = options.env ?? process.env;
  const saved = options.modelRoles ? undefined : savedModelRoles(options.service, db, env);
  const modelRoles = options.modelRoles ?? saved!;

  // Checks the tools now, not at the first message.
  createDataAgent({ service, tools, actor: {}, modelRoles });

  const shared = { db, modelRoles, authorize, audit, csrf, service, onError };
  const entryOptions = {
    settings: { ...shared, schema, manager, env },
    data: { ...shared, tools, knowledge, agentSettings: manager },
  };
  const entry = createAssistantEntryRoutes(entryOptions);

  const protocols = createServiceProtocols({
    service,
    authorize: (request) => authorize(request, 'chat'),
    csrf,
    publicUrl: options.publicUrl,
    env,
    onError,
    chat: async (actor, request, history) => {
      await saved?.load();
      // The caller is already authorised; the agents check rights and CSRF again.
      const as = { authorize: () => actor };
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
