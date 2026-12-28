/** What an MCP gateway needs from `createMcpClient`, against local test servers. */
import http from 'node:http';
import { inspect } from 'node:util';
import { McpServer, createMcpHandler as createSdkHandler } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcpClient, McpProtocolError } from '../../src/mcp/index.js';
import { SafeFetchError } from '../../src/net/safeFetch.js';

interface Seen {
  method: string;
  path: string;
  id?: unknown;
  params?: Record<string, unknown>;
  headers: http.IncomingHttpHeaders;
}

interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  /** Never answer. */
  hang?: boolean;
}

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
});

async function listen(listener: http.RequestListener): Promise<string> {
  const server = http.createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
}

const json = (body: unknown, extra: Reply = {}): Reply => ({
  ...extra, headers: { 'content-type': 'application/json', ...extra.headers }, body: JSON.stringify(body),
});
const result = (seen: Seen, value: unknown, extra: Reply = {}) => json({ jsonrpc: '2.0', id: seen.id, result: value }, extra);

/** A JSON-RPC server of the older protocol; `handle` answers everything it does not leave to the handshake. */
async function startServer(handle: (seen: Seen) => Reply | undefined, sessionId?: () => string) {
  const requests: Seen[] = [];
  const url = await listen((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as Partial<Seen> : {};
      const seen: Seen = { method: raw.method ?? '', path: req.url ?? '', id: raw.id, params: raw.params, headers: req.headers };
      requests.push(seen);
      let reply = handle(seen);
      if (!reply) {
        if (seen.method === 'server/discover') {
          reply = json({ jsonrpc: '2.0', id: seen.id, error: { code: -32601, message: 'Method not found' } });
        } else if (seen.method === 'initialize') {
          reply = result(seen, {
            protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'fixture', version: '1' },
          }, sessionId ? { headers: { 'mcp-session-id': sessionId() } } : {});
        } else {
          reply = { status: 202 };
        }
      }
      if (reply.hang) return;
      res.writeHead(reply.status ?? 200, reply.headers);
      res.end(reply.body);
    });
  });
  const methods = () => requests.map((r) => r.method);
  return { url, requests, methods, count: (method: string) => requests.filter((r) => r.method === method).length };
}

const LISTS = [
  { call: 'listTools', method: 'tools/list', key: 'tools', item: (n: number) => ({ name: `t${n}`, inputSchema: { type: 'object' } }) },
  { call: 'listResources', method: 'resources/list', key: 'resources', item: (n: number) => ({ uri: `test://${n}`, name: `r${n}` }) },
  {
    call: 'listResourceTemplates', method: 'resources/templates/list', key: 'resourceTemplates',
    item: (n: number) => ({ uriTemplate: `test://${n}/{id}`, name: `tpl${n}` }),
  },
] as const;

describe.each(LISTS)('$call', ({ call, method, key, item }) => {
  const paged = (seen: Seen) => (seen.method === method
    ? result(seen, seen.params?.cursor ? { [key]: [item(2)] } : { [key]: [item(1)], nextCursor: 'two' })
    : undefined);

  it('returns every page', async () => {
    const server = await startServer(paged);
    const client = createMcpClient({ url: server.url, egress: 'private' });
    await expect(client[call]()).resolves.toEqual({ [key]: [item(1), item(2)] });
  });

  it('keeps maxPages and the duplicate cursor guard', async () => {
    const server = await startServer((seen) => (seen.method === method ? result(seen, { [key]: [], nextCursor: 'same' }) : undefined));
    await expect(createMcpClient({ url: server.url, egress: 'private', maxPages: 1 })[call]()).rejects.toThrow(/maxPages/);
    await expect(createMcpClient({ url: server.url, egress: 'private' })[call]()).rejects.toThrow(/duplicate pagination cursor/);
  });

  it('ends with the reason of its signal', async () => {
    const server = await startServer((seen) => (seen.method === method ? { hang: true } : undefined));
    const client = createMcpClient({ url: server.url, egress: 'private' });
    const controller = new AbortController();
    const reason = new Error('stopped by the caller');
    const pending = client[call](undefined, { signal: controller.signal });
    setTimeout(() => controller.abort(reason), 100);
    await expect(pending).rejects.toBe(reason);
    const sent = server.count(method);
    await expect(client[call](undefined, { signal: controller.signal })).rejects.toBe(reason);
    expect(server.count(method)).toBe(sent);
  });

  it('refuses a result without its array', async () => {
    const server = await startServer((seen) => (seen.method === method ? result(seen, { other: [] }) : undefined));
    const error = await createMcpClient({ url: server.url, egress: 'private' })[call]().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpProtocolError);
    expect(error).toMatchObject({ status: 200, body: expect.stringContaining('"other"') });
  });
});

