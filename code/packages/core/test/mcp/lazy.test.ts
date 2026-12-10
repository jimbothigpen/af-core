import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createLazyMcpGatewayHandler, createMcpHandler } from '../../src/mcp/server.js';

const endpoint = 'http://localhost/api/mcp';
const auth = (request: Request) => request.headers.get('authorization') === 'Bearer ok' ? { subject: 'u', scopes: ['read'], tenantId: 'tenant' } : null;
const tool = (name: string, scopes: readonly string[] = ['read']) => ({
  name,
  description: `${name} summary`,
  inputSchema: z.object({ id: z.string().uuid(), pattern: z.string().regex(/^abcdefghijklmnopqrstuvwxyz0123456789ABCDE$/), nested: z.object({ pattern: z.string().regex(/^abcdefghijklmnopqrstuvwxyz0123456789ABCDE$/) }) }).strict(),
  annotations: { readOnlyHint: true, destructiveHint: false },
  scopes,
  handler: (args: Record<string, unknown>) => ({ id: args.id, name }),
});

async function rpc(handler: (request: Request) => Promise<Response>, body: unknown, suffix = '', headers: Record<string, string> = {}) {
  const response = await handler(new Request(`${endpoint}${suffix}`, { method: 'POST', headers: { authorization: 'Bearer ok', 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) }));
  return JSON.parse(await response.text()) as { result?: { tools?: Array<Record<string, unknown>>; content?: Array<{ text: string }>; isError?: boolean } };
}

const valid = { id: '123e4567-e89b-12d3-a456-426614174000', pattern: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDE', nested: { pattern: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDE' } };

describe('MCP lazy mode', () => {
  it('exposes only meta-tools and filters its index by scope and intersected allow-lists', async () => {
    const handler = createMcpHandler({ name: 'test', version: '1', authenticate: auth, tools: [tool('read'), tool('write', ['write'])] });
    const result = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, '?mode=lazy&tools=read,write', { 'x-mcp-tools': 'read' });
    expect(result.result!.tools!.map((entry) => entry.name)).toEqual(['mcp_describe_tool', 'mcp_call_tool']);
    expect(result.result!.tools![0]!.description).toContain('read:read summary');
    expect(result.result!.tools![0]!.description).not.toContain('write:');
  });

  it('describes authorized tools with trimmed schemas while preserving strict runtime validation', async () => {
    const original = tool('read');
    const handler = createMcpHandler({ name: 'test', version: '1', authenticate: auth, tools: [original] });
    const described = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mcp_describe_tool', arguments: { name: 'read' } } }, '?mode=lazy');
    const schema = JSON.parse(described.result!.content![0]!.text)[0].inputSchema;
    expect(schema.properties.pattern).toBeDefined();
    expect(schema.properties.pattern.pattern).toBeUndefined();
    expect(schema.properties.nested.properties.pattern.pattern).toBeUndefined();
    await expect(rpc(handler, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp_call_tool', arguments: { name: 'read', arguments: { ...valid, id: 'nope' } } } }, '?mode=lazy')).resolves.toMatchObject({ result: { isError: true } });
    expect((original.inputSchema as z.ZodType).safeParse(valid).success).toBe(true);
  });

  it('forbids direct lazy calls, unknown describe input, and unlisted calls', async () => {
    const handler = createMcpHandler({ name: 'test', version: '1', authenticate: auth, tools: [tool('read')] });
    for (const params of [
      { name: 'read', arguments: valid },
      { name: 'mcp_describe_tool', arguments: { name: 'read', extra: true } },
      { name: 'mcp_call_tool', arguments: { name: 'read', arguments: valid } },
    ]) {
      const result = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'tools/call', params }, '?mode=lazy&tools=other');
      expect(result.result!.isError).toBe(true);
    }
  });

  it('keeps eager scope listing compatible unless an allow-list is supplied', async () => {
    const handler = createMcpHandler({ name: 'test', version: '1', authenticate: auth, tools: [tool('read'), tool('write', ['write'])] });
    const eager = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(eager.result!.tools!.map((entry) => entry.name)).toEqual(['read', 'write']);
    const filtered = await rpc(handler, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, '?tools=read');
    expect(filtered.result!.tools!.map((entry) => entry.name)).toEqual(['read']);
  });

  it('preserves eager wire shape: draft-07 schema, execution hint, listChanged and SDK error text', async () => {
    const handler = createMcpHandler({ name: 'test', version: '1', authenticate: auth, tools: [tool('read')] });
    const init = await rpc(handler, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } },
    } as never);
    expect((init.result as unknown as { capabilities: { tools: { listChanged: boolean } } }).capabilities.tools.listChanged).toBe(true);

    const listed = await rpc(handler, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const entry = listed.result!.tools![0] as Record<string, any>;
    expect(entry.inputSchema.$schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(entry.execution).toEqual({ taskSupport: 'forbidden' });

    const bad = await rpc(handler, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read', arguments: { ...valid, id: 'nope' } } });
    expect(bad.result!.content![0]!.text).toBe(
      'MCP error -32602: Input validation error: Invalid arguments for tool read: Invalid UUID at id',
    );
    const missing = await rpc(handler, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'zzz', arguments: {} } });
    expect(missing.result!.content![0]!.text).toBe('MCP error -32602: Tool zzz not found');
  });

  it('dispatches serialized dynamic catalogs without Zod conversion', async () => {
    const calls: unknown[] = [];
    const handler = createLazyMcpGatewayHandler({
      name: 'gateway', version: '1', authenticate: auth,
      catalog: () => [{ name: 'downstream', description: 'dynamic', inputSchema: { type: 'object', properties: { pattern: { type: 'string', pattern: '^.{40}$' } } }, scopes: ['read'] }],
      dispatch: (name, args, context) => { calls.push({ name, args, tenant: context.tenantId }); return { ok: true }; },
    });
    const result = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mcp_call_tool', arguments: { name: 'downstream', arguments: { x: 1 } } } }, '?mode=lazy');
    expect(result.result!.isError).toBeUndefined();
    expect(calls).toEqual([{ name: 'downstream', args: { x: 1 }, tenant: 'tenant' }]);
  });
});
