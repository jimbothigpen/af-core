import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Client as ClientV2, StreamableHTTPClientTransport as StreamableHTTPClientTransportV2 } from '@modelcontextprotocol/client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  createLazyMcpGatewayHandler,
  createMcpHandler,
  type LazyMcpCatalogTool,
  type McpAuthContext,
  type McpToolAuditEvent,
} from '../../src/mcp/server.js';

const ENDPOINT = 'http://localhost/api/mcp';
const MODERN_VERSION = '2026-07-28';
const MODERN_HEADER = 'mcp-protocol-version';

type Handler = (request: Request) => Promise<Response>;
type Kind = 'eager' | 'lazy';

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
  [key: string]: unknown;
}

interface ParsedResponse {
  status: number;
  headers: Headers;
  contentType: string;
  messages: RpcMessage[];
  text: string;
}

function authFromHeader(request: Request): McpAuthContext | null {
  const header = request.headers.get('authorization');
  if (header === 'Bearer read-token') {
    return { subject: 'reader', scopes: ['read'], authMethod: 'api_key', tenantId: 'tenant-read' };
  }
  if (header === 'Bearer admin-token') {
    return { subject: 'admin', scopes: ['read', 'write'], authMethod: 'api_key' };
  }
  if (header === 'Bearer user-a-token') {
    return { subject: 'user-a', scopes: ['read'], authMethod: 'api_key', tenantId: 'tenant-a' };
  }
  if (header === 'Bearer user-b-token') {
    return { subject: 'user-b', scopes: ['read'], authMethod: 'api_key', tenantId: 'tenant-b' };
  }
  return null;
}

const lookupTool = {
  name: 'lookup',
  description: 'Read-only lookup',
  inputSchema: z.object({ query: z.string().min(1) }).strict(),
  annotations: { readOnlyHint: true, destructiveHint: false },
  scopes: ['read'],
  handler: ({ query }: { query: string }) => ({ query, score: 1 }),
};

const deleteTool = {
  name: 'delete_all',
  description: 'Destructive operation',
  inputSchema: z.object({ confirm: z.boolean() }).strict(),
  annotations: { readOnlyHint: false, destructiveHint: true },
  scopes: ['write'],
  handler: ({ confirm }: { confirm: boolean }) => ({ deleted: confirm }),
};

const floodTool = {
  name: 'flood',
  description: 'Returns more output than the budget allows',
  inputSchema: z.object({}).strict(),
  annotations: { readOnlyHint: true, destructiveHint: false },
  handler: () => 'F'.repeat(10_000),
};

const renamedTool = {
  name: 'new_lookup',
  formerNames: ['old_lookup'],
  description: 'Renamed lookup',
  inputSchema: z.object({ query: z.string() }).strict(),
  annotations: { readOnlyHint: true, destructiveHint: false },
  scopes: ['read'],
  handler: ({ query }: { query: string }) => ({ query, renamed: true }),
};

const zebraTool = {
  name: 'zebra',
  description: 'Zebra tool',
  inputSchema: z.object({}).strict(),
  annotations: { readOnlyHint: true, destructiveHint: false },
  handler: () => ({ zebra: true }),
};

const alphaTool = {
  name: 'alpha',
  description: 'Alpha tool',
  inputSchema: z.object({}).strict(),
  annotations: { readOnlyHint: true, destructiveHint: false },
  handler: () => ({ alpha: true }),
};

const eagerTools = [zebraTool, alphaTool, lookupTool, deleteTool, floodTool, renamedTool];

function lazyCatalog(): LazyMcpCatalogTool[] {
  const schema = (properties: Record<string, unknown> = {}) => ({
    type: 'object',
    properties,
    additionalProperties: false,
  });
  return [
    { name: 'zebra', description: 'Zebra tool', inputSchema: schema(), annotations: { readOnlyHint: true } },
    { name: 'alpha', description: 'Alpha tool', inputSchema: schema(), annotations: { readOnlyHint: true } },
    {
      name: 'lookup',
      description: 'Read-only lookup',
      inputSchema: schema({ query: { type: 'string' } }),
      annotations: { readOnlyHint: true },
      scopes: ['read'],
    },
    {
      name: 'delete_all',
      description: 'Destructive operation',
      inputSchema: schema({ confirm: { type: 'boolean' } }),
      annotations: { readOnlyHint: false, destructiveHint: true },
      scopes: ['write'],
    },
    {
      name: 'flood',
      description: 'Returns more output than the budget allows',
      inputSchema: schema(),
      annotations: { readOnlyHint: true },
    },
    {
      name: 'new_lookup',
      formerNames: ['old_lookup'],
      description: 'Renamed lookup',
      inputSchema: schema({ query: { type: 'string' } }),
      annotations: { readOnlyHint: true },
      scopes: ['read'],
    },
  ];
}