describe('readResource', () => {
  const contents = [{ uri: 'test://1', text: 'one' }];

  it('returns the contents', async () => {
    const server = await startServer((seen) => (seen.method === 'resources/read' ? result(seen, { contents }) : undefined));
    const client = createMcpClient({ url: server.url, egress: 'private' });
    await expect(client.readResource({ uri: 'test://1' })).resolves.toEqual({ contents });
    expect(server.requests.at(-1)!.params).toMatchObject({ uri: 'test://1' });
  });

  it('ends with the reason of its signal', async () => {
    const server = await startServer((seen) => (seen.method === 'resources/read' ? { hang: true } : undefined));
    const controller = new AbortController();
    const pending = createMcpClient({ url: server.url, egress: 'private' })
      .readResource({ uri: 'test://1' }, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error('enough')), 100);
    await expect(pending).rejects.toThrow('enough');
  });

  it('refuses a result without contents', async () => {
    const server = await startServer((seen) => (seen.method === 'resources/read' ? result(seen, {}) : undefined));
    await expect(createMcpClient({ url: server.url, egress: 'private' }).readResource({ uri: 'test://1' }))
      .rejects.toBeInstanceOf(McpProtocolError);
  });

  it.each(['auto', 'stateless'] as const)('reads from an SDK server (%s)', async (session) => {
    const handler = createSdkHandler(() => {
      const server = new McpServer({ name: 'sdk', version: '1' });
      server.registerResource('one', 'test://one', {}, async () => ({ contents }));
      return server;
    }, session === 'auto' ? { legacy: 'reject' } : {});
    const url = await listen(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const response = await handler.fetch(new Request(`http://127.0.0.1${req.url}`, {
        method: req.method, headers: req.headers as Record<string, string>, body: Buffer.concat(chunks),
      }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    const client = createMcpClient({ url, egress: 'private', session });
    await expect(client.listResources()).resolves.toMatchObject({ resources: [{ uri: 'test://one' }] });
    await expect(client.readResource({ uri: 'test://one' })).resolves.toMatchObject({ contents });
  });
});

describe('session', () => {
  it("'stateless' sends only the request, never a session id", async () => {
    const server = await startServer((seen) => {
      const headers = { 'mcp-session-id': 'not-wanted' };
      if (seen.method === 'tools/list') return result(seen, { tools: [] }, { headers });
      if (seen.method === 'tools/call') return result(seen, { content: [] }, { headers });
      return undefined;
    });
    const client = createMcpClient({ url: server.url, egress: 'private', session: 'stateless' });
    await client.listTools();
    await client.callTool({ name: 'x' });
    await client.listTools();
    expect(server.methods()).toEqual(['tools/list', 'tools/call', 'tools/list']);
    expect(server.requests.map((r) => r.headers['mcp-session-id'])).toEqual([undefined, undefined, undefined]);
  });

  it("'stateless' does not repeat a 404", async () => {
    const server = await startServer((seen) => (seen.method === 'tools/list' ? { status: 404 } : undefined));
    await expect(createMcpClient({ url: server.url, egress: 'private', session: 'stateless' }).listTools())
      .rejects.toMatchObject({ status: 404 });
    expect(server.methods()).toEqual(['tools/list']);
  });

  it("'auto' opens an expired session again", async () => {
    let opened = 0;
    let expired = '';
    const server = await startServer(
      (seen) => {
        if (seen.method !== 'tools/list') return undefined;
        return seen.headers['mcp-session-id'] === expired ? { status: 404 } : result(seen, { tools: [] });
      },
      () => `s${++opened}`,
    );
    const client = createMcpClient({ url: server.url, egress: 'private', session: 'auto' });
    await client.listTools();
    expired = 's1';
    await expect(Promise.all([client.listTools(), client.listTools()])).resolves.toHaveLength(2);
    expect(opened).toBe(2);
  });

  it("'auto' opens it only once", async () => {
    let opened = 0;
    const server = await startServer(
      (seen) => (seen.method === 'tools/list' ? { status: 404 } : undefined),
      () => `s${++opened}`,
    );
    await expect(createMcpClient({ url: server.url, egress: 'private', retries: 2 }).listTools())
      .rejects.toMatchObject({ status: 404 });
    expect(opened).toBe(2);
    expect(server.count('tools/list')).toBe(2);
  });

  it('refuses another value', () => {
    expect(() => createMcpClient({ url: 'https://example.com', session: 'stateful' as never })).toThrow(RangeError);
  });
});

describe('a refusal keeps status, Retry-After and body', () => {
  const secret = 'upstream-secret-detail';
  const refusal = (status: number): Reply => ({ status, headers: { 'retry-after': '37' }, body: `{"why":"${secret}"}` });

  it.each([
    ['auto', 'tools/list', 429],
    ['auto', 'initialize', 429],
    ['auto', 'initialize', 403],
    ['auto', 'initialize', 400],
    ['auto', 'tools/list', 400],
    ['auto', 'tools/list', 500],
    ['stateless', 'tools/list', 429],
    ['stateless', 'tools/list', 400],
  ] as const)('%s, %s answered %i', async (session, method, status) => {
    const server = await startServer((seen) => (
      // A server that refuses the handshake refuses the probe before it, too.
      seen.method === method || (method === 'initialize' && seen.method === 'server/discover') ? refusal(status) : undefined));
    const error = await createMcpClient({ url: server.url, egress: 'private', session }).listTools().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpProtocolError);
    expect(error).toMatchObject({ status, retryAfter: '37', body: `{"why":"${secret}"}` });
  });

  it("'stateless' keeps them for an unsupported protocol version", async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32022, message: 'Unsupported' } });
    const server = await startServer((seen) => (
      seen.method === 'tools/list' ? { status: 400, headers: { 'content-type': 'application/json' }, body } : undefined));
    await expect(createMcpClient({ url: server.url, egress: 'private', session: 'stateless' }).listTools())
      .rejects.toMatchObject({ status: 400, body });
  });

  it('does not show the body in the message, in logs or in JSON', async () => {
    const server = await startServer((seen) => (seen.method === 'tools/list' ? refusal(429) : undefined));
    const error = await createMcpClient({ url: server.url, egress: 'private' }).listTools().catch((e: unknown) => e) as McpProtocolError;
    expect(error.body).toContain(secret);
    expect(`${error.message}\n${inspect(error)}\n${JSON.stringify(error)}`).not.toContain(secret);
  });

  it('caps the body', async () => {
    const server = await startServer((seen) => (seen.method === 'tools/list' ? { status: 502, body: 'x'.repeat(100_000) } : undefined));
    const error = await createMcpClient({ url: server.url, egress: 'private' }).listTools().catch((e: unknown) => e) as McpProtocolError;
    expect(error.body).toHaveLength(4096);
  });

  it('gives status and body of an answer that is not MCP', async () => {
    const server = await startServer((seen) => (
      seen.method === 'tools/list' ? { headers: { 'content-type': 'text/html' }, body: '<p>login</p>' } : undefined));
    const error = await createMcpClient({ url: server.url, egress: 'private' }).listTools().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpProtocolError);
    expect(error).toMatchObject({ status: 200, body: '<p>login</p>' });
  });
});

