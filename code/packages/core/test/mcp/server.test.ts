import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createMcpHandler, type McpAuthContext, type McpToolAuditEvent } from '../../src/mcp/server.js';

const ENDPOINT = 'http://localhost/api/mcp';

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function authFromHeader(request: Request): McpAuthContext | null {
  const header = request.headers.get('authorization');
  if (header === 'Bearer read-token') return { subject: 'user-1', scopes: ['read'], authMethod: 'api_key' };
  if (header === 'Bearer admin-token') return { subject: 'admin-1', scopes: ['read', 'write'], authMethod: 'api_key' };
  return null;
}

function makeHandler(audit: McpToolAuditEvent[] = [], maxOutputChars?: number) {
  return createMcpHandler({
    name: 'af-test',
    version: '9.9.9',
    authenticate: authFromHeader,
    maxOutputChars,
    onAudit: (event) => {
      audit.push(event);
    },
    tools: [
      {
        name: 'lookup',
        description: 'Read-only lookup',
        inputSchema: z.object({ query: z.string().min(1) }).strict(),
        annotations: { readOnlyHint: true, destructiveHint: false },
        scopes: ['read'],
        handler: ({ query }) => ({ query, score: 1 }),
      },
      {
        name: 'delete_all',
        description: 'Destructive operation',
        inputSchema: z.object({ confirm: z.boolean() }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: true },
        scopes: ['write'],
        handler: ({ confirm }) => ({ deleted: confirm }),
      },
      {
        name: 'flood',
        description: 'Returns more output than the budget allows',
        inputSchema: z.object({}).strict(),
        annotations: { readOnlyHint: true, destructiveHint: false },
        handler: () => 'F'.repeat(10_000),
      },
      {
        name: 'explode',
        description: 'Always throws',
        inputSchema: z.object({}).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false },
        handler: () => {
          throw new Error('handler blew up');
        },
      },
    ],
  });
}

async function rpc(
  handler: (request: Request) => Promise<Response>,
  body: Record<string, unknown>,
  token: string | null = 'read-token',
): Promise<{ status: number; body: JsonRpcResponse }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await handler(new Request(ENDPOINT, { method: 'POST', headers, body: JSON.stringify(body) }));
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as JsonRpcResponse) : ({} as JsonRpcResponse) };
}

function toolText(body: JsonRpcResponse): string {
  const result = body.result as { content: { type: string; text: string }[] };
  return result.content[0]!.text;
}

describe('createMcpHandler transport contract', () => {
  it('rejects requests without a bearer token with 401 + WWW-Authenticate', async () => {
    const handler = makeHandler();
    const response = await handler(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    await expect(response.json()).resolves.toMatchObject({ error: 'unauthorized' });
  });

  it('rejects an unknown bearer token with 401', async () => {
    const handler = makeHandler();
    const { status } = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'ping' }, 'wrong-token');
    expect(status).toBe(401);
  });

  it('treats a throwing authenticator as unauthenticated', async () => {
    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: () => {
        throw new Error('introspection down');
      },
      tools: [],
    });
    const response = await handler(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: '{}',
      }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
  });

  it('answers GET and DELETE with 405 + Allow: POST', async () => {
    const handler = makeHandler();
    for (const method of ['GET', 'DELETE', 'PUT', 'PATCH']) {
      const response = await handler(new Request(ENDPOINT, { method }));
      expect(response.status, method).toBe(405);
      expect(response.headers.get('allow'), method).toBe('POST');
    }
  });

  it('rejects non-strict tool schemas at construction time', () => {
    expect(() =>
      createMcpHandler({
        name: 'af-test',
        version: '1.0.0',
        authenticate: authFromHeader,
        tools: [
          {
            name: 'loose',
            description: 'Loose schema',
            // Deliberately not `.strict()`.
            inputSchema: z.object({ a: z.string() }),
            annotations: { readOnlyHint: true, destructiveHint: false },
            handler: () => ({}),
          },
        ],
      }),
    ).toThrow(/strict Zod object/);
  });

  it('rejects duplicate tool names at construction time', () => {
    const tool = {
      name: 'dup',
      description: 'Duplicate',
      inputSchema: z.object({}).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false },
      handler: () => ({}),
    };
    expect(() =>
      createMcpHandler({ name: 'af-test', version: '1.0.0', authenticate: authFromHeader, tools: [tool, tool] }),
    ).toThrow(/Duplicate MCP tool/);
  });
});

