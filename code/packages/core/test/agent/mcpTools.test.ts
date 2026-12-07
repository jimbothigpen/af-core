import { describe, expect, it } from 'vitest';
import { loadMcpTools } from '../../src/agent/mcpTools.js';
import type { McpToolClient } from '../../src/agent/types.js';

function fakeClient(overrides: Partial<McpToolClient> = {}): McpToolClient {
  return {
    listTools: async () => ({
      tools: [
        { name: 'lookup', description: 'Look something up', inputSchema: { type: 'object' } },
        { name: 'write', description: 'Write a record' },
        { name: 'undocumented' },
      ],
    }),
    callTool: async ({ name, arguments: args }) => ({
      content: [{ type: 'text', text: JSON.stringify({ tool: name, args }) }],
    }),
    ...overrides,
  };
}

describe('loadMcpTools', () => {
  it('adapts MCP tools into agent tools with a prefix', async () => {
    const tools = await loadMcpTools(fakeClient(), { prefix: 'mcp__' });
    expect(tools.map((tool) => tool.name)).toEqual(['mcp__lookup', 'mcp__write', 'mcp__undocumented']);
    expect(tools[0]!.description).toBe('Look something up');
    expect(tools[2]!.description).toBe('MCP tool undocumented');
  });

  it('filters by an include allow-list', async () => {
    const tools = await loadMcpTools(fakeClient(), { include: ['write'] });
    expect(tools.map((tool) => tool.name)).toEqual(['write']);
  });

  it('executes a tool and extracts text content', async () => {
    const tools = await loadMcpTools(fakeClient());
    const lookup = tools.find((tool) => tool.name === 'lookup')!;
    const output = await lookup.execute({ q: 'x' }, { signal: new AbortController().signal, step: 0, toolCallId: 'c1', tenantId: 'default' });
    expect(output).toBe('{"tool":"lookup","args":{"q":"x"}}');
  });

  it('prefers structuredContent over text', async () => {
    const client = fakeClient({
      callTool: async () => ({ structuredContent: { answer: 42 }, content: [{ type: 'text', text: 'ignored' }] }),
    });
    const tools = await loadMcpTools(client);
    const output = await tools[0]!.execute({}, { signal: new AbortController().signal, step: 0, toolCallId: 'c1', tenantId: 'default' });
    expect(output).toEqual({ answer: 42 });
  });

  it('throws when the MCP server returns an error result', async () => {
    const client = fakeClient({
      callTool: async () => ({ isError: true, content: [{ type: 'text', text: 'boom' }] }),
    });
    const tools = await loadMcpTools(client);
    await expect(
      tools[0]!.execute({}, { signal: new AbortController().signal, step: 0, toolCallId: 'c1', tenantId: 'default' }),
    ).rejects.toThrow('boom');
  });

  it('reports failures through onError', async () => {
    const errors: string[] = [];
    const client = fakeClient({
      callTool: async () => {
        throw new Error('network down');
      },
    });
    const tools = await loadMcpTools(client, { onError: (error) => errors.push(error.message) });
    await expect(
      tools[0]!.execute({}, { signal: new AbortController().signal, step: 0, toolCallId: 'c1', tenantId: 'default' }),
    ).rejects.toThrow('network down');
    expect(errors).toEqual(['network down']);
  });
});