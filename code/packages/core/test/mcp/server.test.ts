import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { PublicError } from '../../src/ops/errors.js';
import {
  createScopeMatcher,
  createMcpHandler,
  createLazyMcpGatewayHandler,
  type McpAuthContext,
  type McpToolAuditEvent,
} from '../../src/mcp/server.js';

const ENDPOINT = 'http://localhost/api/mcp';

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function authFromHeader(request: Request): McpAuthContext | null {
  const header = request.headers.get('authorization');
  if (header === 'Bearer read-token') return { subject: 'user-1', scopes: ['read'], authMethod: 'api_key' };
  if (header === 'Bearer admin-token') return { subject: 'admin-1', scopes: ['read', 'write'], authMethod: 'api_key' };
  return null;
}

function makeHandler(audit: McpToolAuditEvent[] = [], maxOutputChars?: number) {
  return createMcpHandler({
    name: 'af-test',
    version: '9.9.9',
    authenticate: authFromHeader,
    maxOutputChars,
    onAudit: (event) => {
      audit.push(event);
    },
    tools: [
      {
        name: 'lookup',
        description: 'Read-only lookup',
        inputSchema: z.object({ query: z.string().min(1) }).strict(),
        annotations: { readOnlyHint: true, destructiveHint: false },
        scopes: ['read'],
        handler: ({ query }) => ({ query, score: 1 }),
      },
      {
        name: 'delete_all',
        description: 'Destructive operation',
        inputSchema: z.object({ confirm: z.boolean() }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: true },
        scopes: ['write'],
        handler: ({ confirm }) => ({ deleted: confirm }),
      },
      {
        name: 'flood',
        description: 'Returns more output than the budget allows',
        inputSchema: z.object({}).strict(),
        annotations: { readOnlyHint: true, destructiveHint: false },
        handler: () => 'F'.repeat(10_000),
      },
      {
        name: 'explode',
        description: 'Always throws',
        inputSchema: z.object({}).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false },
        handler: () => {
          throw new PublicError(500, 'handler_error', 'handler blew up');
        },
      },
    ],
  });
}

async function rpc(
  handler: (request: Request) => Promise<Response>,
  body: Record<string, unknown>,
  token: string | null = 'read-token',
): Promise<{ status: number; body: JsonRpcResponse }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await handler(new Request(ENDPOINT, { method: 'POST', headers, body: JSON.stringify(body) }));
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as JsonRpcResponse) : ({} as JsonRpcResponse) };
}

function toolText(body: JsonRpcResponse): string {
  const result = body.result as { content: { type: string; text: string }[] };
  return result.content[0]!.text;
}

describe('createMcpHandler transport contract', () => {
  it('rejects requests without a bearer token with 401 + WWW-Authenticate', async () => {
    const handler = makeHandler();
    const response = await handler(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    await expect(response.json()).resolves.toMatchObject({ error: 'unauthorized' });
  });

  it('rejects an unknown bearer token with 401', async () => {
    const handler = makeHandler();
    const { status } = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'ping' }, 'wrong-token');
    expect(status).toBe(401);
  });

  it('returns 503 authentication_unavailable with Retry-After 5 and logs when authenticate throws', async () => {
    const logger = { error: vi.fn() };
    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      logger,
      authenticate: () => {
        throw new Error('introspection down');
      },
      tools: [],
    });
    const response = await handler(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: '{}',
      }),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    await expect(response.json()).resolves.toMatchObject({ error: 'authentication_unavailable' });
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('keeps PublicError status when authenticate throws a PublicError', async () => {
    const logger = { error: vi.fn() };
    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      logger,
      authenticate: () => {
        throw new PublicError(403, 'tenant_blocked', 'Tenant blocked');
      },
      tools: [],
    });
    const response = await handler(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: '{}',
      }),
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: 'tenant_blocked',
      message: 'Tenant blocked',
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('rejects empty tool names at construction time on createMcpHandler', () => {
    expect(() =>
      createMcpHandler({
        name: 'af-test',
        version: '1.0.0',
        authenticate: authFromHeader,
        tools: [
          {
            name: '',
            description: 'Empty name',
            inputSchema: z.object({}).strict(),
            annotations: { readOnlyHint: true, destructiveHint: false },
            handler: () => ({}),
          },
        ],
      }),
    ).toThrow(/MCP tool name/);
  });

  it('answers GET and DELETE with 405 + Allow: POST', async () => {
    const handler = makeHandler();
    for (const method of ['GET', 'DELETE', 'PUT', 'PATCH']) {
      const response = await handler(new Request(ENDPOINT, { method }));
      expect(response.status, method).toBe(405);
      expect(response.headers.get('allow'), method).toBe('POST');
    }
  });

  it('rejects non-strict tool schemas at construction time', () => {
    expect(() =>
      createMcpHandler({
        name: 'af-test',
        version: '1.0.0',
        authenticate: authFromHeader,
        tools: [
          {
            name: 'loose',
            description: 'Loose schema',
            // Deliberately not `.strict()`.
            inputSchema: z.object({ a: z.string() }),
            annotations: { readOnlyHint: true, destructiveHint: false },
            handler: () => ({}),
          },
        ],
      }),
    ).toThrow(/strict Zod object/);
  });

  it('rejects duplicate tool names at construction time', () => {
    const tool = {
      name: 'dup',
      description: 'Duplicate',
      inputSchema: z.object({}).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false },
      handler: () => ({}),
    };
    expect(() =>
      createMcpHandler({ name: 'af-test', version: '1.0.0', authenticate: authFromHeader, tools: [tool, tool] }),
    ).toThrow(/Duplicate MCP tool/);
  });
});