const tools = (seen: Seen) => (seen.method === 'tools/list' ? result(seen, { tools: [] }) : undefined);

describe('maxRedirects', () => {
  async function redirecting() {
    const server = await startServer((seen) => (
      seen.path === '/mcp' ? { status: 307, headers: { location: '/moved' } } : tools(seen)));
    return server;
  }

  it('0 refuses a redirect', async () => {
    const server = await redirecting();
    await expect(createMcpClient({ url: server.url, egress: 'private', maxRedirects: 0 }).listTools())
      .rejects.toMatchObject({ code: 'too_many_redirects' });
    expect(server.requests.every((r) => r.path === '/mcp')).toBe(true);
  });

  it.each([undefined, 1])('%s follows one', async (maxRedirects) => {
    const server = await redirecting();
    await expect(createMcpClient({ url: server.url, egress: 'private', maxRedirects }).listTools()).resolves.toEqual({ tools: [] });
  });

  it('refuses a negative number', () => {
    expect(() => createMcpClient({ url: 'https://example.com', maxRedirects: -1 })).toThrow(RangeError);
  });
});

describe.each([
  ['safeFetch', undefined],
  ['a given fetch', fetch],
] as const)('response size with %s', (_name, given) => {
  const big = (seen: Seen) => (seen.method === 'tools/list'
    ? result(seen, { tools: [{ name: 't', description: 'x'.repeat(2_000_000), inputSchema: { type: 'object' } }] })
    : undefined);

  it.each([200, 429])('body_too_large carries status %i and the bytes read', async (status) => {
    const server = await startServer((seen) => (seen.method === 'tools/list' ? { status, body: 'x'.repeat(5000) } : undefined));
    const error = await createMcpClient({ url: server.url, egress: 'private', maxResultBytes: 1000, fetch: given })
      .listTools().catch((e: unknown) => e) as SafeFetchError & { status: number; bytesRead: number };
    expect(error).toBeInstanceOf(SafeFetchError);
    expect(error).toMatchObject({ code: 'body_too_large', status });
    expect(error.bytesRead).toBeGreaterThan(1000);
    expect(error.bytesRead).toBeLessThanOrEqual(5000);
  });

  it('maxResultBytes 0 means no limit', async () => {
    const server = await startServer(big);
    const answer = await createMcpClient({ url: server.url, egress: 'private', maxResultBytes: 0, fetch: given }).listTools();
    expect(answer.tools[0]!.description).toHaveLength(2_000_000);
  });
});

