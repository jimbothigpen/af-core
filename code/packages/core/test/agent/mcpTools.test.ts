import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { loadMcpTools } from '../../src/agent/mcpTools.js';
import { createAgentRunner } from '../../src/agent/runner.js';
import type { AgentTool, McpToolClient } from '../../src/agent/types.js';
import { McpToolError, createMcpClient } from '../../src/mcp/client.js';
import { isPublicError } from '../../src/ops/publicErrorMark.js';
import { FakeChatModel, completion } from '../ai/fakes.js';

function fakeClient(overrides: Partial<McpToolClient> = {}): McpToolClient {
  return {
    listTools: async () => ({
      tools: [
        { name: 'lookup', description: 'Look something up', inputSchema: { type: 'object' } },
        { name: 'write', description: 'Write a record' },
        { name: 'undocumented' },
      ],
    }),
    callTool: async ({ name, arguments: args }) => ({
      content: [{ type: 'text', text: JSON.stringify({ tool: name, args }) }],
    }),
    ...overrides,
  };
}

describe('loadMcpTools', () => {
  it('adapts MCP tools into agent tools with a prefix', async () => {
    const tools = await loadMcpTools(fakeClient(), { prefix: 'mcp__' });
    expect(tools.map((tool) => tool.name)).toEqual(['mcp__lookup', 'mcp__write', 'mcp__undocumented']);
    expect(tools[0]!.description).toBe('Look something up');
    expect(tools[2]!.description).toBe('MCP tool undocumented');
  });

  it('filters by an include allow-list', async () => {
    const tools = await loadMcpTools(fakeClient(), { include: ['write'] });
    expect(tools.map((tool) => tool.name)).toEqual(['write']);
  });

  it('executes a tool and extracts text content', async () => {
    const tools = await loadMcpTools(fakeClient());
    const lookup = tools.find((tool) => tool.name === 'lookup')!;
    const output = await lookup.execute({ q: 'x' }, { signal: new AbortController().signal, step: 0, toolCallId: 'c1', tenantId: 'default' });
    expect(output).toBe('{"tool":"lookup","args":{"q":"x"}}');
  });

  it('formats image-only content as a placeholder with mimeType and byte size', async () => {
    const data = Buffer.alloc(1234, 0xab).toString('base64');
    const client = fakeClient({
      callTool: async () => ({ content: [{ type: 'image', data, mimeType: 'image/png' }] }),
    });
    const tools = await loadMcpTools(client);
    const output = await tools[0]!.execute({}, { signal: new AbortController().signal, step: 0, toolCallId: 'c1', tenantId: 'default' });
    expect(output).toBe('[image image/png, 1234 bytes]');
  });

  it('preserves text alongside image placeholders', async () => {
    const data = Buffer.from('hello').toString('base64');
    const client = fakeClient({
      callTool: async () => ({
        content: [
          { type: 'text', text: 'See chart:' },
          { type: 'image', data, mimeType: 'image/png' },
        ],
      }),
    });
    const tools = await loadMcpTools(client);
    const output = await tools[0]!.execute({}, { signal: new AbortController().signal, step: 0, toolCallId: 'c1', tenantId: 'default' });
    expect(output).toBe('See chart:\n[image image/png, 5 bytes]');
  });

  it('formats audio content as a placeholder with mimeType and byte size', async () => {
    const data = Buffer.alloc(256).toString('base64');
    const client = fakeClient({
      callTool: async () => ({ content: [{ type: 'audio', data, mimeType: 'audio/wav' }] }),
    });
    const tools = await loadMcpTools(client);
    const output = await tools[0]!.execute({}, { signal: new AbortController().signal, step: 0, toolCallId: 'c1', tenantId: 'default' });
    expect(output).toBe('[audio audio/wav, 256 bytes]');
  });

  it('formats resource content as a placeholder with uri', async () => {
    const client = fakeClient({
      callTool: async () => ({
        content: [
          { type: 'resource', resource: { uri: 'file:///tmp/report.txt', mimeType: 'text/plain', text: 'hi' } },
        ],
      }),
    });
    const tools = await loadMcpTools(client);
    const output = await tools[0]!.execute({}, { signal: new AbortController().signal, step: 0, toolCallId: 'c1', tenantId: 'default' });
    expect(output).toBe('[resource file:///tmp/report.txt]');
  });

  it('prefers structuredContent over text', async () => {
    const client = fakeClient({
      callTool: async () => ({ structuredContent: { answer: 42 }, content: [{ type: 'text', text: 'ignored' }] }),
    });
    const tools = await loadMcpTools(client);
    const output = await tools[0]!.execute({}, { signal: new AbortController().signal, step: 0, toolCallId: 'c1', tenantId: 'default' });
    expect(output).toEqual({ answer: 42 });
  });

  it('throws when the MCP server returns an error result', async () => {
    const client = fakeClient({
      callTool: async () => ({ isError: true, content: [{ type: 'text', text: 'boom' }] }),
    });
    const tools = await loadMcpTools(client);
    await expect(
      tools[0]!.execute({}, { signal: new AbortController().signal, step: 0, toolCallId: 'c1', tenantId: 'default' }),
    ).rejects.toThrow('boom');
  });

  it('gives the error text of a remote tool to the model, but no transport error', async () => {
    const context = { signal: new AbortController().signal, step: 0, toolCallId: 'c1', tenantId: 'default' };
    const failWith = (error: Error) => fakeClient({ callTool: async () => { throw error; } });
    const [remote] = await loadMcpTools(failWith(new McpToolError('project not found', { toolName: 'lookup' })));
    await expect(remote!.execute({}, context)).rejects.toSatisfy((error: unknown) => isPublicError(error) && error.message === 'project not found');
    const [transport] = await loadMcpTools(failWith(new Error('connect ECONNREFUSED db.internal.example')));
    await expect(transport!.execute({}, context)).rejects.toSatisfy((error: unknown) => !isPublicError(error));
  });

  it('reports failures through onError', async () => {
    const errors: string[] = [];
    const client = fakeClient({
      callTool: async () => {
        throw new Error('network down');
      },
    });
    const tools = await loadMcpTools(client, { onError: (error) => errors.push(error.message) });
    await expect(
      tools[0]!.execute({}, { signal: new AbortController().signal, step: 0, toolCallId: 'c1', tenantId: 'default' }),
    ).rejects.toThrow('network down');
    expect(errors).toEqual(['network down']);
  });

  it('aborts an in-flight tool call at once when the run signal aborts', async () => {
    const controller = new AbortController();
    const client = fakeClient({
      callTool: (_params, options) =>
        new Promise((_resolve, reject) => {
          const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    });

    const [tool] = await loadMcpTools(client);
    const pending = tool!.execute(
      {},
      { signal: controller.signal, step: 0, toolCallId: 'c1', tenantId: 'default' },
    );

    const abortError = new DOMException('Run stopped', 'AbortError');
    controller.abort(abortError);

    const outcome = await Promise.race([
      Promise.resolve(pending).then(
        () => new Error('expected rejection'),
        (error: unknown) => error,
      ),
      new Promise<Error>((resolve) =>
        setTimeout(() => resolve(new Error('timed out waiting for abort')), 100),
      ),
    ]);

    expect(outcome).toBe(abortError);
  });

  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  it('aborts an in-flight createMcpClient.callTool call when the run signal aborts', async () => {
    let markInFlight!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      markInFlight = resolve;
    });
    const openResponses = new Set<http.ServerResponse>();

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = req.method === 'POST' && chunks.length > 0
        ? JSON.parse(Buffer.concat(chunks).toString()) as { id?: unknown; method?: string }
        : {};

      if (body.method === 'server/discover') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } }));
        return;
      }
      if (body.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' },
          },
        }));
        return;
      }
      if (body.method === 'notifications/initialized' || body.method === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [{ name: 'slow_tool', description: 'Slow tool', inputSchema: { type: 'object' } }],
          },
        }));
        return;
      }
      if (body.method === 'tools/call') {
        openResponses.add(res);
        res.on('close', () => openResponses.delete(res));
        markInFlight();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    closers.push(async () => {
      for (const res of openResponses) res.destroy();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    });

    const client = createMcpClient({ url: `http://127.0.0.1:${port}/api/mcp`, egress: 'private' });
    const [tool] = await loadMcpTools(client);

    const controller = new AbortController();
    const pending = tool!.execute(
      {},
      { signal: controller.signal, step: 0, toolCallId: 'c1', tenantId: 'default' },
    );
    await inFlight;

    const abortError = new DOMException('Run stopped', 'AbortError');
    controller.abort(abortError);

    const outcome = await Promise.race([
      Promise.resolve(pending).then(
        () => new Error('expected rejection'),
        (error: unknown) => error,
      ),
      new Promise<Error>((resolve) =>
        setTimeout(() => resolve(new Error('timed out waiting for abort')), 200),
      ),
    ]);

    expect(outcome).toBe(abortError);
  });

  it('preserves remote inputSchema on the model request while keeping local zod tools unchanged', async () => {
    const remoteInputSchema = {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Item title' },
        count: { type: 'number', description: 'Item count' },
      },
      required: ['title'],
      additionalProperties: false,
    };
    const client = fakeClient({
      listTools: async () => ({
        tools: [
          {
            name: 'create_item',
            description: 'Create an item',
            inputSchema: remoteInputSchema,
          },
        ],
      }),
    });
    const mcpTools = await loadMcpTools(client);
    const localTool: AgentTool = {
      name: 'local_ping',
      description: 'Ping a target',
      inputSchema: z.object({ target: z.string().min(1) }).strict(),
      execute: ({ target }) => ({ pong: target }),
    };

    const model = new FakeChatModel('fake-model', [completion({ content: 'done' })]);
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [localTool],
      mcpTools,
    });

    await runner.run('test tools');

    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]!.tools).toEqual([
      {
        name: 'local_ping',
        description: 'Ping a target',
        parameters: {
          type: 'object',
          properties: { target: { type: 'string', minLength: 1 } },
          required: ['target'],
          additionalProperties: false,
        },
      },
      {
        name: 'create_item',
        description: 'Create an item',
        parameters: remoteInputSchema,
      },
    ]);
  });
});