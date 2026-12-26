import { createServer } from 'node:http';
import {
  apiKeyAuthToMcp,
  authenticateApiKey,
  createInMemoryApiKeyStore,
  generateApiKey,
} from '@agent-fabric/core/auth';
import {
  createMcpHandler,
  defineMcpEvent,
  type McpAuthenticate,
  type McpEventDefinition,
  type McpToolDefinition,
} from '@agent-fabric/core/mcp';
import { createCapabilitiesHandler } from '@agent-fabric/core/ops';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { mcpEventsCheck } from '../src/mcpEvents.js';
import type { RunCommandOptions } from '../src/exec.js';

type CapabilityEventInput = NonNullable<NonNullable<Parameters<typeof createCapabilitiesHandler>[0]>['events']>[number];

const runOptions: RunCommandOptions = { cwd: process.cwd(), timeoutMs: 10_000, verbose: false };
const servers: Array<() => void> = [];

interface RealHandlerServerOptions {
  capabilitiesEvents?: readonly CapabilityEventInput[];
  mcpEvents?: readonly McpEventDefinition<unknown, unknown>[];
  grants: readonly string[];
}

async function startRealHandlerServer(
  opts: RealHandlerServerOptions,
): Promise<{ baseUrl: string; token: string }> {
  const generated = generateApiKey('af-test');
  const keyStore = createInMemoryApiKeyStore([
    {
      id: 'verify-key',
      keyHash: generated.hash,
      keyPrefix: generated.prefix,
      grants: [...opts.grants],
    },
  ]);

  const authenticate: McpAuthenticate = async (request) => {
    const result = await authenticateApiKey(request, { service: 'af-test', store: keyStore });
    return apiKeyAuthToMcp(result);
  };

  const echoTool: McpToolDefinition = {
    name: 'test_echo',
    description: 'Echoes the input message.',
    inputSchema: z.object({ message: z.string() }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false },
    handler: (args) => ({ message: args.message }),
  };

  const capabilitiesHandler = createCapabilitiesHandler({
    service: 'af-test',
    version: '1.0.0',
    events: opts.capabilitiesEvents,
  });

  const mcpHandler = createMcpHandler({
    name: 'af-test',
    version: '1.0.0',
    authenticate,
    tools: [echoTool],
    events: opts.mcpEvents,
  });

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', () => {
      void (async () => {
        const request = new Request(`http://127.0.0.1${req.url ?? '/'}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          body: req.method !== 'GET' && req.method !== 'HEAD' && chunks.length
            ? Buffer.concat(chunks)
            : undefined,
        });
        const url = new URL(request.url);
        let response: Response;
        if (url.pathname === '/api/capabilities' && request.method === 'GET') {
          response = capabilitiesHandler();
        } else if (url.pathname === '/api/mcp' && request.method === 'POST') {
          response = await mcpHandler(request);
        } else {
          response = new Response('not found', { status: 404 });
        }
        res.statusCode = response.status;
        response.headers.forEach((value, key) => res.setHeader(key, value));
        res.end(Buffer.from(await response.arrayBuffer()));
      })();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  servers.push(() => server.close());
  return { baseUrl: `http://127.0.0.1:${port}`, token: generated.key };
}

afterEach(() => {
  for (const close of servers.splice(0)) close();
});

function makeTaskCreatedEvent() {
  return defineMcpEvent({
    name: 'task.created',
    description: 'Emitted when a task is created',
    scopes: ['tasks:read'],
    payloadSchema: z.object({ id: z.string() }),
    check: () => ({ events: [], cursor: '0' }),
  });
}

describe('mcp-events against real @agent-fabric/core handlers', () => {
  it('passes when capabilities and MCP events agree', async () => {
    const taskCreated = makeTaskCreatedEvent();
    const { baseUrl, token } = await startRealHandlerServer({
      capabilitiesEvents: [
        { name: 'task.created', description: 'Emitted when a task is created', scopes: ['tasks:read'] },
      ],
      mcpEvents: [taskCreated],
      grants: ['tasks:read'],
    });

    const result = await mcpEventsCheck({ baseUrl, mcpToken: token })(runOptions);
    expect(result.ok, result.output).toBe(true);
    expect(result.name).toBe('mcp-events');
  });

  it('passes when the service has no events', async () => {
    const { baseUrl, token } = await startRealHandlerServer({
      grants: ['*'],
    });

    const result = await mcpEventsCheck({ baseUrl, mcpToken: token })(runOptions);
    expect(result.ok, result.output).toBe(true);
  });

  it('fails when capabilities and events/list disagree', async () => {
    const taskCreated = makeTaskCreatedEvent();
    const { baseUrl, token } = await startRealHandlerServer({
      capabilitiesEvents: [
        { name: 'task.created', description: 'Emitted when a task is created', scopes: ['tasks:read'] },
        { name: 'task.deleted', description: 'Emitted when a task is deleted', scopes: ['tasks:read'] },
      ],
      mcpEvents: [taskCreated],
      grants: ['*'],
    });

    const result = await mcpEventsCheck({ baseUrl, mcpToken: token })(runOptions);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('task.deleted');
  });

  it('fails with the scope hint when the key lacks the event scope', async () => {
    const taskCreated = makeTaskCreatedEvent();
    const { baseUrl, token } = await startRealHandlerServer({
      capabilitiesEvents: [
        { name: 'task.created', description: 'Emitted when a task is created', scopes: ['tasks:read'] },
      ],
      mcpEvents: [taskCreated],
      grants: ['other:read'],
    });

    const result = await mcpEventsCheck({ baseUrl, mcpToken: token })(runOptions);
    expect(result.ok).toBe(false);
    expect(result.output).toContain(
      'event task.created is in capabilities but missing from events/list (or the key lacks its scopes)',
    );
  });
});
