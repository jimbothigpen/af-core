import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcpClient, McpProtocolError } from '../../src/mcp/index.js';

interface Message { id?: number | string; method: string }
interface Reply { status: number; body?: unknown }

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  })));
});

const result = (message: Message, value: unknown): Reply =>
  ({ status: 200, body: { jsonrpc: '2.0', id: message.id, result: value } });

/** A server from before `server/discover`: it answers 404 to what it does not know. */
function oldServer(message: Message): Reply {
  if (message.method === 'initialize') {
    return result(message, {
      protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'old', version: '1' },
    });
  }
  if (message.method === 'notifications/initialized') return { status: 202 };
  if (message.method === 'tools/list') return result(message, { tools: [{ name: 'echo' }] });
  return { status: 404 };
}

async function start(answer: (message: Message) => Reply) {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => {
      const message = JSON.parse(text) as Message;
      seen.push(message.method);
      const reply = answer(message);
      res.writeHead(reply.status, reply.body === undefined ? {} : { 'content-type': 'application/json' });
      res.end(reply.body === undefined ? undefined : JSON.stringify(reply.body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return { seen, client: createMcpClient({ url, egress: 'private' }) };
}

describe('a server that answers 404 to server/discover', () => {
  it('is reached through initialize', async () => {
    const { client, seen } = await start(oldServer);

    await expect(client.listTools()).resolves.toEqual({ tools: [{ name: 'echo' }] });
    expect(seen).toEqual(['server/discover', 'initialize', 'notifications/initialized', 'tools/list']);
  });

  it.each([
    ['no body', undefined],
    ['a JSON-RPC error with id null', { jsonrpc: '2.0', id: null, error: { code: -32601, message: 'Method not found' } }],
  ])('gives the caller the 404 of initialize, after a 404 with %s', async (_name, body) => {
    const { client, seen } = await start((message) => ({
      status: 404, body: message.method === 'server/discover' ? body : undefined,
    }));

    await expect(client.listTools()).rejects.toMatchObject({ status: 404 });
    expect(seen).toEqual(['server/discover', 'initialize']);
  });

  it('is refused when the 404 has another id than the request', async () => {
    const { client, seen } = await start((message) => (message.method === 'server/discover'
      ? { status: 404, body: { jsonrpc: '2.0', id: 'other', error: { code: -32601, message: 'Method not found' } } }
      : oldServer(message)));

    const error = await client.listTools().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(McpProtocolError);
    expect(error).toMatchObject({ status: 404 });
    expect(seen).toEqual(['server/discover']);
  });
});
