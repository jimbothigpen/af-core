import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  McpServer as V1McpServer,
} from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  WebStandardStreamableHTTPServerTransport as V1HttpTransport,
} from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  createMcpHandler,
  inputRequired,
  McpServer as V2McpServer,
} from '@modelcontextprotocol/server';
import { createMcpClient, McpProtocolError } from '../../src/mcp/index.js';

const ECHO = 'echo';
const SLOW = 'slow';
const LARGE = 'large';
const NEEDS_INPUT = 'needs_input';

let inputToolCalls = 0;

function makeV1Server(): V1McpServer {
  const server = new V1McpServer({ name: 'af-v1', version: '1.0.0' });
  server.registerTool(
    ECHO,
    { description: 'Echo text', inputSchema: { text: z.string() } },
    async ({ text }) => ({ content: [{ type: 'text', text: `v1:${text}` }] }),
  );
  server.registerTool(
    SLOW,
    { description: 'Delay', inputSchema: { delayMs: z.number() } },
    async ({ delayMs }) => {
      await new Promise((resolve) => setTimeout(resolve, Number(delayMs)));
      return { content: [{ type: 'text', text: 'v1:slow' }] };
    },
  );
  server.registerTool(
    LARGE,
    { description: 'Large payload', inputSchema: {} },
    async () => ({ content: [{ type: 'text', text: 'X'.repeat(4096) }] }),
  );
  return server;
}

function makeV2Server(): V2McpServer {
  const server = new V2McpServer({ name: 'af-v2', version: '2.0.0' });
  server.registerTool(
    ECHO,
    { description: 'Echo text', inputSchema: z.object({ text: z.string() }) },
    async ({ text }) => ({ content: [{ type: 'text', text: `v2:${text}` }] }),
  );
  server.registerTool(
    SLOW,
    { description: 'Delay', inputSchema: z.object({ delayMs: z.number() }) },
    async ({ delayMs }) => {
      await new Promise((resolve) => setTimeout(resolve, Number(delayMs)));
      return { content: [{ type: 'text', text: 'v2:slow' }] };
    },
  );
  server.registerTool(
    LARGE,
    { description: 'Large payload', inputSchema: z.object({}) },
    async () => ({ content: [{ type: 'text', text: 'X'.repeat(4096) }] }),
  );
  server.registerTool(
    NEEDS_INPUT,
    { description: 'Needs client input', inputSchema: z.object({}) },
    async () => {
      inputToolCalls += 1;
      return inputRequired({ requestState: 'still-waiting' });
    },
  );
  return server;
}

const modernHandler = createMcpHandler(makeV2Server, { legacy: 'reject' });

async function serveV1(request: Request): Promise<Response> {
  const server = makeV1Server();
  const transport = new V1HttpTransport({ sessionIdGenerator: undefined });
  await server.connect(transport);
  return transport.handleRequest(request);
}

function serveV2(request: Request): Promise<Response> {
  return modernHandler.fetch(request);
}

type Backend = (request: Request) => Promise<Response>;

interface WireRecord {
  method?: string;
  protocolVersion?: string;
}

interface TestServer {
  url: string;
  records: WireRecord[];
  aborted: boolean;
  setBackend(backend: Backend): void;
  close(): Promise<void>;
}

async function startHttpServer(initial: Backend): Promise<TestServer> {
  let backend = initial;
  const records: WireRecord[] = [];
  let aborted = false;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const raw = Buffer.concat(chunks);
    try {
      const parsed = JSON.parse(raw.toString('utf8')) as { method?: string };
      records.push({
        method: parsed.method,
        protocolVersion: typeof req.headers['mcp-protocol-version'] === 'string'
          ? req.headers['mcp-protocol-version']
          : undefined,
      });
    } catch {
      records.push({});
    }

    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      headers.set(key, Array.isArray(value) ? value.join(', ') : value);
    }
    const request = new Request(new URL(req.url ?? '/', origin), {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : new Uint8Array(raw),
    });

    res.on('close', () => {
      if (!res.writableEnded) aborted = true;
    });

    const response = await backend(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) {
      res.end();
      return;
    }
    const reader = response.body.getReader();
    res.on('close', () => {
      void reader.cancel().catch(() => {});
    });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      res.end();
    } catch {
      res.destroy();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    records,
    get aborted() {
      return aborted;
    },
    setBackend(next: Backend) {
      backend = next;
    },
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
}

function textOf(result: { content?: Array<{ type: string; text?: string }> }): string | undefined {
  return result.content?.find((item) => item.type === 'text')?.text;
}

