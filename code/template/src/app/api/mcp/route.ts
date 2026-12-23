import { createMcpHandler, type McpAuthenticate, type McpToolDefinition } from '@agent-fabric/core/mcp';
import { authenticateApiKey, type ApiKeyStore } from '@agent-fabric/core/auth';
import { z } from 'zod';
import { ECHO_TOOL_NAME, MCP_TOOL_PREFIX } from '@/lib/capabilities';
import { config, log } from '@/lib/server';

export const dynamic = 'force-dynamic';

/**
 * MCP bearer authentication.
 *
 * Production services replace this store with a DB-backed implementation
 * (`api_keys` table). The template keeps the hook pluggable so the contract
 * (`401` + `WWW-Authenticate: Bearer` on a missing/invalid token) is verified
 * without any seeded keys.
 */
let keyStore: ApiKeyStore | undefined;
export function setApiKeyStore(store: ApiKeyStore): void {
  keyStore = store;
}

const authenticate: McpAuthenticate = async (request) => {
  const result = await authenticateApiKey(request, { service: config.service, store: keyStore });
  if (!result.ok) return null;
  return {
    subject: result.subject ?? result.keyId,
    scopes: result.scopes,
    authMethod: result.authMethod,
    tenantId: result.tenantId,
  };
};

const echo: McpToolDefinition = {
  name: ECHO_TOOL_NAME,
  description: 'Returns the supplied message. Read-only; used to verify the MCP contract.',
  inputSchema: z.object({ message: z.string().min(1).max(500) }).strict(),
  annotations: { readOnlyHint: true, destructiveHint: false },
  handler: (args) => ({ message: args.message, service: config.service }),
};

const handler = createMcpHandler({
  name: config.service,
  version: config.version,
  authenticate,
  toolPrefix: MCP_TOOL_PREFIX,
  tools: [echo],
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
