import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { setOutboundSettingsProvider, type OutboundSettings } from '../../src/config/outbound.js';
import { createMcpClient, createMcpServerRegistry } from '../../src/mcp/index.js';

const db = { backend: 'sqlite', sqlite: {} } as never;
let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { id?: number; method?: string };
      if (body.id === undefined) return void res.writeHead(202).end();
      const result = body.method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } }
        : { tools: [] };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});

afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });
afterEach(() => setOutboundSettingsProvider(undefined));

const stored = () => ({ url, authHeaderName: 'Authorization', encryptedAuthHeaderValue: null, allowedTools: [], timeoutMs: 5000 });
const port = () => Number(new URL(url).port);

describe('MCP outbound addresses', () => {
  it('reaches a private server by default', async () => {
    const registry = createMcpServerRegistry(db, { env: {} });
    await expect(registry.assertAddress(url)).resolves.toBeUndefined();
    await expect(registry.connect(stored()).listTools()).resolves.toMatchObject({ tools: [] });
    await expect(createMcpClient({ url, allowedPorts: [port()] }).listTools()).resolves.toMatchObject({ tools: [] });
  });

  it('blocks by environment unless the host is listed', async () => {
    const blocked = createMcpServerRegistry(db, { env: { OUTBOUND_ALLOW_PRIVATE: 'false' } });
    await expect(blocked.assertAddress(url)).rejects.toMatchObject({ code: 'blocked_address' });
    await expect(blocked.connect(stored()).listTools()).rejects.toMatchObject({ code: 'blocked_address' });
    const listed = createMcpServerRegistry(db, { env: { OUTBOUND_ALLOW_PRIVATE: 'false', OUTBOUND_ALLOWED_HOSTS: '127.0.0.1' } });
    await expect(listed.connect(stored()).listTools()).resolves.toMatchObject({ tools: [] });
  });

  it('honours runtime changes in a registry and client made before them', async () => {
    let saved: OutboundSettings = {};
    setOutboundSettingsProvider(() => saved);
    const registry = createMcpServerRegistry(db, { env: {} });
    const client = registry.connect(stored());
    const direct = createMcpClient({ url, allowedPorts: [port()] });
    await expect(client.listTools()).resolves.toMatchObject({ tools: [] });

    saved = { allowPrivate: false };
    await expect(registry.assertAddress(url)).rejects.toMatchObject({ code: 'blocked_address' });
    await expect(client.listTools()).rejects.toMatchObject({ code: 'blocked_address' });
    await expect(direct.listTools()).rejects.toMatchObject({ code: 'blocked_address' });

    saved = { allowPrivate: false, allowedHosts: '127.0.0.1' };
    await expect(registry.assertAddress(url)).resolves.toBeUndefined();
    await expect(client.listTools()).resolves.toMatchObject({ tools: [] });
  });
});