function lazyDispatch(name: string, args: Record<string, unknown>) {
  if (name === 'lookup') return { query: args.query, score: 1 };
  if (name === 'new_lookup') return { query: args.query, renamed: true };
  if (name === 'delete_all') return { deleted: args.confirm };
  if (name === 'flood') return 'F'.repeat(10_000);
  if (name === 'zebra') return { zebra: true };
  if (name === 'alpha') return { alpha: true };
  return { name, args };
}

function makeEager(extra: Record<string, unknown> = {}, audit: McpToolAuditEvent[] = []): Handler {
  return createMcpHandler({
    name: 'af-test',
    version: '9.9.9',
    authenticate: authFromHeader,
    onAudit: (event) => {
      audit.push(event);
    },
    tools: eagerTools,
    ...extra,
  } as Parameters<typeof createMcpHandler>[0]);
}

function makeLazy(extra: Record<string, unknown> = {}, audit: McpToolAuditEvent[] = []): Handler {
  return createLazyMcpGatewayHandler({
    name: 'af-test',
    version: '9.9.9',
    authenticate: authFromHeader,
    catalog: () => lazyCatalog(),
    dispatch: (name, args) => lazyDispatch(name, args),
    onAudit: (event) => {
      audit.push(event);
    },
    ...extra,
  } as Parameters<typeof createLazyMcpGatewayHandler>[0]);
}

function makeHandler(kind: Kind, extra: Record<string, unknown> = {}, audit: McpToolAuditEvent[] = []): Handler {
  return kind === 'eager' ? makeEager(extra, audit) : makeLazy(extra, audit);
}

