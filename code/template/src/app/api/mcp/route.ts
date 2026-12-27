import { createMcpHandler, type McpAuthenticate, type McpToolDefinition } from '@agent-fabric/core/mcp';
import {
  apiKeyAuthToMcp,
  authenticateApiKey,
  getEnvAfKeysClient,
  type ApiKeyStore,
} from '@agent-fabric/core/auth';
import { getEnvInt, getEnvOrFile } from '@agent-fabric/core/config';
import { z } from 'zod';
import { ECHO_TOOL_NAME, MCP_TOOL_PREFIX } from '@/lib/capabilities';
import { exampleCreatedEvent, exampleCreateTool } from '@/lib/examples';
import { config, log } from '@/lib/server';
import { getApiKeyStore } from '@/lib/auth';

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
  annotations: { readOnlyHint: true, destructiveHint: false },
  handler: (args) => ({ message: args.message, service: config.service }),
};

function resolvePublicOrigin(): string[] | undefined {
  const raw = getEnvOrFile('PUBLIC_URL')?.trim() || config.publicUrl;
  if (!raw) return undefined;
  try {
    const origin = new URL(raw).origin;
    return origin && origin !== 'null' ? [origin] : undefined;
  } catch {
    return undefined;
  }
}

const rateLimitRpm = getEnvInt('MCP_RATE_LIMIT_RPM', 120);

const handler = createMcpHandler({
  name: config.service,
  version: config.version,
  authenticate,
  toolPrefix: MCP_TOOL_PREFIX,
  tools: [echo, exampleCreateTool],
  events: [exampleCreatedEvent],
  allowedOrigins: resolvePublicOrigin(),
  rateLimit: rateLimitRpm > 0 ? { limit: rateLimitRpm, windowMs: 60_000 } : undefined,
  onAudit: (event) => log.info('mcp tool call', { ...event }),
});

/** Web Standard handler forwarded from the route (POST only; others → 405). */
export async function POST(request: Request): Promise<Response> {
  return handler(request);
}

function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
    status: 405,
    headers: { allow: 'POST', 'content-type': 'application/json' },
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
