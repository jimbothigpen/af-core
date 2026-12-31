import { afterEach, describe, expect, it } from 'vitest';
import { checkApiRequestsCoverage, contractProbes, httpCheck } from '../src/http.js';
import type { RunCommandOptions } from '../src/exec.js';

const runOptions: RunCommandOptions = { cwd: process.cwd(), timeoutMs: 10_000, verbose: false };
const servers: Array<() => void> = [];

async function startServer(handler: (request: Request) => Response | Promise<Response>): Promise<string> {
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', async () => {
      const request = new Request(`http://127.0.0.1${req.url ?? '/'}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      const response = await handler(request);
      res.statusCode = response.status;
      response.headers.forEach((value, key) => res.setHeader(key, value));
      void response.text().then((body) => res.end(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  servers.push(() => server.close());
  return `http://127.0.0.1:${port}`;
}

function healthyHandler(): (request: Request) => Response {
  return (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/api/health') return Response.json({ status: 'ok', service: 'af-x' });
    if (url.pathname === '/api/ready') return Response.json({ status: 'ready' });
    if (url.pathname === '/api/mcp') {
      if (request.method === 'GET') return new Response('{}', { status: 405, headers: { allow: 'POST' } });
      return new Response('{}', { status: 401, headers: { 'www-authenticate': 'Bearer' } });
    }
    return new Response('not found', { status: 404 });
  };
}

afterEach(() => {
  for (const close of servers.splice(0)) close();
});

describe('af-verify http contract', () => {
  it('passes a contract-compliant service', async () => {
    const baseUrl = await startServer(healthyHandler());
    const result = await httpCheck({ baseUrl })(runOptions);
    expect(result.ok).toBe(true);
    expect(result.name).toBe('http');
    expect(result.output).toContain('ok   health.status');
  });

  it('fails when health is not ok', async () => {
    const baseUrl = await startServer((request) => {
      const url = new URL(request.url);
      if (url.pathname === '/api/health') return Response.json({ status: 'down' }, { status: 500 });
      if (url.pathname === '/api/ready') return Response.json({ status: 'ready' });
      if (url.pathname === '/api/mcp') return new Response('{}', { status: 405, headers: { allow: 'POST' } });
      return new Response('', { status: 404 });
    });
    const result = await httpCheck({ baseUrl })(runOptions);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('health.status');
  });

  it('fails when the MCP endpoint does not require auth', async () => {
    const baseUrl = await startServer((request) => {
      const url = new URL(request.url);
      if (url.pathname === '/api/health') return Response.json({ status: 'ok' });
      if (url.pathname === '/api/ready') return Response.json({ status: 'ready' });
      if (url.pathname === '/api/mcp') {
        if (request.method === 'GET') return new Response('{}', { status: 405, headers: { allow: 'POST' } });
        return new Response('{}', { status: 200 });
      }
      return new Response('', { status: 404 });
    });
    const result = await httpCheck({ baseUrl })(runOptions);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('mcp.401');
  });

  const skillCapabilities = { extensions: { 'io.modelcontextprotocol/skills': {} } };

  async function authenticatedService(replies: Record<string, unknown>): Promise<{ baseUrl: string; calls: string[] }> {
    const calls: string[] = [];
    const baseUrl = await startServer(async (request) => {
      if (request.method !== 'POST' || !request.headers.has('authorization')) return healthyHandler()(request);
      expect(request.headers.get('authorization')).toBe('Bearer test-token');
      const rpc = await request.json() as { id: number; method: string; params: unknown };
      calls.push(rpc.method);
      if (rpc.method === 'resources/read') expect(rpc.params).toEqual({ uri: 'skill://index.json' });
      return Response.json({ jsonrpc: '2.0', id: rpc.id, ...replies[rpc.method] as object });
    });
    return { baseUrl, calls };
  }

  it.each([
    ['initialize', { error: { code: -32603, message: 'failed' } }, { result: { tools: [] } }, 'mcp.auth.initialize'],
    ['tools/list', { result: { capabilities: {} } }, { error: { code: -32603, message: 'failed' } }, 'mcp.auth.tools'],
    ['initialize without result', {}, { result: { tools: [] } }, 'mcp.auth.initialize'],
    ['missing tools', { result: { capabilities: {} } }, { result: {} }, 'mcp.auth.tools'],
    ['non-list tools', { result: { capabilities: {} } }, { result: { tools: {} } }, 'mcp.auth.tools'],
    ['error alongside result', { result: {}, error: { code: -32603, message: 'failed' } }, { result: { tools: [] } }, 'mcp.auth.initialize'],
  ])('fails authenticated HTTP 200 with %s', async (_name, initialize, tools, check) => {
    const { baseUrl } = await authenticatedService({ initialize, 'tools/list': tools });
    const result = await httpCheck({ baseUrl, mcpToken: 'test-token' })(runOptions);
    expect(result.ok).toBe(false);
    expect(result.output).toContain(`FAIL ${check}`);
  });

  it('passes authenticated results without advertised skills', async () => {
    const { baseUrl, calls } = await authenticatedService({
      initialize: { result: { capabilities: {} } },
      'tools/list': { result: { tools: [] } },
    });
    const result = await httpCheck({ baseUrl, mcpToken: 'test-token' })(runOptions);
    expect(result.ok).toBe(true);
    expect(calls).toEqual(['initialize', 'tools/list']);
  });

  it.each([
    { error: { code: -32602, message: 'not found' } },
    { result: {} },
    { result: { contents: [] } },
    { result: { contents: [{ uri: 'skill://other', text: '[]' }] } },
  ])('fails advertised but unreadable skill index: %j', async (read) => {
    const { baseUrl, calls } = await authenticatedService({
      initialize: { result: { capabilities: skillCapabilities } },
      'tools/list': { result: { tools: [] } },
      'resources/read': read,
    });
    const result = await httpCheck({ baseUrl, mcpToken: 'test-token' })(runOptions);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('FAIL mcp.auth.skills');
    expect(calls).toContain('resources/read');
  });

  it('passes advertised readable skill index', async () => {
    const { baseUrl, calls } = await authenticatedService({
      initialize: { result: { capabilities: skillCapabilities } },
      'tools/list': { result: { tools: [] } },
      'resources/read': { result: { contents: [{ uri: 'skill://index.json', mimeType: 'application/json', text: '[]' }] } },
    });
    const result = await httpCheck({ baseUrl, mcpToken: 'test-token' })(runOptions);
    expect(result.ok).toBe(true);
    expect(calls).toEqual(['initialize', 'tools/list', 'resources/read']);
  });

  it('reports a connection failure as a failed check', async () => {
    const result = await httpCheck({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 500 })(runOptions);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('FAIL http');
  });
});
describe('af-verify event-stream responses', () => {
  it('judges a never-ending event stream by its status and closes it', async () => {
    const { createServer } = await import('node:http');
    let streamClosed: () => void = () => {};
    const closed = new Promise<void>((resolve) => {
      streamClosed = resolve;
    });
    const server = createServer((req, res) => {
      if (req.url === '/api/openapi.json') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ paths: { '/api/events': { get: {} } } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {}\n\n');
      res.on('close', streamClosed);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    const items = await checkApiRequestsCoverage({
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: 'test-key',
      requests: [{ method: 'GET', path: '/api/events' }],
      timeoutMs: 2_000,
    });

    expect(items).toEqual([{ rule: 'api-coverage', subject: 'GET /api/events' }]);
    await closed;
  });

  it('still reads an MCP answer sent as an event stream', async () => {
    const baseUrl = await startServer(async (request) => {
      if (new URL(request.url).pathname !== '/api/mcp') return Response.json({});
      const text = await request.text();
      if (!text.includes('"tools/list"')) return new Response(null, { status: 405 });
      return new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'x_get' }] } })}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const route = (path: string) => ({ path, methods: {} });
    const contract = {
      httpContract: {
        health: route('/api/health'),
        authCapabilities: route('/api/auth/capabilities'),
        keys: route('/api/keys'),
        session: route('/api/auth/session'),
        mcp: route('/api/mcp'),
      },
      errorCodes: {},
      lintTools: () => [],
    } as unknown as Parameters<typeof contractProbes>[0];

    const { items } = await contractProbes(contract, { baseUrl, mcpToken: 'test-token' });

    expect(items).toContainEqual({ rule: 'mcp-tools', subject: 'x_get' });
  });
});