function modernMeta(version = MODERN_VERSION): Record<string, unknown> {
  return {
    'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientInfo': { name: 'protocol-test', version: '1.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
}

function modernBody(method: string, params: Record<string, unknown> = {}, id: string | number = 1) {
  return {
    jsonrpc: '2.0',
    id,
    method,
    params: { ...params, _meta: modernMeta() },
  };
}

function modernHeaders(
  method: string,
  params: Record<string, unknown> = {},
  token: string | null = 'read-token',
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    [MODERN_HEADER]: MODERN_VERSION,
    'mcp-method': method,
    ...extra,
  };
  if (params.name !== undefined) headers['mcp-name'] = String(params.name);
  if (token) headers.authorization = `Bearer ${token}`;
  return { ...headers, ...extra };
}

async function post(
  handler: Handler,
  options: {
    body?: unknown;
    token?: string | null;
    headers?: Record<string, string>;
    url?: string;
    signal?: AbortSignal;
    method?: string;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(options.token === null ? {} : { authorization: `Bearer ${options.token ?? 'read-token'}` }),
    ...options.headers,
  };
  return handler(
    new Request(options.url ?? ENDPOINT, {
      method: options.method ?? 'POST',
      headers,
      body: options.body === undefined
        ? undefined
        : typeof options.body === 'string'
          ? options.body
          : JSON.stringify(options.body),
      signal: options.signal,
    }),
  );
}

async function modernPost(
  handler: Handler,
  method: string,
  params: Record<string, unknown> = {},
  options: {
    id?: string | number;
    token?: string | null;
    headers?: Record<string, string>;
    url?: string;
    signal?: AbortSignal;
  } = {},
): Promise<Response> {
  const id = options.id ?? 1;
  return post(handler, {
    body: modernBody(method, params, id),
    token: options.token ?? 'read-token',
    headers: modernHeaders(method, params, options.token ?? 'read-token', options.headers),
    url: options.url,
    signal: options.signal,
  });
}

function frameMessages(frame: string): RpcMessage[] {
  const data = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n');
  if (!data) return [];
  const parsed = JSON.parse(data) as RpcMessage | RpcMessage[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function parseResponse(response: Response): Promise<ParsedResponse> {
  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  let messages: RpcMessage[] = [];
  if (text) {
    if (contentType.includes('text/event-stream')) {
      messages = text.split(/\r?\n\r?\n/).flatMap(frameMessages);
    } else {
      const parsed = JSON.parse(text) as RpcMessage | RpcMessage[];
      messages = Array.isArray(parsed) ? parsed : [parsed];
    }
  }
  return { status: response.status, headers: response.headers, contentType, messages, text };
}

function messageFor(parsed: ParsedResponse, id: string | number): RpcMessage {
  const message = parsed.messages.find((entry) => entry.id === id);
  if (!message) throw new Error(`Missing JSON-RPC message ${id} in ${parsed.text}`);
  return message;
}

function toolText(message: RpcMessage): string {
  const content = (message.result as { content?: { type: string; text: string }[] } | undefined)?.content;
  return content?.[0]?.text ?? '';
}

function legacyOnlyWrapper(handler: Handler): Handler {
  return async (request: Request): Promise<Response> => {
    const body = await request.clone().json().catch(() => undefined) as
      | { id?: string | number; method?: string; params?: { _meta?: Record<string, unknown> } }
      | undefined;
    if (body?.method === 'server/discover' || body?.params?._meta?.['io.modelcontextprotocol/protocolVersion']) {
      return Response.json(
        { jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32600, message: 'legacy endpoint' } },
        { status: 400 },
      );
    }
    return handler(request);
  };
}

function endpointFor(kind: Kind): string {
  return kind === 'lazy' ? `${ENDPOINT}?mode=lazy` : ENDPOINT;
}

async function connectV2(handler: Handler, url = ENDPOINT, token = 'read-token') {
  const client = new ClientV2(
    { name: 'sdk-v2-test', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  const transport = new StreamableHTTPClientTransportV2(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: async (input, init) => handler(new Request(input, init)),
  });
  await client.connect(transport);
  return client;
}

async function connectLegacy(handler: Handler, url = ENDPOINT, token = 'read-token') {
  const client = new Client({ name: 'sdk-v1-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: async (input, init) => handler(new Request(input, init)),
  });
  await client.connect(transport);
  return client;
}

describe('minimal auto-negotiating fetch client', () => {
  it.each<Kind>(['eager', 'lazy'])('falls back from server/discover probe to legacy initialize on a legacy signal (%s)', async (kind) => {
    const handler = legacyOnlyWrapper(makeHandler(kind));
    const client = await connectV2(handler, endpointFor(kind));
    try {
      expect(client.getProtocolEra()).toBe('legacy');
      expect(client.getServerVersion()).toEqual({ name: 'af-test', version: '9.9.9' });
      expect(client.getServerCapabilities()).toHaveProperty('tools');

      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name);
      if (kind === 'eager') expect(names.slice(0, 2)).toEqual(['zebra', 'alpha']);
      else expect(names).toEqual(['mcp_describe_tool', 'mcp_call_tool']);

      const called = kind === 'eager'
        ? await client.callTool({ name: 'lookup', arguments: { query: 'alpha' } })
        : await client.callTool({ name: 'mcp_call_tool', arguments: { name: 'lookup', arguments: { query: 'alpha' } } });
      expect(called.content).toEqual([{ type: 'text', text: '{"query":"alpha","score":1}' }]);
    } finally {
      await client.close();
    }
  });

  it.each<Kind>(['eager', 'lazy'])('negotiates modern via server/discover probe and serves ordinary calls (%s)', async (kind) => {
    const handler = makeHandler(kind);
    const client = await connectV2(handler, endpointFor(kind));
    try {
      expect(client.getProtocolEra()).toBe('modern');
      const discover = client.getDiscoverResult();
      expect(discover?.supportedVersions).toContain(MODERN_VERSION);
      expect(discover?.capabilities).toHaveProperty('tools');

      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name);
      if (kind === 'eager') expect(names.slice(0, 2)).toEqual(['zebra', 'alpha']);
      else expect(names).toEqual(['mcp_describe_tool', 'mcp_call_tool']);
      expect(listed.ttlMs).toBe(60_000);
      expect(listed.cacheScope).toBe('private');

      const allowed = kind === 'eager'
        ? await client.callTool({ name: 'lookup', arguments: { query: 'alpha' } })
        : await client.callTool({ name: 'mcp_call_tool', arguments: { name: 'lookup', arguments: { query: 'alpha' } } });
      expect(allowed.content).toEqual([{ type: 'text', text: '{"query":"alpha","score":1}' }]);

      const denied = kind === 'eager'
        ? await client.callTool({ name: 'delete_all', arguments: { confirm: true } })
        : await client.callTool({ name: 'mcp_call_tool', arguments: { name: 'delete_all', arguments: { confirm: true } } });
      expect(denied.isError).toBe(true);
      expect((denied.content as Array<{ text: string }>)[0]!.text).toContain('Missing required scope(s): write');
    } finally {
      await client.close();
    }
  });

  it.each<Kind>(['eager', 'lazy'])('sdk v1 client keeps working for legacy initialize, list, call, and denied scopes (%s)', async (kind) => {
    const handler = makeHandler(kind);
    const client = await connectLegacy(handler, endpointFor(kind));
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name);
      if (kind === 'eager') expect(names.slice(0, 2)).toEqual(['zebra', 'alpha']);
      else expect(names).toEqual(['mcp_describe_tool', 'mcp_call_tool']);
      expect((listed as Record<string, unknown>).ttlMs).toBeUndefined();
      expect((listed as Record<string, unknown>).cacheScope).toBeUndefined();

      const allowed = kind === 'eager'
        ? await client.callTool({ name: 'lookup', arguments: { query: 'alpha' } })
        : await client.callTool({ name: 'mcp_call_tool', arguments: { name: 'lookup', arguments: { query: 'alpha' } } });
      expect(allowed.content).toEqual([{ type: 'text', text: '{"query":"alpha","score":1}' }]);

      const denied = kind === 'eager'
        ? await client.callTool({ name: 'delete_all', arguments: { confirm: true } })
        : await client.callTool({ name: 'mcp_call_tool', arguments: { name: 'delete_all', arguments: { confirm: true } } });
      expect(denied.isError).toBe(true);
      expect((denied.content as Array<{ text: string }>)[0]!.text).toContain('Missing required scope(s): write');
    } finally {
      await client.close();
    }
  });
});

