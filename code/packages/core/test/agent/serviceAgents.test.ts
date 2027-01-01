/** One call mounts the Assistant and the agent routes of a service. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createServiceAgents, parseSse, type AgentTool, type ServiceAgentsOptions } from '../../src/agent/index.js';
import { createActor, type Actor } from '../../src/auth/index.js';
import { ConfigManager, createDbConfigStore, defineSettings } from '../../src/config/index.js';
import { createDbClient, runAdvisoryMigrations, type DbClient } from '../../src/db/index.js';

const schema = defineSettings({
  'search.limit': { type: 'int', default: 20, description: 'Maximum search results per query.' },
});

interface ModelRequest {
  model: string;
  messages: Array<{ role: string; content?: unknown }>;
  tools?: Array<{ function: { name: string } }>;
}

describe('createServiceAgents', () => {
  let db: DbClient;
  let manager: ConfigManager;
  let server: Server;
  let env: NodeJS.ProcessEnv;
  let requests: ModelRequest[];
  let calls: Array<{ name: string; args: unknown }>;
  let deleted: string[];
  let audited: string[];

  beforeEach(async () => {
    db = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {} });
    await runAdvisoryMigrations(db);
    manager = new ConfigManager({ store: createDbConfigStore(db), schema, env: {} });
    await manager.load();
    requests = [];
    calls = [];
    deleted = [];
    audited = [];
    // An OpenAI-compatible model on this host: it plays the scripted tool calls, then answers.
    server = createServer((req, res) => {
      let text = '';
      req.on('data', (chunk) => (text += String(chunk)));
      req.on('end', () => {
        const body = JSON.parse(text) as ModelRequest;
        requests.push(body);
        const step = body.messages.filter((message) => message.role === 'tool').length;
        const call = calls[step];
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'x',
            object: 'chat.completion',
            created: 0,
            model: body.model,
            choices: [
              {
                index: 0,
                finish_reason: call ? 'tool_calls' : 'stop',
                message: {
                  role: 'assistant',
                  content: call ? null : 'Done.',
                  ...(call
                    ? {
                        tool_calls: [
                          {
                            id: `c${step}`,
                            type: 'function',
                            function: { name: call.name, arguments: JSON.stringify(call.args) },
                          },
                        ],
                      }
                    : {}),
                },
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    env = {
      OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      AF_WIKI_ROLE_AGENT: 'fake-model',
    };
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await db.close();
  });

  const users: Record<string, Actor> = {
    admin: createActor({ subject: 'ada', roles: ['admin'] }),
    user: createActor({ subject: 'uma', roles: ['user'], scopes: ['wiki:data:read', 'wiki:data:delete'] }),
  };

  const tool = (name: string, right: string, execute: AgentTool['execute'] = () => ({ ok: true })): AgentTool => ({
    name,
    description: name,
    right,
    inputSchema: z.object({ id: z.string().optional() }),
    execute,
  });

  const options = (extra: Partial<ServiceAgentsOptions> = {}): ServiceAgentsOptions => ({
    service: 'af-wiki',
    tools: [
      tool('delete_page', 'wiki:data:delete', (args) => {
        deleted.push((args as { id: string }).id);
        return { ok: true };
      }),
    ],
    knowledge: [{ name: 'pages', description: 'About pages', body: 'PAGES-KNOWLEDGE' }],
    db,
    settings: { schema, manager },
    auth: {
      authorize: (request) => users[request.headers.get('x-user') ?? ''] ?? null,
      csrf: false,
    },
    audit: (entry) => void audited.push(entry.action),
    env,
    ...extra,
  });

  const send = (path: string, user: string | null, body?: unknown, method = 'POST') =>
    new Request(`http://svc.test${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(user ? { 'x-user': user } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  async function events(response: Response) {
    expect(response.status).toBe(200);
    const out: Array<Record<string, unknown>> = [];
    for await (const frame of parseSse(response.body!)) out.push(frame as unknown as Record<string, unknown>);
    return out;
  }

  const offered = (index: number) => (requests[index]!.tools ?? []).map((one) => one.function.name);

  it('mounts both agents: settings, data and delete-confirm', async () => {
    const { assistant, agents } = createServiceAgents(options());

    calls = [{ name: 'propose_config_diff', args: { diffs: [{ key: 'search.limit', after: '50' }] } }];
    const settings = await events(
      await assistant(send('/api/assistant/chat', 'admin', { input: 'Set search.limit to 50' })),
    );
    expect(offered(0)).toEqual(['list_settings', 'read_setting', 'propose_config_diff']);
    const proposal = settings.find((event) => Array.isArray(event.diffs))!;
    const applied = await assistant(send(`/api/assistant/proposals/${String(proposal.id)}/apply`, 'admin'));
    expect(applied.status).toBe(200);
    expect(manager.get('search.limit')).toBe('50');

    requests = [];
    calls = [{ name: 'delete_page', args: { id: 'p1' } }];
    const data = await events(await assistant(send('/api/assistant/chat', 'user', { input: 'Delete page p1' })));
    expect(offered(0)).toEqual(['delete_page']);
    expect(requests[0]!.model).toBe('fake-model');
    expect(JSON.stringify(requests[0]!.messages)).toContain('PAGES-KNOWLEDGE');
    const pending = data.find((event) => event.type === 'pending_action')!;
    expect(deleted).toEqual([]);
    const confirmed = await assistant(send(`/api/assistant/actions/${String(pending.id)}/confirm`, 'user'));
    expect(confirmed.status).toBe(200);
    expect(deleted).toEqual(['p1']);
    expect(audited).toContain('data_agent_action.confirm');

    const listed = await agents(send('/api/agents', 'admin', undefined, 'GET'));
    const body = (await listed.json()) as { agents: Array<{ key: string; tools: string[]; requiredRight: string }> };
    expect(body.agents.map((agent) => agent.key)).toEqual(['settings', 'data']);
    expect(body.agents[1]).toMatchObject({ tools: ['delete_page'], requiredRight: 'wiki:data:read' });
    expect((await agents(send('/api/agents', 'user', undefined, 'GET'))).status).toBe(403);
    expect((await agents(send('/api/agents', null, undefined, 'GET'))).status).toBe(401);
  });

  it('uses the model saved for the role over the environment', async () => {
    const { assistant } = createServiceAgents(options());
    await new ConfigManager({ store: createDbConfigStore(db), env: {} }).set(
      'ai.roles.agent',
      JSON.stringify({ enabled: true, targets: [{ modelKey: 'saved-model' }], failOpen: false }),
    );
    await events(await assistant(send('/api/assistant/chat', 'user', { input: 'Hello' })));
    expect(requests[0]!.model).toBe('saved-model');
  });

  it('applies what an admin saved for the data agent', async () => {
    const { assistant, agents } = createServiceAgents(options());
    const patch = (body: unknown) => agents(send('/api/agents/data', 'admin', body, 'PATCH'));
    const ask = () => assistant(send('/api/assistant/chat', 'user', { input: 'Delete page p1' }));

    expect((await patch({ additionalInstructions: 'SAVED-EXTRA' })).status).toBe(200);
    calls = [{ name: 'delete_page', args: { id: 'p1' } }];
    const pending = (await events(await ask())).find((event) => event.type === 'pending_action')!;
    expect(JSON.stringify(requests[0]!.messages)).toContain('SAVED-EXTRA');

    expect((await patch({ enabled: false })).status).toBe(200);
    requests = [];
    for (const response of [
      await ask(),
      await assistant(send(`/api/assistant/actions/${String(pending.id)}/confirm`, 'user')),
    ]) {
      expect(response.status).toBe(409);
      expect(((await response.json()) as { error: string }).error).toBe('agent_disabled');
    }
    expect(requests).toEqual([]);
    expect(deleted).toEqual([]);
    const rejected = await assistant(send(`/api/assistant/actions/${String(pending.id)}/reject`, 'user'));
    expect(rejected.status).toBe(200);
  });

  it('takes the model roles of a service that has its own', async () => {
    const roles: string[] = [];
    const { assistant } = createServiceAgents(
      options({
        modelRoles: {
          resolveRole: (role) => {
            roles.push(role);
            return undefined;
          },
        },
      }),
    );
    const response = await assistant(send('/api/assistant/chat', 'user', { input: 'Hello' }));
    expect(response.status).toBe(409);
    expect(roles).toContain('agent');
  });

  it.each(['af-keys', 'keys'])('gives no agent of %s a tool that creates keys or changes rights', async (service) => {
    for (const right of ['keys:keys:write', 'keys:rights:write', 'keys:admin', 'keys:config:write']) {
      expect(() => createServiceAgents(options({ service, tools: [tool('create_key', right)] }))).toThrow(
        /settings, keys or rights/,
      );
    }
    const { agents } = createServiceAgents(options({ service, tools: [tool('read_usage', 'keys:data:read')] }));
    const body = (await (await agents(send('/api/agents', 'admin', undefined, 'GET'))).json()) as {
      agents: Array<{ key: string; tools: string[] }>;
    };
    expect(body.agents.map((agent) => agent.tools)).toEqual([
      ['list_settings', 'read_setting', 'propose_config_diff'],
      ['read_usage'],
    ]);
  });
});
