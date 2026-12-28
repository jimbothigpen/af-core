import { createInMemoryApiKeyStore, generateApiKey } from '@agent-fabric/core/auth';
import { describe, expect, it } from 'vitest';
import { POST, setApiKeyStore } from '../src/app/api/mcp/route';
import { MCP_TOOL_PREFIX, TEMPLATE_MCP_TOOLS } from '../src/lib/capabilities';
import { config } from '../src/lib/server';

const generated = generateApiKey('af-template');
setApiKeyStore(createInMemoryApiKeyStore([
  { id: 'k1', keyHash: generated.hash, keyPrefix: generated.prefix, grants: ['template:mcp:invoke'] },
]));

async function rpc(method: string, params: unknown = {}) {
  const response = await POST(new Request('http://localhost/api/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${generated.key}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }));
  return (await response.json()) as { result: { tools?: Array<{ name: string }>; content?: Array<{ text: string }> } };
}

describe('template MCP tool names', () => {
  it('derives the prefix from the service name', () => {
    expect(MCP_TOOL_PREFIX).toBe(config.service.replace(/^af-/, ''));
    expect(MCP_TOOL_PREFIX).toBe('template');
  });

  it('lists only prefixed tools, matching the advertised capabilities', async () => {
    const tools = (await rpc('tools/list')).result.tools as Array<{
      name: string;
      annotations?: { idempotentHint?: boolean };
    }>;
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(['template_echo', 'template_example_create']);
    expect(TEMPLATE_MCP_TOOLS.map((tool) => tool.name)).toEqual(names);
    expect(tools.find((t) => t.name === 'template_echo')?.annotations?.idempotentHint).toBe(true);
    expect(tools.find((t) => t.name === 'template_example_create')?.annotations?.idempotentHint).toBe(false);
  });

  it('calls the example tool', async () => {
    const result = await rpc('tools/call', { name: 'template_echo', arguments: { message: 'hi' } });
    expect(result.result.content![0]!.text).toContain('"message":"hi"');
  });
});
