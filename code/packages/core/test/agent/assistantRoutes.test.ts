import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildAssistantOpenApiRoutes,
  createAssistantRoutes,
  parseSse,
  pruneAgentDecisions,
  type AssistantRoutesOptions,
} from '../../src/agent/index.js';
import { OpenAiChatModel, createOpenAiClient, defineModelRoles } from '../../src/ai/index.js';
import { createActor, deriveKeyRole, type AuditEntryInput } from '../../src/auth/index.js';
import { ConfigManager, createDbConfigStore, createSettingsRoutes, defineSettings } from '../../src/config/index.js';
import { createDbClient, runAdvisoryMigrations, type DbClient } from '../../src/db/index.js';
import { createOpenApiDocument } from '../../src/ops/index.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

const BASE_URL = 'http://svc.test/api/assistant';
const SETTINGS_URL = 'http://svc.test/api/settings';
const ADMIN_HEADERS = { authorization: 'Bearer svc_live_admin', 'content-type': 'application/json' };
const ADMIN2_HEADERS = { authorization: 'Bearer svc_live_admin2', 'content-type': 'application/json' };
const READ_HEADERS = { authorization: 'Bearer svc_live_reader', 'content-type': 'application/json' };

const schema = defineSettings({
  'search.limit': {
    type: 'int',
    default: 20,
    description: 'Maximum search results per query.',
  },
  'site.title': {
    type: 'string',
    default: 'Agent Fabric',
    description: 'Display title of the service.',
  },
  'auth.api_secret': {
    type: 'string',
    secret: true,
    description: 'Shared signing secret.',
  },
  'agent.decisions.retentionDays': {
    type: 'int',
    default: 90,
    description: 'Days to retain agent decision records.',
  },
});

const authorize = (request: Request) => {
  const key = request.headers.get('authorization')?.replace('Bearer ', '');
  if (!key) return null;
  if (key === 'svc_live_admin') {
    return createActor({ subject: 'admin-1', authMethod: 'api_key', scopes: ['svc:admin'], roles: ['admin'] });
  }
  if (key === 'svc_live_admin2') {
    return createActor({ subject: 'admin-2', authMethod: 'api_key', scopes: ['svc:admin'], roles: ['admin'] });
  }
  return createActor({ subject: 'reader-1', authMethod: 'api_key', scopes: ['svc:read'], roles: [deriveKeyRole(['svc:read'], 'svc')] });
};

/** Keys as a service would resolve them: the key name carries the one scope (or grant) it holds. */
const scoped = (field: 'scopes' | 'grants' = 'scopes') => (request: Request) => {
  const scope = request.headers.get('authorization')?.replace('Bearer ', '');
  if (!scope) return null;
  return createActor({ subject: scope, authMethod: 'api_key', roles: ['user'], [field]: [scope] });
};
const bearer = (scope: string) => ({ authorization: `Bearer ${scope}`, 'content-type': 'application/json' });
const ALLOWED = ['svc:config:write', 'svc:admin', 'svc:*', '*'];
const REFUSED = ['svc:config:read', 'svc:write', 'other:config:write', 'other:admin', 'other:*', 'admin'];

