/** `resolve`, `clientInfo` and `request` of `createMcpClient`, against a local test server. */
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcpClient, type McpClientOptions } from '../../src/mcp/index.js';

interface Seen {
  method: string;
  id?: unknown;
  params?: Record<string, unknown>;
}

/** A name that no DNS server knows: only `resolve` can give it an address. */
const HOST = 'gateway.nowhere.invalid';
const METADATA = '169.254.169.254';
const to = (address: string) => async () => [{ address, family: 4 }];

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
});

/** A JSON-RPC server of the older protocol. */
async function startServer() {
  const requests: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const seen = JSON.parse(Buffer.concat(chunks).toString()) as Seen;
      requests.push(seen);
      const reply = (body: object) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: seen.id, ...body }));
      };
      const failure = { error: { code: -32050, message: 'No such skill', data: { uri: 'skill://none' } } };
      if (seen.method === 'initialize') {
        reply({ result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } });
      } else if (seen.method === 'tools/list') {
        reply({ result: { tools: [] } });
      } else if (seen.method === 'skills/get') {
        reply(seen.params?.uri === 'skill://none' ? failure : { result: { skill: { uri: seen.params?.uri } } });
      } else if (seen.method === 'tools/call') {
        reply(failure);
      } else if (seen.id === undefined) {
        res.writeHead(202).end();
      } else {
        reply({ error: { code: -32601, message: 'Method not found' } });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const { port } = server.address() as { port: number };
  return { port, url: `http://127.0.0.1:${port}/mcp`, requests };
}

/** A `fetch` of the caller that reaches the test server whatever the name is. */
function localFetch(sent: string[]): typeof fetch {
  return (input, init) => {
    const url = new URL(String(input));
    sent.push(url.host);
    url.hostname = '127.0.0.1';
    return fetch(url, init);
  };
}

describe('resolve', () => {
  it('gives the address of a name for a client with a given fetch', async () => {
    const server = await startServer();
    const sent: string[] = [];
    const asked: string[] = [];
    const client = createMcpClient({
      url: `http://${HOST}:${server.port}/mcp`,
      fetch: localFetch(sent),
      resolve: async (hostname) => {
        asked.push(hostname);
        return [{ address: '93.184.216.34', family: 4 }];
      },
    });
    await expect(client.listTools()).resolves.toEqual({ tools: [] });
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(asked)).toEqual(new Set([HOST]));
    expect(new Set(sent)).toEqual(new Set([`${HOST}:${server.port}`]));
  });

  it('gives the address the own connection goes to', async () => {
    const server = await startServer();
    const client = createMcpClient({ url: `http://${HOST}:${server.port}/mcp`, egress: 'any', resolve: to('127.0.0.1') });
    await expect(client.listTools()).resolves.toEqual({ tools: [] });
  });

  it('is under the egress rules with a given fetch', async () => {
    const sent: string[] = [];
    const client = createMcpClient({ url: `http://${HOST}/mcp`, fetch: localFetch(sent), resolve: to(METADATA) });
    await expect(client.listTools()).rejects.toMatchObject({ name: 'SafeFetchError', code: 'blocked_address' });
    expect(sent).toEqual([]);
  });

  it('is under the egress rules on the own connection', async () => {
    const client = createMcpClient({ url: `http://${HOST}/mcp`, resolve: to(METADATA) });
    await expect(client.listTools()).rejects.toMatchObject({ name: 'SafeFetchError', code: 'blocked_address' });
  });
});

describe('clientInfo', () => {
  const told = async (options: Partial<McpClientOptions>) => {
    const server = await startServer();
    await createMcpClient({ url: server.url, egress: 'any', ...options }).listTools();
    return server.requests.find((r) => r.method === 'initialize')?.params?.clientInfo;
  };

  it('is what the server is told', async () => {
    const clientInfo = { name: 'af-keys-gateway', version: '1.2.3' };
    await expect(told({ clientInfo })).resolves.toEqual(clientInfo);
  });

  it('is core without one', async () => {
    await expect(told({})).resolves.toEqual({ name: '@agent-fabric/core', version: '0.0.0' });
  });
});

describe('request', () => {
  it("returns the server's result of a method without an own function", async () => {
    const server = await startServer();
    const client = createMcpClient({ url: server.url, egress: 'any' });
    await expect(client.request('skills/get', { uri: 'skill://a' })).resolves.toMatchObject({ skill: { uri: 'skill://a' } });
    expect(server.requests.find((r) => r.method === 'skills/get')?.params).toMatchObject({ uri: 'skill://a' });
  });

  it('brings a server error as callTool does', async () => {
    const server = await startServer();
    const client = createMcpClient({ url: server.url, egress: 'any' });
    const caught = (work: Promise<unknown>) => work.then(() => { throw new Error('no error'); }, (error: unknown) => error as Error);
    const called = await caught(client.callTool({ name: 'none' }));
    const requested = await caught(client.request('skills/get', { uri: 'skill://none' }));
    expect(requested).toMatchObject({ code: -32050, message: expect.stringContaining('No such skill'), data: { uri: 'skill://none' } });
    expect(requested.constructor).toBe(called.constructor);
    expect(requested.name).toBe(called.name);
  });

  it('ends with the signal of the caller', async () => {
    const server = await startServer();
    const client = createMcpClient({ url: server.url, egress: 'any' });
    const reason = new Error('left');
    await expect(client.request('skills/get', { uri: 'skill://a' }, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(server.requests).toEqual([]);
  });
});
