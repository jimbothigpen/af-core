import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createLazyMcpGatewayHandler,
  createMcpHandler,
  type McpAuthenticate,
  type McpToolDefinition,
} from '../../src/mcp/server.js';

const auth: McpAuthenticate = () => ({ subject: 'u', scopes: ['read'] });

function tool(name: string, extra: Partial<McpToolDefinition> = {}): McpToolDefinition {
  return {
    name,
    description: `${name} summary`,
    inputSchema: z.object({ n: z.int().max(10) }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false },
    scopes: ['read'],
    handler: (args) => ({ n: args.n }),
    ...extra,
  };
}

function handlerFor(tools: McpToolDefinition[], extra: Partial<Parameters<typeof createMcpHandler>[0]> = {}) {
  return createMcpHandler({ name: 'af-msgs', version: '1', authenticate: auth, tools, ...extra });
}

type Rpc = {
  result?: { tools?: Array<Record<string, any>>; content?: Array<{ text: string }>; isError?: boolean };
};

async function send(
  handler: (request: Request) => Promise<Response>,
  method: string,
  params: unknown = {},
  suffix = '',
  headers: Record<string, string> = {},
): Promise<Response> {
  return handler(new Request(`http://localhost/api/mcp${suffix}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }));
}

async function rpc(...args: Parameters<typeof send>): Promise<Rpc> {
  return (await (await send(...args)).json()) as Rpc;
}

const call = (handler: ReturnType<typeof handlerFor>, name: string, args: unknown = { n: 1 }, suffix = '', headers = {}) =>
  rpc(handler, 'tools/call', { name, arguments: args }, suffix, headers);

const names = async (handler: ReturnType<typeof handlerFor>, suffix = '', headers = {}) =>
  (await rpc(handler, 'tools/list', {}, suffix, headers)).result!.tools!.map((entry) => entry.name);

describe('toolPrefix', () => {
  it('refuses a tool outside the prefix at build time, naming the tool and the prefix', () => {
    expect(() => handlerFor([tool('msgs_send'), tool('messages_poll')], { toolPrefix: 'msgs' }))
      .toThrow(/"messages_poll".*"msgs_"/);
    expect(() => handlerFor([tool('msgssend')], { toolPrefix: 'msgs' })).toThrow(/"msgssend".*"msgs_"/);
    expect(() => handlerFor([tool('msgs_send')], { toolPrefix: '' })).toThrow(/toolPrefix/);
  });

  it('accepts conforming names and changes nothing without toolPrefix', async () => {
    await expect(names(handlerFor([tool('msgs_send')], { toolPrefix: 'msgs' }))).resolves.toEqual(['msgs_send']);
    await expect(names(handlerFor([tool('echo'), tool('other')]))).resolves.toEqual(['echo', 'other']);
  });
});

describe('single tool name only', () => {
  it('returns the normal unknown-tool answer for an old name', async () => {
    const handler = handlerFor([tool('msgs_send'), tool('msgs_poll')]);
    const eager = await call(handler, 'messages_send', { n: 3 });
    expect(eager.result!.isError).toBe(true);
    expect(eager.result!.content![0]!.text).toContain('Tool messages_send not found');

    const lazy = await call(handler, 'mcp_call_tool', { name: 'messages_send', arguments: { n: 3 } }, '?mode=lazy');
    expect(lazy.result!.isError).toBe(true);
    expect(lazy.result!.content![0]!.text).toContain('Tool not found or forbidden');

    const described = await call(handler, 'mcp_describe_tool', { name: 'messages_send' }, '?mode=lazy');
    expect(described.result!.isError).toBe(true);
    expect(described.result!.content![0]!.text).toContain('Tool not found or forbidden');
  });

  it('matches allow-lists by current name only', async () => {
    const handler = handlerFor([tool('msgs_send'), tool('msgs_poll')]);
    await expect(names(handler, '?tools=msgs_send')).resolves.toEqual(['msgs_send']);
    await expect(names(handler, '', { 'x-mcp-tools': 'msgs_send' })).resolves.toEqual(['msgs_send']);
    await expect(names(handler, '?tools=msgs_send', { 'x-mcp-tools': 'msgs_send' })).resolves.toEqual(['msgs_send']);
    await expect(names(handler, '?tools=messages_send')).resolves.toEqual([]);
    await expect(names(handler, '?tools=')).resolves.toEqual([]);
  });
});

describe('presented input schema', () => {
  const wide = () => handlerFor([tool('msgs_send', {
    inputSchema: z.object({
      any: z.int(),
      positive: z.int().positive().nullable(),
      limited: z.int().min(1).max(10),
      narrow: z.int32(),
      pair: z.tuple([z.string(), z.int()]).optional(),
      map: z.record(z.string(), z.int()).optional(),
      maximum: z.int().default(5),
      literal: z.object({ maximum: z.number() }).default({ maximum: 9007199254740991 }),
    }).strict(),
  })]);
  const valid = { any: 1, positive: 1, limited: 1, narrow: 1 };

  it('omits $schema and unwritten integer bounds but keeps real limits and data', async () => {
    const entry = (await rpc(wide(), 'tools/list')).result!.tools![0]!;
    const schema = entry.inputSchema;
    expect(schema.$schema).toBeUndefined();
    expect(schema.properties.any).toEqual({ type: 'integer' });
    expect(schema.properties.positive.anyOf[0]).toEqual({ type: 'integer', exclusiveMinimum: 0 });
    expect(schema.properties.limited).toEqual({ type: 'integer', minimum: 1, maximum: 10 });
    expect(schema.properties.narrow).toEqual({ type: 'integer', minimum: -2147483648, maximum: 2147483647 });
    expect(schema.properties.map.additionalProperties).toEqual({ type: 'integer' });
    expect(schema.properties.maximum).toEqual({ type: 'integer', default: 5 });
    expect(schema.properties.literal.default).toEqual({ maximum: 9007199254740991 });
    expect(entry.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
    expect(entry.execution).toEqual({ taskSupport: 'forbidden' });
  });

  it('is accepted by a 2020-12 validator, including tuples', async () => {
    const schema = (await rpc(wide(), 'tools/list')).result!.tools![0]!.inputSchema;
    const validate = new Ajv2020({ strict: false }).compile(schema);
    expect(validate({ ...valid, pair: ['a', 1] })).toBe(true);
    expect(validate({ ...valid, pair: [1, 'a'] })).toBe(false);
    expect(validate({ ...valid, limited: 11 })).toBe(false);
  });

  it('still refuses values outside real limits, including unsafe integers', async () => {
    const handler = wide();
    await expect(call(handler, 'msgs_send', valid)).resolves.toMatchObject({ result: { content: expect.anything() } });
    for (const bad of [{ limited: 11 }, { limited: 0 }, { narrow: 2147483648 }, { any: 9007199254740992 }, { positive: 0 }]) {
      const result = await call(handler, 'msgs_send', { ...valid, ...bad });
      expect(result.result!.isError).toBe(true);
    }
  });

  it('applies to lazy describe and to the gateway, keeping $schema only where the dialect matters', async () => {
    const described = await call(wide(), 'mcp_describe_tool', { name: 'msgs_send' }, '?mode=lazy');
    expect(described.result!.content![0]!.text).not.toContain('$schema');
    const draft7 = 'http://json-schema.org/draft-07/schema#';
    const gateway = createLazyMcpGatewayHandler({
      name: 'gateway', version: '1', authenticate: auth,
      catalog: () => [
        {
          name: 'plain', description: 'p',
          inputSchema: { $schema: draft7, type: 'object', properties: { n: { type: 'integer', minimum: -9007199254740991, maximum: 9007199254740991 } } },
        },
        {
          name: 'tupled', description: 't',
          inputSchema: { $schema: draft7, type: 'object', properties: { pair: { type: 'array', items: [{ type: 'string' }] } } },
        },
      ],
      dispatch: (name) => ({ name }),
    });
    const [plain, tupled] = (await rpc(gateway, 'tools/list')).result!.tools!;
    expect(plain!.inputSchema).toEqual({ type: 'object', properties: { n: { type: 'integer' } } });
    expect(tupled!.inputSchema.$schema).toBe(draft7);
    await expect(rpc(gateway, 'tools/call', { name: 'old_plain', arguments: {} }))
      .resolves.toMatchObject({ result: { isError: true } });
  });
});
