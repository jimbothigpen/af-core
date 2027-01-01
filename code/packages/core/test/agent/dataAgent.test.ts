import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  DATA_AGENT_DEFINITION,
  DATA_AGENT_KEY,
  DataAgentToolError,
  NoModelForRoleError,
  SETTINGS_AGENT_TOOLS,
  actorCoversRight,
  createDataAgent,
  dataAgentDefinition,
} from '../../src/agent/index.js';
import { OpenAiChatModel, createOpenAiClient, defineModelRoles } from '../../src/ai/index.js';
import type { AgentTool } from '../../src/agent/index.js';

interface RecordedModelRequest {
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }>;
  tools?: Array<{ function: { name: string } }>;
}

type FakeStepHandler = (req: RecordedModelRequest, callIndex: number) => {
  content?: string | null;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
};

async function startFakeModelServer(handler: FakeStepHandler): Promise<{
  baseUrl: string;
  requests: RecordedModelRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedModelRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedModelRequest;
      const callIndex = requests.length;
      requests.push(body);
      const reply = handler(body, callIndex);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `chatcmpl-${callIndex}`,
          object: 'chat.completion',
          created: 1700000000,
          model: 'fake-model',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: reply.content ?? null,
                ...(reply.tool_calls ? { tool_calls: reply.tool_calls } : {}),
              },
              finish_reason: reply.tool_calls?.length ? 'tool_calls' : 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function setupModelRoles(baseUrl: string, configured = true) {
  const roles = defineModelRoles('testsvc', {
    env: configured ? { AF_TESTSVC_ROLE_AGENT: 'fake::fake-model' } : {},
  });
  return {
    getSlot: () => ({ enabled: false, targets: [], failOpen: false }),
    resolveReranker: () => undefined,
    resolveRole: (role: string) =>
      roles.resolveRole(role as 'agent', {
        createModel: () =>
          new OpenAiChatModel(createOpenAiClient({ baseUrl, apiKey: 'fake-key' }), 'fake-model'),
      }),
  };
}

const unusedModelRoles = { resolveRole: () => undefined, getSlot: () => ({ enabled: false, targets: [], failOpen: false }), resolveReranker: () => undefined };

interface ToolInput {
  name: string;
  right?: string;
  destructive?: boolean;
  readOnly?: boolean;
  description?: string;
  inputSchema?: z.ZodType;
  execute?: AgentTool['execute'];
}

function dataTool(input: ToolInput): AgentTool {
  const tool: AgentTool = {
    name: input.name,
    description: input.description ?? input.name,
    inputSchema: input.inputSchema ?? z.object({}),
    execute: input.execute ?? (() => ({ ok: true })),
  };
  if (input.right !== undefined) tool.right = input.right;
  if (input.destructive !== undefined) tool.destructive = input.destructive;
  if (input.readOnly !== undefined) tool.readOnly = input.readOnly;
  return tool;
}

const readPages = dataTool({
  name: 'read_pages',
  right: 'wiki:data:read',
  readOnly: true,
  execute: () => ({ pages: ['Home'] }),
});

describe('DATA_AGENT_DEFINITION and dataAgentDefinition', () => {
  it('defines the built-in data agent with the data role', () => {
    expect(DATA_AGENT_DEFINITION.key).toBe(DATA_AGENT_KEY);
    expect(DATA_AGENT_DEFINITION.role).toBe('data');
    expect(DATA_AGENT_DEFINITION.version).toBeGreaterThanOrEqual(1);
  });

  it('builds a per-service definition naming the service tools', () => {
    const definition = dataAgentDefinition({
      service: 'wiki',
      tools: [{ name: 'read_pages' }, { name: 'delete_page' }],
    });
    expect(definition.role).toBe('data');
    expect(definition.tools).toEqual(['read_pages', 'delete_page']);
    expect(definition.requiredRight).toBe('wiki:data:read');
  });
});

