import http from 'node:http';
import { McpServer, createMcpHandler as createSdkHandler } from '@modelcontextprotocol/server';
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

describe('createMcpClient live messages', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) await closers.pop()!();
  });

  interface Live {
    /** `_meta.progressToken` of the call. */
    token: unknown;
    id: unknown;
    res: http.ServerResponse;
    send(payload: Record<string, unknown>): void;
    progress(progress: number, extra?: Record<string, unknown>): void;
    log(data: unknown): void;
    result(result?: Record<string, unknown>): void;
  }

  interface Fixture {
    url: string;
    calls: Array<{ params: { _meta?: Record<string, unknown> } }>;
    /** Resolves when the response of the latest call is closed. */
    closed: Promise<void>;
  }

  /** A server that keeps the SSE answer of `tools/call` open and writes it step by step. */
  async function liveServer(onCall: (live: Live, attempt: number) => void | Promise<void>): Promise<Fixture> {
    let markClosed!: () => void;
    const fixture: Fixture = { url: '', calls: [], closed: new Promise<void>((resolve) => { markClosed = resolve; }) };
    const server = http.createServer(async (req, res) => {
      const body = req.method === 'POST'
        ? JSON.parse(Buffer.from(await readNodeRequestBody(req)).toString()) as {
          id?: unknown; method?: string; params: { _meta?: Record<string, unknown> };
        }
        : { params: {} };
      const setup = handshake(body);
      if (setup) {
        res.writeHead(setup.status, Object.fromEntries(setup.headers));
        res.end(await setup.text());
        return;
      }
      fixture.calls.push(body);
      res.on('close', markClosed);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const token = body.params._meta?.progressToken;
      const send = (payload: Record<string, unknown>) => {
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n\n`);
      };
      await onCall({
        token,
        id: body.id,
        res,
        send,
        progress: (progress, extra) => send({ method: 'notifications/progress', params: { progressToken: token, progress, ...extra } }),
        log: (data) => send({ method: 'notifications/message', params: { level: 'info', data } }),
        result: (result = { content: [{ type: 'text', text: 'done' }] }) => {
          send({ id: body.id, result });
          res.end();
        },
      }, fixture.calls.length);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    fixture.url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
    return fixture;
  }

  function gate(): { wait: Promise<void>; open: () => void } {
    let open!: () => void;
    const wait = new Promise<void>((resolve) => { open = resolve; });
    return { wait, open };
  }

  const DONE = { content: [{ type: 'text', text: 'done' }] };

  function clientFor(server: Fixture, extra: Record<string, unknown> = {}) {
    return createMcpClient({ url: server.url, egress: 'private', timeoutMs: 5_000, ...extra });
  }

  async function collect(stream: AsyncIterable<unknown>, into: unknown[] = []): Promise<unknown[]> {
    for await (const event of stream) into.push(event);
    return into;
  }

  it('passes messages to onMessage as they come, in order, before the result', async () => {
    const first = gate();
    const server = await liveServer(async (live) => {
      live.progress(1, { total: 2, message: 'half' });
      await first.wait; // the rest is only written once the caller has the first message
      live.log({ step: 2 });
      live.progress(2, { total: 2 });
      live.result();
    });
    const seen: unknown[] = [];
    const result = await clientFor(server).callTool({ name: 'work' }, undefined, {
      onMessage: (message) => { seen.push(message); first.open(); },
    });
    seen.push('result');
    expect(result).toEqual(DONE);
    expect(seen).toEqual([
      { type: 'progress', params: { progress: 1, total: 2, message: 'half' } },
      { type: 'log', params: { level: 'info', data: { step: 2 } } },
      { type: 'progress', params: { progress: 2, total: 2 } },
      'result',
    ]);
  });

  it('gives an async sequence that ends with the result', async () => {
    const first = gate();
    const server = await liveServer(async (live) => {
      live.progress(1);
      await first.wait;
      live.log('second');
      live.result();
    });
    const seen: unknown[] = [];
    for await (const event of clientFor(server).callTool({ name: 'work' }, { stream: true })) {
      seen.push(event);
      first.open();
    }
    expect(seen).toEqual([
      { type: 'progress', params: { progress: 1 } },
      { type: 'log', params: { level: 'info', data: 'second' } },
      { type: 'result', result: DONE },
    ]);
  });

  it('streams only the result when the server answers with plain JSON', async () => {
    const server = await startServer(async (request) => {
      const { id } = await request.json() as { id: number };
      return Response.json({ jsonrpc: '2.0', id, result: DONE });
    });
    closers.push(server.close);
    const client = createMcpClient({ url: server.url, egress: 'private' });
    await expect(collect(client.callTool({ name: 'work' }, undefined, { stream: true })))
      .resolves.toEqual([{ type: 'result', result: DONE }]);
  });

  it('ends a stream with McpToolError after the messages of a failed tool', async () => {
    const server = await liveServer((live) => {
      live.progress(1);
      live.result({ isError: true, content: [{ type: 'text', text: 'tool broke' }] });
    });
    const seen: unknown[] = [];
    const error = await collect(clientFor(server).callTool({ name: 'work' }, { stream: true }), seen)
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(McpToolError);
    expect(seen).toEqual([{ type: 'progress', params: { progress: 1 } }]);
  });

  it('lets the caller abort between messages', async () => {
    const server = await liveServer((live) => live.progress(1));
    const controller = new AbortController();
    const reason = new Error('caller stopped');
    await expect(clientFor(server).callTool({ name: 'work' }, {
      signal: controller.signal,
      onMessage: () => controller.abort(reason),
    })).rejects.toBe(reason);
    await server.closed;
  });

  it('lets the caller abort a stream with its signal', async () => {
    const server = await liveServer((live) => live.progress(1));
    const controller = new AbortController();
    const reason = new Error('caller stopped');
    const run = async () => {
      for await (const event of clientFor(server).callTool({ name: 'work' }, { stream: true, signal: controller.signal })) {
        void event;
        setTimeout(() => controller.abort(reason), 10);
      }
    };
    await expect(run()).rejects.toBe(reason);
    await server.closed;
  });

  it('closes the request when the caller leaves the stream', async () => {
    const server = await liveServer((live) => live.progress(1));
    for await (const event of clientFor(server).callTool({ name: 'work' }, { stream: true })) {
      expect(event.type).toBe('progress');
      break;
    }
    await server.closed;
  });

  it('rejects with the error of a throwing onMessage and closes the request', async () => {
    const server = await liveServer((live) => live.progress(1));
    const failure = new SyntaxError('consumer failed');
    await expect(clientFor(server, { retries: 1 }).callTool({ name: 'work' }, {
      onMessage: () => { throw failure; },
    })).rejects.toBe(failure);
    await server.closed;
    expect(server.calls).toHaveLength(1);
  });

  it('does not lose an error thrown by onMessage when the result is already there', async () => {
    const server = await liveServer((live) => {
      live.res.write([
        { method: 'notifications/progress', params: { progressToken: live.token, progress: 1 } },
        { id: live.id, result: DONE },
      ].map((payload) => `data: ${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n\n`).join(''));
    });
    const failure = new Error('consumer failed');
    await expect(clientFor(server).callTool({ name: 'work' }, undefined, {
      onMessage: () => { throw failure; },
    })).rejects.toBe(failure);
  });

  it('rejects when an async onMessage rejects', async () => {
    const server = await liveServer((live) => live.progress(1));
    const failure = new Error('consumer failed later');
    await expect(clientFor(server).callTool({ name: 'work' }, {
      onMessage: async () => { throw failure; },
    })).rejects.toBe(failure);
    await server.closed;
  });

  it('applies maxResultBytes to the whole stream', async () => {
    const server = await liveServer(async (live) => {
      for (let step = 1; step <= 20 && !live.res.destroyed; step += 1) {
        live.progress(step, { message: 'x'.repeat(100) });
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    });
    const seen: unknown[] = [];
    await expect(collect(clientFor(server, { maxResultBytes: 600, retries: 2 })
      .callTool({ name: 'work' }, { stream: true }), seen))
      .rejects.toMatchObject({ code: 'body_too_large' });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.length).toBeLessThan(6);
    expect(server.calls).toHaveLength(1);
  });

  it('applies timeoutMs to the whole stream although messages keep coming', async () => {
    const server = await liveServer(async (live) => {
      for (let step = 1; !live.res.destroyed; step += 1) {
        live.progress(step);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    });
    const seen: unknown[] = [];
    await expect(clientFor(server, { timeoutMs: 300 }).callTool({ name: 'work' }, {
      onMessage: (message) => { seen.push(message); },
    })).rejects.toThrow(/timed out/i);
    expect(seen.length).toBeGreaterThan(1);
    await server.closed;
  });

  it('rejects when the connection is lost midway, without repeating the call', async () => {
    const received = gate();
    const server = await liveServer(async (live) => {
      live.progress(1);
      await received.wait;
      live.res.destroy();
    });
    const seen: unknown[] = [];
    await expect(clientFor(server, { retries: 2 }).callTool({ name: 'work' }, {
      onMessage: (message) => { seen.push(message); received.open(); },
    })).rejects.toThrow();
    expect(seen).toHaveLength(1);
    expect(server.calls).toHaveLength(1);
  });

  it('rejects when the stream ends without a result', async () => {
    const server = await liveServer((live) => {
      live.progress(1);
      live.res.end();
    });
    const seen: unknown[] = [];
    await expect(collect(clientFor(server).callTool({ name: 'work' }, { stream: true }), seen))
      .rejects.toMatchObject({ name: 'McpProtocolError' });
    expect(seen).toHaveLength(1);
  });

  it('does not repeat a call after a message was passed on', async () => {
    const server = await liveServer((live, attempt) => {
      if (attempt > 1) return live.result();
      live.progress(1);
      live.send({ id: live.id, error: { code: -32022, message: 'Unsupported protocol version', data: { supported: ['2025-03-26'], requested: 'x' } } });
      live.res.end();
    });
    await expect(clientFor(server, { retries: 2 }).callTool({ name: 'work' }, { onMessage: () => {} })).rejects.toThrow();
    expect(server.calls).toHaveLength(1);
  });

  it('still repeats a refused call when no message was passed on', async () => {
    const server = await liveServer((live, attempt) => {
      if (attempt > 1) return live.result();
      live.send({ id: live.id, error: { code: -32022, message: 'Unsupported protocol version', data: { supported: ['2025-03-26'], requested: 'x' } } });
      live.res.end();
    });
    await expect(clientFor(server).callTool({ name: 'work' }, { onMessage: () => {} })).resolves.toEqual(DONE);
    expect(server.calls).toHaveLength(2);
  });

  it('asks for no progress without onMessage or stream', async () => {
    const server = await liveServer((live) => live.result());
    await expect(clientFor(server).callTool({ name: 'work' })).resolves.toEqual(DONE);
    expect(server.calls[0]!.params._meta?.progressToken).toBeUndefined();
  });

  it('receives progress and log messages from the MCP SDK server', async () => {
    const sdk = createSdkHandler(() => {
      const server = new McpServer({ name: 'live', version: '1' }, { capabilities: { logging: {} } });
      server.registerTool('work', {}, async (ctx) => {
        await ctx.mcpReq.notify({
          method: 'notifications/progress',
          params: { progressToken: ctx.mcpReq._meta!.progressToken!, progress: 1 },
        });
        await ctx.mcpReq.log('info', 'halfway');
        return { content: [{ type: 'text', text: 'done' }] };
      });
      return server;
    });
    const http1 = http.createServer(async (req, res) => {
      const body = req.method === 'POST' ? await readNodeRequestBody(req) : undefined;
      const response = await sdk.fetch(new Request(`http://127.0.0.1${req.url}`, {
        method: req.method, headers: req.headers as Record<string, string>, body: body as BodyInit | undefined,
      }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      for await (const chunk of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
      res.end();
    });
    await new Promise<void>((resolve) => http1.listen(0, '127.0.0.1', resolve));
    closers.push(async () => {
      await sdk.close();
      http1.closeAllConnections();
      await new Promise<void>((resolve) => http1.close(() => resolve()));
    });
    const client = createMcpClient({
      url: `http://127.0.0.1:${(http1.address() as { port: number }).port}/mcp`, egress: 'private',
    });
    const events = await collect(client.callTool({ name: 'work' }, { stream: true, logLevel: 'info' }));
    expect(events).toMatchObject([
      { type: 'progress', params: { progress: 1 } },
      { type: 'log', params: { level: 'info', data: 'halfway' } },
      { type: 'result', result: { content: [{ type: 'text', text: 'done' }] } },
    ]);
  });
});

