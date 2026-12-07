import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createMcpHandler,
  type McpAuthContext,
  type McpToolAuditEvent,
  type McpToolContext,
} from '../../src/mcp/server.js';

const ENDPOINT = 'http://localhost/api/mcp';

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: Record<string, unknown>;
}

function authFromHeader(request: Request): McpAuthContext | null {
  const header = request.headers.get('authorization');
  if (header === 'Bearer tenant-token') {
    return { subject: 'user-1', scopes: ['read'], authMethod: 'api_key', tenantId: 'acme' };
  }
  if (header === 'Bearer default-token') {
    return { subject: 'user-2', scopes: ['read'], authMethod: 'api_key' };
  }
  return null;
}

async function callTool(
  handler: (request: Request) => Promise<Response>,
  token: string,
): Promise<JsonRpcResponse> {
  const response = await handler(
    new Request(ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'whoami', arguments: {} },
      }),
    }),
  );
  const text = await response.text();
  return text ? (JSON.parse(text) as JsonRpcResponse) : ({} as JsonRpcResponse);
}

describe('MCP tenant propagation', () => {
  it('passes the authenticated tenant into the tool context and audit', async () => {
    const contexts: McpToolContext[] = [];
    const audit: McpToolAuditEvent[] = [];
    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: authFromHeader,
      onAudit: (event) => {
        audit.push(event);
      },
      tools: [
        {
          name: 'whoami',
          description: 'Returns the caller tenant',
          inputSchema: z.object({}).strict(),
          annotations: { readOnlyHint: true, destructiveHint: false },
          handler: (_args, context) => {
            contexts.push(context);
            return { tenantId: context.tenantId };
          },
        },
      ],
    });

    const body = await callTool(handler, 'tenant-token');
    const result = body.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(result.content[0]!.text)).toEqual({ tenantId: 'acme' });
    expect(contexts[0]?.tenantId).toBe('acme');
    expect(contexts[0]?.auth.tenantId).toBe('acme');
    expect(audit[0]?.tenantId).toBe('acme');
  });

  it('defaults the tenant to "default" when the actor has none', async () => {
    const contexts: McpToolContext[] = [];
    const audit: McpToolAuditEvent[] = [];
    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: authFromHeader,
      onAudit: (event) => {
        audit.push(event);
      },
      tools: [
        {
          name: 'whoami',
          description: 'Returns the caller tenant',
          inputSchema: z.object({}).strict(),
          annotations: { readOnlyHint: true, destructiveHint: false },
          handler: (_args, context) => {
            contexts.push(context);
            return { tenantId: context.tenantId };
          },
        },
      ],
    });

    const body = await callTool(handler, 'default-token');
    const result = body.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(result.content[0]!.text)).toEqual({ tenantId: 'default' });
    expect(contexts[0]?.tenantId).toBe('default');
    expect(audit[0]?.tenantId).toBe('default');
  });

  it('includes the tenant in audit records for denied tool calls', async () => {
    const audit: McpToolAuditEvent[] = [];
    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: authFromHeader,
      onAudit: (event) => {
        audit.push(event);
      },
      tools: [
        {
          name: 'whoami',
          description: 'Scoped tool',
          inputSchema: z.object({}).strict(),
          annotations: { readOnlyHint: true, destructiveHint: false },
          scopes: ['write'],
          handler: () => ({}),
        },
      ],
    });

    await callTool(handler, 'tenant-token');
    expect(audit[0]?.ok).toBe(false);
    expect(audit[0]?.tenantId).toBe('acme');
  });
});