describe('createMcpHandler protocol', () => {
  it('handles initialize with server info', async () => {
    const handler = makeHandler();
    const { status, body } = await rpc(handler, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    expect(status).toBe(200);
    const result = body.result as { serverInfo: { name: string; version: string }; capabilities: unknown };
    expect(result.serverInfo).toEqual({ name: 'af-test', version: '9.9.9' });
    expect(result.capabilities).toHaveProperty('tools');
  });

  it('lists tools with annotations and strict JSON schemas', async () => {
    const handler = makeHandler();
    const { body } = await rpc(handler, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const tools = (body.result as { tools: Record<string, unknown>[] }).tools;
    const lookup = tools.find((tool) => tool.name === 'lookup')!;
    expect(lookup.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
    const schema = lookup.inputSchema as { additionalProperties: boolean; required: string[] };
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(['query']);

    const destructive = tools.find((tool) => tool.name === 'delete_all')!;
    expect(destructive.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
  });

  it('calls a tool and returns compact JSON', async () => {
    const handler = makeHandler();
    const { status, body } = await rpc(handler, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'lookup', arguments: { query: 'alpha' } },
    });
    expect(status).toBe(200);
    expect(toolText(body)).toBe('{"query":"alpha","score":1}');
    expect(toolText(body)).not.toContain(' ');
  });

  it('rejects unknown keys in tool arguments (strict schema)', async () => {
    const handler = makeHandler();
    const { body } = await rpc(handler, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'lookup', arguments: { query: 'alpha', extra: true } },
    });
    const result = body.result as { isError: boolean };
    expect(result.isError).toBe(true);
    expect(toolText(body)).toContain('Unrecognized key');
  });

  it('enforces per-tool scopes', async () => {
    const audit: McpToolAuditEvent[] = [];
    const handler = makeHandler(audit);
    const denied = await rpc(handler, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'delete_all', arguments: { confirm: true } },
    });
    const deniedResult = denied.body.result as { isError: boolean };
    expect(deniedResult.isError).toBe(true);
    expect(toolText(denied.body)).toContain('Missing required scope(s): write');
    expect(audit.at(-1)).toMatchObject({ tool: 'delete_all', ok: false, error: 'Missing required scope(s): write' });

    const allowed = await rpc(
      handler,
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'delete_all', arguments: { confirm: true } } },
      'admin-token',
    );
    expect(toolText(allowed.body)).toBe('{"deleted":true}');
    expect(audit.at(-1)).toMatchObject({ tool: 'delete_all', ok: true, subject: 'admin-1' });
  });

  it('truncates oversized output to the maxOutputChars budget', async () => {
    const audit: McpToolAuditEvent[] = [];
    const handler = makeHandler(audit, 256);
    const { body } = await rpc(handler, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'flood', arguments: {} },
    });
    const text = toolText(body);
    expect(text.length).toBeLessThanOrEqual(256);
    const parsed = JSON.parse(text) as { truncated: boolean; note: string; preview: string };
    expect(parsed.truncated).toBe(true);
    expect(parsed.note).toContain('Output truncated');
    expect(parsed.preview.length).toBeGreaterThan(0);
    expect(audit.at(-1)).toMatchObject({ tool: 'flood', ok: true, truncated: true });
  });

  it('reports handler errors as tool errors and audits them', async () => {
    const audit: McpToolAuditEvent[] = [];
    const handler = makeHandler(audit);
    const { body } = await rpc(handler, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'explode', arguments: {} },
    });
    const result = body.result as { isError: boolean };
    expect(result.isError).toBe(true);
    expect(toolText(body)).toBe('handler blew up');
    expect(audit.at(-1)).toMatchObject({ tool: 'explode', ok: false, error: 'handler blew up' });
  });

  it('supports concurrent stateless requests', async () => {
    const handler = makeHandler();
    const calls = Array.from({ length: 5 }, (_, i) =>
      rpc(handler, {
        jsonrpc: '2.0',
        id: 100 + i,
        method: 'tools/call',
        params: { name: 'lookup', arguments: { query: `q${i}` } },
      }),
    );
    const results = await Promise.all(calls);
    expect(results.map((result) => toolText(result.body))).toEqual(
      Array.from({ length: 5 }, (_, i) => `{"query":"q${i}","score":1}`),
    );
  });
});
