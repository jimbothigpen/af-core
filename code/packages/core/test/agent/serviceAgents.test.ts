/** One call mounts the Assistant and the agent routes of a service. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createOpenAiClient,
  defineModelRoles,
  OpenAiChatModel,
  type RerankEndpoint,
  type RoleSlotTarget,
  type StandardModelRoleKey,
} from '../../src/ai/index.js';
import { A2aError, A2A_JSONRPC_ERROR_CODES } from '../../src/a2a/index.js';
import {
  createServiceAgents,
  parseSse,
  type AgentTool,
  type ServiceA2aActor,
  type ServiceA2aOptions,
  type ServiceAgentsOptions,
} from '../../src/agent/index.js';
import { createActor, type Actor } from '../../src/auth/index.js';
import { createRateLimiter } from '../../src/cache/index.js';
import { ConfigManager, createDbConfigStore, defineSettings } from '../../src/config/index.js';
import { createDbClient, runAdvisoryMigrations, type DbClient } from '../../src/db/index.js';
import type { McpServerRegistry } from '../../src/mcp/index.js';
import { PublicError } from '../../src/ops/errors.js';

const schema = defineSettings({
  'search.limit': { type: 'int', default: 20, description: 'Maximum search results per query.' },
});

interface ModelRequest {
  model: string;
  messages: Array<{ role: string; content?: unknown }>;
  tools?: Array<{ function: { name: string } }>;
  reasoning_effort?: unknown;
  chat_template_kwargs?: unknown;
}

interface RerankRequestBody {
  model?: string;
  query: string;
  documents: string[];
}

/** Roles of a service whose `pii_guard` and `reranker` have no model. */
const noExtraRoles = {
  getSlot: () => ({ enabled: true, targets: [], failOpen: false }),
  resolveReranker: () => undefined,
};