describe('createDataAgent construction', () => {
  it('throws when a tool declares no right', () => {
    expect(() =>
      createDataAgent({
        service: 'wiki',
        actor: { subject: 'alice', scopes: ['wiki:data:read'] },
        modelRoles: unusedModelRoles,
        tools: [dataTool({ name: 'mystery' })],
      }),
    ).toThrow(/right/i);
  });

  it('throws for tools whose right is in the settings, keys, rights or admin area', () => {
    for (const right of [
      'wiki:config:write',
      'wiki:keys:read',
      'wiki:rights:write',
      'wiki:admin',
      'admin',
      '*',
    ]) {
      expect(
        () =>
          createDataAgent({
            service: 'wiki',
            actor: { subject: 'alice', scopes: ['*'] },
            modelRoles: unusedModelRoles,
            tools: [dataTool({ name: 'forbidden', right })],
          }),
        right,
      ).toThrow(DataAgentToolError);
    }
  });

  it('throws for a tool that uses a settings-agent tool name', () => {
    for (const name of SETTINGS_AGENT_TOOLS) {
      expect(
        () =>
          createDataAgent({
            service: 'wiki',
            actor: { subject: 'alice', scopes: ['wiki:data:read'] },
            modelRoles: unusedModelRoles,
            tools: [dataTool({ name, right: 'wiki:data:read' })],
          }),
        name,
      ).toThrow(/settings/i);
    }
  });

  it('refuses a write or delete tool marked readOnly', () => {
    expect(() =>
      createDataAgent({
        service: 'wiki',
        actor: { subject: 'alice', scopes: ['wiki:data:write'] },
        modelRoles: unusedModelRoles,
        tools: [dataTool({ name: 'write_page', right: 'wiki:data:write', readOnly: true })],
      }),
    ).toThrow(/readOnly/i);

    expect(() =>
      createDataAgent({
        service: 'wiki',
        actor: { subject: 'alice', scopes: ['wiki:data:delete'] },
        modelRoles: unusedModelRoles,
        tools: [dataTool({ name: 'delete_page', right: 'wiki:data:delete', readOnly: true })],
      }),
    ).toThrow(/readOnly/i);

    expect(() =>
      createDataAgent({
        service: 'wiki',
        actor: { subject: 'alice', scopes: ['wiki:data:write'] },
        modelRoles: unusedModelRoles,
        tools: [dataTool({ name: 'purge', right: 'wiki:data:write', destructive: true, readOnly: true })],
      }),
    ).toThrow(/readOnly/i);
  });

  it('accepts only tools that do not create keys or change rights for the af-keys service', () => {
    const build = (tool: AgentTool) =>
      createDataAgent({
        service: 'keys',
        actor: { subject: 'alice', scopes: ['*'] },
        modelRoles: unusedModelRoles,
        tools: [tool],
      });

    expect(() => build(dataTool({ name: 'create_key', right: 'keys:keys:write' }))).toThrow(
      /settings, keys or rights/i,
    );
    expect(() => build(dataTool({ name: 'set_rights', right: 'keys:rights:write' }))).toThrow(
      /settings, keys or rights/i,
    );
    expect(() => build(dataTool({ name: 'list_keys', right: 'keys:data:read' }))).not.toThrow();
  });

  it('accepts only read tools for every name of the af-keys service', () => {
    for (const service of ['keys', 'af-keys', 'af_keys', 'AF-Keys', 'afkeys']) {
      const build = (tool: AgentTool) => () =>
        createDataAgent({
          service,
          actor: { subject: 'alice', scopes: ['*'] },
          modelRoles: unusedModelRoles,
          tools: [tool],
        });
      for (const right of [
        `${service}:grants:write`,
        `${service}:api-keys:write`,
        `${service}:tokens:write`,
        `${service}:roles:write`,
        `${service}:data:delete`,
        `${service}:data:run`,
        `${service}:data:approve`,
      ]) {
        expect(build(dataTool({ name: 'change', right })), right).toThrow(/only read tools/i);
      }
      const destructive = dataTool({ name: 'purge', right: `${service}:data:read`, destructive: true });
      expect(build(destructive), service).toThrow(/only read tools/i);
      expect(build(dataTool({ name: 'list_grants', right: `${service}:grants:read` })), service).not.toThrow();
    }
  });

  it('refuses a right in the settings area for every service', () => {
    for (const service of ['wiki', 'keys']) {
      for (const verb of ['read', 'write']) {
        const right = `${service}:settings:${verb}`;
        expect(
          () =>
            createDataAgent({
              service,
              actor: { subject: 'alice', scopes: ['*'] },
              modelRoles: unusedModelRoles,
              tools: [dataTool({ name: 'forbidden', right })],
            }),
          right,
        ).toThrow(/settings, keys or rights/i);
      }
    }
  });

  it('throws 409 NoModelForRoleError when no model is configured for the role', async () => {
    const agent = createDataAgent({
      service: 'wiki',
      actor: { subject: 'alice', scopes: ['wiki:data:read'] },
      modelRoles: unusedModelRoles,
      tools: [readPages],
    });

    let caught: unknown;
    try {
      await agent.run('Hello');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NoModelForRoleError);
  });
});