describe('MCP client protocol negotiation', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) await closers.pop()!();
  });

  function track(server: TestServer): TestServer {
    closers.push(server.close);
    return server;
  }

  describe.each(['1.x', '2.x'] as const)('%s server', (version) => {
    const prefix = version === '1.x' ? 'v1' : 'v2';

    function start(): Promise<TestServer> {
      return startHttpServer(version === '1.x' ? serveV1 : serveV2).then(track);
    }

    it('negotiates once per client and reuses the cached version', async () => {
      const server = await start();
      const client = createMcpClient({ url: server.url, egress: 'private' });

      await expect(client.listTools()).resolves.toMatchObject({
        tools: expect.arrayContaining([expect.objectContaining({ name: ECHO })]),
      });
      expect(textOf(await client.callTool({ name: ECHO, arguments: { text: 'a' } }))).toBe(`${prefix}:a`);
      expect(textOf(await client.callTool({ name: ECHO, arguments: { text: 'b' } }))).toBe(`${prefix}:b`);

      const negotiationMethod = version === '1.x' ? 'initialize' : 'server/discover';
      expect(server.records.filter((record) => record.method === negotiationMethod)).toHaveLength(1);

      const anotherClient = createMcpClient({ url: server.url, egress: 'private' });
      await anotherClient.listTools();
      expect(server.records.filter((record) => record.method === negotiationMethod)).toHaveLength(2);
    });

    it('enforces the request timeout', async () => {
      const server = await start();
      const client = createMcpClient({ url: server.url, egress: 'private', timeoutMs: 100 });
      await expect(client.callTool({ name: ECHO, arguments: { text: 'ready' } })).resolves.toBeDefined();
      await expect(client.callTool({ name: SLOW, arguments: { delayMs: 300 } }))
        .rejects.toThrow(/timed out|timeout/i);
    });

    it('enforces the maximum result size', async () => {
      const server = await start();
      const client = createMcpClient({ url: server.url, egress: 'private', maxResultBytes: 2048 });
      await expect(client.callTool({ name: ECHO, arguments: { text: 'ready' } })).resolves.toBeDefined();
      await expect(client.callTool({ name: LARGE, arguments: {} }))
        .rejects.toThrow(/exceeded|too large|max|bytes|2048/i);
    });

    it('does not send pre-aborted calls', async () => {
      const server = await start();
      const client = createMcpClient({ url: server.url, egress: 'private' });
      const reason = { cancelled: true };
      await expect(client.callTool({ name: ECHO, arguments: { text: 'ghost' } }, undefined, {
        signal: AbortSignal.abort(reason),
      })).rejects.toBe(reason);
      expect(server.records).toHaveLength(0);
    });

    it('isolates shared negotiation from caller cancellation and sends no ghost call', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const backend = version === '1.x' ? serveV1 : serveV2;
      const server = track(await startHttpServer(async (request) => {
        await gate;
        return backend(request);
      }));
      const client = createMcpClient({ url: server.url, egress: 'private' });
      const controller = new AbortController();
      const reason = new Error('cancel negotiation wait');
      const first = client.callTool({ name: ECHO, arguments: { text: 'ghost' } }, undefined, { signal: controller.signal });
      const rejected = expect(first).rejects.toBe(reason);
      expect(await waitFor(() => server.records.length > 0)).toBe(true);
      const second = client.callTool({ name: ECHO, arguments: { text: 'live' } });
      controller.abort(reason);
      await rejected;
      release();
      expect(textOf(await second)).toBe(`${prefix}:live`);
      expect(server.records.filter((record) => record.method === 'tools/call')).toHaveLength(1);
      expect(textOf(await client.callTool({ name: ECHO, arguments: { text: 'next' } }))).toBe(`${prefix}:next`);
    });

    it('keeps concurrent requests alive after another request is cancelled', async () => {
      const server = await start();
      const client = createMcpClient({ url: server.url, egress: 'private' });
      await client.listTools();
      const controller = new AbortController();
      const reason = 'caller cancellation';
      const first = client.callTool({ name: SLOW, arguments: { delayMs: 80 } }, undefined, { signal: controller.signal });
      const rejected = expect(first).rejects.toBe(reason);
      const second = client.callTool({ name: SLOW, arguments: { delayMs: 180 } });
      expect(await waitFor(() => server.records.filter((record) => record.method === 'tools/call').length === 2)).toBe(true);
      controller.abort(reason);
      await rejected;
      expect(textOf(await second)).toBe(`${prefix}:slow`);
      expect(await waitFor(() => server.aborted)).toBe(true);
    });

    it('rejects a mismatched response only for its own request', async () => {
      const server = await start();
      const client = createMcpClient({ url: server.url, egress: 'private' });
      await client.listTools();
      server.setBackend(async (request) => {
        const message = await request.json() as { id: number; params: { name: string } };
        const bad = message.params.name === 'bad';
        await new Promise((resolve) => setTimeout(resolve, bad ? 20 : 80));
        return Response.json({ jsonrpc: '2.0', id: bad ? 'wrong-id' : message.id,
          result: { ...(version === '2.x' ? { resultType: 'complete' } : {}), content: [{ type: 'text', text: 'ok' }] } });
      });
      const bad = expect(client.callTool({ name: 'bad' })).rejects.toThrow(/response id.*match/i);
      const good = client.callTool({ name: 'good' });
      await bad;
      expect(textOf(await good)).toBe('ok');
    });

    it('preserves remote protocol errors even when their message mentions input_required', async () => {
      const server = await start();
      const client = createMcpClient({ url: server.url, egress: 'private' });
      await client.listTools();
      server.setBackend(async (request) => {
        const message = await request.json() as { id: string | number };
        return Response.json({ jsonrpc: '2.0', id: message.id,
          error: { code: -32602, message: 'input_required is not a valid argument', data: { field: 'name' } } });
      });
      await expect(client.callTool({ name: ECHO })).rejects.toMatchObject({
        code: -32602, message: expect.stringContaining('input_required is not a valid argument'), data: { field: 'name' },
      });
    });

    it('allows configured retry delays longer than the per-fetch deadline', async () => {
      const server = await start();
      const client = createMcpClient({ url: server.url, egress: 'private', timeoutMs: 100, retries: 1 });
      await client.listTools();
      let calls = 0;
      const backend = version === '1.x' ? serveV1 : serveV2;
      server.setBackend(async (request) => {
        calls += 1;
        if (calls === 1) return new Response(null, { status: 503, headers: { 'retry-after': '1.2' } });
        return backend(request);
      });
      expect(textOf(await client.callTool({ name: ECHO, arguments: { text: 'retry' } }))).toBe(`${prefix}:retry`);
      expect(calls).toBe(2);
    });

    it('closes the connection when the caller aborts', async () => {
      const server = await start();
      const client = createMcpClient({ url: server.url, egress: 'private', timeoutMs: 5_000 });
      await expect(client.callTool({ name: ECHO, arguments: { text: 'ready' } })).resolves.toBeDefined();

      const controller = new AbortController();
      const call = client.callTool({ name: SLOW, arguments: { delayMs: 2_000 } }, undefined, {
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 30);
      await expect(call).rejects.toBeDefined();
      expect(await waitFor(() => server.aborted)).toBe(true);
    });
  });

  it('reconnects and upgrades when a cached 1.x session meets a 2.x-only server', async () => {
    const server = await startHttpServer(serveV1);
    closers.push(server.close);
    const client = createMcpClient({ url: server.url, egress: 'private' });

    expect(textOf(await client.callTool({ name: ECHO, arguments: { text: 'old' } }))).toBe('v1:old');
    expect(server.records.filter((record) => record.method === 'initialize')).toHaveLength(1);

    server.setBackend(serveV2);
    expect(textOf(await client.callTool({ name: ECHO, arguments: { text: 'new' } }))).toBe('v2:new');
    expect(server.records.some((record) => record.protocolVersion === '2026-07-28')).toBe(true);
    expect(server.records.filter((record) => record.method === 'server/discover').length).toBeGreaterThanOrEqual(2);
  });

  it('recovers once after a server restart invalidates its session', async () => {
    let session = 'before-restart';
    const sessions: Array<string | null> = [];
    const server = track(await startHttpServer(async (request) => {
      const message = await request.clone().json() as { method: string };
      if (message.method === 'tools/call') {
        sessions.push(request.headers.get('mcp-session-id'));
        if (request.headers.get('mcp-session-id') !== session) return new Response(null, { status: 404 });
      }
      const response = await serveV1(request);
      if (message.method === 'initialize') response.headers.set('mcp-session-id', session);
      return response;
    }));
    const client = createMcpClient({ url: server.url, egress: 'private', retries: 0 });
    await client.listTools();
    session = 'after-restart';

    expect(textOf(await client.callTool({ name: ECHO, arguments: { text: 'recovered' } }))).toBe('v1:recovered');
    expect(sessions).toEqual(['before-restart', 'after-restart']);
    expect(server.records.filter((record) => record.method === 'initialize')).toHaveLength(2);
  });

  it('recovers once after a 2026-07-28 server rolls back with a null-id refusal', async () => {
    const server = track(await startHttpServer(serveV2));
    const client = createMcpClient({ url: server.url, egress: 'private', retries: 0 });
    await client.listTools();
    const calls: Array<string | null> = [];
    server.setBackend(async (request) => {
      const message = await request.clone().json() as { method: string };
      if (message.method === 'tools/call') calls.push(request.headers.get('mcp-protocol-version'));
      if (request.headers.get('mcp-protocol-version') === '2026-07-28') {
        return Response.json({ jsonrpc: '2.0', id: null,
          error: { code: -32000, message: 'Unsupported protocol version' } }, { status: 400 });
      }
      return serveV1(request);
    });

    expect(textOf(await client.callTool({ name: ECHO, arguments: { text: 'rollback' } }))).toBe('v1:rollback');
    expect(calls).toEqual(['2026-07-28', '2025-11-25']);
    expect(server.records.filter((record) => record.method === 'initialize')).toHaveLength(1);
    expect(server.records.filter((record) => record.method === 'server/discover')).toHaveLength(2);
  });

  it('does not repeat a 404 when no session was established', async () => {
    const server = track(await startHttpServer(serveV1));
    const client = createMcpClient({ url: server.url, egress: 'private', retries: 0 });
    await client.listTools();
    server.records.length = 0;
    server.setBackend(async () => new Response(null, { status: 404 }));

    await expect(client.callTool({ name: ECHO })).rejects.toMatchObject({ status: 404 });
    expect(server.records.map((record) => record.method)).toEqual(['tools/call']);
  });

  it('rejects an empty SSE response immediately rather than waiting for the overall timeout', async () => {
    const server = track(await startHttpServer(serveV1));
    const client = createMcpClient({ url: server.url, egress: 'private', timeoutMs: 2_000, retries: 0 });
    await client.listTools();
    server.setBackend(async () => new Response(null, { status: 200, headers: { 'content-type': 'text/event-stream' } }));

    const started = Date.now();
    const error = await client.callTool({ name: ECHO }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(McpProtocolError);
    expect(String(error)).toMatch(/empty|invalid SSE/i);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('accepts tools without inputSchema', async () => {
    const server = track(await startHttpServer(serveV1));
    const client = createMcpClient({ url: server.url, egress: 'private' });
    await client.listTools();
    const result = { tools: [{ name: 'schema-free', description: 'No schema' }] };
    server.setBackend(async (request) => {
      const { id } = await request.json() as { id: number };
      return Response.json({ jsonrpc: '2.0', id, result });
    });
    await expect(client.listTools()).resolves.toEqual(result);
  });

  it.each([
    ['unknown content types', { content: [{ type: 'future', payload: { value: 42 } }] }],
    ['structuredContent lists', { content: [], structuredContent: [{ value: 42 }] }],
    ['extra content fields', { content: [{ type: 'text', text: 'ok', extension: { value: 42 } }] }],
  ])('accepts and preserves %s', async (_name, result) => {
    const server = track(await startHttpServer(serveV1));
    const client = createMcpClient({ url: server.url, egress: 'private' });
    await client.listTools();
    server.setBackend(async (request) => {
      const { id } = await request.json() as { id: number };
      return Response.json({ jsonrpc: '2.0', id, result });
    });
    await expect(client.callTool({ name: ECHO })).resolves.toEqual(result);
  });

  it('accepts a 200 JSON response without content-type', async () => {
    const server = track(await startHttpServer(serveV1));
    const client = createMcpClient({ url: server.url, egress: 'private' });
    await client.listTools();
    const result = { content: [{ type: 'text', text: 'untyped' }] };
    server.setBackend(async (request) => {
      const { id } = await request.json() as { id: number };
      return new Response(new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id, result })));
    });
    await expect(client.callTool({ name: ECHO })).resolves.toEqual(result);
  });

  it('preserves the HTTP 400 status and message', async () => {
    const server = track(await startHttpServer(serveV1));
    const client = createMcpClient({ url: server.url, egress: 'private', retries: 0 });
    await client.listTools();
    server.setBackend(async () => new Response(null, { status: 400 }));
    const error = await client.callTool({ name: ECHO }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: 'HttpStatusError', status: 400, message: 'MCP server responded with HTTP 400' });
  });

  it('preserves transport errors after negotiation', async () => {
    const server = await startHttpServer(serveV2);
    const client = createMcpClient({ url: server.url, egress: 'private' });
    try {
      await client.listTools();
    } finally {
      await server.close();
    }
    await expect(client.callTool({ name: ECHO })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('turns input_required into McpProtocolError without interacting', async () => {
    inputToolCalls = 0;
    const server = await startHttpServer(serveV2);
    closers.push(server.close);
    const client = createMcpClient({ url: server.url, egress: 'private' });

    const error = await client.callTool({ name: NEEDS_INPUT, arguments: {} }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(McpProtocolError);
    expect(String(error)).toMatch(/input_required/i);
    expect(inputToolCalls).toBe(1);
  });
});