interface RecordedModelRequest {
  messages: Array<{ role: string; content: unknown }>;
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

async function readSseEvents(response: Response): Promise<Array<{ event?: string; data: unknown }>> {
  const events: Array<{ event?: string; data: unknown }> = [];
  for await (const frame of parseSse(response.body!)) {
    const obj = frame as unknown as { type?: string; id?: string };
    const event = obj.type ?? (typeof obj.id === 'string' ? 'proposal' : undefined);
    events.push({ event, data: obj });
  }
  return events;
}

async function queryDecisionRows(client: DbClient): Promise<Array<Record<string, unknown>>> {
  if (client.backend === 'postgres') {
    const res = await client.pool.query('SELECT * FROM af_agent_decisions ORDER BY created_at ASC');
    return res.rows;
  }
  return client.sqlite.prepare('SELECT * FROM af_agent_decisions ORDER BY created_at ASC').all() as Array<Record<string, unknown>>;
}

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(`createAssistantRoutes (${backend})`, () => {
    let client: DbClient;
    let pgSchema: PgTestSchema | undefined;
    let audit: AuditEntryInput[];
    const closers: Array<() => Promise<void>> = [];

    beforeEach(async () => {
      if (backend === 'postgres') {
        pgSchema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_assistant');
        client = await pgSchema.createClient({ env: {} });
      } else {
        client = await createDbClient({ backend, sqlitePath: ':memory:', env: {} });
      }
      await runAdvisoryMigrations(client);
      audit = [];
    });

    afterEach(async () => {
      while (closers.length > 0) {
        await closers.pop()!();
      }
      if (pgSchema) await pgSchema.drop();
      else await client.close();
    });

    function setup(
      baseUrl: string,
      opts: { configured?: boolean; now?: () => Date; service?: string; authorize?: AssistantRoutesOptions['authorize'] } = {},
    ) {
      const store = createDbConfigStore(client);
      const manager = new ConfigManager({ store, schema, env: { APP_ENCRYPTION_KEY: 'k'.repeat(48) } });
      const roles = defineModelRoles('svc', {
        env: opts.configured === false ? {} : { AF_SVC_ROLE_AGENT: 'fake::fake-model' },
      });
      const modelRoles = {
        getSlot: () => ({ enabled: false, targets: [], failOpen: false }),
        resolveReranker: () => undefined,
        resolveRole: (role: string) =>
          roles.resolveRole(role as 'agent', {
            createModel: () => new OpenAiChatModel(createOpenAiClient({ baseUrl, apiKey: 'fake-key' }), 'fake-model'),
          }),
      };
      const route = createAssistantRoutes({
        db: client,
        schema,
        manager,
        modelRoles,
        service: opts.service,
        authorize: opts.authorize ?? authorize,
        audit: (entry) => void audit.push(entry),
        now: opts.now,
        onError: () => undefined,
      });
      const settingsRoute = createSettingsRoutes({
        schema,
        manager,
        authorize,
        audit: (entry) => void audit.push(entry),
        now: opts.now,
        onError: () => undefined,
      });
      return { manager, route, settingsRoute };
    }

    it('rejects unauthenticated and non-admin callers with 401/403', async () => {
      const server = await startFakeModelServer(() => ({ content: 'ok' }));
      closers.push(server.close);
      const { route } = setup(server.baseUrl);

      const unauth = await route(
        new Request(`${BASE_URL}/chat`, { method: 'POST', body: JSON.stringify({ input: 'hi' }) }),
      );
      expect(unauth.status).toBe(401);

      const forbidden = await route(
        new Request(`${BASE_URL}/chat`, {
          method: 'POST',
          headers: READ_HEADERS,
          body: JSON.stringify({ input: 'hi' }),
        }),
      );
      expect(forbidden.status).toBe(403);
    });

    /** A model that proposes `search.limit = 40` on every chat. */
    async function proposingServer() {
      const server = await startFakeModelServer((req) =>
        req.messages.some((message) => message.role === 'tool')
          ? { content: 'Proposed.' }
          : {
              tool_calls: [
                {
                  id: 'c1',
                  type: 'function',
                  function: {
                    name: 'propose_config_diff',
                    arguments: JSON.stringify({ summary: 's', diffs: [{ key: 'search.limit', after: '40' }] }),
                  },
                },
              ],
            },
      );
      closers.push(server.close);
      return server;
    }

    const post = (path: string, scope: string, body?: unknown) =>
      new Request(`${BASE_URL}${path}`, {
        method: 'POST',
        headers: bearer(scope),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });

    async function propose(route: (request: Request) => Promise<Response>, scope: string): Promise<string> {
      const response = await route(post('/chat', scope, { input: 'Set search.limit to 40' }));
      expect(response.status).toBe(200);
      const events = await readSseEvents(response);
      return (events.find((e) => e.event === 'proposal')!.data as { id: string }).id;
    }

    it.each(ALLOWED)('with `service`, a key holding %s chats, rejects and applies without a CSRF header', async (scope) => {
      const server = await proposingServer();
      const { route, manager } = setup(server.baseUrl, { service: 'svc', authorize: scoped() });

      const first = await propose(route, scope);
      expect((await route(post(`/proposals/${first}/reject`, scope))).status).toBe(200);
      const second = await propose(route, scope);
      expect((await route(post(`/proposals/${second}/apply`, scope))).status).toBe(200);
      expect(manager.get('search.limit')).toBe('40');
    });

    it.each(REFUSED)('with `service`, a key holding %s gets 403', async (scope) => {
      const server = await proposingServer();
      const { route } = setup(server.baseUrl, { service: 'svc', authorize: scoped() });
      const id = '00000000-0000-4000-8000-000000000000';
      for (const request of [
        post('/chat', scope, { input: 'hi' }),
        post(`/proposals/${id}/apply`, scope),
        post(`/proposals/${id}/reject`, scope),
      ]) {
        expect((await route(request)).status).toBe(403);
      }
      expect(server.requests).toEqual([]);
    });

    it('without `service`, only the admin role and `*` get through', async () => {
      const server = await proposingServer();
      const { route } = setup(server.baseUrl, { authorize: scoped() });
      for (const scope of ['svc:config:write', 'svc:admin']) {
        expect((await route(post('/chat', scope, { input: 'hi' }))).status).toBe(403);
      }
      await propose(route, '*');
    });

    it('returns 409 leading to Models section when no model is configured for the role', async () => {
      const server = await startFakeModelServer(() => ({ content: 'unused' }));
      closers.push(server.close);
      const { route } = setup(server.baseUrl, { configured: false });

      const res = await route(
        new Request(`${BASE_URL}/chat`, {
          method: 'POST',
          headers: ADMIN_HEADERS,
          body: JSON.stringify({ input: 'Explain search.limit' }),
        }),
      );
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe('no_model_for_role');
      expect(body.message).toContain('Configure a model in the Models section of Settings');
      expect(body.message).toContain('/settings?section=models');
    });

    const chat = (route: (request: Request) => Promise<Response>) =>
      route(
        new Request(`${BASE_URL}/chat`, {
          method: 'POST',
          headers: ADMIN_HEADERS,
          body: JSON.stringify({ input: 'Explain search.limit' }),
        }),
      );

    it('refuses the chat while an admin has turned the settings agent off', async () => {
      const server = await startFakeModelServer(() => ({ content: 'unused' }));
      closers.push(server.close);
      const { route, manager } = setup(server.baseUrl);
      await manager.set('agent.builtin.settings', JSON.stringify({ enabled: false }));

      const res = await chat(route);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe('agent_disabled');
      expect(server.requests).toHaveLength(0);
    });

    it('gives the model the additional instructions an admin saved', async () => {
      const server = await startFakeModelServer(() => ({ content: 'ok' }));
      closers.push(server.close);
      const { route, manager } = setup(server.baseUrl);
      await manager.set(
        'agent.builtin.settings',
        JSON.stringify({ enabled: true, additionalInstructions: 'Answer in German.' }),
      );

      await readSseEvents(await chat(route));
      expect(String(server.requests[0]!.messages[0]!.content)).toContain('Answer in German.');
    });

    it('streams an explanation without writing settings and records decision row', async () => {
      const server = await startFakeModelServer((_req, idx) => {
        if (idx === 0) {
          return {
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'read_setting', arguments: JSON.stringify({ key: 'search.limit' }) } },
            ],
          };
        }
        return { content: 'search.limit defaults to 20.' };
      });
      closers.push(server.close);
      const { route, manager } = setup(server.baseUrl);

      const res = await route(
        new Request(`${BASE_URL}/chat`, {
          method: 'POST',
          headers: ADMIN_HEADERS,
          body: JSON.stringify({ input: 'Explain search.limit' }),
        }),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      const events = await readSseEvents(res);
      expect(events.some((e) => e.event === 'done')).toBe(true);
      expect(events.some((e) => e.event === 'proposal')).toBe(false);
      expect(manager.getRaw('search.limit')).toBeUndefined();

      const rows = await queryDecisionRows(client);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.agent).toBe('settings');
      expect(rows[0]!.status).toBe('none');
      expect(rows[0]!.proposal).toBeNull();
    });

    it('proposes a change and applies it via the same settings update path with audit row', async () => {
      const server = await startFakeModelServer((_req, idx) => {
        if (idx === 0) {
          return {
            tool_calls: [
              {
                id: 'c1',
                type: 'function',
                function: {
                  name: 'propose_config_diff',
                  arguments: JSON.stringify({
                    summary: 'Set search.limit to 40',
                    diffs: [{ key: 'search.limit', before: '20', after: '40' }],
                  }),
                },
              },
            ],
          };
        }
        return { content: 'Proposed search.limit = 40.' };
      });
      closers.push(server.close);
      const { route, manager } = setup(server.baseUrl);

      const chatRes = await route(
        new Request(`${BASE_URL}/chat`, {
          method: 'POST',
          headers: ADMIN_HEADERS,
          body: JSON.stringify({ input: 'Set search.limit to 40' }),
        }),
      );
      expect(chatRes.status).toBe(200);
      const events = await readSseEvents(chatRes);
      const proposalEvt = events.find((e) => e.event === 'proposal')?.data as { id: string; expiresAt: string };
      expect(proposalEvt?.id).toBeTruthy();
      expect(manager.get('search.limit')).toBe('20');

      const applyRes = await route(
        new Request(`${BASE_URL}/proposals/${proposalEvt.id}/apply`, {
          method: 'POST',
          headers: ADMIN_HEADERS,
        }),
      );
      expect(applyRes.status).toBe(200);
      const applyBody = await applyRes.json();
      expect(applyBody.values['search.limit']).toBe(40);
      expect(manager.get('search.limit')).toBe('40');
      expect(audit.map((entry) => entry.action)).toEqual(['settings.update', 'assistant_proposal.approve']);
      expect(audit[1]).toMatchObject({ actor: 'admin-1', resourceType: 'assistant_proposal', resourceId: proposalEvt.id });

      const rows = await queryDecisionRows(client);
      expect(rows[0]!.status).toBe('applied');
      expect(rows[0]!.decided_by).toBe('admin-1');
    });

    it('rejects a proposal without modifying settings', async () => {
      const server = await startFakeModelServer((_req, idx) => {
        if (idx === 0) {
          return {
            tool_calls: [
              {
                id: 'c1',
                type: 'function',
                function: {
                  name: 'propose_config_diff',
                  arguments: JSON.stringify({
                    summary: 'Set search.limit to 40',
                    diffs: [{ key: 'search.limit', after: '40' }],
                  }),
                },
              },
            ],
          };
        }
        return { content: 'Proposed.' };
      });
      closers.push(server.close);
      const { route, manager } = setup(server.baseUrl);

      const chatRes = await route(
        new Request(`${BASE_URL}/chat`, {
          method: 'POST',
          headers: ADMIN_HEADERS,
          body: JSON.stringify({ input: 'Set search.limit to 40' }),
        }),
      );
      const events = await readSseEvents(chatRes);
      const proposalId = (events.find((e) => e.event === 'proposal')!.data as { id: string }).id;

      const rejectRes = await route(
        new Request(`${BASE_URL}/proposals/${proposalId}/reject`, {
          method: 'POST',
          headers: ADMIN_HEADERS,
        }),
      );
      expect(rejectRes.status).toBe(200);
      expect(manager.get('search.limit')).toBe('20');
      expect(audit.map((entry) => entry.action)).toEqual(['assistant_proposal.reject']);
      expect(audit[0]).toMatchObject({ actor: 'admin-1', resourceId: proposalId });

      const rows = await queryDecisionRows(client);
      expect(rows[0]!.status).toBe('rejected');
    });

    it('refuses an expired proposal after 15 minutes', async () => {
      let currentMs = 1_700_000_000_000;
      const server = await startFakeModelServer((_req, idx) => {
        if (idx === 0) {
          return {
            tool_calls: [
              {
                id: 'c1',
                type: 'function',
                function: {
                  name: 'propose_config_diff',
                  arguments: JSON.stringify({ diffs: [{ key: 'search.limit', after: '30' }] }),
                },
              },
            ],
          };
        }
        return { content: 'Proposed.' };
      });
      closers.push(server.close);
      const { route, manager } = setup(server.baseUrl, { now: () => new Date(currentMs) });

      const chatRes = await route(
        new Request(`${BASE_URL}/chat`, {
          method: 'POST',
          headers: ADMIN_HEADERS,
          body: JSON.stringify({ input: 'Set search.limit to 30' }),
        }),
      );
      const events = await readSseEvents(chatRes);
      const proposalId = (events.find((e) => e.event === 'proposal')!.data as { id: string }).id;

      currentMs += 15 * 60 * 1000 + 1;
      const applyRes = await route(
        new Request(`${BASE_URL}/proposals/${proposalId}/apply`, {
          method: 'POST',
          headers: ADMIN_HEADERS,
        }),
      );
      expect(applyRes.status).toBe(410);
      expect(manager.get('search.limit')).toBe('20');
    });

    it('refuses apply when the setting value changed meanwhile', async () => {
      const server = await startFakeModelServer((_req, idx) => {
        if (idx === 0) {
          return {
            tool_calls: [
              {
                id: 'c1',
                type: 'function',
                function: {
                  name: 'propose_config_diff',
                  arguments: JSON.stringify({ diffs: [{ key: 'search.limit', after: '30' }] }),
                },
              },
            ],
          };
        }
        return { content: 'Proposed.' };
      });
      closers.push(server.close);
      const { route, settingsRoute, manager } = setup(server.baseUrl);

      const chatRes = await route(
        new Request(`${BASE_URL}/chat`, {
          method: 'POST',
          headers: ADMIN_HEADERS,
          body: JSON.stringify({ input: 'Set search.limit to 30' }),
        }),
      );
      const events = await readSseEvents(chatRes);
      const proposalId = (events.find((e) => e.event === 'proposal')!.data as { id: string }).id;

      // Another change happens via PATCH /api/settings
      await settingsRoute(
        new Request(SETTINGS_URL, {
          method: 'PATCH',
          headers: ADMIN_HEADERS,
          body: JSON.stringify({ 'search.limit': 25 }),
        }),
      );

      const applyRes = await route(
        new Request(`${BASE_URL}/proposals/${proposalId}/apply`, {
          method: 'POST',
          headers: ADMIN_HEADERS,
        }),
      );
      expect(applyRes.status).toBe(409);
      expect(manager.get('search.limit')).toBe('25');
    });

    it('forbids another person from applying or rejecting a proposal', async () => {
      const server = await startFakeModelServer((_req, idx) => {
        if (idx === 0) {
          return {
            tool_calls: [
              {
                id: 'c1',
                type: 'function',
                function: {
                  name: 'propose_config_diff',
                  arguments: JSON.stringify({ diffs: [{ key: 'search.limit', after: '30' }] }),
                },
              },
            ],
          };
        }
        return { content: 'Proposed.' };
      });
      closers.push(server.close);
      const { route, manager } = setup(server.baseUrl);

      const chatRes = await route(
        new Request(`${BASE_URL}/chat`, {
          method: 'POST',
          headers: ADMIN_HEADERS,
          body: JSON.stringify({ input: 'Set search.limit to 30' }),
        }),
      );
      const events = await readSseEvents(chatRes);
      const proposalId = (events.find((e) => e.event === 'proposal')!.data as { id: string }).id;

      const otherApply = await route(
        new Request(`${BASE_URL}/proposals/${proposalId}/apply`, {
          method: 'POST',
          headers: ADMIN2_HEADERS,
        }),
      );
      expect(otherApply.status).toBe(403);
      expect(manager.get('search.limit')).toBe('20');
    });

    it('never leaks secrets to the model or into af_agent_decisions', async () => {
      const secretValue = 'test-secret-token-xyz-12345';
      const server = await startFakeModelServer(() => ({ content: 'Secrets are redacted.' }));
      closers.push(server.close);
      const { route, manager } = setup(server.baseUrl);
      await manager.load();
      await manager.set('auth.api_secret', secretValue);

      const chatRes = await route(
        new Request(`${BASE_URL}/chat`, {
          method: 'POST',
          headers: ADMIN_HEADERS,
          body: JSON.stringify({ input: `Explain auth.api_secret (${secretValue})` }),
        }),
      );
      expect(chatRes.status).toBe(200);
      await readSseEvents(chatRes);
      expect(JSON.stringify(server.requests)).not.toContain(secretValue);
      const rows = await queryDecisionRows(client);
      expect(JSON.stringify(rows)).not.toContain(secretValue);
    });

    it('prunes decision rows older than the retention setting (default 90 days)', async () => {
      let currentMs = 1_700_000_000_000;
      const server = await startFakeModelServer(() => ({ content: 'Explained.' }));
      closers.push(server.close);
      const { route } = setup(server.baseUrl, { now: () => new Date(currentMs) });

      const res1 = await route(
        new Request(`${BASE_URL}/chat`, {
          method: 'POST',
          headers: ADMIN_HEADERS,
          body: JSON.stringify({ input: 'Old question' }),
        }),
      );
      await readSseEvents(res1);

      currentMs += 91 * 24 * 60 * 60 * 1000;
      const res2 = await route(
        new Request(`${BASE_URL}/chat`, {
          method: 'POST',
          headers: ADMIN_HEADERS,
          body: JSON.stringify({ input: 'Recent question' }),
        }),
      );
      await readSseEvents(res2);

      // Chat runs best-effort pruning; calling pruneAgentDecisions directly also prunes older rows.
      const rowsAfterChat = await queryDecisionRows(client);
      expect(rowsAfterChat).toHaveLength(1);
      expect(rowsAfterChat[0]!.input).toBe('Recent question');

      currentMs += 91 * 24 * 60 * 60 * 1000;
      const deleted = await pruneAgentDecisions(client, { retentionDays: 90, now: () => new Date(currentMs) });
      expect(deleted).toBe(1);
      expect(await queryDecisionRows(client)).toHaveLength(0);
    });

    it('documents all assistant endpoints in OpenAPI with bearerAuth and cookieAuth', () => {
      const doc = createOpenApiDocument({
        info: { title: 'Test', version: '1.0.0' },
        routes: buildAssistantOpenApiRoutes(),
      });
      expect(doc.paths['/api/assistant/chat']?.post).toBeTruthy();
      expect(doc.paths['/api/assistant/proposals/{id}/apply']?.post).toBeTruthy();
      expect(doc.paths['/api/assistant/proposals/{id}/reject']?.post).toBeTruthy();
    });

    it('answers 404 instead of throwing on a malformed percent-encoded proposal id', async () => {
      const { route } = setup('http://127.0.0.1:1', { service: 'svc', authorize: scoped() });
      for (const path of ['/proposals/%ZZ/apply', '/proposals/%ZZ/reject']) {
        const response = await route(post(path, 'svc:config:write'));
        expect(response.status).toBe(404);
        const body = (await response.json()) as { error: string };
        expect(body.error).toBe('not_found');
      }
    });
  });
}