describe('actorCoversRight', () => {
  it('covers an asked right only through a held right that covers it', () => {
    expect(actorCoversRight('wiki', { scopes: ['wiki:data:read'] }, 'wiki:data:read')).toBe(true);
    expect(actorCoversRight('wiki', { scopes: ['wiki:data:read'] }, 'wiki:data:write')).toBe(false);
    expect(actorCoversRight('wiki', { scopes: ['wiki:admin'] }, 'wiki:data:delete')).toBe(true);
    expect(actorCoversRight('wiki', { scopes: ['*'] }, 'wiki:data:delete')).toBe(true);
    expect(actorCoversRight('wiki', { roles: ['admin'] }, 'wiki:data:delete')).toBe(true);
    expect(actorCoversRight('wiki', { grants: ['wiki:data:write'] }, 'wiki:data:write')).toBe(true);
  });
});

describe('createDataAgent runs', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  it('offers the model only the tools the actor may use and refuses the others', async () => {
    const server = await startFakeModelServer((_req, idx) => {
      if (idx === 0) {
        return {
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'read_pages', arguments: '{}' } },
            { id: 'c2', type: 'function', function: { name: 'write_page', arguments: JSON.stringify({ title: 'x' }) } },
          ],
        };
      }
      return { content: 'Done.' };
    });
    closers.push(server.close);

    const agent = createDataAgent({
      service: 'wiki',
      actor: { subject: 'alice', scopes: ['wiki:data:read'] },
      modelRoles: setupModelRoles(server.baseUrl),
      tools: [
        readPages,
        dataTool({ name: 'write_page', right: 'wiki:data:write', execute: () => ({ written: true }) }),
      ],
    });

    const result = await agent.run('Read and write a page');
    expect(server.requests[0]!.tools?.map((tool) => tool.function.name)).toEqual(['read_pages']);

    const toolStep = result.steps.find((step) => step.type === 'tool');
    const writeResult = toolStep!.toolResults!.find((toolResult) => toolResult.name === 'write_page');
    expect(writeResult?.ok).toBe(false);
    expect(writeResult?.error).toMatch(/unknown tool/i);
    const readResult = toolStep!.toolResults!.find((toolResult) => toolResult.name === 'read_pages');
    expect(readResult?.ok).toBe(true);
  });

  it('injects knowledge as agent skills', async () => {
    const server = await startFakeModelServer(() => ({ content: 'Answer.' }));
    closers.push(server.close);

    const agent = createDataAgent({
      service: 'wiki',
      actor: { subject: 'alice', scopes: ['wiki:data:read'] },
      modelRoles: setupModelRoles(server.baseUrl),
      knowledge: [{ name: 'house-style', description: 'Writing rules', body: 'Call pages wikis.' }],
      tools: [readPages],
    });

    await agent.run('Hello');
    expect(server.requests[0]!.messages[0]!.content).toMatch(/Call pages wikis\./);
  });

  it('does not run a delete tool; it returns a pending action for the same actor to confirm', async () => {
    const deleted: unknown[] = [];
    const deletePage = dataTool({
      name: 'delete_page',
      right: 'wiki:data:delete',
      inputSchema: z.object({ id: z.string() }),
      execute: (rawArgs) => {
        const args = rawArgs as { id: string };
        deleted.push(args.id);
        return { deleted: args.id };
      },
    });

    const server = await startFakeModelServer((_req, idx) => {
      if (idx === 0) {
        return {
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'delete_page', arguments: JSON.stringify({ id: 'p1' }) } },
          ],
        };
      }
      return { content: 'I can delete page p1 once you confirm.' };
    });
    closers.push(server.close);

    const agent = createDataAgent({
      service: 'wiki',
      actor: { subject: 'alice', tenantId: 'default', scopes: ['wiki:data:delete'] },
      modelRoles: setupModelRoles(server.baseUrl),
      tools: [deletePage],
    });

    const result = await agent.run('Delete page p1');
    expect(deleted).toEqual([]);
    expect(result.pendingActions).toHaveLength(1);
    const pending = result.pendingActions[0]!;
    expect(pending.tool).toBe('delete_page');
    expect(pending.args).toEqual({ id: 'p1' });

    let refused: unknown;
    try {
      await agent.confirmPendingAction(pending.id, { subject: 'bob', tenantId: 'default' });
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeDefined();
    expect(deleted).toEqual([]);

    const alice = { subject: 'alice', tenantId: 'default', scopes: ['wiki:data:delete'] };
    const confirmed = await agent.confirmPendingAction(pending.id, alice);
    expect(confirmed.ok).toBe(true);
    expect(confirmed.tool).toBe('delete_page');
    expect(deleted).toEqual(['p1']);

    await expect(agent.confirmPendingAction(pending.id, alice)).rejects.toThrow();
  });

  it('treats a tool marked destructive as a delete even when its right says write', async () => {
    const purged: unknown[] = [];
    const server = await startFakeModelServer((_req, idx) => {
      if (idx === 0) {
        return {
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'purge_cache', arguments: '{}' } }],
        };
      }
      return { content: 'Confirm to purge.' };
    });
    closers.push(server.close);

    const agent = createDataAgent({
      service: 'wiki',
      actor: { subject: 'alice', scopes: ['wiki:data:write'] },
      modelRoles: setupModelRoles(server.baseUrl),
      tools: [
        dataTool({
          name: 'purge_cache',
          right: 'wiki:data:write',
          destructive: true,
          execute: () => {
            purged.push(true);
            return { purged: true };
          },
        }),
      ],
    });

    const result = await agent.run('Purge the cache');
    expect(purged).toEqual([]);
    expect(result.pendingActions).toHaveLength(1);
    expect(result.pendingActions[0]!.tool).toBe('purge_cache');
  });

  it('runs a covered write tool directly without a pending action', async () => {
    const written: unknown[] = [];
    const server = await startFakeModelServer((_req, idx) => {
      if (idx === 0) {
        return {
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'write_page', arguments: JSON.stringify({ title: 'x' }) } },
          ],
        };
      }
      return { content: 'Written.' };
    });
    closers.push(server.close);

    const agent = createDataAgent({
      service: 'wiki',
      actor: { subject: 'alice', scopes: ['wiki:data:write'] },
      modelRoles: setupModelRoles(server.baseUrl),
      tools: [
        dataTool({
          name: 'write_page',
          right: 'wiki:data:write',
          inputSchema: z.object({ title: z.string() }),
          execute: (rawArgs) => {
            const args = rawArgs as { title: string };
            written.push(args.title);
            return { written: true };
          },
        }),
      ],
    });

    const result = await agent.run('Write a page');
    expect(written).toEqual(['x']);
    expect(result.pendingActions).toEqual([]);
  });
});

