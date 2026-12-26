import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mcpEventsCheck } from '../src/mcpEvents.js';
import { main } from '../src/cli.js';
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

interface MockServiceOptions {
  capabilitiesEvents?: unknown[];
  omitCapabilitiesEvents?: boolean;
  discover?: unknown;
  discoverStatus?: number;
  initialize?: unknown;
  eventsList?: unknown;
  advertiseEventsExtension?: boolean;
}

function makeServiceHandler(opts: MockServiceOptions): (request: Request) => Promise<Response> {
  const advertise = opts.advertiseEventsExtension ?? true;
  return async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === '/api/capabilities') {
      return Response.json({
        service: 'af-test',
        version: '1.0.0',
        runtimeFlags: { uiEnabled: false, oidcEnabled: false, mcpEnabled: true },
        scopes: [],
        mcpTools: [],
        ...(opts.omitCapabilitiesEvents ? {} : { events: opts.capabilitiesEvents ?? [] }),
        config: { schema: { type: 'object', properties: {} }, uiHints: {} },
      });
    }
    if (url.pathname === '/api/mcp' && request.method === 'POST') {
      if (request.headers.get('authorization') !== 'Bearer test-token') {
        return new Response('{}', { status: 401, headers: { 'www-authenticate': 'Bearer' } });
      }
      const rpc = (await request.json()) as { id: number; method: string };
      if (rpc.method === 'server/discover') {
        const body = opts.discover ?? {
          result: {
            supportedVersions: ['2026-07-28'],
            capabilities: advertise
              ? { extensions: { 'io.modelcontextprotocol/events': {} } }
              : {},
          },
        };
        return Response.json({ jsonrpc: '2.0', id: rpc.id, ...(body as object) }, { status: opts.discoverStatus ?? 200 });
      }
      if (rpc.method === 'initialize') {
        const body = opts.initialize ?? {
          result: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            serverInfo: { name: 'af-test', version: '1.0.0' },
          },
        };
        return Response.json({ jsonrpc: '2.0', id: rpc.id, ...(body as object) });
      }
      if (rpc.method === 'events/list') {
        const body = opts.eventsList ?? { result: { events: [] } };
        return Response.json({ jsonrpc: '2.0', id: rpc.id, ...(body as object) });
      }
      return Response.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } });
    }
    return new Response('not found', { status: 404 });
  };
}

afterEach(() => {
  for (const close of servers.splice(0)) close();
});