describe('callToolJson', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) await closers.pop()!();
  });

  async function clientAnswering(result: Record<string, unknown>) {
    const server = await startServer(async (request) => {
      const { id } = await request.json() as { id: number };
      return Response.json({ jsonrpc: '2.0', id, result });
    });
    closers.push(server.close);
    return createMcpClient({ url: server.url, egress: 'private' });
  }

  it('returns structuredContent before the text content', async () => {
    const client = await clientAnswering({ content: [{ type: 'text', text: '{"a":2}' }], structuredContent: { a: 1 } });
    await expect(client.callToolJson('t')).resolves.toEqual({ a: 1 });
  });

  it('parses the first text content item', async () => {
    const client = await clientAnswering({
      content: [{ type: 'image' }, { type: 'text', text: '[1,2]' }, { type: 'text', text: 'no' }],
    });
    await expect(client.callToolJson<number[]>('t', { q: 1 })).resolves.toEqual([1, 2]);
  });

  it.each([
    ['no content', {}],
    ['no text item', { content: [{ type: 'image' }] }],
    ['invalid JSON', { content: [{ type: 'text', text: 'private-body-marker' }] }],
  ])('throws McpProtocolError for %s', async (_label, result) => {
    const client = await clientAnswering(result);
    const error = await client.callToolJson('t').catch((err: unknown) => err);
    expect(error).toBeInstanceOf(mcp.McpProtocolError);
    expect(String(error)).not.toContain('private-body-marker');
  });

  it('passes McpToolError through', async () => {
    const client = await clientAnswering({ isError: true, content: [{ type: 'text', text: 'boom' }] });
    await expect(client.callToolJson('t')).rejects.toBeInstanceOf(McpToolError);
  });
});