describe('confirmPendingAction', () => {
  const closers: Array<() => Promise<void>> = [];
  const alice = { subject: 'alice', scopes: ['wiki:data:delete'] };

  afterEach(async () => {
    vi.restoreAllMocks();
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  async function proposed(execute: () => unknown) {
    const server = await startFakeModelServer((_req, idx) =>
      idx === 0
        ? { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'delete_page', arguments: '{}' } }] }
        : { content: 'Confirm to delete.' },
    );
    closers.push(server.close);
    const agent = createDataAgent({
      service: 'wiki',
      actor: alice,
      modelRoles: setupModelRoles(server.baseUrl),
      tools: [dataTool({ name: 'delete_page', right: 'wiki:data:delete', execute })],
    });
    const result = await agent.run('Delete the page');
    return { agent, id: result.pendingActions[0]!.id };
  }

  it('runs the delete once when it is confirmed twice at the same time', async () => {
    let runs = 0;
    const { agent, id } = await proposed(async () => {
      runs += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return {};
    });

    const settled = await Promise.allSettled([
      agent.confirmPendingAction(id, alice),
      agent.confirmPendingAction(id, alice),
    ]);

    expect(runs).toBe(1);
    expect(settled.map((one) => one.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('refuses a confirmation after 15 minutes', async () => {
    let runs = 0;
    const { agent, id } = await proposed(() => (runs += 1));
    const later = Date.now() + 15 * 60 * 1000;
    vi.spyOn(Date, 'now').mockReturnValue(later);

    await expect(agent.confirmPendingAction(id, alice)).rejects.toMatchObject({ status: 404 });
    expect(runs).toBe(0);
  });

  it('refuses an actor who no longer holds the right of the tool', async () => {
    let runs = 0;
    const { agent, id } = await proposed(() => (runs += 1));

    await expect(
      agent.confirmPendingAction(id, { subject: 'alice', scopes: ['wiki:data:read'] }),
    ).rejects.toMatchObject({ status: 403 });
    expect(runs).toBe(0);
  });

  it('refuses a confirmation without an actor', async () => {
    let runs = 0;
    const { agent, id } = await proposed(() => (runs += 1));

    await expect(agent.confirmPendingAction(id)).rejects.toMatchObject({ status: 403 });
    await expect(agent.confirmPendingAction(id, { scopes: ['wiki:data:delete'] })).rejects.toMatchObject({
      status: 403,
    });
    expect(runs).toBe(0);
  });
});

describe('the actor handed to a data agent tool', () => {
  it('is the signed-in actor in chat and the confirming actor on confirm', async () => {
    const seen: unknown[] = [];
    const recording = (name: string, right: string): AgentTool => ({
      name,
      description: name,
      right,
      inputSchema: z.object({ id: z.string() }),
      execute: (_args, context) => {
        seen.push(structuredClone(context.actor));
        // A tool that changes what it got changes nobody's rights.
        (context.actor?.roles as string[] | undefined)?.push('admin');
        return { ok: true };
      },
    });
    const args = JSON.stringify({ id: 'p1', actor: { subject: 'mallory' } });
    const server = await startFakeModelServer((_req, index) =>
      index === 0
        ? {
            tool_calls: ['get_page', 'get_page', 'delete_page'].map((name, call) => ({
              id: `c${call}`,
              type: 'function' as const,
              function: { name, arguments: args },
            })),
          }
        : { content: 'Waiting.' },
    );
    try {
      const actor = { subject: 'alice', roles: ['user'], scopes: ['wiki:data:read', 'wiki:data:delete'] };
      const agent = createDataAgent({
        service: 'wiki',
        tools: [recording('get_page', 'wiki:data:read'), recording('delete_page', 'wiki:data:delete')],
        actor,
        modelRoles: setupModelRoles(server.baseUrl),
      });
      const result = await agent.run('Delete page p1');
      const asked = { subject: 'alice', roles: ['user'], scopes: actor.scopes, grants: [] };
      expect(seen).toEqual([asked, asked]);
      expect(actor.roles).toEqual(['user']);

      await agent.confirmPendingAction(result.pendingAction!.id, { ...actor, grants: ['wiki:data:write'] });
      expect(seen[2]).toEqual({ ...asked, grants: ['wiki:data:write'] });
    } finally {
      await server.close();
    }
  });
});