describe('createMcpHandler protocol', () => {
  it('handles initialize with server info', async () => {
    const handler = makeHandler();
    const { status, body } = await rpc(handler, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    expect(status).toBe(200);
    const result = body.result as { serverInfo: { name: string; version: string }; capabilities: unknown };
    expect(result.serverInfo).toEqual({ name: 'af-test', version: '9.9.9' });
    expect(result.capabilities).toHaveProperty('tools');
  });

  it('lists tools with annotations and strict JSON schemas', async () => {
    const handler = makeHandler();
    const { body } = await rpc(handler, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const tools = (body.result as { tools: Record<string, unknown>[] }).tools;
    const lookup = tools.find((tool) => tool.name === 'lookup')!;
    expect(lookup.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
    const schema = lookup.inputSchema as { additionalProperties: boolean; required: string[] };
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(['query']);

    const destructive = tools.find((tool) => tool.name === 'delete_all')!;
    expect(destructive.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
  });

  it('calls a tool and returns compact JSON', async () => {
    const handler = makeHandler();
    const { status, body } = await rpc(handler, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'lookup', arguments: { query: 'alpha' } },
    });
    expect(status).toBe(200);
    expect(toolText(body)).toBe('{"query":"alpha","score":1}');
    expect(toolText(body)).not.toContain(' ');
  });

  it('rejects unknown keys in tool arguments (strict schema)', async () => {
    const handler = makeHandler();
    const { body } = await rpc(handler, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'lookup', arguments: { query: 'alpha', extra: true } },
    });
    const result = body.result as { isError: boolean };
    expect(result.isError).toBe(true);
    expect(toolText(body)).toContain('Unrecognized key');
  });

  it('enforces per-tool scopes', async () => {
    const audit: McpToolAuditEvent[] = [];
    const handler = makeHandler(audit);
    const denied = await rpc(handler, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'delete_all', arguments: { confirm: true } },
    });
    const deniedResult = denied.body.result as { isError: boolean };
    expect(deniedResult.isError).toBe(true);
    expect(toolText(denied.body)).toContain('Missing required scope(s): write');
    expect(audit.at(-1)).toMatchObject({ tool: 'delete_all', ok: false, error: 'Missing required scope(s): write' });

    const allowed = await rpc(
      handler,
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'delete_all', arguments: { confirm: true } } },
      'admin-token',
    );
    expect(toolText(allowed.body)).toBe('{"deleted":true}');
    expect(audit.at(-1)).toMatchObject({ tool: 'delete_all', ok: true, subject: 'admin-1' });
  });

  it('takes the output budget from MCP_MAX_OUTPUT_CHARS unless the option is set', async () => {
    vi.stubEnv('MCP_MAX_OUTPUT_CHARS', '300');
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'flood', arguments: {} } };
    const fromEnv = makeHandler();
    const fromOption = makeHandler([], 500);
    vi.unstubAllEnvs();
    expect(toolText((await rpc(fromEnv, call)).body).length).toBeLessThanOrEqual(300);
    const length = toolText((await rpc(fromOption, call)).body).length;
    expect(length).toBeGreaterThan(300);
    expect(length).toBeLessThanOrEqual(500);
  });

  it('truncates oversized output to the maxOutputChars budget', async () => {
    const audit: McpToolAuditEvent[] = [];
    const handler = makeHandler(audit, 256);
    const { body } = await rpc(handler, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'flood', arguments: {} },
    });
    const text = toolText(body);
    expect(text.length).toBeLessThanOrEqual(256);
    const parsed = JSON.parse(text) as { truncated: boolean; note: string; preview: string };
    expect(parsed.truncated).toBe(true);
    expect(parsed.note).toContain('Output truncated');
    expect(parsed.preview.length).toBeGreaterThan(0);
    expect(audit.at(-1)).toMatchObject({ tool: 'flood', ok: true, truncated: true });
  });

  it('reports handler errors as tool errors and audits them', async () => {
    const audit: McpToolAuditEvent[] = [];
    const handler = makeHandler(audit);
    const { body } = await rpc(handler, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'explode', arguments: {} },
    });
    const result = body.result as { isError: boolean };
    expect(result.isError).toBe(true);
    expect(toolText(body)).toBe('handler blew up');
    expect(audit.at(-1)).toMatchObject({ tool: 'explode', ok: false, error: 'handler blew up' });
  });

  it('supports concurrent stateless requests', async () => {
    const handler = makeHandler();
    const calls = Array.from({ length: 5 }, (_, i) =>
      rpc(handler, {
        jsonrpc: '2.0',
        id: 100 + i,
        method: 'tools/call',
        params: { name: 'lookup', arguments: { query: `q${i}` } },
      }),
    );
    const results = await Promise.all(calls);
    expect(results.map((result) => toolText(result.body))).toEqual(
      Array.from({ length: 5 }, (_, i) => `{"query":"q${i}","score":1}`),
    );
  });
});