describe('legacy batch and mapped gateway failures', () => {
  it('returns all distinct JSON-RPC results for a legacy batch request', async () => {
    const handler = makeEager();
    const response = await post(handler, {
      body: [
        { jsonrpc: '2.0', id: 101, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 102, method: 'tools/call', params: { name: 'lookup', arguments: { query: 'beta' } } },
      ],
    });
    const parsed = await parseResponse(response);
    expect(parsed.status).toBe(200);
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages.map((message) => message.id).sort()).toEqual([101, 102]);
    const listed = messageFor(parsed, 101);
    expect((listed.result?.tools as Array<{ name: string }>)[0]!.name).toBe('zebra');
    expect(toolText(messageFor(parsed, 102))).toBe('{"query":"beta","score":1}');
  });

  it('maps catalog failures through a custom errorMapper in both eras', async () => {
    const errorMapper = vi.fn((_error: unknown) => new Response(JSON.stringify({ message: 'catalog unavailable' }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    }));
    const handler = createLazyMcpGatewayHandler({
      name: 'gateway',
      version: '1',
      authenticate: authFromHeader,
      catalog: () => {
        throw new Error('catalog down');
      },
      dispatch: () => ({ ok: true }),
      errorMapper,
    });

    const legacy = await parseResponse(await post(handler, {
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      },
    }));
    expect(legacy.status).toBe(503);
    expect(JSON.parse(legacy.text)).toMatchObject({ message: 'catalog unavailable' });

    const modern = await parseResponse(await modernPost(handler, 'tools/list', {}, { id: 2 }));
    expect(modern.status).toBe(503);
    expect(JSON.parse(modern.text)).toMatchObject({ message: 'catalog unavailable' });
    expect(errorMapper).toHaveBeenCalledTimes(2);
    expect(errorMapper.mock.calls[0]![0]).toBeInstanceOf(Error);
  });
});

