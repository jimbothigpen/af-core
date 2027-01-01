/**
 * Both agents of the template at every address, as `createServiceAgents` mounts
 * them. Route handlers against a local fake model server, on SQLite and (with
 * `TEST_DATABASE_URL`) PostgreSQL.
 */
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SCRYPT_PARAMS, hashPassword } from '@agent-fabric/core/auth';
import { parseSse } from '@agent-fabric/core/agent';

const BASE = 'http://localhost';
const PASSWORD = 'agents-password-123';
const PG_URL = process.env.TEST_DATABASE_URL;

interface ModelRequest {
  messages: Array<{ role: string; content?: unknown }>;
  tools?: Array<{ function: { name: string } }>;
}

/** What the fake model was asked, and the tool call it makes next. */
const requests: ModelRequest[] = [];
let call: { name: string; args: unknown } | undefined;
let fake: Server;

const offered = () => (requests[0]?.tools ?? []).map((tool) => tool.function.name);

beforeAll(async () => {
  fake = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => (text += String(chunk)));
    req.on('end', () => {
      const body = JSON.parse(text) as ModelRequest;
      requests.push(body);
      const next = body.messages.some((message) => message.role === 'tool') ? undefined : call;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'x',
          object: 'chat.completion',
          created: 0,
          model: 'fake-model',
          choices: [
            {
              index: 0,
              finish_reason: next ? 'tool_calls' : 'stop',
              message: next
                ? {
                    role: 'assistant',
                    content: null,
                    tool_calls: [{ id: 'c1', type: 'function', function: { name: next.name, arguments: JSON.stringify(next.args) } }],
                  }
                : { role: 'assistant', content: 'Done.' },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  fake.closeAllConnections();
  await new Promise((resolve) => fake.close(resolve));
});

beforeEach(() => {
  requests.length = 0;
  call = undefined;
});

const routes = {
  login: () => import('../src/app/api/auth/login/route'),
  users: () => import('../src/app/api/auth/local-users/[[...path]]/route'),
  assistant: () => import('../src/app/api/assistant/[...path]/route'),
  agents: () => import('../src/app/api/agents/[[...key]]/route'),
  chat: () => import('../src/app/api/v1/chat/completions/route'),
  models: () => import('../src/app/api/v1/models/route'),
  agui: () => import('../src/app/api/ag-ui/route'),
  a2a: () => import('../src/app/api/a2a/route'),
  card: () => import('../src/app/.well-known/agent-card.json/route'),
};

function request(method: string, path: string, headers: Record<string, string>, body?: unknown): Request {
  return new Request(`${BASE}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function signIn(username: string): Promise<{ cookie: string }> {
  const { POST } = await routes.login();
  const res = await POST(request('POST', '/api/auth/login', {}, { username, password: PASSWORD }));
  expect(res.status).toBe(200);
  return { cookie: res.headers.get('set-cookie')!.split(';')[0]! };
}

describe.each([
  { backend: 'sqlite', skip: false },
  { backend: 'postgres', skip: !PG_URL },
])('agents of the template ($backend)', ({ backend, skip }) => {
  let dir: string;
  /** A signed-in person who may not configure. */
  let user: { cookie: string };
  let admin: { cookie: string };
  const database = `af_template_${randomBytes(6).toString('hex')}`;

  const onServer = async (sql: string) => {
    const client = new pg.Client({ connectionString: PG_URL });
    await client.connect();
    await client.query(sql);
    await client.end();
  };

  beforeAll(async () => {
    if (skip) return;
    dir = mkdtempSync(join(tmpdir(), 'af-template-agents-'));
    vi.resetModules();
    vi.stubEnv('DATA_DIR', dir);
    vi.stubEnv('AUTH_SESSION_SECRET', 'test-session-secret-0123456789abcdef');
    vi.stubEnv('APP_ENCRYPTION_KEY', 'test-encryption-passphrase');
    vi.stubEnv('LOCAL_ADMIN_USERNAME', 'agents-admin');
    vi.stubEnv('LOCAL_ADMIN_PASSWORD_HASH', await hashPassword(PASSWORD, { ...DEFAULT_SCRYPT_PARAMS, N: 1024 }));
    vi.stubEnv('OPENAI_BASE_URL', `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`);
    vi.stubEnv('OPENAI_API_KEY', 'fake-key');
    vi.stubEnv('AF_TEMPLATE_ROLE_AGENT', 'fake-model');
    vi.stubEnv('DB_BACKEND', backend);
    if (backend === 'postgres') {
      await onServer(`CREATE DATABASE ${database}`);
      const url = new URL(PG_URL!);
      url.pathname = `/${database}`;
      vi.stubEnv('DATABASE_URL', url.toString());
    } else {
      vi.stubEnv('DATABASE_URL', '');
    }
    admin = await signIn('agents-admin');
    const { POST } = await routes.users();
    const created = await POST(request('POST', '/api/auth/local-users', admin, { username: 'uma', password: PASSWORD, role: 'user' }));
    expect(created.status).toBe(201);
    user = await signIn('uma');
  }, 120_000);

  afterAll(async () => {
    if (skip) return;
    const { getDb } = await import('../src/lib/server');
    await (await getDb()).close();
    if (backend === 'postgres') await onServer(`DROP DATABASE ${database} WITH (FORCE)`);
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  async function saveExample(title: string): Promise<string> {
    const { exampleCreateTool } = await import('../src/lib/examples');
    const saved = await exampleCreateTool.handler({ title }, { tenantId: 'default' } as never);
    return (saved as { id: string }).id;
  }

  async function titles(): Promise<string[]> {
    const { getDb } = await import('../src/lib/server');
    const db = await getDb();
    const rows = db.backend === 'postgres'
      ? (await db.pool.query('SELECT title FROM template_examples')).rows
      : db.sqlite.prepare('SELECT title FROM template_examples').all();
    return (rows as Array<{ title: string }>).map((row) => row.title);
  }

  /** Confirms at the Assistant the delete that another address left pending. */
  async function confirm(id: string, title: string) {
    expect(await titles()).toContain(title);
    const { POST } = await routes.assistant();
    const res = await POST(request('POST', `/api/assistant/actions/${id}/confirm`, user));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
    expect(await titles()).not.toContain(title);
  }

  const remove = (id: string) => (call = { name: 'template_delete_example', args: { id } });
  const idIn = (text: string) => /\/api\/assistant\/actions\/([0-9a-f-]{36})\/confirm/.exec(text)![1]!;

  it.skipIf(skip)('gives a person who may not configure the data agent, and confirms a delete', async () => {
    const id = await saveExample('by-assistant');
    remove(id);
    const { POST } = await routes.assistant();
    const res = await POST(request('POST', '/api/assistant/chat', user, { input: 'Delete that example' }));
    expect(res.status).toBe(200);
    const frames: Array<{ type?: string; id?: string; tool?: string }> = [];
    for await (const frame of parseSse(res.body!)) frames.push(frame as never);
    expect(offered().sort()).toEqual(['template_create_example', 'template_delete_example', 'template_list_examples']);
    expect(JSON.stringify(requests[0]!.messages)).toContain('# Examples');
    const pending = frames.find((frame) => frame.type === 'pending_action')!;
    expect(pending.tool).toBe('template_delete_example');
    await confirm(pending.id!, 'by-assistant');
  });

  it.skipIf(skip)('lists the agents for an admin only', async () => {
    const { GET } = await routes.agents();
    const res = await GET(request('GET', '/api/agents', admin));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { agents: Array<{ key: string }> };
    expect(body.agents.map((agent) => agent.key)).toEqual(['settings', 'data']);
    expect((await GET(request('GET', '/api/agents', user))).status).toBe(403);
  });

  it.skipIf(skip)('answers chat completions and lists the model', async () => {
    const id = await saveExample('by-completion');
    remove(id);
    const { POST } = await routes.chat();
    const res = await POST(request('POST', '/api/v1/chat/completions', user, {
      messages: [{ role: 'user', content: 'Delete that example' }],
    }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    await confirm(idIn(body.choices[0]!.message.content), 'by-completion');

    const { GET } = await routes.models();
    const models = await GET(request('GET', '/api/v1/models', user));
    expect(models.status).toBe(200);
    expect(await models.json()).toMatchObject({ data: [{ id: 'template-assistant' }] });
  });

  it.skipIf(skip)('runs AG-UI', async () => {
    const id = await saveExample('by-ag-ui');
    remove(id);
    const route = await routes.agui();
    expect((await route.GET(request('GET', '/api/ag-ui', {}))).status).toBe(200);
    const res = await route.POST(request('POST', '/api/ag-ui', user, {
      threadId: 't1', runId: 'r1', messages: [{ id: 'u1', role: 'user', content: 'Delete that example' }],
    }));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('RUN_FINISHED');
    await confirm(idIn(text), 'by-ag-ui');
  });

  it.skipIf(skip)('answers A2A and serves the agent card', async () => {
    const id = await saveExample('by-a2a');
    remove(id);
    const { POST } = await routes.a2a();
    const res = await POST(request('POST', '/api/a2a', user, {
      jsonrpc: '2.0', id: 1, method: 'SendMessage',
      params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'Delete that example' }] } },
    }));
    expect(res.status).toBe(200);
    await confirm(idIn(await res.text()), 'by-a2a');

    const { GET } = await routes.card();
    const card = await GET(request('GET', '/.well-known/agent-card.json', {}));
    expect(card.status).toBe(200);
    expect(await card.json()).toMatchObject({ name: 'af-template', supportedInterfaces: [{ url: `${BASE}/api/a2a` }] });
  });

  it.skipIf(skip)('creates and lists examples for the caller', async () => {
    const { POST } = await routes.chat();
    const ask = () => POST(request('POST', '/api/v1/chat/completions', user, { messages: [{ role: 'user', content: 'Go' }] }));
    call = { name: 'template_create_example', args: { title: 'by-agent' } };
    expect((await ask()).status).toBe(200);
    expect(await titles()).toContain('by-agent');
    requests.length = 0;
    call = { name: 'template_list_examples', args: {} };
    expect((await ask()).status).toBe(200);
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain('by-agent');
  });

  it.skipIf(skip)('gives an API key only what its scopes name', async () => {
    const { getApiKeyStore } = await import('../src/lib/auth');
    const store = await getApiKeyStore();
    const bearer = async (scopes: string[]) => ({
      authorization: `Bearer ${(await store.create({ name: scopes.join(' '), scopes })).key}`,
    });
    const { GET } = await routes.models();
    expect((await GET(request('GET', '/api/v1/models', {}))).status).toBe(401);
    expect((await GET(request('GET', '/api/v1/models', await bearer(['template:mcp:run'])))).status).toBe(403);
    const { POST } = await routes.chat();
    const res = await POST(request('POST', '/api/v1/chat/completions', await bearer(['template:data:read']), {
      messages: [{ role: 'user', content: 'Hello' }],
    }));
    expect(res.status).toBe(200);
    expect(offered()).toEqual(['template_list_examples']);
  });
});
