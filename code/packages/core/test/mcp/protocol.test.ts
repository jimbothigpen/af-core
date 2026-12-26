import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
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

interface AutoClientOptions {
  versionNegotiation?: { mode: 'auto' };
  token?: string | null;
  url?: string;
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

function withTimeout<T>(promise: Promise<T>, ms: number, label = 'operation'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface SseState {
  buffer: string;
}

async function readSseMessage(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
  state: SseState,
): Promise<RpcMessage | null> {
  for (;;) {
    const separator = state.buffer.indexOf('\n\n');
    if (separator >= 0) {
      const frame = state.buffer.slice(0, separator);
      state.buffer = state.buffer.slice(separator + 2);
      const messages = frameMessages(frame);
      if (messages.length > 0) return messages[0]!;
      continue;
    }
    const { value, done } = await reader.read();
    if (done) return null;
    state.buffer += decoder.decode(value, { stream: true });
  }
}

class MinimalFetchMcpClient {
  mode: 'uninitialized' | 'modern' | 'legacy' = 'uninitialized';
  negotiated: Record<string, unknown> | undefined;
  private nextId = 1;

  constructor(
    private readonly handler: Handler,
    private readonly options: AutoClientOptions = {},
  ) {}

  private token(): string | null {
    return this.options.token === undefined ? 'read-token' : this.options.token;
  }

  async discover(): Promise<{ mode: 'modern' | 'legacy'; result: Record<string, unknown>; probe: ParsedResponse }> {
    const probeId = this.nextId++;
    const probeResponse = await modernPost(this.handler, 'server/discover', {}, {
      id: probeId,
      token: this.token(),
      url: this.options.url,
    });
    const probe = await parseResponse(probeResponse);
    const probeMessage = probe.messages.find((entry) => entry.id === probeId);
    const versions = (probeMessage?.result as { supportedVersions?: unknown } | undefined)?.supportedVersions;
    if (probeMessage?.result && Array.isArray(versions) && versions.includes(MODERN_VERSION)) {
      this.mode = 'modern';
      this.negotiated = probeMessage.result;
      return { mode: 'modern', result: probeMessage.result, probe };
    }

    const legacySignal = probeMessage?.error && [-32600, -32601].includes(probeMessage.error.code);
    if (!legacySignal) throw new Error(`Modern discovery failed without legacy signal: ${probe.text}`);
    const initId = this.nextId++;
    const initResponse = await post(this.handler, {
      token: this.token(),
      url: this.options.url,
      body: {
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'protocol-test', version: '1.0.0' },
        },
      },
    });
    const init = await parseResponse(initResponse);
    const initMessage = init.messages.find((entry) => entry.id === initId);
    if (!initMessage?.result) {
      throw new Error(`server/discover and initialize both failed: ${probe.text} / ${init.text}`);
    }
    this.mode = 'legacy';
    this.negotiated = initMessage.result;
    return { mode: 'legacy', result: initMessage.result, probe };
  }

  async request(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<{ message: RpcMessage; parsed: ParsedResponse }> {
    if (this.mode === 'uninitialized') await this.discover();
    const id = this.nextId++;
    const response = this.mode === 'modern'
      ? await modernPost(this.handler, method, params, { id, token: this.token(), url: this.options.url })
      : await post(this.handler, {
        token: this.token(),
        url: this.options.url,
        body: { jsonrpc: '2.0', id, method, params },
      });
    const parsed = await parseResponse(response);
    const message = parsed.messages.find((entry) => entry.id === id);
    if (!message) throw new Error(`Missing response ${id} for ${method}: ${parsed.text}`);
    return { message, parsed };
  }

  async listTools(params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const { message } = await this.request('tools/list', params);
    if (message.error) throw new Error(message.error.message);
    return message.result!;
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<RpcMessage> {
    const { message } = await this.request('tools/call', { name, arguments: args });
    if (message.error) throw new Error(message.error.message);
    return message;
  }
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
    const client = new MinimalFetchMcpClient(handler, { versionNegotiation: { mode: 'auto' } });
    const discovery = await client.discover();
    expect(discovery.mode).toBe('legacy');
    expect(discovery.result.serverInfo).toEqual({ name: 'af-test', version: '9.9.9' });
    expect(discovery.result.capabilities).toHaveProperty('tools');

    const listed = await client.listTools();
    const names = (listed.tools as Array<{ name: string }>).map((tool) => tool.name);
    if (kind === 'eager') expect(names.slice(0, 2)).toEqual(['zebra', 'alpha']);
    else expect(names).toEqual(['mcp_describe_tool', 'mcp_call_tool']);

    const called = kind === 'eager'
      ? await client.callTool('lookup', { query: 'alpha' })
      : await client.callTool('mcp_call_tool', { name: 'lookup', arguments: { query: 'alpha' } });
    expect(toolText(called)).toBe('{"query":"alpha","score":1}');
  });

  it.each<Kind>(['eager', 'lazy'])('negotiates modern via server/discover probe and serves ordinary calls (%s)', async (kind) => {
    const handler = makeHandler(kind);
    const client = new MinimalFetchMcpClient(handler, { versionNegotiation: { mode: 'auto' } });
    const discovery = await client.discover();
    expect(discovery.mode).toBe('modern');
    expect(discovery.result.supportedVersions).toContain(MODERN_VERSION);
    expect(discovery.result.capabilities).toHaveProperty('tools');

    const listed = await client.listTools();
    expect(listed.resultType).toBe('complete');
    expect(listed.ttlMs).toBe(60_000);
    expect(listed.cacheScope).toBe('private');

    const called = kind === 'eager'
      ? await client.callTool('lookup', { query: 'alpha' })
      : await client.callTool('mcp_call_tool', { name: 'lookup', arguments: { query: 'alpha' } });
    expect(toolText(called)).toBe('{"query":"alpha","score":1}');
  });

  it.each<Kind>(['eager', 'lazy'])('sdk v1 client keeps working for legacy initialize, list, call, and denied scopes (%s)', async (kind) => {
    const handler = makeHandler(kind);
    const client = await connectLegacy(handler);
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
    const errorMapper = vi.fn(() => new Response(JSON.stringify({ message: 'catalog unavailable' }), {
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

