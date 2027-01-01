/**
 * Both built-in agents of the service: the one Assistant (`/api/assistant`), the
 * agent definitions (`/api/agents`), and the protocol and A2A addresses. The
 * settings agent and the data agent work with the model of the role `agent`.
 */

import { createServiceAgents, type ServiceAgents } from '@agent-fabric/core/agent';
import type { StandardModelRoleKey } from '@agent-fabric/core/ai';
import { createDbAuditStore } from '@agent-fabric/core/db';
import { createMcpServerRegistry } from '@agent-fabric/core/mcp';
import { adminCsrf, authorizeActor, getSettingsManager, lazy, logRouteError, unavailable } from './admin';
import { exampleAgentTools, exampleKnowledge } from './examples';
import { loadModels, resolveChatRole, resolveReranker } from './models';
import { config, getDb, migrate } from './server';
import { settingsSchema } from './settings';

/** What every signed-in person may do with the data; an API key has only its scopes. */
const SIGNED_IN_RIGHTS = ['template:data:read', 'template:data:write', 'template:data:delete'];

const getAgents = lazy(async (env) => {
  await migrate();
  const db = await getDb();
  const manager = await getSettingsManager(env);
  const models = await loadModels(env);
  const agents = createServiceAgents({
    service: config.service,
    tools: exampleAgentTools,
    knowledge: exampleKnowledge,
    db,
    mcpServers: createMcpServerRegistry(db, { env }),
    settings: { schema: settingsSchema, manager },
    auth: {
      authorize: async (request) => {
        const actor = await authorizeActor(request, env);
        // The same test as `authenticateActor`: without a key the actor came from the session.
        const byKey = request.headers.has('authorization') || request.headers.has('x-api-key');
        if (!actor || actor instanceof Response || byKey) return actor;
        return { ...actor, scopes: [...(actor.scopes ?? []), ...SIGNED_IN_RIGHTS] };
      },
      csrf: adminCsrf(env),
    },
    audit: createDbAuditStore(db),
    modelRoles: {
      getSlot: (role: string) => models.roles.getSlot(role as StandardModelRoleKey),
      resolveRole: (role: string) => resolveChatRole(models, role, env),
      resolveReranker: () => resolveReranker(models, env),
    },
    env,
    onError: logRouteError('assistant'),
  });
  return { manager, agents };
});

export async function handleAgentRequest(
  address: keyof ServiceAgents,
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  try {
    const { manager, agents } = await getAgents(env);
    // The agent card is public and static: it reads nothing saved.
    if (address !== 'agentCard') {
      // What this or another process saved since the last request.
      await manager.load();
      await loadModels(env);
    }
    return await agents[address](request);
  } catch (error) {
    return unavailable('Assistant', error);
  }
}