describe('refused requests (1.x and 2.x)', () => {
  it('refuses Mcp-Method or Mcp-Name that does not fit the body (2.x only)', async () => {
    const handler = makeEager();

    const badMethod = await parseResponse(await modernPost(handler, 'tools/list', {}, {
      headers: { 'mcp-method': 'tools/call' },
    }));
    expect(badMethod.status).toBe(400);

    const badName = await parseResponse(await modernPost(
      handler,
      'tools/call',
      { name: 'lookup', arguments: { query: 'alpha' } },
      { headers: { 'mcp-name': 'other_tool' } },
    ));
    expect(badName.status).toBe(400);
  });

  it.each(['1.x', '2.x'] as const)('refuses too large body with 413 (%s)', async (era) => {
    const handler = makeEager({ maxBodyBytes: 256 });
    const statuses: number[] = [];
    const trackingHandler: Handler = async (request) => {
      const response = await handler(request);
      statuses.push(response.status);
      return response;
    };

    const client = era === '2.x'
      ? await connectV2(trackingHandler)
      : await connectLegacy(trackingHandler);
    try {
      await expect(
        client.callTool({ name: 'lookup', arguments: { query: 'x'.repeat(500) } }),
      ).rejects.toThrow();
      expect(statuses).toContain(413);
    } finally {
      await client.close();
    }
  });

  it.each(['1.x', '2.x'] as const)('refuses unauthenticated requests with 401 and WWW-Authenticate (%s)', async (era) => {
    const handler = makeEager();
    const seen: Array<{ status: number; wwwAuthenticate: string | null }> = [];
    const noAuthHandler: Handler = async (request) => {
      const headers = new Headers(request.headers);
      headers.delete('authorization');
      const response = await handler(new Request(request, { headers }));
      seen.push({ status: response.status, wwwAuthenticate: response.headers.get('www-authenticate') });
      return response;
    };

    if (era === '2.x') {
      await expect(connectV2(noAuthHandler, ENDPOINT, '')).rejects.toThrow();
    } else {
      await expect(connectLegacy(noAuthHandler, ENDPOINT, '')).rejects.toThrow();
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]!.status).toBe(401);
    expect(seen[0]!.wwwAuthenticate).toMatch(/^Bearer/);
  });
});

describe('concurrent users isolation (1.x and 2.x)', () => {
  it.each(['1.x', '2.x'] as const)('two users at the same time never see each other\'s tools (%s)', async (era) => {
    const handler = createLazyMcpGatewayHandler({
      name: 'tenant-gateway',
      version: '1.0.0',
      authenticate: authFromHeader,
      catalog: async (auth) => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        const tenant = auth.tenantId ?? 'default';
        return [
          {
            name: `tool_${tenant}`,
            description: `Tool for ${tenant}`,
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            annotations: { readOnlyHint: true },
          },
        ];
      },
      dispatch: (name, _args, context) => ({ called: name, tenant: context.tenantId, subject: context.auth.subject }),
    });

    const connect = (token: string) => (era === '2.x'
      ? connectV2(handler, ENDPOINT, token)
      : connectLegacy(handler, ENDPOINT, token));

    const [clientA, clientB] = await Promise.all([
      connect('user-a-token'),
      connect('user-b-token'),
    ]);

    try {
      const [listA, listB] = await Promise.all([
        clientA.listTools(),
        clientB.listTools(),
      ]);
      expect(listA.tools.map((t) => t.name)).toEqual(['tool_tenant-a']);
      expect(listB.tools.map((t) => t.name)).toEqual(['tool_tenant-b']);

      const [callA, callB] = await Promise.all([
        clientA.callTool({ name: 'tool_tenant-a', arguments: {} }),
        clientB.callTool({ name: 'tool_tenant-b', arguments: {} }),
      ]);
      expect(JSON.parse((callA.content as Array<{ text: string }>)[0]!.text)).toEqual({
        called: 'tool_tenant-a',
        tenant: 'tenant-a',
        subject: 'user-a',
      });
      expect(JSON.parse((callB.content as Array<{ text: string }>)[0]!.text)).toEqual({
        called: 'tool_tenant-b',
        tenant: 'tenant-b',
        subject: 'user-b',
      });

      const [crossA, crossB] = await Promise.all([
        clientA.callTool({ name: 'tool_tenant-b', arguments: {} }),
        clientB.callTool({ name: 'tool_tenant-a', arguments: {} }),
      ]);
      expect(crossA.isError).toBe(true);
      expect(crossB.isError).toBe(true);
    } finally {
      await Promise.all([clientA.close(), clientB.close()]);
    }
  });
});

