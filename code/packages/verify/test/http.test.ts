import { afterEach, describe, expect, it } from 'vitest';
import { httpCheck } from '../src/http.js';
import type { RunCommandOptions } from '../src/exec.js';

const runOptions: RunCommandOptions = { cwd: process.cwd(), timeoutMs: 10_000, verbose: false };
const servers: Array<() => void> = [];

async function startServer(handler: (request: Request) => Response): Promise<string> {
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const request = new Request(`http://127.0.0.1${req.url ?? '/'}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      const response = handler(request);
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

  it('reports a connection failure as a failed check', async () => {
    const result = await httpCheck({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 500 })(runOptions);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('FAIL http');
  });
});