describe('a given fetch', () => {
  function recording(inner: typeof fetch = fetch) {
    const urls: string[] = [];
    const inits: RequestInit[] = [];
    const given: typeof fetch = (input, init) => {
      urls.push(String(input));
      inits.push(init ?? {});
      return inner(input, init);
    };
    return { given, urls, inits };
  }

  it('sends the requests', async () => {
    const server = await startServer(tools);
    const { given, urls, inits } = recording();
    await createMcpClient({ url: server.url, egress: 'private', token: 'tk', fetch: given }).listTools();
    expect(urls.length).toBeGreaterThan(0);
    expect(inits.every((init) => init.redirect === 'manual')).toBe(true);
    expect(server.requests.at(-1)!.headers.authorization).toBe('Bearer tk');
  });

  it('is not reached for an address the check refuses', async () => {
    const { given, urls } = recording();
    for (const url of ['http://127.0.0.1/mcp', 'http://169.254.169.254/mcp', 'file:///etc/hostname']) {
      await expect(createMcpClient({ url, egress: 'public', allowedHosts: [], fetch: given }).listTools())
        .rejects.toBeInstanceOf(SafeFetchError);
    }
    expect(urls).toEqual([]);
  });

  it('is not reached for a refused redirect target', async () => {
    const server = await startServer(() => ({ status: 307, headers: { location: 'http://169.254.169.254/latest' } }));
    const { given, urls } = recording();
    await expect(createMcpClient({ url: server.url, egress: 'private', allowedPorts: [80, Number(new URL(server.url).port)], fetch: given }).listTools())
      .rejects.toMatchObject({ code: 'blocked_address' });
    expect(urls.every((url) => url === server.url)).toBe(true);
  });

  it('keeps maxRedirects and drops credentials on another origin', async () => {
    const other = await startServer((seen) => tools(seen) ?? (seen.method === 'initialize' ? undefined : { status: 202 }));
    const server = await startServer(() => ({ status: 307, headers: { location: other.url } }));
    const allowedPorts = [server.url, other.url].map((url) => Number(new URL(url).port));
    const options = { url: server.url, egress: 'private' as const, token: 'tk', allowedPorts, session: 'stateless' as const };
    await expect(createMcpClient({ ...options, maxRedirects: 0, fetch }).listTools()).rejects.toMatchObject({ code: 'too_many_redirects' });
    await createMcpClient({ ...options, fetch }).listTools();
    expect(other.requests.at(-1)!.headers.authorization).toBeUndefined();
  });

  it('is bound by timeoutMs even if it ignores the signal', async () => {
    const never: typeof fetch = () => new Promise<Response>(() => {});
    await expect(createMcpClient({ url: 'http://127.0.0.1/mcp', egress: 'private', timeoutMs: 100, fetch: never }).listTools())
      .rejects.toMatchObject({ code: 'timeout' });
  });

  it('reads a live SSE answer', async () => {
    const server = await startServer((seen) => (seen.method === 'tools/list'
      ? { headers: { 'content-type': 'text/event-stream' }, body: `data: ${result(seen, { tools: [] }).body}\n\n` }
      : undefined));
    await expect(createMcpClient({ url: server.url, egress: 'private', fetch }).listTools()).resolves.toEqual({ tools: [] });
  });
});
