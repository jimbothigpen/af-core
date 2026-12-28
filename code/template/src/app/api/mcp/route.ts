import { createMcpHandler, type McpAuthenticate, type McpToolDefinition } from '@agent-fabric/core/mcp';
import { errorCodes } from '@agent-fabric/core/contract';
import { apiError } from '@agent-fabric/core/ops';
import {
  apiKeyAuthToMcp,
  authenticateApiKey,
  getEnvAfKeysClient,
  type ApiKeyStore,
} from '@agent-fabric/core/auth';
import { z } from 'zod';
import { ECHO_TOOL_NAME, MCP_TOOL_PREFIX } from '@/lib/capabilities';
import { exampleCreatedEvent, exampleCreateTool } from '@/lib/examples';
import { config, log } from '@/lib/server';
import { getApiKeyStore } from '@/lib/auth';
import { recordAudit } from '@/lib/audit';

export const dynamic = 'force-dynamic';

let keyStore: ApiKeyStore | undefined;
export function setApiKeyStore(store: ApiKeyStore): void {
  keyStore = store;
}

const authenticate: McpAuthenticate = async (request) => {
  const result = await authenticateApiKey(request, {
    service: config.service,
    store: keyStore ?? await getApiKeyStore(),
    afKeys: getEnvAfKeysClient(),
  });
  return apiKeyAuthToMcp(result);
};

const echo: McpToolDefinition = {
  name: ECHO_TOOL_NAME,
  description: 'Returns the supplied message. Read-only; used to verify the MCP contract.',
  inputSchema: z.object({ message: z.string().min(1).max(500) }).strict(),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  handler: (args) => ({ message: args.message, service: config.service }),
};

const handler = createMcpHandler({
  name: config.service,
  version: config.version,
  authenticate,
  toolPrefix: MCP_TOOL_PREFIX,
  scopeMatcher: { service: 'template' },
  tools: [echo, exampleCreateTool],
  events: [exampleCreatedEvent],
  errorForm: 'contract',
  allowedOrigins: config.publicUrl ? [config.publicUrl] : undefined,
  rateLimit: config.mcpRateLimitRpm > 0 ? { limit: config.mcpRateLimitRpm, windowMs: 60_000 } : undefined,
  onAudit: async (event) => {
    log.info('mcp tool call', { ...event });
    await recordAudit({
      actor: event.subject ?? null,
      authMethod: event.authMethod ?? null,
      tenantId: event.tenantId,
      resourceType: 'mcp_tool',
      resourceId: event.tool,
      action: 'mcp.tool.call',
      summary: `${event.ok ? 'Called' : 'Failed to call'} ${event.tool}`,
    });
  },
});

/** Web Standard handler forwarded from the route (POST only; others → 405). */
export async function POST(request: Request): Promise<Response> {
  return handler(request);
}

function methodNotAllowed(): Response {
  return apiError(errorCodes.method_not_allowed.status, 'method_not_allowed', 'Method not allowed', {
    headers: { allow: 'POST' },
  });
}

export function GET(): Response {
  return methodNotAllowed();
}

export function DELETE(): Response {
  return methodNotAllowed();
}

export function PUT(): Response {
  return methodNotAllowed();
}

export function PATCH(): Response {
  return methodNotAllowed();
}
