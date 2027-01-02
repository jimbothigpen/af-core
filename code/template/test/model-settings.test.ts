/**
 * core-965: every setting works from the first start. Route handlers against a
 * local fake model server, on SQLite and (with `TEST_DATABASE_URL`) PostgreSQL.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SCRYPT_PARAMS, hashPassword } from '@agent-fabric/core/auth';

const BASE = 'http://localhost';
const KEY = 'fake-provider-key';
const PG_URL = process.env.TEST_DATABASE_URL;

/** What the fake model server was asked. */
const seen: Array<{ path: string; authorization?: string }> = [];
let fake: Server;
let fakeUrl: string;

beforeAll(async () => {
  fake = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = new URL(req.url!, BASE).pathname;
      seen.push({ path, authorization: req.headers.authorization });
      const send = (body: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (path === '/v1/models') return send({ object: 'list', data: [{ id: 'fake-chat', object: 'model' }] });
      if (path === '/v1/rerank') {
        return send({ results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }] });
      }
      if (path !== '/v1/chat/completions') {
        res.writeHead(404).end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { stream?: boolean; model: string };
      const base = { id: 'c1', created: 1, model: body.model };
      if (!body.stream) {
        return send({
          ...base,
          object: 'chat.completion',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
        });
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.end(`${chunk({ role: 'assistant', content: 'OK' }, null)}${chunk({}, 'stop')}data: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  await new Promise((resolve) => fake.close(resolve));
});

/** A request as the signed-in browser or a key holder sends it. */
function request(method: string, path: string, headers: Record<string, string>, body?: unknown): Request {
  return new Request(`${BASE}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function closeDb(): Promise<void> {
  const { getDb } = await import('../src/lib/server');
  await (await getDb()).close();
}

/** Drops every loaded module, so that all state comes from the database again. */
async function restart(): Promise<void> {
  await closeDb();
  vi.resetModules();
}

const routes = {
  login: () => import('../src/app/api/auth/login/route'),
  keys: () => import('../src/app/api/keys/route'),
  providers: () => import('../src/app/api/providers/route'),
  provider: () => import('../src/app/api/providers/[id]/route'),
  providerModels: () => import('../src/app/api/providers/[id]/models/route'),
  roles: () => import('../src/app/api/model-roles/route'),
  roleTest: () => import('../src/app/api/model-roles/test/route'),
  settings: () => import('../src/app/api/settings/route'),
  mcpServers: () => import('../src/app/api/mcp-servers/route'),
  agents: () => import('../src/app/api/agents/[[...key]]/route'),
  chat: () => import('../src/app/api/assistant/[...path]/route'),
};

async function signIn(): Promise<{ cookie: string }> {
  const { POST } = await routes.login();
  const res = await POST(request('POST', '/api/auth/login', {}, { username: 'breakglass-admin', password: 'admin-password-123' }));
  return { cookie: res.headers.get('set-cookie')!.split(';')[0]! };
}

describe.each([
  { backend: 'sqlite', skip: false },
  { backend: 'postgres', skip: !PG_URL },
])('model settings of a copy of the template ($backend)', ({ backend, skip }) => {
  let dir: string;
  const database = `af_template_${randomBytes(6).toString('hex')}`;

  const admin = async (sql: string) => {
    const client = new pg.Client({ connectionString: PG_URL });
    await client.connect();
    await client.query(sql);
    await client.end();
  };

  beforeAll(async () => {
    if (skip) return;
    dir = mkdtempSync(join(tmpdir(), 'af-template-models-'));
    vi.resetModules();
    vi.stubEnv('DATA_DIR', dir);
    vi.stubEnv('AUTH_SESSION_SECRET', 'test-session-secret-0123456789abcdef');
    vi.stubEnv('APP_ENCRYPTION_KEY', 'test-encryption-passphrase');
    vi.stubEnv('LOCAL_ADMIN_USERNAME', 'breakglass-admin');
    vi.stubEnv('LOCAL_ADMIN_PASSWORD_HASH', await hashPassword('admin-password-123', { ...DEFAULT_SCRYPT_PARAMS, N: 1024 }));
    vi.stubEnv('DB_BACKEND', backend);
    if (backend === 'postgres') {
      await admin(`CREATE DATABASE ${database}`);
      const url = new URL(PG_URL!);
      url.pathname = `/${database}`;
      vi.stubEnv('DATABASE_URL', url.toString());
    } else {
      vi.stubEnv('DATABASE_URL', '');
    }
  });

  afterAll(async () => {
    if (skip) return;
    await closeDb();
    if (backend === 'postgres') await admin(`DROP DATABASE ${database} WITH (FORCE)`);
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
    // DROP DATABASE waits for a checkpoint, which after the core suites can take most of a minute.
  }, 120_000);

  it.skipIf(skip)('starts with no model set, and says so to the assistant', async () => {
    const session = await signIn();
    const read = await (await routes.roles()).GET(request('GET', '/api/model-roles', session));
    expect(read.status).toBe(200);
    const body = (await read.json()) as { roles: Record<string, { targets: unknown[] }> };
    expect(Object.keys(body.roles)).toEqual([
      'agent', 'utility', 'embedding', 'reranker', 'decision', 'stt', 'tts', 'ocr', 'pii_guard',
    ]);
    expect(Object.values(body.roles).every((role) => role.targets.length === 0)).toBe(true);
    const chat = await (await routes.chat()).POST(request('POST', '/api/assistant/chat', session, { input: 'hello' }));
    expect(chat.status).toBe(409);
    const reply = (await chat.json()) as { error: string; message: string };
    expect(reply.error).toBe('no_model_for_role');
    expect(reply.message).toContain('Configure a model in the Models section of Settings');
    expect(reply.message).toContain('/settings?section=models');
  });

  it.skipIf(skip)('refuses callers without the admin right', async () => {
    const session = await signIn();
    const { GET } = await routes.providers();
    const anonymous = await GET(request('GET', '/api/providers', {}));
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toMatchObject({ error: 'unauthorized' });

    const { POST: createKey } = await routes.keys();
    const key = async (scopes: string[]) => {
      const res = await createKey(request('POST', '/api/keys', session, { name: scopes.join(' '), scopes }));
      expect(res.status).toBe(201);
      return { authorization: `Bearer ${((await res.json()) as { key: string }).key}` };
    };
    const plain = await key(['template:mcp:run']);
    const keyAdmin = await key(['template:admin']);
    for (const [route, path] of [
      [routes.providers, '/api/providers'],
      [routes.roles, '/api/model-roles'],
      [routes.settings, '/api/settings'],
      [routes.agents, '/api/agents'],
    ] as const) {
      const handlers = await route();
      expect((await handlers.GET(request('GET', path, {}))).status).toBe(401);
      expect((await handlers.GET(request('GET', path, plain))).status).toBe(403);
      expect((await handlers.GET(request('GET', path, keyAdmin))).status).toBe(200);
    }

    const mcpHandler = await routes.mcpServers();
    expect((await mcpHandler.POST(request('POST', '/api/mcp-servers', {}, { name: 'A', url: 'https://93.184.215.14/mcp', scope: 'global_optional' }))).status).toBe(401);
    expect((await mcpHandler.POST(request('POST', '/api/mcp-servers', plain, { name: 'A', url: 'https://93.184.215.14/mcp', scope: 'global_optional' }))).status).toBe(403);

    const { getApiKeyStore } = await import('../src/lib/auth');
    const configKey = await (await getApiKeyStore()).create({ name: 'config-write', scopes: ['template:config:write'] });
    const configWrite = { authorization: `Bearer ${configKey.key}` };
    for (const [route, path] of [
      [routes.providers, '/api/providers'],
      [routes.roles, '/api/model-roles'],
      [routes.settings, '/api/settings'],
      [routes.agents, '/api/agents'],
    ] as const) {
      const handlers = await route();
      expect((await handlers.GET(request('GET', path, configWrite))).status).toBe(200);
    }
    expect((await mcpHandler.POST(request('POST', '/api/mcp-servers', configWrite, { name: 'Cfg', url: 'https://93.184.215.14/mcp', scope: 'global_optional' }))).status).toBe(201);
    expect((await mcpHandler.POST(request('POST', '/api/mcp-servers', keyAdmin, { name: 'Adm', url: 'https://93.184.215.15/mcp', scope: 'global_optional' }))).status).toBe(201);

    const chatHandler = await routes.chat();
    expect((await chatHandler.POST(request('POST', '/api/assistant/chat', plain, { input: 'hello' }))).status).toBe(403);
    // Without a data right only a message about settings is answered, by the settings agent.
    expect((await chatHandler.POST(request('POST', '/api/assistant/chat', configWrite, { input: 'hello' }))).status).toBe(403);
    const configChat = await chatHandler.POST(request('POST', '/api/assistant/chat', configWrite, { input: 'Show the settings' }));
    expect(configChat.status).not.toBe(401);
    expect(configChat.status).not.toBe(403);
    expect(await configChat.json()).toMatchObject({ error: 'no_model_for_role' });
    const adminChat = await chatHandler.POST(request('POST', '/api/assistant/chat', keyAdmin, { input: 'hello' }));
    expect(adminChat.status).not.toBe(401);
    expect(adminChat.status).not.toBe(403);
    expect(await adminChat.json()).toMatchObject({ error: 'no_model_for_role' });
  });

  it.skipIf(skip)('adds a provider, chooses a model, tests it, and keeps both over a restart', async () => {
    let session = await signIn();
    const created = await (await routes.providers()).POST(request('POST', '/api/providers', session, {
      type: 'openai', name: 'Fake', config: { baseURL: fakeUrl, apiKey: KEY },
    }));
    expect(created.status).toBe(201);
    const provider = (await created.json()) as { id: string; config: { apiKey: string } };
    expect(provider.config.apiKey).toBe('********');

    const added = await (await routes.providerModels()).POST(
      request('POST', `/api/providers/${provider.id}/models`, session, { type: 'chat', key: 'fake-chat', name: 'Fake chat' }),
    );
    expect(added.status).toBeLessThan(300);

    const targets = [{ providerId: provider.id, modelKey: 'fake-chat' }];
    const saved = await (await routes.roles()).PUT(
      request('PUT', '/api/model-roles', session, { roles: { agent: { targets }, reranker: { targets } } }),
    );
    expect(saved.status).toBe(200);

    const testAgent = async () => {
      const res = await (await routes.roleTest()).POST(request('POST', '/api/model-roles/test', session, { role: 'agent' }));
      return (await res.json()) as { ok: boolean; error?: string };
    };
    seen.length = 0;
    expect(await testAgent()).toMatchObject({ ok: true });
    expect(seen).toContainEqual({ path: '/v1/chat/completions', authorization: `Bearer ${KEY}` });

    await restart();
    session = await signIn();
    const listed = await (await (await routes.providers()).GET(request('GET', '/api/providers', session))).text();
    expect(listed).not.toContain(KEY);
    expect(JSON.parse(listed).providers).toMatchObject([{ id: provider.id, name: 'Fake' }]);
    const roles = (await (await (await routes.roles()).GET(request('GET', '/api/model-roles', session))).json()) as {
      roles: Record<string, { targets: unknown; source: string }>;
    };
    expect(roles.roles.agent).toMatchObject({ targets, source: 'saved' });

    // Sending the placeholder back keeps the key.
    const patched = await (await routes.provider()).PATCH(request('PATCH', `/api/providers/${provider.id}`, session, {
      name: 'Renamed', config: { baseURL: fakeUrl, apiKey: '********' },
    }));
    expect(patched.status).toBe(200);
    seen.length = 0;
    expect(await testAgent()).toMatchObject({ ok: true });
    expect(seen).toContainEqual({ path: '/v1/chat/completions', authorization: `Bearer ${KEY}` });

    // The key is not stored readable.
    const { getDb } = await import('../src/lib/server');
    const db = await getDb();
    const rows = db.backend === 'postgres'
      ? (await db.pool.query('SELECT * FROM app_config')).rows
      : db.sqlite.prepare('SELECT * FROM app_config').all();
    expect(JSON.stringify(rows)).not.toContain(KEY);

    // The assistant and the model helpers use what was saved.
    seen.length = 0;
    const chat = await (await routes.chat()).POST(request('POST', '/api/assistant/chat', session, { input: 'hello' }));
    expect(chat.status).toBe(200);
    expect(await chat.text()).toContain('OK');
    expect(seen).toContainEqual({ path: '/v1/chat/completions', authorization: `Bearer ${KEY}` });
    const { getModelHelpers } = await import('../src/lib/models');
    const ranked = await (await getModelHelpers()).rerank('sky', Array.from({ length: 12 }, (_, i) => `document ${i}`));
    expect(ranked.failOpen).toBe(false);
    expect(ranked.results[0]).toMatchObject({ index: 1 });
  });

  it.skipIf(skip)('keeps settings and MCP servers over a restart', async () => {
    let session = await signIn();
    const written = await (await routes.settings()).PATCH(
      request('PATCH', '/api/settings', session, { 'agent.decisions.retentionDays': 30 }),
    );
    expect(written.status).toBe(200);
    const server = await (await routes.mcpServers()).POST(
      request('POST', '/api/mcp-servers', session, { name: 'Docs', url: 'https://93.184.215.14/mcp', scope: 'global_optional' }),
    );
    expect(server.status).toBe(201);

    await restart();
    session = await signIn();
    const settings = await (await (await routes.settings()).GET(request('GET', '/api/settings', session))).text();
    expect(JSON.parse(settings).values).toEqual({
      'agent.decisions.retentionDays': 30,
      'outbound.allowPrivate': true,
      'outbound.allowedHosts': '',
    });
    const servers = await (await (await routes.mcpServers()).GET(request('GET', '/api/mcp-servers', session))).text();
    expect(servers).toContain('https://93.184.215.14/mcp');
  });
});