describe('createServiceAgents', () => {
  let db: DbClient;
  let manager: ConfigManager;
  let server: Server;
  let env: NodeJS.ProcessEnv;
  let requests: ModelRequest[];
  let rerankRequests: RerankRequestBody[];
  let rerankFailure: number | 'hang' | undefined;
  let calls: Array<{ name: string; args: unknown }>;
  let deleted: string[];
  let audited: string[];
  /** What the model answers instead: an HTTP status, or no answer at all. */
  let failure: (request: ModelRequest) => number | 'hang' | undefined;

  /** Text the model writes before each tool call, and whether it reports its usage. */
  let preamble: string | null;
  let reportsUsage: boolean;

  beforeEach(async () => {
    preamble = null;
    reportsUsage = true;
    db = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {} });
    await runAdvisoryMigrations(db);
    manager = new ConfigManager({ store: createDbConfigStore(db), schema, env: {} });
    await manager.load();
    requests = [];
    rerankRequests = [];
    rerankFailure = undefined;
    calls = [];
    deleted = [];
    audited = [];
    failure = () => undefined;
    // An OpenAI-compatible model on this host: it plays the scripted tool calls, then answers.
    server = createServer((req, res) => {
      let text = '';
      req.on('data', (chunk) => (text += String(chunk)));
      req.on('end', () => {
        if (req.url?.endsWith('/rerank')) {
          const body = JSON.parse(text) as RerankRequestBody;
          rerankRequests.push(body);
          if (rerankFailure === 'hang') return;
          if (rerankFailure !== undefined) {
            res.writeHead(rerankFailure, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'RERANK-SECRET at 192.0.2.9' } }));
            return;
          }
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              results: body.documents.map((_, index) => ({
                index: body.documents.length - 1 - index,
                relevance_score: (body.documents.length - index) / body.documents.length,
              })),
            }),
          );
          return;
        }
        const body = JSON.parse(text) as ModelRequest;
        requests.push(body);
        const failed = failure(body);
        if (failed === 'hang') return;
        if (failed !== undefined) {
          res.writeHead(failed, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'PROVIDER-SECRET at 192.0.2.7' } }));
          return;
        }
        if (body.model === 'guard-model') {
          const original = String(body.messages.at(-1)!.content);
          const redactedText = original.replace(/[\w.-]+@example\.com/g, '[EMAIL_1]');
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              id: 'g',
              object: 'chat.completion',
              created: 0,
              model: body.model,
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: {
                    role: 'assistant',
                    content: JSON.stringify({ hadPii: redactedText !== original, redactedText, entityTypes: ['EMAIL'] }),
                  },
                },
              ],
            }),
          );
          return;
        }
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
                  content: call ? preamble : 'Done.',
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
            ...(reportsUsage ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}),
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

  it('gives its Assistant the read tools of the saved MCP servers, on every address', async () => {
    const asked: Array<string | undefined> = [];
    const remote: string[] = [];
    const mcpServers = {
      async resolveMcpServers(user: Actor) {
        asked.push(user.subject);
        const listed = (name: string, readOnlyHint: boolean) => ({
          name,
          description: name,
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint },
        });
        return [
          {
            id: 's1',
            name: 'Search',
            url: 'http://192.0.2.10/mcp',
            scope: 'global_optional',
            required: false,
            effectiveDefault: true,
            allowedTools: [],
            timeoutMs: 2_000,
            client: {
              listTools: async () => ({ tools: [listed('find', true), listed('write', false)] }),
              callTool: async ({ name }: { name: string }) => {
                remote.push(name);
                return { content: [{ type: 'text', text: 'REMOTE-RESULT' }] };
              },
            },
          },
        ];
      },
    } as unknown as McpServerRegistry;
    const { assistant, chatCompletions } = createServiceAgents(options({ mcpServers }));

    calls = [{ name: 'mcp_search__find', args: {} }];
    await events(await assistant(send('/api/assistant/chat', 'user', { input: 'Find the page' })));
    expect(offered(0)).toEqual(['delete_page', 'mcp_search__find']);
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain('REMOTE-RESULT');
    expect(remote).toEqual(['find']);

    requests = [];
    calls = [];
    await events(await assistant(send('/api/assistant/chat', 'admin', { input: 'Show the settings' })));
    expect(offered(0)).toEqual(['list_settings', 'read_setting', 'propose_config_diff', 'mcp_search__find']);

    requests = [];
    const completion = await chatCompletions(
      send('/api/v1/chat/completions', 'user', { messages: [{ role: 'user', content: 'Find the page' }] }),
    );
    expect(completion.status).toBe(200);
    expect(offered(0)).toEqual(['delete_page', 'mcp_search__find']);
    expect(asked).toEqual(['uma', 'ada', 'uma']);
  });

  it('keeps data agent decisions for the saved retention period', async () => {
    const { assistant } = createServiceAgents(options());
    await manager.set('agent.decisions.retentionDays', '365');
    const ask = async (input: string) =>
      events(await assistant(send('/api/assistant/chat', 'user', { input })));
    await ask('old');
    if (db.backend !== 'sqlite') throw new Error('expected sqlite');
    db.sqlite.prepare('UPDATE af_agent_decisions SET created_at = ?').run(Date.now() - 120 * 24 * 60 * 60 * 1000);
    await ask('new');
    const rows = db.sqlite.prepare('SELECT input FROM af_agent_decisions ORDER BY created_at').all();
    expect(rows).toEqual([{ input: 'old' }, { input: 'new' }]);
  });

  it('shows the model placeholders and holds a pending action with the real values', async () => {
    const jane = 'jane.doe@example.com';
    env.AF_WIKI_ROLE_PII_GUARD = 'guard-model';
    const { assistant, chatCompletions } = createServiceAgents(options());
    calls = [{ name: 'delete_page', args: { id: '[EMAIL_1]' } }];
    const data = await events(
      await assistant(send('/api/assistant/chat', 'user', { input: `Delete the page of ${jane}` })),
    );
    const sent = requests.filter((request) => request.model !== 'guard-model');
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent)).not.toContain(jane);
    expect(JSON.stringify(sent)).toContain('[EMAIL_1]');
    expect(JSON.stringify(data)).not.toContain('[EMAIL_1]');
    const pending = data.find((event) => event.type === 'pending_action')!;
    // The held action is the action itself: nothing of the mapping is stored with it.
    const rows = (db as Extract<DbClient, { backend: 'sqlite' }>).sqlite.prepare('SELECT * FROM af_agent_decisions').all();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('[EMAIL_1]');
    const confirmed = await assistant(send(`/api/assistant/actions/${String(pending.id)}/confirm`, 'user'));
    expect(confirmed.status).toBe(200);
    expect(deleted).toEqual([jane]);

    requests = [];
    const completion = await chatCompletions(
      send('/api/v1/chat/completions', 'user', { messages: [{ role: 'user', content: `Delete the page of ${jane}` }] }),
    );
    const text = await completion.text();
    expect(text).toContain(jane);
    expect(text).not.toContain('[EMAIL_1]');
    expect(JSON.stringify(requests.filter((request) => request.model !== 'guard-model'))).not.toContain(jane);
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
          ...noExtraRoles,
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

  describe('fallback over the saved targets of the agent role', () => {
    let reads: number;

    const save = (targets: Array<{ modelKey: string; timeoutMs?: number }>) =>
      new ConfigManager({ store: createDbConfigStore(db), env: {} }).set(
        'ai.roles.agent',
        JSON.stringify({ enabled: true, targets, failOpen: false }),
      );
    const readPage = () =>
      options({
        tools: [
          tool('read_page', 'wiki:data:read', () => {
            reads += 1;
            return { text: 'PAGE-TEXT' };
          }),
        ],
      });
    const asked = () => requests.map((request) => request.model);

    beforeEach(async () => {
      reads = 0;
      await save([{ modelKey: 'first-model' }, { modelKey: 'second-model' }]);
    });

    it('answers both agents from the second target when the first fails', async () => {
      const { assistant } = createServiceAgents(options());
      failure = (request) => (request.model === 'first-model' ? 500 : undefined);
      for (const [user, input] of [
        ['user', 'Hello'],
        ['admin', 'Set search.limit to 50'],
      ] as const) {
        requests = [];
        const answer = await events(await assistant(send('/api/assistant/chat', user, { input })));
        expect(JSON.stringify(answer)).toContain('Done.');
        expect(asked()).toEqual(['first-model', 'second-model']);
      }
    });

    it.each([429, 500, 503, 'hang'] as const)(
      'does not run a tool again when the call after it moves to the second target (%s)',
      async (kind) => {
        if (kind === 'hang') {
          await save([{ modelKey: 'first-model', timeoutMs: 500 }, { modelKey: 'second-model' }]);
        }
        const { assistant } = createServiceAgents(readPage());
        calls = [{ name: 'read_page', args: { id: 'p1' } }];
        failure = (request) =>
          request.model === 'first-model' && request.messages.some((message) => message.role === 'tool')
            ? kind
            : undefined;
        const answer = await events(await assistant(send('/api/assistant/chat', 'user', { input: 'Read page p1' })));
        expect(JSON.stringify(answer)).toContain('Done.');
        expect(asked()).toEqual(['first-model', 'first-model', 'second-model']);
        expect(JSON.stringify(requests[2]!.messages)).toContain('PAGE-TEXT');
        expect(reads).toBe(1);
      },
    );

    it('still asks for confirmation when the second target calls a delete', async () => {
      const { assistant } = createServiceAgents(options());
      calls = [{ name: 'delete_page', args: { id: 'p1' } }];
      failure = (request) => (request.model === 'first-model' ? 503 : undefined);
      const answer = await events(await assistant(send('/api/assistant/chat', 'user', { input: 'Delete page p1' })));
      expect(answer.some((event) => event.type === 'pending_action')).toBe(true);
      expect(deleted).toEqual([]);
    });

    it('passes no provider text on, and runs no tool again, when every target fails', async () => {
      const { assistant, chatCompletions, agui, a2a } = createServiceAgents(readPage());
      calls = [{ name: 'read_page', args: { id: 'p1' } }];
      failure = (request) => (request.messages.some((message) => message.role === 'tool') ? 429 : undefined);
      const addresses: Array<[(request: Request) => Promise<Response> | Response, string, unknown]> = [
        [assistant, '/api/assistant/chat', { input: 'Read page p1' }],
        [chatCompletions, '/api/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'Read page p1' }] }],
        [chatCompletions, '/api/v1/chat/completions', { model: 'm', stream: true, messages: [{ role: 'user', content: 'Read page p1' }] }],
        [agui, '/api/ag-ui', { threadId: 't1', runId: 'r1', messages: [{ id: 'u1', role: 'user', content: 'Read page p1' }] }],
        [a2a, '/api/a2a', { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'Read page p1' }] } } }],
      ];
      for (const [handler, path, body] of addresses) {
        requests = [];
        reads = 0;
        const text = await (await handler(send(path, 'user', body))).text();
        expect(text).toContain('Internal error');
        expect(text).not.toMatch(/PROVIDER-SECRET|192\.0\.2\.7/);
        expect(asked()).toEqual(['first-model', 'first-model', 'second-model']);
        expect(reads).toBe(1);
      }
    });
  });

  describe('protocol and A2A addresses', () => {
    const dataOf = (text: string) => [...text.matchAll(/^data: (.*)$/gm)].map((match) => match[1]!);
    const remove = () => (calls = [{ name: 'delete_page', args: { id: 'p1' } }]);
    const chatBody = (content: string, stream = false) => ({ model: 'm', stream, messages: [{ role: 'user', content }] });
    const a2aBody = (text: string, method = 'SendMessage') => ({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text }] } },
    });
    const runBody = (content: string) => ({ threadId: 't1', runId: 'r1', messages: [{ id: 'u1', role: 'user', content }] });

    /** The id of the pending delete, which only the Assistant confirms. */
    async function confirm(assistant: (request: Request) => Promise<Response>, id: string) {
      expect(deleted).toEqual([]);
      const response = await assistant(send(`/api/assistant/actions/${id}/confirm`, 'user'));
      expect(response.status).toBe(200);
      expect(deleted).toEqual(['p1']);
    }
    const idIn = (text: string) => /\/api\/assistant\/actions\/([0-9a-f-]{36})\/confirm/.exec(text)![1]!;

    const others: Record<string, Actor> = { nobody: createActor({ subject: 'nia', roles: ['user'] }) };
    const withOthers = () =>
      options({ auth: { authorize: (request) => users[request.headers.get('x-user') ?? ''] ?? others[request.headers.get('x-user') ?? ''] ?? null } });

    it('answers chat completions and returns a delete as pending', async () => {
      const { chatCompletions, assistant } = createServiceAgents(options());
      const plain = await chatCompletions(send('/api/v1/chat/completions', 'user', chatBody('Hello')));
      expect(plain.status).toBe(200);
      expect(await plain.json()).toMatchObject({ choices: [{ message: { content: 'Done.' } }] });
      expect(offered(0)).toEqual(['delete_page']);

      remove();
      const response = await chatCompletions(send('/api/v1/chat/completions', 'user', chatBody('Delete page p1')));
      const body = (await response.json()) as { choices: Array<{ message: { content: string } }> };
      const content = body.choices[0]!.message.content;
      expect(content).toContain('delete_page');
      await confirm(assistant, idIn(content));
    });

    it('streams chat completions with the pending delete', async () => {
      const { chatCompletions, assistant } = createServiceAgents(options());
      remove();
      const response = await chatCompletions(send('/api/v1/chat/completions', 'user', chatBody('Delete page p1', true)));
      expect(response.status).toBe(200);
      let text = '';
      for (const data of dataOf(await response.text())) {
        if (data === '[DONE]') continue;
        text += (JSON.parse(data) as { choices: Array<{ delta: { content?: string } }> }).choices[0]!.delta.content ?? '';
      }
      await confirm(assistant, idIn(text));
    });

    it('gives the model the earlier turns, and routes on the last message only', async () => {
      const { chatCompletions } = createServiceAgents(options());
      const response = await chatCompletions(
        send('/api/v1/chat/completions', 'admin', {
          messages: [
            { role: 'user', content: 'Change a setting' },
            { role: 'assistant', content: 'EARLIER-ANSWER' },
            { role: 'user', content: 'Delete page p1' },
          ],
        }),
      );
      expect(response.status).toBe(200);
      expect(offered(0)).toEqual(['delete_page']);
      expect(JSON.stringify(requests[0]!.messages)).toContain('EARLIER-ANSWER');
    });

    it('lists the model', async () => {
      const { models } = createServiceAgents(options());
      const response = await models(send('/api/v1/models', 'user', undefined, 'GET'));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ data: [{ id: 'wiki-assistant', owned_by: 'af-wiki' }] });
    });

    it('runs AG-UI with the pending delete as an event', async () => {
      const { agui, assistant } = createServiceAgents(options());
      const discovery = await agui(send('/api/ag-ui', null, undefined, 'GET'));
      expect(discovery.status).toBe(200);
      expect(JSON.stringify(await discovery.json())).not.toContain('delete_page');

      remove();
      const response = await agui(send('/api/ag-ui', 'user', runBody('Delete page p1')));
      expect(response.status).toBe(200);
      const out: Array<{ type: string; name?: string; value?: { id: string; tool: string } }> = [];
      for (const data of dataOf(await response.text())) out.push(JSON.parse(data));
      expect(out[0]!.type).toBe('RUN_STARTED');
      expect(out.at(-1)!.type).toBe('RUN_FINISHED');
      const pending = out.find((event) => event.type === 'CUSTOM' && event.name === 'pending_action')!;
      expect(pending.value).toMatchObject({ tool: 'delete_page', args: { id: 'p1' } });
      await confirm(assistant, pending.value!.id);
    });

    it.each(['SendMessage', 'SendStreamingMessage'])('answers A2A %s with the pending delete', async (method) => {
      const { a2a, assistant } = createServiceAgents(options());
      remove();
      const response = await a2a(send('/api/a2a', 'user', a2aBody('Delete page p1', method)));
      expect(response.status).toBe(200);
      const text = await response.text();
      const rpc = JSON.parse(method === 'SendMessage' ? text : text.replace(/^data: /, '').trim()) as {
        result: { message: { parts: Array<{ data?: { pendingActions: Array<{ id: string; tool: string }> } }> } };
      };
      const pending = rpc.result.message.parts.find((part) => part.data)!.data!.pendingActions;
      expect(pending).toMatchObject([{ tool: 'delete_page', args: { id: 'p1' } }]);
      await confirm(assistant, pending[0]!.id);
    });

    it('returns a settings change as a proposal that is not applied', async () => {
      const { chatCompletions } = createServiceAgents(options());
      calls = [{ name: 'propose_config_diff', args: { diffs: [{ key: 'search.limit', after: '50' }] } }];
      const response = await chatCompletions(
        send('/api/v1/chat/completions', 'admin', chatBody('Set search.limit to 50')),
      );
      expect(await response.text()).toMatch(/\/api\/assistant\/proposals\/[0-9a-f-]{36}\/apply/);
      expect(manager.get('search.limit')).toBe('20');
    });

    const cardVersion = async (extra: Partial<ServiceAgentsOptions> = {}) => {
      const response = await createServiceAgents(options(extra)).agentCard(
        send('/.well-known/agent-card.json', null, undefined, 'GET'),
      );
      return ((await response.json()) as { version: string }).version;
    };

    it('names the version of the option in the agent card', async () => {
      env.SERVICE_VERSION = '2.3.4';
      expect(await cardVersion({ version: '9.8.7' })).toBe('9.8.7');
    });

    it("else names the service's own version, else 1.0.0", async () => {
      expect(await cardVersion({ env: { ...env, SERVICE_VERSION: '2.3.4' } })).toBe('2.3.4');
      const dir = await mkdtemp(join(tmpdir(), 'card-'));
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
      try {
        expect(await cardVersion()).toBe('1.0.0');
        await writeFile(join(dir, 'package.json'), JSON.stringify({ version: '4.5.6' }));
        expect(await cardVersion()).toBe('4.5.6');
      } finally {
        cwd.mockRestore();
        await rm(dir, { recursive: true, force: true });
      }
    });

    const usageOf = async (chatCompletions: (request: Request) => Promise<Response>) => {
      const response = await chatCompletions(send('/api/v1/chat/completions', 'user', chatBody('Read page p1')));
      expect(response.status).toBe(200);
      return ((await response.json()) as {
        usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
      }).usage;
    };
    const readPage = () => {
      calls = [{ name: 'read_page', args: { id: 'p1' } }];
      return createServiceAgents(options({ tools: [tool('read_page', 'wiki:data:read')] }));
    };

    it("reports the model's usage summed over the turn's model calls", async () => {
      const { chatCompletions } = readPage();
      expect(await usageOf(chatCompletions)).toEqual({ prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 });
      expect(requests).toHaveLength(2);
    });

    it('estimates over everything sent to and received from a model that reports no usage', async () => {
      reportsUsage = false;
      preamble = 'x'.repeat(400);
      const { chatCompletions } = readPage();
      const usage = await usageOf(chatCompletions);
      const sent = requests.flatMap((request) => request.messages)
        .reduce((sum, message) => sum + (typeof message.content === 'string' ? message.content.length : 0), 0);
      expect(usage.prompt_tokens).toBeGreaterThanOrEqual(Math.ceil(sent / 4));
      expect(usage.completion_tokens).toBeGreaterThan(100);
      expect(usage.total_tokens).toBe(usage.prompt_tokens + usage.completion_tokens);
    });

    it('separates the text before and after a tool call with a blank line, on every address', async () => {
      preamble = 'Reading it for you.';
      const whole = 'Reading it for you.\n\nDone.';
      const served = readPage();

      const plain = await served.chatCompletions(send('/api/v1/chat/completions', 'user', chatBody('Read page p1')));
      expect(await plain.json()).toMatchObject({ choices: [{ message: { content: whole } }] });

      const streamed = await served.chatCompletions(
        send('/api/v1/chat/completions', 'user', chatBody('Read page p1', true)),
      );
      expect(dataOf(await streamed.text()).filter((data) => data !== '[DONE]')
        .map((data) => (JSON.parse(data) as { choices: Array<{ delta: { content?: string } }> }).choices[0]!.delta.content ?? '')
        .join('')).toBe(whole);

      const run = await served.agui(send('/api/ag-ui', 'user', runBody('Read page p1')));
      expect(dataOf(await run.text()).map((data) => (JSON.parse(data) as { delta?: string }).delta ?? '').join(''))
        .toBe(whole);

      const chat = await events(await served.assistant(send('/api/assistant/chat', 'user', { input: 'Read page p1' })));
      expect(chat.filter((event) => event.type === 'text_delta').map((event) => event.text).join('')).toBe(whole);

      calls = [{ name: 'list_settings', args: {} }];
      const settings = await events(
        await served.assistant(send('/api/assistant/chat', 'admin', { input: 'Show the settings' })),
      );
      expect(settings.filter((event) => event.type === 'text_delta').map((event) => event.text).join('')).toBe(whole);
    });

    it('serves the agent card without tool names', async () => {
      const { agentCard } = createServiceAgents(options({ publicUrl: 'https://wiki.example/base/' }));
      const response = await agentCard(send('/.well-known/agent-card.json', null, undefined, 'GET'));
      expect(response.status).toBe(200);
      const card = (await response.json()) as { supportedInterfaces: Array<{ url: string }> };
      expect(card.supportedInterfaces[0]!.url).toBe('https://wiki.example/base/api/a2a');
      expect(JSON.stringify(card)).not.toContain('delete_page');

      const local = createServiceAgents(options()).agentCard;
      const own = await local(send('/.well-known/agent-card.json', null, undefined, 'GET'));
      expect(own.headers.get('cache-control')).toBe('no-store');
      expect(JSON.stringify(await own.json())).toContain('http://svc.test/api/a2a');
    });

    it.each([
      [null, 401],
      ['nobody', 403],
    ])('refuses the caller %s on every address', async (user, status) => {
      const served = createServiceAgents(withOthers());
      for (const response of [
        await served.chatCompletions(send('/api/v1/chat/completions', user, chatBody('Delete page p1'))),
        await served.chatCompletions(send('/api/v1/chat/completions', user, chatBody('Delete page p1', true))),
        await served.models(send('/api/v1/models', user, undefined, 'GET')),
        await served.agui(send('/api/ag-ui', user, runBody('Delete page p1'))),
        await served.a2a(send('/api/a2a', user, a2aBody('Delete page p1'))),
      ]) {
        expect(response.status).toBe(status);
      }
      expect(requests).toEqual([]);
    });

    it('sends the Response of authorize as it is', async () => {
      const served = createServiceAgents(
        options({ auth: { authorize: () => new Response('slow down', { status: 429 }) } }),
      );
      expect((await served.models(send('/api/v1/models', 'user', undefined, 'GET'))).status).toBe(429);
      expect((await served.a2a(send('/api/a2a', 'user', a2aBody('Hello')))).status).toBe(429);
    });

    it('refuses a cross-site browser request', async () => {
      const served = createServiceAgents(withOthers());
      const crossSite = (path: string, body: unknown) => {
        const request = send(path, 'user', body);
        const headers = new Headers(request.headers);
        headers.set('cookie', 'session=1');
        headers.set('origin', 'https://evil.example');
        return new Request(request.url, { method: 'POST', headers, body: JSON.stringify(body) });
      };
      for (const response of [
        await served.chatCompletions(crossSite('/api/v1/chat/completions', chatBody('Delete page p1'))),
        await served.agui(crossSite('/api/ag-ui', runBody('Delete page p1'))),
        await served.a2a(crossSite('/api/a2a', a2aBody('Delete page p1'))),
      ]) {
        expect(response.status).toBe(403);
      }
      expect(requests).toEqual([]);
    });

    it('passes on that the data agent is turned off', async () => {
      const { agents, chatCompletions, a2a } = createServiceAgents(options());
      expect((await agents(send('/api/agents/data', 'admin', { enabled: false }, 'PATCH'))).status).toBe(200);
      const chat = await chatCompletions(send('/api/v1/chat/completions', 'user', chatBody('Hello')));
      expect(chat.status).toBe(409);
      expect(await chat.json()).toMatchObject({ error: 'agent_disabled' });
      const rpc = await a2a(send('/api/a2a', 'user', a2aBody('Hello')));
      expect(await rpc.json()).toMatchObject({ error: { data: { error: 'agent_disabled' } } });
    });
  });

  describe("a service's own A2A skills and methods", () => {
    const callers: Record<string, Actor> = {
      ...users,
      planner: createActor({ subject: 'pia', tenantId: 'acme', roles: ['user'], scopes: ['wiki:tasks:write'], grants: ['wiki:tasks:read'] }),
      reader: createActor({ subject: 'rex', roles: ['user'], scopes: ['wiki:data:read'] }),
    };
    let seen: Array<{ at: string; input: unknown; actor: ServiceA2aActor }>;
    let thrown: () => unknown;
    beforeEach(() => {
      seen = [];
      thrown = () => new Error('SECRET at 192.0.2.7');
    });

    const own = (): ServiceA2aOptions => ({
      skills: [
        {
          id: 'add-task',
          name: 'Add a task',
          description: 'Adds one task.',
          tags: ['tasks'],
          right: 'wiki:tasks:write',
          handler: (input, { actor }) => {
            seen.push({ at: 'add-task', input: input.text, actor });
            return `added ${input.text}`;
          },
        },
        {
          id: 'plan-task',
          name: 'Plan a task',
          description: 'Plans one task with a model.',
          tags: ['tasks'],
          right: 'wiki:tasks:write',
          usesModel: true,
          handler: () => 'planned',
        },
        {
          id: 'broken',
          name: 'Broken',
          description: 'Fails.',
          tags: ['tasks'],
          right: 'wiki:tasks:write',
          handler: () => {
            throw thrown();
          },
        },
      ],
      methods: Object.fromEntries(
        (['GetTask', 'ListTasks', 'CancelTask', 'tasks/get', 'tasks/broken'] as const).map((method) => [
          method,
          {
            description: `${method} of the task queue.`,
            right: method === 'CancelTask' ? 'wiki:tasks:delete' : 'wiki:tasks:read',
            handler: (params, { actor }) => {
              if (method === 'tasks/broken') throw thrown();
              seen.push({ at: method, input: params, actor });
              return { method };
            },
          },
        ]),
      ),
    });

    const served = (extra: Partial<ServiceAgentsOptions> = {}) =>
      createServiceAgents(
        options({
          auth: { authorize: (request) => callers[request.headers.get('x-user') ?? ''] ?? null, csrf: false },
          a2a: own(),
          ...extra,
        }),
      );
    const rpc = (method: string, params: unknown = {}) => ({ jsonrpc: '2.0', id: 1, method, params });
    const say = (skillId: string | undefined, method = 'SendMessage', text = 'milk') =>
      rpc(method, {
        message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text }] },
        ...(skillId ? { metadata: { skillId } } : {}),
      });
    const call = (agents: ReturnType<typeof served>, user: string | null, body: unknown) =>
      agents.a2a(send('/api/a2a', user, body));

    it('lists them in the agent card beside the Assistant', async () => {
      const response = await served().agentCard(send('/.well-known/agent-card.json', null, undefined, 'GET'));
      const card = (await response.json()) as { skills: Array<Record<string, unknown>> };
      expect(card.skills.map((skill) => skill.id)).toEqual([
        'assistant', 'add-task', 'plan-task', 'broken',
        'GetTask', 'ListTasks', 'CancelTask', 'tasks/get', 'tasks/broken',
      ]);
      expect(card.skills[4]).toEqual({
        id: 'GetTask', name: 'GetTask', description: 'GetTask of the task queue.', tags: ['method', 'wiki'],
      });
      for (const skill of card.skills) {
        expect(skill).not.toHaveProperty('right');
        expect(skill).not.toHaveProperty('handler');
        expect(skill).not.toHaveProperty('usesModel');
      }
    });

    it('calls a skill and a method with the actor', async () => {
      const agents = served();
      const skill = await call(agents, 'planner', say('add-task'));
      expect(await skill.json()).toMatchObject({ result: { message: { parts: [{ text: 'added milk' }] } } });
      for (const method of ['GetTask', 'ListTasks', 'tasks/get']) {
        const response = await call(agents, 'planner', rpc(method, { id: 't1' }));
        expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 1, result: { method } });
      }
      const actor = { subject: 'pia', tenantId: 'acme', rights: ['wiki:tasks:write', 'wiki:tasks:read'] };
      expect(seen.map((one) => one.at)).toEqual(['add-task', 'GetTask', 'ListTasks', 'tasks/get']);
      expect(seen[1]).toEqual({ at: 'GetTask', input: { id: 't1' }, actor });
      expect(seen[0]!.actor).toEqual(actor);
      expect(requests).toEqual([]);
    });

    it('gives an administrator every right', async () => {
      await call(served(), 'admin', rpc('CancelTask', { id: 't1' }));
      expect(seen[0]!.actor).toEqual({ subject: 'ada', tenantId: 'default', rights: ['*'] });
    });

    it('streams the answer of a skill', async () => {
      const response = await call(served(), 'planner', say('add-task', 'SendStreamingMessage'));
      expect(await response.text()).toContain('added milk');
    });

    it.each([
      ['a skill', say('add-task'), 'wiki:tasks:write'],
      ['a streamed skill', say('add-task', 'SendStreamingMessage'), 'wiki:tasks:write'],
      ['GetTask', rpc('GetTask', { id: 't1' }), 'wiki:tasks:read'],
      ['an older method', rpc('tasks/get'), 'wiki:tasks:read'],
      ['a skill id sent along with a method', rpc('GetTask', { metadata: { skillId: 'assistant' } }), 'wiki:tasks:read'],
    ])('refuses %s without its right', async (_, body, right) => {
      const response = await call(served(), 'reader', body);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ message: `Right ${right} required` });
      expect(seen).toEqual([]);
    });

    it('asks each method for its own right', async () => {
      expect((await call(served(), 'planner', rpc('CancelTask', { id: 't1' }))).status).toBe(403);
      expect(seen).toEqual([]);
    });

    it('keeps the Assistant, also for a message without a skill id', async () => {
      const agents = served();
      for (const skillId of [undefined, 'assistant']) {
        const response = await call(agents, 'reader', say(skillId, 'SendMessage', 'Hello'));
        expect(await response.json()).toMatchObject({ result: { message: { parts: [{ text: 'Done.' }] } } });
        expect((await call(agents, 'planner', say(skillId))).status).toBe(403);
      }
    });

    it('answers GET with 405 and needs a signed-in caller', async () => {
      const agents = served();
      const get = await agents.a2a(send('/api/a2a', 'planner', undefined, 'GET'));
      expect([get.status, get.headers.get('allow')]).toEqual([405, 'POST']);
      expect((await call(agents, null, rpc('GetTask'))).status).toBe(401);
      expect(seen).toEqual([]);
    });

    it.each([
      ['a skill', say('broken')],
      ['a streamed skill', say('broken', 'SendStreamingMessage')],
      ['a method', rpc('tasks/broken')],
    ])('tells the caller nothing internal when %s fails', async (_, body) => {
      const errors: unknown[] = [];
      for (const error of [
        new Error('SECRET at 192.0.2.7'),
        'SECRET string',
        new PublicError(500, 'SECRET', 'SECRET message'),
      ]) {
        thrown = () => error;
        const text = await (await call(served({ onError: (one) => errors.push(one) }), 'planner', body)).text();
        expect(text).toContain('"message":"Internal error"');
        expect(text).not.toContain('SECRET');
      }
      expect(errors).toHaveLength(3);
    });

    it('sends the A2aError of a handler, also one from another bundle of core', async () => {
      vi.resetModules();
      const other = await import('../../src/a2a/types.js');
      expect(other.A2aError).not.toBe(A2aError);
      thrown = () => new other.A2aError(A2A_JSONRPC_ERROR_CODES.TASK_NOT_FOUND, 'No such task');
      for (const body of [say('broken'), rpc('tasks/broken')]) {
        expect(await (await call(served(), 'planner', body)).json()).toMatchObject({
          error: { code: -32001, message: 'No such task' },
        });
      }
    });

    it('counts only the messages that reach a model', async () => {
      const agents = served({ rateLimit: { limit: 1 } });
      for (let i = 0; i < 3; i += 1) {
        expect((await call(agents, 'planner', say('add-task'))).status).toBe(200);
        expect((await call(agents, 'planner', rpc('GetTask'))).status).toBe(200);
      }
      // A caller without the right uses up nothing.
      expect((await call(agents, 'reader', say('plan-task'))).status).toBe(403);
      expect((await call(agents, 'planner', say('plan-task'))).status).toBe(200);
      expect((await call(agents, 'planner', say('plan-task', 'SendStreamingMessage'))).status).toBe(429);
      expect((await call(agents, 'admin', say(undefined))).status).toBe(200);
      expect((await call(agents, 'admin', say(undefined))).status).toBe(429);
    });

    const skill = (extra: object) => ({
      skills: [{ id: 'x', name: 'x', description: 'x', tags: ['x'], right: 'wiki:tasks:read', handler: () => 'x', ...extra }],
    });
    const method = (name: string, extra: object = {}) => ({
      methods: { [name]: { description: 'x', right: 'wiki:tasks:read', handler: () => null, ...extra } },
    });

    it.each([
      ['the Assistant skill id', skill({ id: 'assistant' }), /assistant/],
      ['a method named as the Assistant skill', method('assistant'), /assistant/],
      ['SendMessage', method('SendMessage'), /SendMessage/],
      ['SendStreamingMessage', method('SendStreamingMessage'), /SendStreamingMessage/],
      ['SubscribeToTask', method('SubscribeToTask'), /SubscribeToTask/],
      ['two skills of one id', { skills: [...skill({}).skills, ...skill({}).skills] }, /"x"/],
      ['a method named as a skill', { ...skill({ id: 'GetTask' }), ...method('GetTask') }, /GetTask/],
      ['a skill without a right', skill({ right: undefined }), /right/],
      ['a method without a right', method('GetTask', { right: '' }), /right/],
      ['a right of another service', skill({ right: 'other:tasks:read' }), /right/],
      ['a right with an unknown verb', method('GetTask', { right: 'wiki:tasks:look' }), /right/],
      ['a wildcard right', skill({ right: '*' }), /right/],
      ['a skill without a handler', skill({ handler: undefined }), /handler/],
      ['a method without a description', method('GetTask', { description: '' }), /description/],
      ['a skill without tags', skill({ tags: [] }), /tags/],
    ])('refuses at start %s', (_, a2a, message) => {
      expect(() => createServiceAgents(options({ a2a: a2a as ServiceA2aOptions }))).toThrow(message);
    });
  });

  describe('rate limit of the model-calling addresses', () => {
    type Served = ReturnType<typeof createServiceAgents>;
    const message = (method: string) => ({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'Hello' }] } },
    });
    const messages = [{ id: 'u1', role: 'user', content: 'Hello' }];
    const addresses: Array<[string, (served: Served, user: string) => Promise<Response>]> = [
      ['the Assistant (data agent)', (s, user) => s.assistant(send('/api/assistant/chat', user, { input: 'Hello' }))],
      ['chat completions', (s, user) => s.chatCompletions(send('/api/v1/chat/completions', user, { messages }))],
      [
        'streamed chat completions',
        (s, user) => s.chatCompletions(send('/api/v1/chat/completions', user, { stream: true, messages })),
      ],
      ['AG-UI', (s, user) => s.agui(send('/api/ag-ui', user, { threadId: 't1', runId: 'r1', messages }))],
      ['A2A SendMessage', (s, user) => s.a2a(send('/api/a2a', user, message('SendMessage')))],
      ['A2A SendStreamingMessage', (s, user) => s.a2a(send('/api/a2a', user, message('SendStreamingMessage')))],
    ];

    async function answered(response: Response) {
      expect(response.status).toBe(200);
      await response.text();
    }

    async function limited(response: Response) {
      expect(response.status).toBe(429);
      expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(await response.text()).toContain('rate_limited');
    }

    it.each(addresses)('answers 429 over the limit at %s, per actor', async (_name, call) => {
      const served = createServiceAgents(options({ rateLimit: { limit: 2 } }));
      await answered(await call(served, 'user'));
      await answered(await call(served, 'user'));
      const asked = requests.length;
      await limited(await call(served, 'user'));
      expect(requests.length).toBe(asked);
      await answered(await call(served, 'admin'));
    });

    it('counts all addresses together, and the settings agent too', async () => {
      const served = createServiceAgents(options({ rateLimit: { limit: addresses.length + 1 } }));
      for (const [, call] of addresses) await answered(await call(served, 'admin'));
      const settings = () => served.assistant(send('/api/assistant/chat', 'admin', { input: 'Show the settings' }));
      await answered(await settings());
      await limited(await settings());
      for (const [, call] of addresses) await limited(await call(served, 'admin'));
    });

    it('allows 30 messages a minute by default', async () => {
      const { chatCompletions } = createServiceAgents(options());
      const call = () => chatCompletions(send('/api/v1/chat/completions', 'user', { messages }));
      for (let i = 0; i < 30; i += 1) await answered(await call());
      await limited(await call());
    });

    it('does not count what calls no model', async () => {
      const served = createServiceAgents(options({ rateLimit: { limit: 1 } }));
      for (let i = 0; i < 3; i += 1) {
        await answered(await served.models(send('/api/v1/models', 'user', undefined, 'GET')));
        await answered(await served.agui(send('/api/ag-ui', 'user', undefined, 'GET')));
        expect((await served.assistant(send('/api/assistant/chat', 'user', {}))).status).toBe(400);
      }
      calls = [{ name: 'delete_page', args: { id: 'p1' } }];
      const out = await events(await served.assistant(send('/api/assistant/chat', 'user', { input: 'Delete page p1' })));
      const pending = out.find((event) => event.type === 'pending_action')!;
      await answered(await served.assistant(send(`/api/assistant/actions/${String(pending.id)}/confirm`, 'user')));
      expect(deleted).toEqual(['p1']);
    });

    it('can be turned off, or use the service\'s own limiter', async () => {
      const off = createServiceAgents(options({ rateLimit: false }));
      for (let i = 0; i < 31; i += 1) {
        await answered(await off.assistant(send('/api/assistant/chat', 'user', { input: 'Hello' })));
      }
      const keys: string[] = [];
      const limiter = createRateLimiter();
      const own = createServiceAgents(
        options({
          rateLimit: {
            limiter: {
              check: (key, opts) => {
                keys.push(key);
                return limiter.check(key, opts);
              },
            },
          },
        }),
      );
      await answered(await own.assistant(send('/api/assistant/chat', 'user', { input: 'Hello' })));
      expect(keys).toEqual(['agents:wiki:default:uma']);
    });

    it.each([0, -1, 1.5, Number.NaN])('refuses a limit or window of %s', (value) => {
      expect(() => createServiceAgents(options({ rateLimit: { limit: value } }))).toThrow(/rateLimit\.limit/);
      expect(() => createServiceAgents(options({ rateLimit: { windowMs: value } }))).toThrow(/rateLimit\.windowMs/);
    });
  });

  describe('knowledge reranking with the reranker role', () => {
    const knowledge = [
      { name: 'alpha', description: 'Alpha guide', body: 'ALPHA-BODY' },
      { name: 'beta', description: 'Beta guide', body: 'BETA-BODY' },
      { name: 'gamma', description: 'Gamma guide', body: 'GAMMA-BODY' },
    ] as const;

    const systemPromptOf = (index = 0): string =>
      String(requests[index]!.messages.find((message) => message.role === 'system')?.content ?? '');

    const skillPositions = (prompt: string): [number, number, number] => [
      prompt.indexOf('## alpha'),
      prompt.indexOf('## beta'),
      prompt.indexOf('## gamma'),
    ];

    it('ranks knowledge entries against the message when AF_<SERVICE>_ROLE_RERANKER is set', async () => {
      env = { ...env, AF_WIKI_ROLE_RERANKER: 'rerank-model' };
      const { assistant, chatCompletions } = createServiceAgents(options({ knowledge }));
      const response = await assistant(send('/api/assistant/chat', 'user', { input: 'Tell me about gamma' }));
      expect(response.status).toBe(200);
      await events(response);
      expect(rerankRequests).toHaveLength(1);
      expect(rerankRequests[0]).toMatchObject({ model: 'rerank-model', query: 'Tell me about gamma' });
      const [a, b, g] = skillPositions(systemPromptOf(0));
      expect(g).toBeGreaterThan(-1);
      expect(g).toBeLessThan(b);
      expect(b).toBeLessThan(a);

      // Also works through the protocol handlers (with usageMeter wrapping).
      requests = [];
      rerankRequests = [];
      const cc = await chatCompletions(
        send('/api/v1/chat/completions', 'user', {
          model: 'fake-model',
          messages: [{ role: 'user', content: 'Protocol gamma question' }],
        }),
      );
      expect(cc.status).toBe(200);
      expect(rerankRequests).toHaveLength(1);
      const [a2, b2, g2] = skillPositions(systemPromptOf(0));
      expect(g2).toBeLessThan(b2);
      expect(b2).toBeLessThan(a2);
    });

    it('reads saved ai.roles.reranker before env', async () => {
      env = { ...env, AF_WIKI_ROLE_RERANKER: 'env-rerank' };
      await new ConfigManager({ store: createDbConfigStore(db), env: {} }).set(
        'ai.roles.reranker',
        JSON.stringify({ enabled: true, targets: [{ modelKey: 'saved-rerank' }], failOpen: true }),
      );
      const { assistant } = createServiceAgents(options({ knowledge }));
      const response = await assistant(send('/api/assistant/chat', 'user', { input: 'Saved reranker' }));
      expect(response.status).toBe(200);
      await events(response);
      expect(rerankRequests).toHaveLength(1);
      expect(rerankRequests[0]!.model).toBe('saved-rerank');
      const [a, b, g] = skillPositions(systemPromptOf(0));
      expect(g).toBeLessThan(b);
      expect(b).toBeLessThan(a);
    });

    it('keeps the original order and calls no reranker when no reranker model is set or fewer than 2 entries', async () => {
      const noModel = createServiceAgents(options({ knowledge }));
      const res1 = await noModel.assistant(send('/api/assistant/chat', 'user', { input: 'Hello' }));
      expect(res1.status).toBe(200);
      await events(res1);
      expect(rerankRequests).toEqual([]);
      const [a, b, g] = skillPositions(systemPromptOf(0));
      expect(a).toBeLessThan(b);
      expect(b).toBeLessThan(g);

      requests = [];
      env = { ...env, AF_WIKI_ROLE_RERANKER: 'rerank-model' };
      const oneEntry = createServiceAgents(options({ knowledge: [knowledge[0]] }));
      const res2 = await oneEntry.assistant(send('/api/assistant/chat', 'user', { input: 'Hello' }));
      expect(res2.status).toBe(200);
      await events(res2);
      expect(rerankRequests).toEqual([]);
    });

    it('never asks a chat model to rank when reranker resolves to a chat model', async () => {
      const chatRerankerCalls: unknown[] = [];
      const fakeChatReranker = {
        model: 'chat-as-reranker',
        async complete(req: unknown) {
          chatRerankerCalls.push(req);
          return { model: 'chat-as-reranker', content: 'nope', toolCalls: [], finishReason: 'stop' };
        },
      };
      const fakeAgent = {
        model: 'fake-agent',
        async complete(req: ModelRequest) {
          requests.push(req);
          return { model: 'fake-agent', content: 'Done.', toolCalls: [], finishReason: 'stop' };
        },
      };
      const { assistant } = createServiceAgents(
        options({
          knowledge,
          modelRoles: {
            ...noExtraRoles,
            resolveRole: (role) => (role === 'reranker' ? fakeChatReranker : fakeAgent),
            resolveReranker: () => fakeChatReranker as never,
          },
        }),
      );
      const res = await assistant(send('/api/assistant/chat', 'user', { input: 'Hello' }));
      expect(res.status).toBe(200);
      await events(res);
      expect(chatRerankerCalls).toEqual([]);
      const [a, b, g] = skillPositions(systemPromptOf(0));
      expect(a).toBeLessThan(b);
      expect(b).toBeLessThan(g);
    });

    it('falls back to original order without leaking provider error text when reranker fails or times out', async () => {
      env = { ...env, AF_WIKI_ROLE_RERANKER: 'rerank-model' };
      rerankFailure = 500;
      const { assistant } = createServiceAgents(options({ knowledge }));
      const res = await assistant(send('/api/assistant/chat', 'user', { input: 'Hello' }));
      expect(res.status).toBe(200);
      const body = JSON.stringify(await events(res));
      expect(body).toContain('Done.');
      expect(body).not.toContain('RERANK-SECRET');
      expect(body).not.toContain('192.0.2.9');
      const [a, b, g] = skillPositions(systemPromptOf(0));
      expect(a).toBeLessThan(b);
      expect(b).toBeLessThan(g);

      requests = [];
      rerankRequests = [];
      rerankFailure = 'hang';
      await new ConfigManager({ store: createDbConfigStore(db), env: {} }).set(
        'ai.roles.reranker',
        JSON.stringify({ enabled: true, targets: [{ modelKey: 'slow-rerank', timeoutMs: 30 }], failOpen: true }),
      );
      const resSlow = await assistant(send('/api/assistant/chat', 'user', { input: 'Hello slow' }));
      expect(resSlow.status).toBe(200);
      const bodySlow = JSON.stringify(await events(resSlow));
      expect(bodySlow).toContain('Done.');
      const [a2, b2, g2] = skillPositions(systemPromptOf(0));
      expect(a2).toBeLessThan(b2);
      expect(b2).toBeLessThan(g2);
    });
  });

  describe("a service's own model roles (upgrade guide step 4)", () => {
    const knowledge = [
      { name: 'alpha', description: 'Alpha guide', body: 'ALPHA-BODY' },
      { name: 'beta', description: 'Beta guide', body: 'BETA-BODY' },
    ] as const;

    /** The pattern of the guide: a catalogue on the saved settings, and the service builds the models. */
    function guideModelRoles() {
      const roles = defineModelRoles('af-wiki', { env, settings: new ConfigManager({ store: createDbConfigStore(db), env: {} }) });
      const model = (target: RoleSlotTarget) => new OpenAiChatModel(createOpenAiClient({ env }), target.modelKey);
      return {
        getSlot: (role: string) => roles.getSlot(role as StandardModelRoleKey),
        resolveRole: (role: string) => roles.resolveRole(role as StandardModelRoleKey, { createModel: model }),
        resolveReranker: (): RerankEndpoint | undefined => {
          const slot = roles.getSlot('reranker');
          const target = slot.enabled ? slot.targets[0] : undefined;
          if (!target) return undefined;
          return {
            rerank: async ({ query, documents }) => {
              rerankRequests.push({ model: target.modelKey, query, documents: [...documents] });
              const results = documents.map((document, index) => ({ index, document, score: index })).reverse();
              return { results, reranked: true, skipped: false, failOpen: false };
            },
          };
        },
      };
    }

    it('shows the model placeholders when the role pii_guard has a model', async () => {
      env.AF_WIKI_ROLE_PII_GUARD = 'guard-model';
      const { assistant } = createServiceAgents(options({ modelRoles: guideModelRoles() }));
      await events(await assistant(send('/api/assistant/chat', 'user', { input: 'Write to jane.doe@example.com' })));
      const sent = requests.filter((request) => request.model !== 'guard-model');
      expect(sent.length).toBeGreaterThan(0);
      expect(JSON.stringify(sent)).toContain('[EMAIL_1]');
      expect(JSON.stringify(sent)).not.toContain('jane.doe@example.com');
    });

    it('ranks the knowledge when the role reranker has a model', async () => {
      env.AF_WIKI_ROLE_RERANKER = 'rerank-model';
      const { assistant } = createServiceAgents(options({ knowledge, modelRoles: guideModelRoles() }));
      await events(await assistant(send('/api/assistant/chat', 'user', { input: 'Tell me about beta' })));
      expect(rerankRequests).toHaveLength(1);
      const prompt = String(requests[0]!.messages.find((message) => message.role === 'system')?.content);
      expect(prompt.indexOf('## beta')).toBeGreaterThan(-1);
      expect(prompt.indexOf('## beta')).toBeLessThan(prompt.indexOf('## alpha'));
    });

    it('stays unguarded and unranked when neither role has a model', async () => {
      const { assistant } = createServiceAgents(options({ knowledge, modelRoles: guideModelRoles() }));
      await events(await assistant(send('/api/assistant/chat', 'user', { input: 'Write to jane.doe@example.com' })));
      expect(requests).toHaveLength(1);
      expect(JSON.stringify(requests[0])).toContain('jane.doe@example.com');
      expect(rerankRequests).toEqual([]);
    });

    it.each(['getSlot', 'resolveReranker'] as const)('refuses at start model roles without %s', (missing) => {
      const modelRoles = { ...guideModelRoles(), [missing]: undefined };
      expect(() => createServiceAgents(options({ modelRoles: modelRoles as never }))).toThrow(
        new RegExp(`"modelRoles\\.${missing}"`),
      );
    });

    it('is a type error to pass only resolveRole', () => {
      // @ts-expect-error getSlot and resolveReranker are required
      const modelRoles: ServiceAgentsOptions['modelRoles'] = { resolveRole: () => undefined };
      expect(() => createServiceAgents(options({ modelRoles }))).toThrow(TypeError);
    });

    it('forwards thinkingLevel to the built model and leaves unset requests unchanged', async () => {
      const unset = createServiceAgents(options());
      await events(await unset.assistant(send('/api/assistant/chat', 'user', { input: 'hello' })));
      expect(requests).toHaveLength(1);
      expect(requests[0]).not.toHaveProperty('reasoning_effort');
      expect(requests[0]).not.toHaveProperty('chat_template_kwargs');

      requests.length = 0;
      const medium = createServiceAgents(options({ thinkingLevel: 'medium' }));
      await events(await medium.assistant(send('/api/assistant/chat', 'user', { input: 'hello' })));
      expect(requests).toHaveLength(1);
      expect(requests[0]!.reasoning_effort).toBe('medium');
      expect(requests[0]).not.toHaveProperty('chat_template_kwargs');

      requests.length = 0;
      const off = createServiceAgents(options({ thinkingLevel: 'off' }));
      await events(await off.assistant(send('/api/assistant/chat', 'user', { input: 'hello' })));
      expect(requests).toHaveLength(1);
      expect(requests[0]!.reasoning_effort).toBe('none');
      expect(requests[0]!.chat_template_kwargs).toEqual({ enable_thinking: false });
    });

    it('throws TypeError for an invalid thinkingLevel', () => {
      expect(() => createServiceAgents(options({ thinkingLevel: 'extreme' as never }))).toThrow(TypeError);
    });

    it('throws TypeError naming ModelRegistry and getThinkingLevel when thinkingLevel is passed with modelRoles', () => {
      expect(() =>
        createServiceAgents(options({ thinkingLevel: 'low', modelRoles: guideModelRoles() })),
      ).toThrow(/ModelRegistry[\s\S]*getThinkingLevel|getThinkingLevel[\s\S]*ModelRegistry/);
    });
  });
});
