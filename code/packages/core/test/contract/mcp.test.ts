import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  defineErrorCodes,
  errorCodes,
  lintTools,
  listContract,
  mcpContract,
  type LintableMcpTool,
  type McpRule,
} from '../../src/contract/index.js';
import { createMcpHandler, type McpHandlerOptions, type McpToolDefinition } from '../../src/mcp/server.js';
import { PublicError } from '../../src/ops/errors.js';

const strict = (shape: z.ZodRawShape = {}) => z.object(shape).strict();

/** A tool that keeps every rule; each test changes the one thing its rule is about. */
function tool(extra: Partial<LintableMcpTool> = {}): McpToolDefinition {
  return {
    name: 'msgs_thread',
    description: 'Returns one thread with its messages.',
    inputSchema: strict({ threadId: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    scopes: ['msgs:thread:read'],
    handler: () => ({ id: 't1' }),
    ...extra,
  } as McpToolDefinition;
}

const rules = (extra: Partial<LintableMcpTool>): McpRule[] => lintTools([tool(extra)], 'af-msgs').map((found) => found.rule);

describe('lintTools', () => {
  it('takes the full and the short service name and reports nothing for a good tool', () => {
    expect(lintTools([tool()], 'af-msgs')).toEqual([]);
    expect(lintTools([tool()], 'msgs')).toEqual([]);
  });

  it('name: short, with the short service name in front', () => {
    expect(rules({ name: 'msgs_send' })).toEqual([]);
    for (const name of ['messages_send', 'msgs', 'msgs_sendMessage', `msgs_${'a'.repeat(mcpContract.maxNameChars)}`]) {
      expect(rules({ name }), name).toEqual(['name']);
    }
    expect(lintTools([tool({ name: `msgs_${'a'.repeat(60)}` })], 'msgs', { maxNameChars: 80 })).toEqual([]);
  });

  it('description: there, and at most 200 characters', () => {
    expect(mcpContract.maxDescriptionChars).toBe(200);
    expect(rules({ description: 'x'.repeat(200) })).toEqual([]);
    expect(rules({ description: 'x'.repeat(201) })).toEqual(['description']);
    expect(rules({ description: ' ' })).toEqual(['description']);
    expect(lintTools([tool({ description: 'x'.repeat(300) })], 'msgs', { maxDescriptionChars: 300 })).toEqual([]);
  });

  it('annotations: all three are set', () => {
    for (const missing of mcpContract.annotations) {
      const annotations: Record<string, boolean> = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
      delete annotations[missing];
      expect(lintTools([tool({ annotations })], 'msgs'), missing).toEqual([
        { tool: 'msgs_thread', rule: 'annotations', message: `set ${missing}` },
      ]);
    }
  });

  it('annotations: true to the needed right', () => {
    const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: false };
    const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
    expect(rules({ annotations: write, scopes: ['msgs:message:write'] })).toEqual([]);
    expect(rules({ annotations: read, scopes: ['msgs:admin'] })).toEqual([]);
    expect(rules({ annotations: read, scopes: ['msgs:message:delete'] })).toEqual(['annotations']);
    expect(rules({ annotations: read, scopes: ['msgs:message:write'] })).toEqual(['annotations']);
    expect(rules({ annotations: read, scopes: ['msgs:job:run'] })).toEqual(['annotations']);
    expect(rules({ annotations: read, scopes: ['msgs:item:approve'] })).toEqual(['annotations']);
    expect(rules({ annotations: write, scopes: ['msgs:message:read'] })).toEqual(['annotations']);
    expect(rules({ annotations: { ...read, destructiveHint: true } })).toEqual(['annotations']);
  });

  it('input: unknown fields are refused, for Zod and for JSON Schema', () => {
    expect(rules({ inputSchema: { type: 'object', additionalProperties: false } })).toEqual([]);
    expect(rules({ inputSchema: z.object({}) })).toEqual(['input']);
    expect(rules({ inputSchema: { type: 'object' } })).toEqual(['input']);
  });

  it('fields: the same words for the same thing', () => {
    const good = ['limit', 'cursor', 'query', 'id', 'threadId', 'threadIds', 'idempotencyKey', 'include', 'includeLinks'];
    expect(rules({ inputSchema: strict(Object.fromEntries(good.map((name) => [name, z.string()]))) })).toEqual([]);
    const bad: Record<string, string> = {
      pageSize: 'limit',
      max_results: 'limit',
      offset: 'cursor',
      pageToken: 'cursor',
      q: 'query',
      search: 'query',
      thread_id: 'threadId',
      threadID: 'threadId',
      idempotency_key: 'idempotencyKey',
      expand: 'include',
    };
    for (const [field, word] of Object.entries(bad)) {
      expect(lintTools([tool({ inputSchema: strict({ [field]: z.string() }) })], 'msgs'), field).toEqual([
        { tool: 'msgs_thread', rule: 'fields', message: `name the field "${word}", not "${field}"` },
      ]);
    }
  });

  it('list: a list declares items and nextCursor', () => {
    expect(mcpContract.list).toBe(listContract);
    const list = { name: 'msgs_list_threads', inputSchema: strict({ cursor: z.string().optional() }) };
    expect(rules({ ...list, outputSchema: z.object({ items: z.array(z.string()), nextCursor: z.string().nullable() }) })).toEqual([]);
    expect(rules({ ...list, outputSchema: z.object({ threads: z.array(z.string()) }) })).toEqual(['list']);
  });

  it('scopes: <short>:<thing>:<verb> with rightVerbs or <short>:admin', () => {
    const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: false };
    expect('scopeLevels' in mcpContract).toBe(false);
    expect(rules({ scopes: ['msgs:message:read', 'msgs:admin'] })).toEqual([]);
    expect(rules({ annotations: write, scopes: ['msgs:message:delete'] })).toEqual([]);
    expect(rules({ scopes: undefined })).toEqual([]);
    for (const scope of ['read', 'msgs:read', 'msgs:read:x', 'msgs:message:send', 'other:message:read']) {
      expect(rules({ scopes: [scope] }), scope).toEqual(['scopes']);
    }
  });

  it('leaves out ignored rules', () => {
    expect(lintTools([tool({ scopes: ['read'], description: '' })], 'msgs', { ignore: ['scopes'] }).map((f) => f.rule))
      .toEqual(['description']);
  });

  it('leaves out per-tool ignored rules without affecting other tools', () => {
    const readWriteMismatch = {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      scopes: ['msgs:thread:read'],
    };
    const ignoredTool = tool({ name: 'msgs_poll_inbox', ...readWriteMismatch, lint: { ignore: ['annotations'] } });
    const checkedTool = tool({ name: 'msgs_other_read', ...readWriteMismatch });
    expect(lintTools([ignoredTool, checkedTool], 'af-msgs')).toEqual([
      {
        tool: 'msgs_other_read',
        rule: 'annotations',
        message: 'readOnlyHint is false but the tool needs only a read scope',
      },
    ]);

    const badListIgnored = tool({
      name: 'msgs_list_threads',
      inputSchema: strict({ cursor: z.string().optional() }),
      outputSchema: strict({ rows: z.array(z.string()) }),
      lint: { ignore: ['list'] },
    });
    expect(lintTools([badListIgnored], 'af-msgs')).toEqual([]);
  });
});