describe('createMcpHandler hardening options (core-312)', () => {
  it.each([false, true])('maps rejected rate limit checks (custom mapper: %s)', async (custom) => {
    const logger = { error: vi.fn() };
    const errorMapper = vi.fn(() => new Response(JSON.stringify({ message: 'Unavailable' }), { status: 503 }));
    const handler = createMcpHandler({
      name: 'af-test', version: '1.0.0', authenticate: authFromHeader, tools: [], logger,
      rateLimit: { limit: 1, windowMs: 1000, limiter: { check: async () => { throw new Error('redis down'); } } },
      ...(custom ? { errorMapper } : {}),
    });
    const response = await handler(new Request(ENDPOINT, { method: 'POST', headers: { authorization: 'Bearer read-token' }, body: '{}' }));
    expect(response.status).toBe(custom ? 503 : 500);
    await expect(response.json()).resolves.toMatchObject({ message: custom ? 'Unavailable' : 'Internal error' });
    if (custom) expect(errorMapper).toHaveBeenCalledWith(expect.objectContaining({ message: 'redis down' }), expect.any(Request));
    else expect(logger.error).toHaveBeenCalled();
  });

  it.each([false, true])('contains mapper failures and audits tool errors (async: %s)', async (asyncMapper) => {
    const logger = { error: vi.fn() };
    const audit: McpToolAuditEvent[] = [];
    const fail = () => { throw new Error('secret in mapper'); };
    const handler = createMcpHandler({
      name: 'af-test', version: '1.0.0', authenticate: authFromHeader, logger,
      errorMapper: asyncMapper ? async () => fail() : fail,
      onAudit: (event) => { audit.push(event); },
      tools: [{ name: 'fail', description: 'Fails', inputSchema: z.object({}).strict(),
        annotations: { readOnlyHint: true, destructiveHint: false },
        handler: () => { throw new Error('tool failed'); },
      }],
    });
    const { body } = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fail', arguments: {} } });
    expect(toolText(body)).toBe('Internal error');
    expect(logger.error).toHaveBeenCalled();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ tool: 'fail', ok: false, error: 'tool failed' });
  });

  it('ignores inherited scope aliases, including constructor', () => {
    const matcher = createScopeMatcher({ aliases: Object.create({ inherited: ['read'] }) });
    expect(matcher(['constructor'], 'read')).toBe(false);
    expect(matcher(['inherited'], 'read')).toBe(false);
    expect(createScopeMatcher()(['constructor'], 'read')).toBe(false);
    expect(createScopeMatcher({ aliases: { constructor: ['read'] } })(['constructor'], 'read')).toBe(true);
  });
  const originalMcpEnabled = process.env.MCP_ENABLED;

  afterEach(() => {
    if (originalMcpEnabled === undefined) {
      delete process.env.MCP_ENABLED;
    } else {
      process.env.MCP_ENABLED = originalMcpEnabled;
    }
  });

  it('returns 404 when MCP_ENABLED=false or enabled=false', async () => {
    process.env.MCP_ENABLED = 'false';
    const envDisabled = makeHandler();
    const res1 = await envDisabled(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer read-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      }),
    );
    expect(res1.status).toBe(404);

    delete process.env.MCP_ENABLED;
    const optionDisabled = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      enabled: false,
      authenticate: authFromHeader,
      tools: [],
    });
    const res2 = await optionDisabled(new Request(ENDPOINT, { method: 'GET' }));
    expect(res2.status).toBe(404);
  });

  it('allows admin scope for all tools by default and supports aliases', async () => {
    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: (req) => {
        const header = req.headers.get('authorization');
        if (header === 'Bearer super-token') return { subject: 'root', scopes: ['admin'], authMethod: 'api_key' };
        if (header === 'Bearer alias-token') return { subject: 'rw-user', scopes: ['rw'], authMethod: 'api_key' };
        return null;
      },
      tools: [
        {
          name: 'secret_write',
          description: 'Write tool',
          inputSchema: z.object({}).strict(),
          annotations: { readOnlyHint: false, destructiveHint: true },
          scopes: ['write'],
          handler: () => ({ ok: true }),
        },
      ],
    });

    const adminRes = await rpc(
      handler,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'secret_write', arguments: {} } },
      'super-token',
    );
    expect(adminRes.status).toBe(200);
    expect((adminRes.body.result as { isError?: boolean }).isError).toBeUndefined();
    expect(toolText(adminRes.body)).toBe('{"ok":true}');

    const aliasedHandler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      scopeMatcher: { aliases: { rw: ['read', 'write'] } },
      authenticate: (req) =>
        req.headers.get('authorization') === 'Bearer alias-token'
          ? { subject: 'rw-user', scopes: ['rw'], authMethod: 'api_key' }
          : null,
      tools: [
        {
          name: 'secret_write',
          description: 'Write tool',
          inputSchema: z.object({}).strict(),
          annotations: { readOnlyHint: false, destructiveHint: true },
          scopes: ['write'],
          handler: () => ({ ok: true }),
        },
      ],
    });
    const aliasRes = await rpc(
      aliasedHandler,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'secret_write', arguments: {} } },
      'alias-token',
    );
    expect(aliasRes.status).toBe(200);
    expect(toolText(aliasRes.body)).toBe('{"ok":true}');
  });

  it('enforces rateLimit and returns 429 with Retry-After', async () => {
    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: authFromHeader,
      rateLimit: { limit: 2, windowMs: 60_000 },
      tools: [
        {
          name: 'ping_tool',
          description: 'Ping',
          inputSchema: z.object({}).strict(),
          annotations: { readOnlyHint: true, destructiveHint: false },
          handler: () => ({ pong: true }),
        },
      ],
    });

    const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ping_tool', arguments: {} } };
    expect((await rpc(handler, body)).status).toBe(200);
    expect((await rpc(handler, body)).status).toBe(200);

    const third = await rpc(handler, body);
    expect(third.status).toBe(429);
  });

  it('enforces maxBodyBytes and returns 413 for oversized payloads', async () => {
    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: authFromHeader,
      maxBodyBytes: 64,
      tools: [],
    });

    const hugePayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
      params: { pad: 'x'.repeat(200) },
    });
    const response = await handler(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer read-token',
        },
        body: hugePayload,
      }),
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ error: 'payload_too_large' });
  });

  it('enforces allowedOrigins when configured', async () => {
    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: authFromHeader,
      allowedOrigins: ['https://app.example.com'],
      tools: [],
    });

    const denied = await handler(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer read-token',
          origin: 'https://evil.example.com',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      }),
    );
    expect(denied.status).toBe(403);

    const allowed = await handler(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer read-token',
          origin: 'https://app.example.com',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      }),
    );
    expect(allowed.status).toBe(200);
  });

  describe('default maxBodyBytes and allowedOrigins', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    function pingRequest(headers: Record<string, string> = {}, body?: string, url = ENDPOINT): Request {
      return new Request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer read-token',
          ...headers,
        },
        body: body ?? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
    }

    it('rejects a 5 MiB body with 413 by default and allows it when maxBodyBytes is 0 or Infinity', async () => {
      const fiveMibBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'ping',
        params: { pad: 'x'.repeat(5 * 1024 * 1024) },
      });

      const defaultHandler = createMcpHandler({
        name: 'af-test',
        version: '1.0.0',
        authenticate: authFromHeader,
        tools: [],
      });
      const denied = await defaultHandler(pingRequest({}, fiveMibBody));
      expect(denied.status).toBe(413);
      await expect(denied.json()).resolves.toMatchObject({ error: 'payload_too_large' });

      const zeroHandler = createMcpHandler({
        name: 'af-test',
        version: '1.0.0',
        authenticate: authFromHeader,
        maxBodyBytes: 0,
        tools: [],
      });
      const allowedZero = await zeroHandler(pingRequest({}, fiveMibBody));
      expect(allowedZero.status).toBe(200);

      const infinityHandler = createMcpHandler({
        name: 'af-test',
        version: '1.0.0',
        authenticate: authFromHeader,
        maxBodyBytes: Number.POSITIVE_INFINITY,
        tools: [],
      });
      const allowedInfinity = await infinityHandler(pingRequest({}, fiveMibBody));
      expect(allowedInfinity.status).toBe(200);
    });

    it('rejects foreign Origin with 403 by default, allows own Origin and no Origin, and honours PUBLIC_URL', async () => {
      vi.stubEnv('PUBLIC_URL', '');
      const handler = createMcpHandler({
        name: 'af-test',
        version: '1.0.0',
        authenticate: authFromHeader,
        tools: [],
      });

      const foreign = await handler(pingRequest({ origin: 'https://evil.example' }));
      expect(foreign.status).toBe(403);
      await expect(foreign.json()).resolves.toMatchObject({ error: 'forbidden_origin' });

      const ownOrigin = await handler(pingRequest({ origin: 'http://localhost' }));
      expect(ownOrigin.status).toBe(200);

      const noOrigin = await handler(pingRequest());
      expect(noOrigin.status).toBe(200);

      vi.stubEnv('PUBLIC_URL', 'https://public.example.com/base');
      const publicOrigin = await handler(pingRequest({ origin: 'https://public.example.com' }));
      expect(publicOrigin.status).toBe(200);

      const requestOriginWhenPublicSet = await handler(pingRequest({ origin: 'http://localhost' }));
      expect(requestOriginWhenPublicSet.status).toBe(403);
    });

    it('allows any Origin when allowedOrigins is "any"', async () => {
      const handler = createMcpHandler({
        name: 'af-test',
        version: '1.0.0',
        authenticate: authFromHeader,
        allowedOrigins: 'any',
        tools: [],
      });

      const foreign = await handler(pingRequest({ origin: 'https://evil.example' }));
      expect(foreign.status).toBe(200);

      const noOrigin = await handler(pingRequest());
      expect(noOrigin.status).toBe(200);
    });

    it('logs one PUBLIC_URL warning per handler when Origin is sent without PUBLIC_URL or allowedOrigins, and none when configured', async () => {
      vi.stubEnv('PUBLIC_URL', '');

      const logger1 = { error: vi.fn(), warn: vi.fn() };
      const handler1 = createMcpHandler({
        name: 'af-test',
        version: '1.0.0',
        authenticate: authFromHeader,
        logger: logger1,
        tools: [],
      });

      // Request without Origin does not warn.
      await handler1(pingRequest());
      expect(logger1.warn).not.toHaveBeenCalled();

      // Two requests with Origin warn exactly once for this handler, naming PUBLIC_URL.
      await handler1(pingRequest({ origin: 'http://localhost' }));
      await handler1(pingRequest({ origin: 'https://evil.example' }));
      expect(logger1.warn).toHaveBeenCalledTimes(1);
      expect(logger1.warn.mock.calls[0]?.[0]).toContain('PUBLIC_URL');

      // A second handler instance logs its own single warning.
      const logger2 = { error: vi.fn(), warn: vi.fn() };
      const handler2 = createMcpHandler({
        name: 'af-test',
        version: '1.0.0',
        authenticate: authFromHeader,
        logger: logger2,
        tools: [],
      });
      await handler2(pingRequest({ origin: 'http://localhost' }));
      expect(logger2.warn).toHaveBeenCalledTimes(1);

      // No warning when PUBLIC_URL is set.
      vi.stubEnv('PUBLIC_URL', 'https://public.example.com');
      const loggerPublic = { error: vi.fn(), warn: vi.fn() };
      const publicHandler = createMcpHandler({
        name: 'af-test',
        version: '1.0.0',
        authenticate: authFromHeader,
        logger: loggerPublic,
        tools: [],
      });
      await publicHandler(pingRequest({ origin: 'https://public.example.com' }));
      expect(loggerPublic.warn).not.toHaveBeenCalled();

      // No warning when allowedOrigins is set (array or 'any').
      vi.stubEnv('PUBLIC_URL', '');
      const loggerList = { error: vi.fn(), warn: vi.fn() };
      const listHandler = createMcpHandler({
        name: 'af-test',
        version: '1.0.0',
        authenticate: authFromHeader,
        allowedOrigins: ['https://app.example.com'],
        logger: loggerList,
        tools: [],
      });
      await listHandler(pingRequest({ origin: 'https://app.example.com' }));
      expect(loggerList.warn).not.toHaveBeenCalled();

      const loggerAny = { error: vi.fn(), warn: vi.fn() };
      const anyHandler = createMcpHandler({
        name: 'af-test',
        version: '1.0.0',
        authenticate: authFromHeader,
        allowedOrigins: 'any',
        logger: loggerAny,
        tools: [],
      });
      await anyHandler(pingRequest({ origin: 'https://evil.example' }));
      expect(loggerAny.warn).not.toHaveBeenCalled();
    });
  });

  it('logs a failing audit hook after success and keeps the tool result', async () => {
    const logger = { error: vi.fn() };
    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: authFromHeader,
      logger,
      onAudit: async () => {
        throw new Error('audit sink offline');
      },
      tools: [
        {
          name: 'ok_tool',
          description: 'Always succeeds',
          inputSchema: z.object({}).strict(),
          annotations: { readOnlyHint: true, destructiveHint: false },
          handler: () => ({ saved: true }),
        },
      ],
    });

    const { status, body } = await rpc(handler, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ok_tool', arguments: {} },
    });
    expect(status).toBe(200);
    expect((body.result as { isError?: boolean }).isError).toBeUndefined();
    expect(toolText(body)).toBe('{"saved":true}');
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('hides unexpected database errors via default publicError mapper', async () => {
    const logger = { error: vi.fn() };
    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: authFromHeader,
      logger,
      tools: [
        {
          name: 'db_query',
          description: 'Fails with DB error',
          inputSchema: z.object({}).strict(),
          annotations: { readOnlyHint: true, destructiveHint: false },
          handler: () => {
            throw new Error('ECONNREFUSED postgres://admin:supersecret@db.example.test:5432/prod');
          },
        },
      ],
    });

    const { body } = await rpc(handler, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'db_query', arguments: {} },
    });
    const result = body.result as { isError: boolean };
    expect(result.isError).toBe(true);
    const text = toolText(body);
    expect(text).toBe('Internal error');
    expect(text).not.toContain('postgres');
    expect(text).not.toContain('ECONNREFUSED');
    expect(text).not.toContain('supersecret');
  });

  it('truncates long errors and long tool descriptions to maxOutputChars', async () => {
    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: authFromHeader,
      maxOutputChars: 200,
      tools: [
        {
          name: 'long_err',
          description: 'D'.repeat(2_000),
          inputSchema: z.object({}).strict(),
          annotations: { readOnlyHint: true, destructiveHint: false },
          handler: () => {
            throw new PublicError(400, 'bad_input', 'E'.repeat(2_000));
          },
        },
      ],
    });

    const errRes = await rpc(handler, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'long_err', arguments: {} },
    });
    expect((errRes.body.result as { isError: boolean }).isError).toBe(true);
    const errText = toolText(errRes.body);
    expect(errText.length).toBeLessThanOrEqual(200);
    expect(JSON.parse(errText)).toMatchObject({ truncated: true });

    const listRes = await rpc(handler, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const listed = (listRes.body.result as { tools: Array<{ name: string; description: string }> }).tools;
    const longTool = listed.find((t) => t.name === 'long_err')!;
    expect(longTool.description.length).toBeLessThanOrEqual(200);
  });
});