describe('cancellation and long-running handle hygiene (1.x and 2.x)', () => {
  it.each(['1.x', '2.x'] as const)('cancelling a request aborts context.signal (%s)', async (era) => {
    let signalAborted = false;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let abortedResolve!: () => void;
    const aborted = new Promise<void>((resolve) => {
      abortedResolve = resolve;
    });

    const slowTool = {
      name: 'slow',
      description: 'Waits until aborted',
      inputSchema: z.object({}).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false },
      handler: async (_args: Record<string, unknown>, context: { signal: AbortSignal }) => {
        if (context.signal.aborted) {
          signalAborted = true;
          abortedResolve();
        } else {
          context.signal.addEventListener('abort', () => {
            signalAborted = true;
            abortedResolve();
          }, { once: true });
        }
        startedResolve();
        await aborted;
        return { aborted: true };
      },
    };

    const handler = createMcpHandler({
      name: 'cancel-test',
      version: '1.0.0',
      authenticate: authFromHeader,
      tools: [slowTool],
    });

    const client = era === '2.x'
      ? await connectV2(handler)
      : await connectLegacy(handler);
    try {
      const controller = new AbortController();
      const pending = era === '2.x'
        ? (client as ClientV2).callTool({ name: 'slow', arguments: {} }, { signal: controller.signal })
        : (client as Client).callTool({ name: 'slow', arguments: {} }, undefined, { signal: controller.signal });
      await started;
      if (era === '2.x') {
        controller.abort(new Error('client cancelled'));
      } else {
        // 1.x StreamableHTTPClientTransport only aborts the in-flight HTTP request on transport/client close.
        await client.close();
      }
      await expect(pending).rejects.toThrow();
      await aborted;
      expect(signalAborted).toBe(true);
    } finally {
      await client.close();
    }
  });

  it.each(['1.x', '2.x'] as const)('200 calls leave no open handle (%s)', async (era) => {
    const handler = makeEager();
    const client = era === '2.x'
      ? await connectV2(handler)
      : await connectLegacy(handler);

    // Warm up once so any one-time timers/resources are already accounted for.
    await client.callTool({ name: 'lookup', arguments: { query: 'warmup' } });
    const baseline = process.getActiveResourcesInfo().length;

    try {
      for (let i = 0; i < 200; i += 1) {
        const res = await client.callTool({ name: 'lookup', arguments: { query: `q-${i}` } });
        expect((res.content as Array<{ text: string }>)[0]!.text).toBe(`{"query":"q-${i}","score":1}`);
      }
    } finally {
      await client.close();
    }

    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = process.getActiveResourcesInfo().length;
    expect(after).toBeLessThanOrEqual(baseline);
  });
});

describe('1.x response header stripping and option validation', () => {
  it('strips SSE transport headers from a 1.x tools/list response, leaving only content-type', async () => {
    const handler = makeEager();
    const response = await post(handler, {
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(response.status).toBe(200);
    expect([...response.headers.keys()]).toEqual(['content-type']);
  });

  it.each(['eager', 'lazy'] as const)('rejects invalid listTtlMs and maxSubscriptions on %s handlers with RangeError', (kind) => {
    for (const badValue of [-5, 1.5, Number.NaN]) {
      expect(() => makeHandler(kind, { listTtlMs: badValue })).toThrow(RangeError);
      expect(() => makeHandler(kind, { listTtlMs: badValue })).toThrow(/listTtlMs/);
      expect(() => makeHandler(kind, { maxSubscriptions: badValue })).toThrow(RangeError);
      expect(() => makeHandler(kind, { maxSubscriptions: badValue })).toThrow(/maxSubscriptions/);
    }
    expect(() => makeHandler(kind, { listTtlMs: 0, maxSubscriptions: 0 })).not.toThrow();
  });
});