function setup(tools: McpToolDefinition[], extra: Partial<McpHandlerOptions> = {}) {
  const warn = vi.fn();
  const handler = createMcpHandler({
    name: 'af-msgs',
    version: '1',
    authenticate: () => ({ subject: 'u', scopes: ['msgs:thread:read'] }),
    tools,
    logger: { error: () => {}, warn } as McpHandlerOptions['logger'],
    ...extra,
  });
  const call = async (name: string, args: unknown = { threadId: 't1' }) => {
    const response = await handler(new Request('https://msgs.example.test/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }));
    const body = (await response.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: body.result.content[0]!.text, isError: body.result.isError ?? false };
  };
  return { warn, call, warnings: () => warn.mock.calls.map(([message]) => String(message)) };
}

describe('createMcpHandler and the contract', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('warns in development about a tool that breaks a rule, and not about a good one', () => {
    vi.stubEnv('NODE_ENV', 'development');
    expect(setup([tool()]).warnings()).toEqual([]);
    expect(setup([tool({ description: '' })]).warnings()).toEqual([
      'MCP tool msgs_thread breaks the contract (description): say in the description what comes back',
    ]);
  });

  it('takes the short name from toolPrefix', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const agents = tool({ name: 'agnt_run', scopes: ['agnt:agent:read'] });
    expect(setup([agents], { name: 'af-agents', toolPrefix: 'agnt' }).warnings()).toEqual([]);
  });

  it('is silent outside development and with lint: false; lint: true warns anywhere', () => {
    const bad = [tool({ description: '' })];
    for (const mode of ['production', 'test', '']) {
      vi.stubEnv('NODE_ENV', mode);
      expect(setup(bad).warnings(), mode).toEqual([]);
    }
    expect(setup(bad, { lint: true }).warnings()).toHaveLength(1);
    vi.stubEnv('NODE_ENV', 'development');
    expect(setup(bad, { lint: false }).warnings()).toEqual([]);
  });

  it('list: warns once when a list answers in another form', async () => {
    const list = (name: string, answer: unknown) =>
      tool({ name, inputSchema: strict({ cursor: z.string().optional() }), handler: () => answer } as Partial<LintableMcpTool>);
    const { call, warnings } = setup(
      [
        list('msgs_list_threads', { items: [], nextCursor: null }),
        list('msgs_list_last', { items: [] }),
        list('msgs_list_rows', { rows: [] }),
        list('msgs_list_next', { items: [], next_cursor: 'a' }),
      ],
      { lint: true },
    );
    await call('msgs_list_threads', {});
    await call('msgs_list_last', {});
    expect(warnings()).toEqual([]);
    await call('msgs_list_rows', {});
    await call('msgs_list_rows', {});
    await call('msgs_list_next', {});
    expect(warnings()).toEqual([
      'MCP tool msgs_list_rows breaks the contract (list): answer a list as { items, nextCursor }',
      'MCP tool msgs_list_next breaks the contract (list): answer a list as { items, nextCursor }',
    ]);
  });

  it('errors: warns about a refusal code that is not in errorCodes', async () => {
    const refuse = (name: string, code: string) =>
      tool({
        name,
        handler: () => {
          throw new PublicError(404, code, 'No such thread');
        },
      } as Partial<LintableMcpTool>);
    const own = defineErrorCodes({ thread_closed: { status: 409, meaning: 'The thread is closed' } });
    const { call, warnings } = setup(
      [refuse('msgs_good', 'not_found'), refuse('msgs_own', 'thread_closed'), refuse('msgs_bad', 'no_thread')],
      { lint: { errorCodes: own } },
    );
    await call('msgs_good');
    await call('msgs_own');
    expect(warnings()).toEqual([]);
    const other = setup([refuse('msgs_bad', 'no_thread')], { lint: true });
    await other.call('msgs_bad');
    expect(other.warnings()).toEqual([
      'MCP tool msgs_bad breaks the contract (errors): refusal code "no_thread" is not in errorCodes',
    ]);
  });

  const refusing = tool({
    name: 'msgs_refuse',
    handler: () => {
      throw new PublicError(404, 'not_found', 'No such thread');
    },
  } as Partial<LintableMcpTool>);
  const secured = tool({ name: 'msgs_write', scopes: ['msgs:message:write'] });

  it('keeps the message-only refusal text of 0.4.1 by default', async () => {
    const { call } = setup([refusing]);
    expect(await call('msgs_refuse')).toEqual({ text: 'No such thread', isError: true });
  });

  it("errorForm: 'contract' answers every refusal in core's error form", async () => {
    const boom = tool({
      name: 'msgs_boom',
      handler: () => {
        throw new Error('secret detail');
      },
    } as Partial<LintableMcpTool>);
    const { call } = setup([refusing, secured, boom], { errorForm: 'contract' });
    const refusal = async (name: string, args?: unknown) => {
      const result = await call(name, args);
      expect(result.isError).toBe(true);
      const body = JSON.parse(result.text) as { error: keyof typeof errorCodes; message: string };
      expect(Object.hasOwn(errorCodes, body.error), body.error).toBe(true);
      return body;
    };
    expect(await refusal('msgs_refuse')).toEqual({ error: 'not_found', message: 'No such thread' });
    expect((await refusal('msgs_write')).error).toBe('forbidden');
    expect((await refusal('msgs_refuse', { nope: 1 })).error).toBe('invalid_request');
    expect((await refusal('msgs_absent')).error).toBe('not_found');
    const internal = await refusal('msgs_boom');
    expect(internal).toMatchObject({ error: 'internal_error', message: 'Internal error' });
    expect(internal).toHaveProperty('requestId');
  });

  it('cuts every long answer the same way, and a long refusal keeps its code', async () => {
    const long = tool({ name: 'msgs_long', handler: () => ({ text: 'x'.repeat(500) }) } as Partial<LintableMcpTool>);
    const short = tool({ name: 'msgs_short' });
    const longRefusal = tool({
      name: 'msgs_refuse',
      handler: () => {
        throw new PublicError(409, 'conflict', 'y"\n'.repeat(500));
      },
    } as Partial<LintableMcpTool>);
    const { call } = setup([long, short, longRefusal], { maxOutputChars: 200, errorForm: 'contract' });
    expect((await call('msgs_short')).text).toBe('{"id":"t1"}');
    const cut = await call('msgs_long');
    expect(cut.text.length).toBeLessThanOrEqual(200);
    expect(Object.keys(JSON.parse(cut.text) as object)).toEqual([...mcpContract.truncatedFields]);
    const refused = await call('msgs_refuse');
    expect(refused.text.length).toBeLessThanOrEqual(200);
    expect(JSON.parse(refused.text)).toMatchObject({ error: 'conflict', truncated: true });
    expect((JSON.parse(refused.text) as { message: string }).message.length).toBeGreaterThan(50);
  });
});