describe('createLazyMcpGatewayHandler bad downstream tool names', () => {
  it('leaves out empty, invalid, and duplicate tool names, logs once per name, and serves the rest', async () => {
    const logger = { error: vi.fn() };
    const gateway = createLazyMcpGatewayHandler({
      name: 'af-gateway',
      version: '1.0.0',
      authenticate: authFromHeader,
      logger,
      catalog: () => [
        { name: '', description: 'empty', inputSchema: { type: 'object' } },
        { name: 'mcp_call_tool', description: 'reserved', inputSchema: { type: 'object' } },
        { name: 'bad name!', description: 'spaces', inputSchema: { type: 'object' } },
        { name: 'x'.repeat(129), description: 'too long', inputSchema: { type: 'object' } },
        { name: 'alpha', description: 'first alpha', inputSchema: { type: 'object' } },
        { name: 'alpha', description: 'duplicate alpha', inputSchema: { type: 'object' } },
        { name: 'beta', description: 'beta tool', inputSchema: { type: 'object' } },
      ],
      dispatch: (name, args) => ({ called: name, args }),
    });

    const list1 = await rpc(gateway, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(list1.status).toBe(200);
    const tools1 = (list1.body.result as { tools: Array<{ name: string; description: string }> }).tools;
    expect(tools1.map((t) => t.name)).toEqual(['alpha', 'beta']);
    expect(tools1[0]?.description).toBe('first alpha');

    // Second request: bad names are still skipped and not logged a second time.
    const list2 = await rpc(gateway, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(list2.status).toBe(200);
    const tools2 = (list2.body.result as { tools: Array<{ name: string }> }).tools;
    expect(tools2.map((t) => t.name)).toEqual(['alpha', 'beta']);

    const callAlpha = await rpc(gateway, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'alpha', arguments: { x: 1 } },
    });
    expect(callAlpha.status).toBe(200);
    expect(toolText(callAlpha.body)).toBe('{"called":"alpha","args":{"x":1}}');

    const callBeta = await rpc(gateway, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'beta', arguments: {} },
    });
    expect(callBeta.status).toBe(200);
    expect(toolText(callBeta.body)).toBe('{"called":"beta","args":{}}');

    expect(logger.error).toHaveBeenCalledTimes(5);
  });

  it('stops the start for an own tool with a name clients refuse', () => {
    for (const name of ['', 'bad name!', 'x'.repeat(129)]) {
      const tool = { name, description: 'd', inputSchema: z.object({}).strict(), handler: () => ({}) };
      expect(() =>
        createMcpHandler({ name: 'af-test', version: '1.0.0', authenticate: authFromHeader, tools: [tool as never] }),
      ).toThrow(/MCP tool name/);
    }
  });
});

