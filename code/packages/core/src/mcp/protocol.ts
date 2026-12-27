import { AsyncLocalStorage } from 'node:async_hooks';
import { createMcpHandler, type AuthInfo, type McpServer } from '@modelcontextprotocol/server';
import type { McpAuthContext } from './server.js';

export const DEFAULT_MCP_LIST_TTL_MS = 60_000;

interface RequestContext {
  auth: McpAuthContext;
  authInfo: AuthInfo;
  request: Request;
  legacy: boolean;
  factoryFailure?: { error: unknown };
}

export function createAuthenticatedMcpProtocol(
  factory: (auth: McpAuthContext, request: Request) => McpServer | Promise<McpServer>,
  options: { maxSubscriptions?: number; maxBodyBytes?: number },
): (request: Request, auth: McpAuthContext) => Promise<Response> {
  const requests = new AsyncLocalStorage<RequestContext>();
  const maxRequestBodySize = options.maxBodyBytes === 0 || options.maxBodyBytes === Number.POSITIVE_INFINITY
    ? Number.MAX_SAFE_INTEGER
    : options.maxBodyBytes;
  const handler = createMcpHandler(async (context) => {
    const state = requests.getStore();
    if (!state || context.authInfo !== state.authInfo) throw new Error('Missing MCP authentication context');
    state.legacy = context.era === 'legacy';
    try {
      return await factory(state.auth, state.request);
    } catch (error) {
      state.factoryFailure = { error };
      throw error;
    }
  }, {
    legacy: 'stateless',
    maxSubscriptions: options.maxSubscriptions,
    ...(maxRequestBodySize !== undefined ? { maxRequestBodySize } : {}),
  });

  return async (request, auth) => {
    const authInfo: AuthInfo = {
      token: '',
      clientId: auth.subject ?? 'anonymous',
      scopes: auth.scopes,
      extra: { authMethod: auth.authMethod, tenantId: auth.tenantId },
    };
    const state: RequestContext = { auth, authInfo, request, legacy: false };
    return requests.run(state, async () => {
      const response = await handler.fetch(request, { authInfo });
      if (state.factoryFailure) throw state.factoryFailure.error;
      if (!state.legacy || !response.headers.get('content-type')?.startsWith('text/event-stream')) return response;
      const frames = (await response.text()).split(/\r?\n\r?\n/);
      const results: string[] = [];
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        const message = JSON.parse(data) as { result?: unknown; error?: unknown };
        if ('result' in message || 'error' in message) results.push(data);
      }
      const headers = new Headers(response.headers);
      headers.set('content-type', 'application/json');
      headers.delete('content-length');
      headers.delete('connection');
      headers.delete('x-accel-buffering');
      headers.delete('cache-control');
      const result = results.length > 1 ? `[${results.join(',')}]` : results[0] ?? null;
      return new Response(result, { status: response.status, statusText: response.statusText, headers });
    });
  };
}
