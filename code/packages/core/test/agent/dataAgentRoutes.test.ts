import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  buildDataAgentOpenApiRoutes,
  createDataAgentRoutes,
  parseSse,
  type DataAgentAuthorize,
  type DataAgentRoutesOptions,
} from '../../src/agent/index.js';
import type { AgentTool } from '../../src/agent/index.js';
import { OpenAiChatModel, createOpenAiClient, defineModelRoles } from '../../src/ai/index.js';
import { createActor, type AuditEntryInput } from '../../src/auth/index.js';
import { createDbClient, runAdvisoryMigrations, type DbClient } from '../../src/db/index.js';
import { createOpenApiDocument } from '../../src/ops/index.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

const BASE_URL = 'http://svc.test/api/data-agent';
const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;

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

async function readSseEvents(response: Response): Promise<Array<Record<string, unknown>>> {
  const events: Array<Record<string, unknown>> = [];
  for await (const frame of parseSse(response.body!)) {
    events.push(frame as unknown as Record<string, unknown>);
  }
  return events;
}

async function queryDecisionRows(client: DbClient): Promise<Array<Record<string, unknown>>> {
  if (client.backend === 'postgres') {
    const res = await client.pool.query('SELECT * FROM af_agent_decisions ORDER BY created_at ASC');
    return res.rows;
  }
  return client.sqlite.prepare('SELECT * FROM af_agent_decisions ORDER BY created_at ASC').all() as Array<
    Record<string, unknown>
  >;
}

function parseJsonMaybe(raw: unknown): unknown {
  return typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
}