describe('af-verify mcp-events check', () => {
  it('passes a good service with valid events', async () => {
    const baseUrl = await startServer(makeServiceHandler({
      capabilitiesEvents: [
        { name: 'task.created', description: 'Emitted when a task is created', scopes: ['tasks:read'] },
      ],
      eventsList: {
        result: {
          events: [
            {
              name: 'task.created',
              description: 'Emitted when a task is created',
              delivery: ['poll'],
              inputSchema: { type: 'object', properties: {} },
              payloadSchema: { type: 'object', properties: { id: { type: 'string' } } },
            },
          ],
        },
      },
    }));

    const result = await mcpEventsCheck({ baseUrl, mcpToken: 'test-token' })(runOptions);
    expect(result.ok, result.output).toBe(true);
    expect(result.name).toBe('mcp-events');
  });

  it('passes a service without events', async () => {
    const baseUrl = await startServer(makeServiceHandler({
      omitCapabilitiesEvents: true,
      advertiseEventsExtension: false,
    }));

    const result = await mcpEventsCheck({ baseUrl, mcpToken: 'test-token' })(runOptions);
    expect(result.ok, result.output).toBe(true);
  });

  it('fails an old service that rejects server/discover', async () => {
    const baseUrl = await startServer(makeServiceHandler({
      omitCapabilitiesEvents: true,
      advertiseEventsExtension: false,
      discoverStatus: 400,
      discover: { error: { code: -32600, message: 'legacy endpoint' } },
    }));

    const result = await mcpEventsCheck({ baseUrl, mcpToken: 'test-token' })(runOptions);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('mcp.discover');
  });

  it('fails a service that no longer answers old initialize', async () => {
    const baseUrl = await startServer(makeServiceHandler({
      omitCapabilitiesEvents: true,
      advertiseEventsExtension: false,
      initialize: { error: { code: -32600, message: 'unsupported initialize' } },
    }));

    const result = await mcpEventsCheck({ baseUrl, mcpToken: 'test-token' })(runOptions);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('mcp.initialize');
  });

  it.each(['Task.created', 'created', 'task_created', 'task.', '.created'])(
    'fails when event name %s is not of the form thing.happened',
    async (badName) => {
      const baseUrl = await startServer(makeServiceHandler({
        capabilitiesEvents: [{ name: badName, description: 'Bad name event' }],
        eventsList: {
          result: {
            events: [
              {
                name: badName,
                description: 'Bad name event',
                delivery: ['poll'],
                inputSchema: { type: 'object' },
                payloadSchema: { type: 'object', properties: { id: { type: 'string' } } },
              },
            ],
          },
        },
      }));

      const result = await mcpEventsCheck({ baseUrl, mcpToken: 'test-token' })(runOptions);
      expect(result.ok).toBe(false);
      expect(result.output).toContain('thing.happened');
    },
  );

  it('fails when an event is missing description or payloadSchema', async () => {
    const baseUrl = await startServer(makeServiceHandler({
      capabilitiesEvents: [{ name: 'task.created', description: 'Emitted when a task is created' }],
      eventsList: {
        result: {
          events: [
            {
              name: 'task.created',
              delivery: ['poll'],
              inputSchema: { type: 'object' },
              payloadSchema: {},
            },
          ],
        },
      },
    }));

    const result = await mcpEventsCheck({ baseUrl, mcpToken: 'test-token' })(runOptions);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('description');
    expect(result.output).toContain('payloadSchema');
  });

  it('fails when lists in capabilities and events/list differ', async () => {
    const baseUrl = await startServer(makeServiceHandler({
      capabilitiesEvents: [
        { name: 'task.created', description: 'Emitted when a task is created' },
        { name: 'task.deleted', description: 'Emitted when a task is deleted' },
      ],
      eventsList: {
        result: {
          events: [
            {
              name: 'task.created',
              description: 'Emitted when a task is created',
              delivery: ['poll'],
              inputSchema: { type: 'object' },
              payloadSchema: { type: 'object', properties: { id: { type: 'string' } } },
            },
            {
              name: 'task.updated',
              description: 'Emitted when a task is updated',
              delivery: ['poll'],
              inputSchema: { type: 'object' },
              payloadSchema: { type: 'object', properties: { id: { type: 'string' } } },
            },
          ],
        },
      },
    }));

    const result = await mcpEventsCheck({ baseUrl, mcpToken: 'test-token' })(runOptions);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('task.deleted');
    expect(result.output).toContain('task.updated');
  });

  it('fails when event description in capabilities disagrees with events/list', async () => {
    const baseUrl = await startServer(makeServiceHandler({
      capabilitiesEvents: [
        { name: 'task.created', description: 'Wrong description' },
      ],
      eventsList: {
        result: {
          events: [
            {
              name: 'task.created',
              description: 'Emitted when a task is created',
              delivery: ['poll'],
              inputSchema: { type: 'object' },
              payloadSchema: { type: 'object', properties: { id: { type: 'string' } } },
            },
          ],
        },
      },
    }));

    const result = await mcpEventsCheck({ baseUrl, mcpToken: 'test-token' })(runOptions);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('description');
  });

  it('runs via CLI with --only mcp-events and --url', async () => {
    const baseUrl = await startServer(makeServiceHandler({
      omitCapabilitiesEvents: true,
      advertiseEventsExtension: false,
    }));
    const dir = mkdtempSync(join(tmpdir(), 'af-verify-events-cli-'));
    const prevToken = process.env.AF_VERIFY_MCP_TOKEN;
    process.env.AF_VERIFY_MCP_TOKEN = 'test-token';
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
      const code = await main(['--only', 'mcp-events', '--url', baseUrl, dir]);
      expect(code).toBe(0);
    } finally {
      if (prevToken === undefined) delete process.env.AF_VERIFY_MCP_TOKEN;
      else process.env.AF_VERIFY_MCP_TOKEN = prevToken;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
