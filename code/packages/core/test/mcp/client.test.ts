import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { loadMcpTools } from '../../src/agent/mcpTools.js';
import { createMcpClient, createMcpHandler, McpToolError } from '../../src/mcp/index.js';
import { PublicError } from '../../src/ops/errors.js';

const TOKEN = 'test-mcp-token';

async function readNodeRequestBody(req: http.IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function startServer(
  handler: (request: Request) => Promise<Response>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const url = new URL(req.url ?? '/', origin).toString();
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const v of value) headers.append(key, v);
      } else {
        headers.set(key, value);
      }
    }
    const method = req.method ?? 'GET';
    const body = method === 'GET' || method === 'HEAD' ? undefined : await readNodeRequestBody(req);
    const webRequest = new Request(url, {
      method,
      headers,
      body: body as BodyInit | undefined,
    });
    const webResponse = await handler(webRequest);
    res.statusCode = webResponse.status;
    webResponse.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });
    const responseBody = new Uint8Array(await webResponse.arrayBuffer());
    res.end(responseBody);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/api/mcp`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function makeCoreMcpHandler() {
  return createMcpHandler({
    name: 'af-core-test',
    version: '1.0.0',
    authenticate: (req) => {
      if (req.headers.get('authorization') === `Bearer ${TOKEN}`) {
        return { subject: 'tester', scopes: ['read', 'write'], authMethod: 'api_key' };
      }
      return null;
    },
    tools: [
      {
        name: 'echo_values',
        description: 'Echoes arguments unchanged',
        inputSchema: z.object({
          flag: z.boolean().optional(),
          nothing: z.null().optional(),
          empty: z.string().optional(),
          zero: z.number().optional(),
          list: z.array(z.unknown()).optional(),
        }).strict(),
        annotations: { readOnlyHint: true, destructiveHint: false },
        handler: (args) => args,
      },
      {
        name: 'return_false',
        description: 'Returns false',
        inputSchema: z.object({}).strict(),
        annotations: { readOnlyHint: true, destructiveHint: false },
        handler: () => false,
      },
      {
        name: 'return_null',
        description: 'Returns null',
        inputSchema: z.object({}).strict(),
        annotations: { readOnlyHint: true, destructiveHint: false },
        handler: () => null,
      },
      {
        name: 'return_empty',
        description: 'Returns empty string',
        inputSchema: z.object({}).strict(),
        annotations: { readOnlyHint: true, destructiveHint: false },
        handler: () => '',
      },
      {
        name: 'fail_tool',
        description: 'Throws a PublicError',
        inputSchema: z.object({}).strict(),
        annotations: { readOnlyHint: true, destructiveHint: false },
        handler: () => {
          throw new PublicError(500, 'tool_boom', 'tool failed cleanly');
        },
      },
      {
        name: 'large_tool',
        description: 'Returns a large payload',
        inputSchema: z.object({}).strict(),
        annotations: { readOnlyHint: true, destructiveHint: false },
        handler: () => 'X'.repeat(4096),
      },
      {
        name: 'slow_tool',
        description: 'Delays before responding',
        inputSchema: z.object({ delayMs: z.number().int().nonnegative() }).strict(),
        annotations: { readOnlyHint: true, destructiveHint: false },
        handler: async ({ delayMs }) => {
          await new Promise((resolve) => setTimeout(resolve, Number(delayMs)));
          return { ok: true };
        },
      },
    ],
  });
}

describe('createMcpClient', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop()!;
      await close();
    }
  });

  it('reads all pages from tools/list', async () => {
    const coreHandler = makeCoreMcpHandler();
    const paginatedHandler = async (request: Request): Promise<Response> => {
      const cloned = request.clone();
      const body = (await cloned.json()) as { id?: unknown; method?: string; params?: { cursor?: string } };
      if (body.method !== 'tools/list') {
        return coreHandler(request);
      }
      const fullResponse = await coreHandler(request);
      const payload = (await fullResponse.json()) as {
        jsonrpc: '2.0';
        id: unknown;
        result: { tools: Array<{ name: string }> };
      };
      const allTools = payload.result.tools;
      const mid = Math.ceil(allTools.length / 2);
      const page = body.params?.cursor === 'page-2'
        ? { tools: allTools.slice(mid) }
        : { tools: allTools.slice(0, mid), nextCursor: 'page-2' };
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: page }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const server = await startServer(paginatedHandler);
    closers.push(server.close);

    const client = createMcpClient({ url: server.url, token: TOKEN, egress: 'private' });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      'echo_values',
      'return_false',
      'return_null',
      'return_empty',
      'fail_tool',
      'large_tool',
      'slow_tool',
    ]);
  });

  it('throws McpToolError when the server returns isError: true', async () => {
    const server = await startServer(makeCoreMcpHandler());
    closers.push(server.close);

    const client = createMcpClient({ url: server.url, token: TOKEN, egress: 'private' });
    await expect(client.callTool({ name: 'fail_tool', arguments: {} })).rejects.toBeInstanceOf(McpToolError);
    await expect(client.callTool({ name: 'fail_tool', arguments: {} })).rejects.toThrow('tool failed cleanly');
  });

  it('rejects results exceeding maxResultBytes', async () => {
    const server = await startServer(makeCoreMcpHandler());
    closers.push(server.close);

    const client = createMcpClient({
      url: server.url,
      token: TOKEN,
      egress: 'private',
      maxResultBytes: 256,
    });
    await expect(client.callTool({ name: 'large_tool', arguments: {} })).rejects.toThrow(/exceeded|too large|256/i);
  });

  it('times out when the server exceeds timeoutMs', async () => {
    const server = await startServer(makeCoreMcpHandler());
    closers.push(server.close);

    const client = createMcpClient({
      url: server.url,
      token: TOKEN,
      egress: 'private',
      timeoutMs: 50,
    });
    await expect(client.callTool({ name: 'slow_tool', arguments: { delayMs: 250 } })).rejects.toThrow(/timed out/i);
  });

  it('preserves false, null, and empty values unchanged', async () => {
    const server = await startServer(makeCoreMcpHandler());
    closers.push(server.close);

    const client = createMcpClient({ url: server.url, token: TOKEN, egress: 'private' });

    const falseRes = await client.callTool({ name: 'return_false', arguments: {} });
    expect(falseRes.content).toEqual([{ type: 'text', text: 'false' }]);

    const nullRes = await client.callTool({ name: 'return_null', arguments: {} });
    expect(nullRes.content).toEqual([{ type: 'text', text: 'null' }]);

    const emptyRes = await client.callTool({ name: 'return_empty', arguments: {} });
    expect(emptyRes.content).toEqual([{ type: 'text', text: '' }]);

    const echoRes = await client.callTool({
      name: 'echo_values',
      arguments: { flag: false, nothing: null, empty: '', zero: 0, list: [] },
    });
    expect(echoRes.content).toEqual([
      {
        type: 'text',
        text: JSON.stringify({ flag: false, nothing: null, empty: '', zero: 0, list: [] }),
      },
    ]);
  });

  it('works with loadMcpTools', async () => {
    const server = await startServer(makeCoreMcpHandler());
    closers.push(server.close);

    const client = createMcpClient({ url: server.url, token: TOKEN, egress: 'private' });
    const tools = await loadMcpTools(client, { prefix: 'core__' });
    const echo = tools.find((tool) => tool.name === 'core__echo_values');
    expect(echo).toBeDefined();

    const output = await echo!.execute(
      { flag: false, empty: '' },
      { signal: new AbortController().signal, step: 0, toolCallId: 'call-1', tenantId: 'default' },
    );
    expect(output).toBe('{"flag":false,"empty":""}');
  });
});