function deletePageTool(deleted: string[]): AgentTool {
  return {
    name: 'delete_page',
    description: 'Delete a page',
    right: 'wiki:data:delete',
    inputSchema: z.object({ id: z.string() }),
    execute: (rawArgs) => {
      const args = rawArgs as { id: string };
      deleted.push(args.id);
      return { deleted: args.id };
    },
  };
}

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(`createDataAgentRoutes (${backend})`, () => {
    let client: DbClient;
    let pgSchema: PgTestSchema | undefined;
    let audit: AuditEntryInput[];
    let users: Record<string, { subject: string; tenantId?: string; scopes: string[] }>;
    const closers: Array<() => Promise<void>> = [];

    beforeEach(async () => {
      if (backend === 'postgres') {
        pgSchema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_data_agent');
        client = await pgSchema.createClient({ env: {} });
      } else {
        client = await createDbClient({ backend, sqlitePath: ':memory:', env: {} });
      }
      await runAdvisoryMigrations(client);
      audit = [];
      users = {
        alice: { subject: 'alice', scopes: ['wiki:data:read', 'wiki:data:delete', 'wiki:data:write'] },
        bob: { subject: 'bob', scopes: ['wiki:data:read', 'wiki:data:delete'] },
        reader: { subject: 'reader', scopes: ['wiki:data:read'] },
        nobody: { subject: 'nobody', scopes: ['wiki:other:read'] },
        intruder: { subject: 'alice', tenantId: 'other', scopes: ['wiki:data:read', 'wiki:data:delete'] },
      };
    });

    afterEach(async () => {
      while (closers.length > 0) {
        await closers.pop()!();
      }
      if (pgSchema) await pgSchema.drop();
      else await client.close();
    });

    const authorize: DataAgentAuthorize = (request) => {
      const token = request.headers.get('authorization')?.replace('Bearer ', '');
      if (!token) return null;
      const user = users[token];
      if (!user) return null;
      return createActor({
        subject: user.subject,
        tenantId: user.tenantId ?? 'default',
        authMethod: 'api_key',
        roles: ['user'],
        scopes: user.scopes,
      });
    };

    function setup(
      baseUrl: string,
      tools: AgentTool[],
      opts: {
        configured?: boolean;
        now?: () => Date;
        csrf?: DataAgentRoutesOptions['csrf'];
        agentSettings?: DataAgentRoutesOptions['agentSettings'];
      } = {},
    ) {
      const roles = defineModelRoles('wiki', {
        env: opts.configured === false ? {} : { AF_WIKI_ROLE_AGENT: 'fake::fake-model' },
      });
      const modelRoles = {
        getSlot: () => ({ enabled: false, targets: [], failOpen: false }),
        resolveReranker: () => undefined,
        resolveRole: (role: string) =>
          roles.resolveRole(role as 'agent', {
            createModel: () => new OpenAiChatModel(createOpenAiClient({ baseUrl, apiKey: 'fake-key' }), 'fake-model'),
          }),
      };
      const route = createDataAgentRoutes({
        db: client,
        service: 'wiki',
        tools,
        modelRoles,
        authorize,
        audit: (entry) => void audit.push(entry),
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.csrf !== undefined ? { csrf: opts.csrf } : {}),
        ...(opts.agentSettings ? { agentSettings: opts.agentSettings } : {}),
        onError: () => undefined,
      });
      return { route };
    }

    const post = (path: string, token: string | null, body?: unknown, extraHeaders: Record<string, string> = {}) =>
      new Request(`${BASE_URL}${path}`, {
        method: 'POST',
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          'content-type': 'application/json',
          ...extraHeaders,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    async function proposeDelete(
      route: (request: Request) => Promise<Response>,
      deleted: string[],
      token = 'alice',
    ): Promise<{ id: string; events: Array<Record<string, unknown>> }> {
      const response = await route(post('/chat', token, { input: 'Delete page p1' }));
      expect(response.status).toBe(200);
      const events = await readSseEvents(response);
      const pending = events.find((event) => event.type === 'pending_action');
      expect(pending).toBeDefined();
      expect(pending!.tool).toBe('delete_page');
      expect(pending!.args).toEqual({ id: 'p1' });
      expect(deleted).toEqual([]);
      return { id: String(pending!.id), events };
    }

    async function deleteServer(): Promise<ReturnType<typeof startFakeModelServer>> {
      const server = await startFakeModelServer((req) =>
        req.messages.some((message) => message.role === 'tool')
          ? { content: 'Page p1 is waiting for your confirmation.' }
          : {
              tool_calls: [
                {
                  id: 'c1',
                  type: 'function',
                  function: { name: 'delete_page', arguments: JSON.stringify({ id: 'p1' }) },
                },
              ],
            },
      );
      closers.push(server.close);
      return server;
    }

    it('gives the tool the signed-in actor in chat and the confirming actor on confirm', async () => {
      const seen: unknown[] = [];
      const recording = (name: string, right: string): AgentTool => ({
        name,
        description: name,
        right,
        inputSchema: z.object({ id: z.string() }),
        execute: (_args, context) => {
          seen.push({ name, tenantId: context.tenantId, actor: structuredClone(context.actor) });
          return { ok: true };
        },
      });
      // The model claims to be somebody else; only the signed-in actor counts.
      const args = JSON.stringify({ id: 'p1', actor: { subject: 'mallory', roles: ['admin'] } });
      const server = await startFakeModelServer((req) =>
        req.messages.some((message) => message.role === 'tool')
          ? { content: 'Waiting.' }
          : {
              tool_calls: ['get_page', 'delete_page'].map((name, index) => ({
                id: `c${index}`,
                type: 'function' as const,
                function: { name, arguments: args },
              })),
            },
      );
      closers.push(server.close);
      const { route } = setup(server.baseUrl, [
        recording('get_page', 'wiki:data:read'),
        recording('delete_page', 'wiki:data:delete'),
      ]);

      const events = await readSseEvents(await route(post('/chat', 'alice', { input: 'Delete page p1' })));
      const pending = events.find((event) => event.type === 'pending_action');
      const actor = { subject: 'alice', roles: ['user'], scopes: users.alice!.scopes, grants: [] };
      expect(seen).toEqual([{ name: 'get_page', tenantId: 'default', actor }]);

      // Rights changed since the question: the tool gets those held at confirmation.
      users.alice = { subject: 'alice', scopes: ['wiki:data:read', 'wiki:data:delete'] };
      const confirmed = await route(post(`/actions/${String(pending!.id)}/confirm`, 'alice'));
      expect(confirmed.status).toBe(200);
      expect(seen[1]).toEqual({
        name: 'delete_page',
        tenantId: 'default',
        actor: { ...actor, scopes: ['wiki:data:read', 'wiki:data:delete'] },
      });
    });

    it('runs a delete only after the same actor confirms, once, from the stored pending action', async () => {
      const server = await deleteServer();
      const deleted: string[] = [];
      const { route } = setup(server.baseUrl, [deletePageTool(deleted)]);

      const response = await route(post('/chat', 'alice', { input: 'Delete page p1' }));
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      const events = await readSseEvents(response);
      expect(events.some((event) => event.type === 'done')).toBe(true);
      const pending = events.find((event) => event.type === 'pending_action');
      expect(pending).toBeDefined();
      expect(pending!.tool).toBe('delete_page');
      expect(pending!.args).toEqual({ id: 'p1' });
      expect(typeof pending!.id).toBe('string');
      expect(typeof pending!.expiresAt).toBe('string');
      expect(deleted).toEqual([]);

      const rows = await queryDecisionRows(client);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.agent).toBe('data');
      expect(rows[0]!.status).toBe('pending');
      expect(rows[0]!.subject).toBe('alice');
      expect(parseJsonMaybe(rows[0]!.proposal)).toMatchObject({
        tool: 'delete_page',
        args: { id: 'p1' },
        right: 'wiki:data:delete',
      });
      expect(rows[0]!.decided_by).toBeNull();

      // Confirm through a fresh route instance: the pending action comes from the database.
      const confirmRoute = setup(server.baseUrl, [deletePageTool(deleted)]).route;
      const confirmRes = await confirmRoute(post(`/actions/${String(pending!.id)}/confirm`, 'alice'));
      expect(confirmRes.status).toBe(200);
      expect(await confirmRes.json()).toEqual({
        actionId: pending!.id,
        tool: 'delete_page',
        args: { id: 'p1' },
        ok: true,
        output: { deleted: 'p1' },
      });
      expect(deleted).toEqual(['p1']);

      const after = await queryDecisionRows(client);
      expect(after[0]!.status).toBe('applied');
      expect(after[0]!.decided_by).toBe('alice');
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        actor: 'alice',
        action: 'data_agent_action.confirm',
        resourceType: 'data_agent_action',
        resourceId: pending!.id,
      });

      const second = await confirmRoute(post(`/actions/${String(pending!.id)}/confirm`, 'alice'));
      expect(second.status).toBe(409);
      expect(deleted).toEqual(['p1']);
      expect(audit).toHaveLength(1);
    });

    it('claims a confirmation atomically before running an asynchronous delete', async () => {
      const server = await deleteServer();
      const deleted: string[] = [];
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      let started!: () => void;
      const running = new Promise<void>((resolve) => { started = resolve; });
      const tool = deletePageTool(deleted);
      const execute = tool.execute;
      tool.execute = async (args, context) => {
        started();
        await waiting;
        return execute(args, context);
      };
      const { route } = setup(server.baseUrl, [tool]);
      const { id } = await proposeDelete(route, deleted);
      const first = route(post(`/actions/${id}/confirm`, 'alice'));
      await running;
      const second = await route(post(`/actions/${id}/confirm`, 'alice'));
      const reject = await route(post(`/actions/${id}/reject`, 'alice'));
      release();
      expect(second.status).toBe(409);
      expect(reject.status).toBe(409);
      expect((await first).status).toBe(200);
      expect(deleted).toEqual(['p1']);
    });

    it('refuses foreign and other-tenant actors and leaves the pending action for its owner', async () => {
      const server = await deleteServer();
      const deleted: string[] = [];
      const { route } = setup(server.baseUrl, [deletePageTool(deleted)]);
      const { id } = await proposeDelete(route, deleted);

      const otherUser = await route(post(`/actions/${id}/confirm`, 'bob'));
      expect(otherUser.status).toBe(403);
      expect(deleted).toEqual([]);
      expect((await queryDecisionRows(client))[0]!.status).toBe('pending');

      const otherUserReject = await route(post(`/actions/${id}/reject`, 'bob'));
      expect(otherUserReject.status).toBe(403);
      expect((await queryDecisionRows(client))[0]!.status).toBe('pending');

      const otherTenant = await route(post(`/actions/${id}/confirm`, 'intruder'));
      expect(otherTenant.status).toBe(404);
      expect(deleted).toEqual([]);
      expect(audit).toEqual([]);

      const confirmed = await route(post(`/actions/${id}/confirm`, 'alice'));
      expect(confirmed.status).toBe(200);
      expect(deleted).toEqual(['p1']);
    });

    it.each(['confirm', 'reject'])('refuses %s by an actor without a subject', async (decision) => {
      users.anonymous = { subject: '', scopes: ['wiki:data:read', 'wiki:data:delete'] };
      const server = await deleteServer();
      const deleted: string[] = [];
      const { route } = setup(server.baseUrl, [deletePageTool(deleted)]);
      const { id } = await proposeDelete(route, deleted, 'anonymous');

      const confirmRes = await route(post(`/actions/${id}/${decision}`, 'anonymous'));

      expect(confirmRes.status).toBe(403);
      expect(audit).toEqual([]);
      expect(deleted).toEqual([]);
      expect((await queryDecisionRows(client))[0]!.status).toBe('pending');
    });

    it.each([
      ['truncated by the model', '{"id":"p1', z.object({ id: z.string() })],
      ['unparseable and accepted by the schema', 'id=p1', z.unknown()],
      ['too long for the tool result', JSON.stringify({ id: 'p'.repeat(30_000) }), z.object({ id: z.string() })],
    ])('answers an error for a delete whose arguments are %s', async (_name, args, inputSchema) => {
      const server = await startFakeModelServer((req) =>
        req.messages.some((message) => message.role === 'tool')
          ? { content: 'Done.' }
          : { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'delete_page', arguments: args } }] },
      );
      closers.push(server.close);
      const deleted: string[] = [];
      const { route } = setup(server.baseUrl, [{ ...deletePageTool(deleted), inputSchema }]);

      const response = await route(post('/chat', 'alice', { input: 'Delete page p1' }));
      const events = await readSseEvents(response);

      expect(events.filter((event) => event.type === 'error')).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain('Done.');
      expect(events.some((event) => event.type === 'done' || event.type === 'pending_action')).toBe(false);
      expect(await queryDecisionRows(client)).toEqual([]);
      expect(deleted).toEqual([]);
    });

    it('does not deny an earlier write when a later delete cannot be prepared', async () => {
      const written: string[] = [];
      const server = await startFakeModelServer((_req, index) => index === 0
        ? { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_page', arguments: '{"id":"p1"}' } }] }
        : { tool_calls: [{ id: 'c2', type: 'function', function: { name: 'delete_page', arguments: '{"id":"p1' } }] });
      closers.push(server.close);
      const { route } = setup(server.baseUrl, [{
        name: 'write_page', description: 'Write', right: 'wiki:data:write', inputSchema: z.object({ id: z.string() }),
        execute: (args) => { written.push((args as { id: string }).id); return { ok: true }; },
      }, deletePageTool([])]);
      const events = await readSseEvents(await route(post('/chat', 'alice', { input: 'Write then delete p1' })));
      expect(written).toEqual(['p1']);
      const errors = events.filter((event) => event.type === 'error');
      expect(errors).toHaveLength(1);
      expect(String(errors[0]!.error)).toContain('could not be prepared');
      expect(String(errors[0]!.error)).not.toContain('Nothing was changed');
    });

    it('records the redacted tool arguments in the audit entry of a confirmed delete', async () => {
      const args = { id: 'p1', host: '192.0.2.10', apiKey: 'not-a-real-key' };
      const server = await startFakeModelServer((req) =>
        req.messages.some((message) => message.role === 'tool')
          ? { content: 'Waiting for your confirmation.' }
          : {
              tool_calls: [
                { id: 'c1', type: 'function', function: { name: 'delete_page', arguments: JSON.stringify(args) } },
              ],
            },
      );
      closers.push(server.close);
      const inputSchema = z.object({ id: z.string(), host: z.string(), apiKey: z.string() });
      const { route } = setup(server.baseUrl, [{ ...deletePageTool([]), inputSchema }]);
      const events = await readSseEvents(await route(post('/chat', 'alice', { input: 'Delete page p1' })));
      const id = String(events.find((event) => event.type === 'pending_action')!.id);

      expect((await route(post(`/actions/${id}/confirm`, 'alice'))).status).toBe(200);

      expect(audit).toHaveLength(1);
      expect(audit[0]!.detail).toMatchObject({ args: { id: 'p1', host: '192.0.2.10', apiKey: '[REDACTED]' } });
      expect(JSON.stringify(audit)).not.toContain('not-a-real-key');
    });

    it('refuses an expired pending action after 15 minutes', async () => {
      let currentMs = 1_700_000_000_000;
      const server = await deleteServer();
      const deleted: string[] = [];
      const { route } = setup(server.baseUrl, [deletePageTool(deleted)], { now: () => new Date(currentMs) });

      const { id, events } = await proposeDelete(route, deleted);
      const pending = events.find((event) => event.type === 'pending_action')!;
      expect(pending.expiresAt).toBe(new Date(currentMs + FIFTEEN_MINUTES_MS).toISOString());

      currentMs += FIFTEEN_MINUTES_MS + 1;
      const confirmRes = await route(post(`/actions/${id}/confirm`, 'alice'));
      expect(confirmRes.status).toBe(410);
      expect(deleted).toEqual([]);
      expect(audit).toEqual([]);
      const rows = await queryDecisionRows(client);
      expect(rows[0]!.status).toBe('expired');

      const rejectRes = await route(post(`/actions/${id}/reject`, 'alice'));
      expect(rejectRes.status).toBe(410);
    });

    it('checks the actor\'s current rights again at confirm time', async () => {
      const server = await deleteServer();
      const deleted: string[] = [];
      const { route } = setup(server.baseUrl, [deletePageTool(deleted)]);
      const { id } = await proposeDelete(route, deleted);

      users.alice = { subject: 'alice', scopes: ['wiki:data:read'] };
      const refused = await route(post(`/actions/${id}/confirm`, 'alice'));
      expect(refused.status).toBe(403);
      expect(deleted).toEqual([]);
      expect((await queryDecisionRows(client))[0]!.status).toBe('pending');
      expect(audit).toEqual([]);

      users.alice = { subject: 'alice', scopes: ['wiki:data:read', 'wiki:data:delete'] };
      const confirmed = await route(post(`/actions/${id}/confirm`, 'alice'));
      expect(confirmed.status).toBe(200);
      expect(deleted).toEqual(['p1']);
    });

    it('rejects a pending action without running it and refuses a later confirm', async () => {
      const server = await deleteServer();
      const deleted: string[] = [];
      const { route } = setup(server.baseUrl, [deletePageTool(deleted)]);
      const { id } = await proposeDelete(route, deleted);

      const rejectRes = await route(post(`/actions/${id}/reject`, 'alice'));
      expect(rejectRes.status).toBe(200);
      expect(await rejectRes.json()).toEqual({ id, status: 'rejected' });
      expect(deleted).toEqual([]);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        actor: 'alice',
        action: 'data_agent_action.reject',
        resourceType: 'data_agent_action',
        resourceId: id,
      });
      expect((await queryDecisionRows(client))[0]!.status).toBe('rejected');

      const confirmRes = await route(post(`/actions/${id}/confirm`, 'alice'));
      expect(confirmRes.status).toBe(409);
      expect(deleted).toEqual([]);
    });

    it('confirms a pending destructive write tool as well as a delete', async () => {
      const written: string[] = [];
      const writeTool: AgentTool = {
        name: 'write_doc',
        description: 'Write a document',
        right: 'wiki:data:write',
        destructive: true,
        inputSchema: z.object({ title: z.string() }),
        execute: (rawArgs) => {
          const args = rawArgs as { title: string };
          written.push(args.title);
          return { written: args.title };
        },
      };
      const server = await startFakeModelServer((req) =>
        req.messages.some((message) => message.role === 'tool')
          ? { content: 'Waiting for confirmation.' }
          : {
              tool_calls: [
                {
                  id: 'c1',
                  type: 'function',
                  function: { name: 'write_doc', arguments: JSON.stringify({ title: 'x' }) },
                },
              ],
            },
      );
      closers.push(server.close);
      const { route } = setup(server.baseUrl, [writeTool]);

      const chatRes = await route(post('/chat', 'alice', { input: 'Write doc x' }));
      const events = await readSseEvents(chatRes);
      const pending = events.find((event) => event.type === 'pending_action')!;
      expect(pending.tool).toBe('write_doc');
      expect(written).toEqual([]);

      const confirmRes = await route(post(`/actions/${String(pending.id)}/confirm`, 'alice'));
      expect(confirmRes.status).toBe(200);
      expect(written).toEqual(['x']);
    });

    it('rejects unauthenticated and unentitled callers with 401/403 and checks CSRF', async () => {
      const server = await startFakeModelServer(() => ({ content: 'unused' }));
      closers.push(server.close);
      const deleted: string[] = [];
      const { route } = setup(server.baseUrl, [deletePageTool(deleted)]);

      expect((await route(post('/chat', null, { input: 'hi' }))).status).toBe(401);
      expect((await route(post('/chat', 'nobody', { input: 'hi' }))).status).toBe(403);
      const readerResponse = await route(post('/chat', 'reader', { input: 'hi' }));
      expect(readerResponse.status).toBe(200);
      await readSseEvents(readerResponse);
      expect(server.requests).toHaveLength(1);

      const csrf = await route(
        post('/chat', 'alice', { input: 'hi' }, { cookie: 'af_session=1', origin: 'https://evil.example' }),
      );
      expect(csrf.status).toBe(403);
      expect(server.requests).toHaveLength(1);
    });

    it('returns 409 when no model is configured for the role', async () => {
      const server = await startFakeModelServer(() => ({ content: 'unused' }));
      closers.push(server.close);
      const deleted: string[] = [];
      const { route } = setup(server.baseUrl, [deletePageTool(deleted)], { configured: false });

      const res = await route(post('/chat', 'alice', { input: 'Delete page p1' }));
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe('no_model_for_role');
      expect(body.message).toContain('Configure a model in the Models section of Settings');
      expect(body.message).toContain('/settings?section=models');
      expect(server.requests).toHaveLength(0);
      expect(await queryDecisionRows(client)).toHaveLength(0);
    });

    /** Whether the model has answered the current chat of {@link oldRowSurvives}. */
    let modelAnswered = false;

    /** Makes one decision row aged `ageDays`, chats again and returns whether the old row is still there. */
    async function oldRowSurvives(
      ageDays: number,
      agentSettings?: DataAgentRoutesOptions['agentSettings'],
    ): Promise<boolean> {
      const server = await startFakeModelServer(() => {
        modelAnswered = true;
        return { content: 'Done.' };
      });
      closers.push(server.close);
      let time = Date.now() - ageDays * 24 * 60 * 60 * 1000;
      const { route } = setup(server.baseUrl, [deletePageTool([])], {
        now: () => new Date(time),
        ...(agentSettings ? { agentSettings } : {}),
      });
      modelAnswered = false;
      await readSseEvents(await route(post('/chat', 'alice', { input: 'old' })));
      time = Date.now();
      modelAnswered = false;
      await readSseEvents(await route(post('/chat', 'alice', { input: 'new' })));
      const inputs = (await queryDecisionRows(client)).map((row) => row.input);
      expect(inputs).toContain('new');
      return inputs.includes('old');
    }

    const savedRetention = (value: string | undefined): DataAgentRoutesOptions['agentSettings'] => ({
      get: (key) => (key === 'agent.decisions.retentionDays' ? value : undefined),
    });

    it('keeps decision rows for the saved retention period', async () => {
      expect(await oldRowSurvives(120, savedRetention('365'))).toBe(true);
    });

    it('prunes decision rows older than the saved retention period', async () => {
      expect(await oldRowSurvives(40, savedRetention('30'))).toBe(false);
    });

    it('prunes after 90 days when the settings are read and no retention is saved', async () => {
      expect(await oldRowSurvives(120, savedRetention(undefined))).toBe(false);
    });

    it('deletes nothing when reading the saved retention fails', async () => {
      const unreadable: DataAgentRoutesOptions['agentSettings'] = {
        get: (key) => {
          if (key === 'agent.decisions.retentionDays') throw new Error('unreadable');
          return undefined;
        },
      };
      expect(await oldRowSurvives(120, unreadable)).toBe(true);
    });

    it('deletes nothing when the settings cannot be loaded for pruning', async () => {
      const failing: DataAgentRoutesOptions['agentSettings'] = {
        get: () => undefined,
        // Loading works until the model has answered, so only the load before pruning fails.
        load: async () => {
          if (modelAnswered) throw new Error('database down');
        },
      };
      expect(await oldRowSurvives(120, failing)).toBe(true);
    });

    it('deletes nothing when the saved retention is not a number', async () => {
      expect(await oldRowSurvives(120, savedRetention('a year'))).toBe(true);
    });

    it('deletes nothing when there is no settings store to read the retention from', async () => {
      expect(await oldRowSurvives(120)).toBe(true);
    });

    it('documents all data agent endpoints in OpenAPI with bearerAuth and cookieAuth', () => {
      const doc = createOpenApiDocument({
        info: { title: 'Test', version: '1.0.0' },
        routes: buildDataAgentOpenApiRoutes(),
      });
      expect(doc.paths['/api/data-agent/chat']?.post).toBeTruthy();
      expect(doc.paths['/api/data-agent/actions/{id}/confirm']?.post).toBeTruthy();
      expect(doc.paths['/api/data-agent/actions/{id}/reject']?.post).toBeTruthy();
    });

    it('answers 404 instead of throwing on a malformed percent-encoded action id', async () => {
      const { route } = setup('http://127.0.0.1:1', []);
      for (const path of ['/actions/%ZZ/confirm', '/actions/%ZZ/reject']) {
        const response = await route(post(path, 'alice'));
        expect(response.status).toBe(404);
        const body = (await response.json()) as { error: string };
        expect(body.error).toBe('not_found');
      }
    });

    it('ranks knowledge entries with the reranker role and falls back on chat model or failure', async () => {
      let seenMessages: RecordedModelRequest['messages'] = [];
      const modelServer = await startFakeModelServer((req) => {
        seenMessages = req.messages;
        return { content: 'ok' };
      });
      try {
        const knowledge = [
          { name: 'docA', description: 'A', body: 'Body A' },
          { name: 'docB', description: 'B', body: 'Body B' },
        ];
        const chatModel = new OpenAiChatModel(
          createOpenAiClient({ baseUrl: modelServer.baseUrl, apiKey: 'test' }),
          'fake-model',
        );
        let fail = false;
        const rerankEndpoint = {
          async rerank(request: { query: string; documents: readonly string[] }) {
            if (fail) throw new Error('PROVIDER-SECRET 192.0.2.5');
            return {
              results: request.documents.map((document, index) => ({ index, document, score: index })).reverse(),
              skipped: false,
              failOpen: false,
            };
          },
        };
        const makeRoutes = (rerankerValue: unknown) =>
          createDataAgentRoutes({
            db: client,
            service: 'wiki',
            tools: [],
            knowledge,
            modelRoles: {
              resolveRole: () => chatModel,
              getSlot: () => ({ enabled: false, targets: [], failOpen: false }),
              resolveReranker: () => rerankerValue as never,
            },
            authorize: () => createActor({ subject: 'u1', roles: ['admin'] }),
            audit: () => undefined,
            csrf: false,
          });

        const ask = (routes: ReturnType<typeof createDataAgentRoutes>) =>
          routes(
            new Request(`${BASE_URL}/chat`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ input: 'Find B' }),
            }),
          );

        const res1 = await ask(makeRoutes(rerankEndpoint));
        expect(res1.status).toBe(200);
        for await (const _ of parseSse(res1.body!)) {
          // drain
        }
        const sys1 = String(seenMessages.find((m) => m.role === 'system')?.content ?? '');
        expect(sys1.indexOf('## docB')).toBeLessThan(sys1.indexOf('## docA'));

        fail = true;
        const res2 = await ask(makeRoutes(rerankEndpoint));
        expect(res2.status).toBe(200);
        for await (const _ of parseSse(res2.body!)) {
          // drain
        }
        const sys2 = String(seenMessages.find((m) => m.role === 'system')?.content ?? '');
        expect(sys2.indexOf('## docA')).toBeLessThan(sys2.indexOf('## docB'));

        // Never a chat model.
        const res3 = await ask(makeRoutes(chatModel));
        expect(res3.status).toBe(200);
        for await (const _ of parseSse(res3.body!)) {
          // drain
        }
        const sys3 = String(seenMessages.find((m) => m.role === 'system')?.content ?? '');
        expect(sys3.indexOf('## docA')).toBeLessThan(sys3.indexOf('## docB'));
      } finally {
        await modelServer.close();
      }
    });
  });
}
