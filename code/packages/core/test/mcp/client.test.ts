import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { loadMcpTools } from '../../src/agent/mcpTools.js';
import { createMcpClient, createMcpHandler, McpToolError } from '../../src/mcp/index.js';
import { PublicError } from '../../src/ops/errors.js';
import * as mcp from '../../src/mcp/index.js';

const TOKEN = 'test-mcp-token';

async function readNodeRequestBody(req: http.IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function handshake(body: { id?: unknown; method?: string }): Response | undefined {
  if (body.method === 'server/discover') {
    return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } });
  }
  if (body.method === 'initialize') {
    return Response.json({ jsonrpc: '2.0', id: body.id, result: {
      protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' },
    } });
  }
  if (body.method === 'notifications/initialized' || body.method === undefined) return new Response(null, { status: 202 });
  return undefined;
}

async function startServer(
  handler: (request: Request) => Promise<Response>,
  mockHandshake = true,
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
    const setupResponse = mockHandshake
      ? handshake(method === 'POST' ? await webRequest.clone().json() as { id?: unknown; method?: string } : {})
      : undefined;
    const webResponse = setupResponse ?? await handler(webRequest);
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

  it.each([
    { maxPages: 2 },
    { maxTools: 2 },
  ])('bounds unique pagination with %j', async (limits) => {
    let requests = 0;
    const server = await startServer(async (request) => {
      const { id } = await request.json() as { id: number };
      requests += 1;
      return Response.json({ jsonrpc: '2.0', id, result: {
        tools: [{ name: `tool-${requests}`, inputSchema: { type: 'object' } }],
        ...(requests < 5 ? { nextCursor: `cursor-${requests}` } : {}),
      } });
    });
    closers.push(server.close);
    const client = createMcpClient({ url: server.url, egress: 'private', ...limits });
    await expect(client.listTools()).rejects.toThrow(/maxPages|maxTools/);
    expect(requests).toBeLessThanOrEqual(3);
  });

  it('returns and closes a live SSE stream immediately after its response', async () => {
    let closed = false;
    const server = http.createServer(async (req, res) => {
      const body = req.method === 'POST'
        ? JSON.parse(Buffer.from(await readNodeRequestBody(req)).toString()) as { id?: unknown; method?: string }
        : {};
      const setupResponse = handshake(body);
      if (setupResponse) {
        res.writeHead(setupResponse.status, Object.fromEntries(setupResponse.headers));
        res.end(await setupResponse.text());
        return;
      }
      const { id } = body;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.on('close', () => { closed = true; });
      res.write(': keepalive\n\n');
      res.write('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n');
      const event = `data: ${JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [] } })}\r\n\r\n`;
      res.write(event.slice(0, 15));
      res.write(event.slice(15));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const client = createMcpClient({ url, egress: 'private', timeoutMs: 300 });
    await expect(client.listTools()).resolves.toEqual({ tools: [] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(true);
  });

  it.each(['application/json', 'text/event-stream'])('rejects mismatched response ids in %s', async (contentType) => {
    const server = await startServer(async () => {
      const payload = JSON.stringify({ jsonrpc: '2.0', id: 999, result: { tools: [] } });
      return new Response(contentType === 'text/event-stream' ? `data: ${payload}\n\n` : payload,
        { headers: { 'content-type': contentType } });
    });
    closers.push(server.close);
    await expect(createMcpClient({ url: server.url, egress: 'private' }).listTools())
      .rejects.toThrow(/response id.*match/i);
  });

  it.each([
    'null', 'false', '42', '[]', '"private-body-marker"', '<html>private-body-marker</html>',
    '{"jsonrpc":"2.0","id":1,"result":null}',
    '{"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":{}}}',
  ])('uses a public protocol error for malformed response %s', async (body) => {
    const server = await startServer(async () => new Response(body, { headers: { 'content-type': 'application/json' } }));
    closers.push(server.close);
    const error = await createMcpClient({ url: server.url, egress: 'private' })
      .callTool({ name: 'test' }).catch((err: unknown) => err);
    expect(error).toMatchObject({ name: 'McpProtocolError' });
    expect(mcp).toHaveProperty('McpProtocolError');
    expect(String(error)).not.toContain('private-body-marker');
  });

  it.each([502, 504])('never retries tools/call after HTTP %s', async (status) => {
    let requests = 0;
    const server = await startServer(async () => {
      requests += 1;
      return new Response('', { status });
    });
    closers.push(server.close);
    await expect(createMcpClient({ url: server.url, egress: 'private', retries: 1 })
      .callTool({ name: 'test' })).rejects.toThrow(`HTTP ${status}`);
    expect(requests).toBe(1);
  });

  it('never retries tools/call after timeout', async () => {
    let requests = 0;
    const server = await startServer(async () => {
      requests += 1;
      await new Promise((resolve) => setTimeout(resolve, 100));
      return Response.json({ jsonrpc: '2.0', id: 1, result: {} });
    });
    closers.push(server.close);
    await expect(createMcpClient({ url: server.url, egress: 'private', retries: 1, timeoutMs: 30 })
      .callTool({ name: 'test' })).rejects.toThrow(/timed out/i);
    expect(requests).toBe(1);
  });

  it.each([429, 503])('retries tools/call after HTTP %s', async (status) => {
    let requests = 0;
    const server = await startServer(async (request) => {
      const { id } = await request.json() as { id: number };
      requests += 1;
      return requests === 1 ? new Response('', { status, headers: { 'retry-after': '0' } })
        : Response.json({ jsonrpc: '2.0', id, result: { content: [] } });
    });
    closers.push(server.close);
    await expect(createMcpClient({ url: server.url, egress: 'private', retries: 1 })
      .callTool({ name: 'test' })).resolves.toEqual({ content: [] });
    expect(requests).toBe(2);
  });

  it.each([502, 504])('retains tools/list retry after HTTP %s', async (status) => {
    let requests = 0;
    const server = await startServer(async (request) => {
      const { id } = await request.json() as { id: number };
      requests += 1;
      return requests === 1 ? new Response('', { status, headers: { 'retry-after': '0' } })
        : Response.json({ jsonrpc: '2.0', id, result: { tools: [] } });
    });
    closers.push(server.close);
    await expect(createMcpClient({ url: server.url, egress: 'private', retries: 1 })
      .listTools()).resolves.toEqual({ tools: [] });
    expect(requests).toBe(2);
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
        ? { ...payload.result, tools: allTools.slice(mid) }
        : { ...payload.result, tools: allTools.slice(0, mid), nextCursor: 'page-2' };
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: page }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const server = await startServer(paginatedHandler, false);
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
    const server = await startServer(makeCoreMcpHandler(), false);
    closers.push(server.close);

    const client = createMcpClient({ url: server.url, token: TOKEN, egress: 'private' });
    await expect(client.callTool({ name: 'fail_tool', arguments: {} })).rejects.toBeInstanceOf(McpToolError);
    await expect(client.callTool({ name: 'fail_tool', arguments: {} })).rejects.toThrow('tool failed cleanly');
  });

  it('rejects results exceeding maxResultBytes', async () => {
    const server = await startServer(makeCoreMcpHandler(), false);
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
    const server = await startServer(makeCoreMcpHandler(), false);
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
    const server = await startServer(makeCoreMcpHandler(), false);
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
    const server = await startServer(makeCoreMcpHandler(), false);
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

  it('skips server-initiated SSE JSON-RPC messages that have a method property before the response', async () => {
    const server = await startServer(async (request) => {
      const body = (await request.json()) as { id?: unknown; method?: string };
      const ssePayload = [
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'ping' })}\n\n`,
        `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`,
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [] } })}\n\n`,
      ].join('');
      return new Response(ssePayload, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    closers.push(server.close);

    const client = createMcpClient({ url: server.url, egress: 'private' });
    await expect(client.listTools()).resolves.toEqual({ tools: [] });
  });

  it('asks a token function before every request', async () => {
    const seenAuth: Array<string | null> = [];
    const server = await startServer(async (request) => {
      seenAuth.push(request.headers.get('authorization'));
      const { id, method } = (await request.json()) as { id: number; method: string };
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: method === 'tools/list' ? { tools: [] } : { content: [{ type: 'text', text: 'ok' }] },
      });
    });
    closers.push(server.close);

    let tokenCalls = 0;
    const client = createMcpClient({
      url: server.url,
      egress: 'private',
      token: async () => {
        tokenCalls += 1;
        return `token-${tokenCalls}`;
      },
    });

    await expect(client.listTools()).resolves.toEqual({ tools: [] });
    const callsAfterFirst = tokenCalls;
    expect(callsAfterFirst).toBeGreaterThanOrEqual(2);

    await expect(client.callTool({ name: 'ping' })).resolves.toEqual({
      content: [{ type: 'text', text: 'ok' }],
    });
    expect(tokenCalls).toBe(callsAfterFirst + 1);
    expect(seenAuth).toEqual([`Bearer token-${callsAfterFirst}`, `Bearer token-${tokenCalls}`]);
  });

  it('uses the updated key when token changes between two calls', async () => {
    let activeToken = 'key-v1';
    const seenAuth: Array<string | null> = [];
    const server = await startServer(async (request) => {
      const auth = request.headers.get('authorization');
      seenAuth.push(auth);
      if (auth !== `Bearer ${activeToken}`) {
        return new Response('', { status: 401 });
      }
      const { id, method } = (await request.json()) as { id: number; method: string };
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: method === 'tools/list' ? { tools: [] } : { content: [{ type: 'text', text: 'ok' }] },
      });
    });
    closers.push(server.close);

    let clientToken = 'key-v1';
    const client = createMcpClient({
      url: server.url,
      egress: 'private',
      token: () => clientToken,
    });

    await expect(client.listTools()).resolves.toEqual({ tools: [] });

    activeToken = 'key-v2';
    clientToken = 'key-v2';
    await expect(client.callTool({ name: 'ping' })).resolves.toEqual({
      content: [{ type: 'text', text: 'ok' }],
    });
    expect(seenAuth).toEqual(['Bearer key-v1', 'Bearer key-v2']);
  });

  it('repeats a call once after 401 when the token function returns a new key', async () => {
    const seenAuth: Array<string | null> = [];
    let currentToken = 'stale-key';
    const server = await startServer(async (request) => {
      const auth = request.headers.get('authorization');
      seenAuth.push(auth);
      if (auth !== 'Bearer fresh-key') {
        currentToken = 'fresh-key';
        return new Response('', { status: 401 });
      }
      const { id } = (await request.json()) as { id: number };
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: 'ok' }] },
      });
    });
    closers.push(server.close);

    const client = createMcpClient({
      url: server.url,
      egress: 'private',
      token: async () => currentToken,
    });

    await expect(client.callTool({ name: 'ping' })).resolves.toEqual({
      content: [{ type: 'text', text: 'ok' }],
    });
    expect(seenAuth).toEqual(['Bearer stale-key', 'Bearer fresh-key']);

    // If the repeated request also returns 401, do not repeat a second time.
    seenAuth.length = 0;
    const always401Client = createMcpClient({
      url: server.url,
      egress: 'private',
      token: () => `wrong-${seenAuth.length + 1}`,
    });
    await expect(always401Client.callTool({ name: 'ping' })).rejects.toThrow('HTTP 401');
    expect(seenAuth).toEqual(['Bearer wrong-1', 'Bearer wrong-2']);
  });

  it('does not repeat after 401 when the token function returns the same key', async () => {
    const seenAuth: Array<string | null> = [];
    const server = await startServer(async (request) => {
      seenAuth.push(request.headers.get('authorization'));
      return new Response('', { status: 401 });
    });
    closers.push(server.close);

    let tokenCalls = 0;
    const client = createMcpClient({
      url: server.url,
      egress: 'private',
      token: () => {
        tokenCalls += 1;
        return 'same-key';
      },
    });

    await expect(client.callTool({ name: 'ping' })).rejects.toThrow('HTTP 401');
    expect(seenAuth).toEqual(['Bearer same-key']);
    expect(tokenCalls).toBeGreaterThanOrEqual(2);
  });
});