describe('MCP handler option validation (core-728 / F55)', () => {
  const factories = [
    {
      name: 'createMcpHandler',
      build: (overrides: Record<string, unknown>) =>
        createMcpHandler({
          name: 'af-test',
          version: '1.0.0',
          authenticate: authFromHeader,
          tools: [],
          ...overrides,
        }),
    },
    {
      name: 'createLazyMcpGatewayHandler',
      build: (overrides: Record<string, unknown>) =>
        createLazyMcpGatewayHandler({
          name: 'af-gateway',
          version: '1.0.0',
          authenticate: authFromHeader,
          catalog: () => [],
          dispatch: () => ({}),
          ...overrides,
        }),
    },
  ] as const;

  describe.each(factories)('$name', ({ build }) => {
    afterEach(() => vi.unstubAllEnvs());

    it.each([0, -5, 50, 199, 1.5, Number.NaN])(
      'throws TypeError with option name for invalid maxOutputChars=%s',
      (maxOutputChars) => {
        expect(() => build({ maxOutputChars })).toThrow(TypeError);
        expect(() => build({ maxOutputChars })).toThrow(/maxOutputChars/);
      },
    );

    it.each(['0', '199', '-5', '1.5', 'many'])(
      'refuses MCP_MAX_OUTPUT_CHARS=%s when the option is unset',
      (value) => {
        vi.stubEnv('MCP_MAX_OUTPUT_CHARS', value);
        expect(() => build({})).toThrow(/MCP_MAX_OUTPUT_CHARS/);
      },
    );

    it('accepts a valid or empty MCP_MAX_OUTPUT_CHARS, and ignores it when the option is set', () => {
      for (const value of ['200', '']) {
        vi.stubEnv('MCP_MAX_OUTPUT_CHARS', value);
        expect(() => build({})).not.toThrow();
      }
      vi.stubEnv('MCP_MAX_OUTPUT_CHARS', 'many');
      expect(() => build({ maxOutputChars: 200 })).not.toThrow();
    });

    it.each([-1, Number.NEGATIVE_INFINITY, Number.NaN, 1.5])(
      'throws TypeError with option name for invalid maxBodyBytes=%s',
      (maxBodyBytes) => {
        expect(() => build({ maxBodyBytes })).toThrow(TypeError);
        expect(() => build({ maxBodyBytes })).toThrow(/maxBodyBytes/);
      },
    );

    it.each([Number.NaN, 0, -1, 1.5])(
      'throws TypeError with option name for invalid rateLimit.limit=%s',
      (limit) => {
        expect(() => build({ rateLimit: { limit, windowMs: 1000 } })).toThrow(TypeError);
        expect(() => build({ rateLimit: { limit, windowMs: 1000 } })).toThrow(/rateLimit\.limit/);
      },
    );

    it.each([Number.NaN, 0, -1, 1.5])(
      'throws TypeError with option name for invalid rateLimit.windowMs=%s',
      (windowMs) => {
        expect(() => build({ rateLimit: { limit: 1, windowMs } })).toThrow(TypeError);
        expect(() => build({ rateLimit: { limit: 1, windowMs } })).toThrow(/rateLimit\.windowMs/);
      },
    );

    it.each([
      ['app.example.com'],
      ['file:///tmp'],
      [''],
    ])(
      'throws TypeError with option name for invalid allowedOrigins=%j',
      (entry) => {
        expect(() => build({ allowedOrigins: [entry] })).toThrow(TypeError);
        expect(() => build({ allowedOrigins: [entry] })).toThrow(/allowedOrigins/);
      },
    );

    it('accepts undefined and valid option values', () => {
      expect(() =>
        build({
          maxOutputChars: undefined,
          maxBodyBytes: undefined,
          rateLimit: undefined,
          allowedOrigins: undefined,
        }),
      ).not.toThrow();

      expect(() =>
        build({
          maxOutputChars: 200,
          maxBodyBytes: 1,
          rateLimit: { limit: 1, windowMs: 1000 },
          allowedOrigins: ['https://app.example.com', 'http://localhost:3000', '*'],
        }),
      ).not.toThrow();

      expect(() => build({ maxBodyBytes: 0 })).not.toThrow();
      expect(() => build({ maxBodyBytes: Number.POSITIVE_INFINITY })).not.toThrow();
      expect(() => build({ allowedOrigins: [] })).not.toThrow();
      expect(() => build({ allowedOrigins: 'any' })).not.toThrow();
    });
  });

  describe('per-tool lint.ignore', () => {
    it('suppresses ignored rules for one tool while still warning on other tools and respects runtime rules', async () => {
      const warn = vi.fn();
      const handler = createMcpHandler({
        name: 'af-msgs',
        version: '1.0.0',
        authenticate: () => ({ subject: 'u', scopes: ['msgs:thread:read'] }),
        lint: true,
        logger: { error: () => {}, warn } as never,
        tools: [
          {
            name: 'msgs_poll_inbox',
            description: 'Polls inbox and marks messages read.',
            inputSchema: z.object({}).strict(),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
            scopes: ['msgs:thread:read'],
            lint: { ignore: ['annotations'] },
            handler: () => ({ ok: true }),
          },
          {
            name: 'msgs_bad_read',
            description: 'Another read tool with readOnlyHint false.',
            inputSchema: z.object({}).strict(),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
            scopes: ['msgs:thread:read'],
            handler: () => ({ ok: true }),
          },
          {
            name: 'msgs_list_custom',
            description: 'Returns a custom list shape.',
            inputSchema: z.object({ cursor: z.string().optional() }).strict(),
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
            scopes: ['msgs:thread:read'],
            lint: { ignore: ['list'] },
            handler: () => ({ rows: [] }),
          },
          {
            name: 'msgs_custom_error',
            description: 'Throws a custom error code.',
            inputSchema: z.object({}).strict(),
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
            scopes: ['msgs:thread:read'],
            lint: { ignore: ['errors'] },
            handler: () => {
              throw new PublicError(409, 'custom_unlisted_code', 'Custom refusal');
            },
          },
        ],
      });

      const call = (name: string) =>
        handler(
          new Request(ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
          }),
        );

      await call('msgs_list_custom');
      await call('msgs_custom_error');

      const warnings = warn.mock.calls.map(([msg]) => String(msg));
      expect(warnings).toEqual([
        'MCP tool msgs_bad_read breaks the contract (annotations): readOnlyHint is false but the tool needs only a read scope',
      ]);
    });
  });
});
