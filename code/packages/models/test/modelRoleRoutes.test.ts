import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { defineModelRoles, defineRoleCatalogue, type StandardModelRoleKey } from '@agent-fabric/core/ai';
import { createActor, createInMemoryAuditStore, type Actor } from '@agent-fabric/core/auth';
import { ConfigManager, createDbConfigStore } from '@agent-fabric/core/config';
import { coreMigrations, createDbClient, runAdvisoryMigrations, type DbClient } from '@agent-fabric/core/db';
import { errorCodes } from '@agent-fabric/core/contract';
import { createOpenApiDocument } from '@agent-fabric/core/ops';
import {
  ModelRegistry,
  buildModelRoleOpenApiRoutes,
  createModelRoleRoutes,
  type ConfigModelProvider,
  type ModelRoleRoutesOptions,
} from '../src/index.js';

const SECRET = 'test-role-secret-key-1234567890';
const KINDS: StandardModelRoleKey[] = [
  'agent',
  'utility',
  'embedding',
  'reranker',
  'decision',
  'stt',
  'tts',
  'ocr',
  'pii_guard',
];

type Mode = 'ok' | 'fail' | 'hang';
let mode: Mode = 'ok';
let server: Server;
let baseURL: string;
const calls: Array<{ path: string; auth?: string; body: Buffer }> = [];

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

function handle(req: IncomingMessage, res: ServerResponse, body: Buffer): void {
  const path = (req.url ?? '').split('?')[0]!;
  // Model discovery stays healthy: the modes apply to the model calls.
  if (path === '/v1/models') {
    reply(res, 200, { data: [{ id: 'gpt-test' }, { id: 'text-embedding-test' }] });
    return;
  }
  calls.push({ path, auth: req.headers.authorization, body });
  if (mode === 'hang') return;
  if (mode === 'fail') {
    // The upstream body repeats the key and the address: neither may come back.
    reply(res, 500, { error: { message: `boom ${SECRET} at ${baseURL}` } });
    return;
  }
  switch (path) {
    case '/v1/chat/completions': {
      const text = body.toString('utf8');
      const content = text.includes('redactedText')
        ? JSON.stringify({ redactedText: 'Write to [EMAIL].', hadPii: true, entityTypes: ['email'] })
        : 'OK';
      reply(res, 200, {
        id: 'c1',
        object: 'chat.completion',
        created: 0,
        model: 'gpt-test',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
      });
      return;
    }
    case '/v1/embeddings':
      reply(res, 200, { object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }] });
      return;
    case '/v1/rerank':
      reply(res, 200, {
        results: [
          { index: 0, relevance_score: 0.9 },
          { index: 1, relevance_score: 0.1 },
        ],
      });
      return;
    case '/v1/systemone':
      reply(res, 200, { answers: { check: { type: 'noul', noul: true } } });
      return;
    case '/v1/audio/speech':
      res.statusCode = 200;
      res.setHeader('content-type', 'audio/wav');
      res.end(Buffer.from('RIFFfake'));
      return;
    case '/v1/audio/transcriptions':
      // A tone holds no speech: an empty transcript is a working model.
      reply(res, 200, { text: '' });
      return;
    default:
      reply(res, 404, {});
  }
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handle(req, res, Buffer.concat(chunks)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  mode = 'ok';
  calls.length = 0;
});

const admin = createActor({ subject: 'admin-1', roles: ['admin'], authMethod: 'oidc' });

function request(path: string, method: string, body?: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

function fakeRegistry(): ModelRegistry {
  const provider: ConfigModelProvider = {
    id: 'fake',
    name: 'Fake',
    type: 'openai',
    config: { apiKey: SECRET, baseURL },
    chatModels: [],
    embeddingModels: [],
  };
  return new ModelRegistry({ loadProviders: () => [provider], onError: () => {} });
}

function setup(overrides: Partial<ModelRoleRoutesOptions> & { env?: NodeJS.ProcessEnv } = {}) {
  const audit = createInMemoryAuditStore();
  const values = new Map<string, string>();
  const env = overrides.env ?? {};
  const roles = defineModelRoles('demo', {
    env,
    settings: {
      get: (k) => values.get(k),
      set: (k, v) => void values.set(k, v),
    },
  });
  const router = createModelRoleRoutes({
    roles,
    registry: fakeRegistry(),
    authorize: () => admin,
    audit,
    env: {},
    testTimeoutMs: 600,
    ...overrides,
  });
  return { router, roles, audit, values };
}

type TestBody = { ok: boolean; latencyMs: number; error?: string };

async function runTest(router: (r: Request) => Promise<Response>, role: string, targets?: unknown) {
  const res = await router(
    request('/api/model-roles/test', 'POST', { role, ...(targets !== undefined ? { targets } : {}) }),
  );
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain('127.0.0.1');
  return JSON.parse(text) as TestBody;
}

function targetsFor(role: string) {
  return [{ providerId: 'fake', modelKey: role === 'embedding' ? 'text-embedding-test' : 'gpt-test' }];
}

const PATHS: Record<StandardModelRoleKey, string> = {
  agent: '/v1/chat/completions',
  utility: '/v1/chat/completions',
  embedding: '/v1/embeddings',
  reranker: '/v1/rerank',
  decision: '/v1/systemone',
  stt: '/v1/audio/transcriptions',
  tts: '/v1/audio/speech',
  ocr: '/v1/chat/completions',
  pii_guard: '/v1/chat/completions',
};

describe('POST /api/model-roles/test', () => {
  for (const role of KINDS) {
    describe(role, () => {
      it('works', async () => {
        const { router } = setup();
        const result = await runTest(router, role, targetsFor(role));
        expect(result.error).toBeUndefined();
        expect(result.ok).toBe(true);
        expect(result.latencyMs).toBeGreaterThanOrEqual(0);
        const call = calls.find((c) => c.path === PATHS[role]);
        expect(call?.auth).toBe(`Bearer ${SECRET}`);
      });

      it('reports a server that answers 500', async () => {
        mode = 'fail';
        const { router } = setup();
        const result = await runTest(router, role, targetsFor(role));
        expect(result.ok).toBe(false);
        expect(result.error).toContain('500');
      });

      it('reports a server that does not answer in time', async () => {
        mode = 'hang';
        const { router } = setup();
        const started = Date.now();
        const result = await runTest(router, role, targetsFor(role));
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/in time/);
        expect(Date.now() - started).toBeLessThan(5_000);
      });

      it('reports that no model is set', async () => {
        const { router } = setup();
        const result = await runTest(router, role);
        expect(result).toEqual({ ok: false, latencyMs: 0, error: 'No model is set for this role' });
        expect(calls).toHaveLength(0);
      });
    });
  }

  it('tests a reranker role through /rerank whatever category the service gave it', async () => {
    const roles = defineRoleCatalogue('demo', [{ key: 'reranker', name: 'Reranker', category: 'chat' }] as never);
    const { router } = setup({ roles: roles as never });
    expect((await runTest(router, 'reranker', targetsFor('reranker'))).ok).toBe(true);
    expect(calls.map((c) => c.path)).toEqual(['/v1/rerank']);
  });

  it('uses the saved targets when none are sent, and the next one when the first fails', async () => {
    const { router, roles } = setup();
    await roles.saveSlot('agent', { targets: [{ providerId: 'gone', modelKey: 'x' }, ...targetsFor('agent')] });
    expect((await runTest(router, 'agent')).ok).toBe(true);
    expect((await runTest(router, 'agent', [{ providerId: 'gone', modelKey: 'x' }])).error).toBe('Unknown provider');
  });

  it('refuses an unknown role and a bad body', async () => {
    const { router } = setup();
    for (const body of [{ role: 'nope' }, {}, '{bad', { role: 'agent', targets: 'x' }]) {
      const res = await router(request('/api/model-roles/test', 'POST', body));
      expect(res.status).toBe(400);
      expect((await res.json()) as object).toHaveProperty('message');
    }
  });
});

describe('access', () => {
  it('needs the admin right, and accepts an API key that has it', async () => {
    let actor: Actor | null = null;
    const { router } = setup({ authorize: () => actor });
    const all = () => [
      router(request('/api/model-roles', 'GET')),
      router(request('/api/model-roles', 'PUT', { roles: {} })),
      router(request('/api/model-roles/test', 'POST', { role: 'agent' })),
    ];
    for (const res of await Promise.all(all())) expect(res.status).toBe(401);
    for (const scopes of [['demo:read'], ['other:admin']]) {
      actor = createActor({ subject: 'k', authMethod: 'api_key', scopes });
      for (const res of await Promise.all(all())) {
        expect(res.status).toBe(403);
        expect(((await res.json()) as { error: string }).error).toBe('forbidden');
      }
    }
    for (const scopes of [['demo:admin'], ['core:admin']]) {
      actor = createActor({ subject: 'k', authMethod: 'api_key', scopes });
      expect((await router(request('/api/model-roles', 'GET'))).status).toBe(200);
    }
  });

  it('lets the settings right of the service read and change the roles', async () => {
    for (const scopes of [['demo:config:write'], ['demo:admin']]) {
      const actor = createActor({ subject: 'k', authMethod: 'api_key', scopes });
      const { router } = setup({ service: 'demo', authorize: () => actor });
      const put = await router(request('/api/model-roles', 'PUT', { roles: { agent: { targets: targetsFor('agent') } } }));
      expect(put.status).toBe(200);
      const got = await router(request('/api/model-roles', 'GET'));
      expect(got.status).toBe(200);
      expect((await put.text()) + (await got.text())).not.toContain(SECRET);
      expect((await runTest(router, 'agent', targetsFor('agent'))).ok).toBe(true);
    }
  });

  it('takes only the rights of its own service when service is set', async () => {
    for (const scopes of [['other:admin'], ['other:config:write'], ['core:admin'], ['admin']]) {
      const actor = createActor({ subject: 'k', authMethod: 'api_key', scopes });
      const { router } = setup({ service: 'demo', authorize: () => actor });
      expect((await router(request('/api/model-roles', 'GET'))).status).toBe(403);
      expect((await router(request('/api/model-roles', 'PUT', { roles: {} }))).status).toBe(403);
      expect((await router(request('/api/model-roles/test', 'POST', { role: 'agent' }))).status).toBe(403);
    }
    const writer = createActor({ subject: 'k', authMethod: 'api_key', scopes: ['demo:config:write'] });
    expect((await setup({ authorize: () => writer }).router(request('/api/model-roles', 'GET'))).status).toBe(403);
  });

  it('takes the same authorize and audit forms as the provider routes', async () => {
    const entries: unknown[] = [];
    const audit = async (entry: unknown) => void entries.push(entry);
    const put = () => request('/api/model-roles', 'PUT', { roles: { agent: { enabled: false } } });
    expect((await setup({ authorize: () => false }).router(put())).status).toBe(403);
    const teapot = new Response(null, { status: 418 });
    expect((await setup({ authorize: () => teapot }).router(put())).status).toBe(418);
    expect((await setup({ authorize: () => true, audit }).router(put())).status).toBe(200);
    expect(entries).toHaveLength(1);
    expect((await setup({ audit: undefined }).router(put())).status).toBe(200);
  });

  it('refuses a cross-site write with a session cookie', async () => {
    const { router, values } = setup();
    const res = await router(
      request(
        '/api/model-roles',
        'PUT',
        { roles: { agent: { enabled: false } } },
        { cookie: 's=1', origin: 'https://evil.example' },
      ),
    );
    expect(res.status).toBe(403);
    expect(values.size).toBe(0);
  });

  it('stands in the OpenAPI description', () => {
    const doc = createOpenApiDocument({ title: 'T', version: '1', routes: buildModelRoleOpenApiRoutes() });
    const paths = doc.paths as Record<string, Record<string, unknown>>;
    expect(paths['/api/model-roles']?.get).toBeDefined();
    expect(paths['/api/model-roles']?.put).toBeDefined();
    expect(paths['/api/model-roles/test']?.post).toBeDefined();
  });
});

type Loaded = {
  definitions: Array<{ key: string; envVar: string }>;
  roles: Record<
    string,
    { enabled: boolean; targets: Array<{ modelKey: string }>; failOpen: boolean; source: string; envVar: string }
  >;
};

for (const backend of ['sqlite', 'postgres'] as const) {
  const pgUrl = process.env.TEST_DATABASE_URL?.trim();
  describe.skipIf(backend === 'postgres' && !pgUrl)(`GET and PUT /api/model-roles (${backend})`, () => {
    let client: DbClient;
    let schema: string | undefined;

    async function admin_(sql: string): Promise<void> {
      const pg = await import('pg');
      const pool = new pg.default.Pool({ connectionString: pgUrl! });
      await pool.query(sql);
      await pool.end();
    }

    beforeEach(async () => {
      if (backend === 'postgres') {
        schema = `af_roles_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        await admin_(`CREATE SCHEMA "${schema}"`);
        const url = new URL(pgUrl!);
        url.searchParams.set('options', `-csearch_path=${schema}`);
        client = await createDbClient({ backend, databaseUrl: url.toString(), assertHa: false, env: {} });
      } else {
        client = await createDbClient({ backend, sqlitePath: ':memory:', env: {} });
      }
      await runAdvisoryMigrations(client, { migrations: coreMigrations });
    });

    afterEach(async () => {
      await client?.close();
      if (backend === 'postgres') await admin_(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    });

    async function instance(env: NodeJS.ProcessEnv = {}, configEnv: NodeJS.ProcessEnv = {}) {
      const config = new ConfigManager({ store: createDbConfigStore(client), env: configEnv });
      await config.load();
      const roles = defineModelRoles('demo', { env, settings: config });
      const audit = createInMemoryAuditStore();
      const router = createModelRoleRoutes({ roles, registry: fakeRegistry(), authorize: () => admin, audit });
      const load = async () => (await (await router(request('/api/model-roles', 'GET'))).json()) as Loaded;
      const put = (body: unknown) => router(request('/api/model-roles', 'PUT', body));
      return { config, roles, audit, router, load, put };
    }

    const envName = 'AF_DEMO_ROLE_UTILITY';

    it('gives definitions, slots and the source of each value', async () => {
      const inst = await instance({ [envName]: 'fake::gpt-test' });
      const data = await inst.load();
      expect(data.definitions.map((d) => d.key)).toEqual(KINDS);
      expect(data.definitions[1]?.envVar).toBe(envName);
      expect(data.roles.agent).toMatchObject({ source: 'default', targets: [] });
      expect(data.roles.utility).toMatchObject({
        source: 'environment',
        envVar: envName,
        targets: [{ providerId: 'fake', modelKey: 'gpt-test' }],
      });
    });

    it('saves only the sent roles, and keeps what a partial slot does not name', async () => {
      const inst = await instance();
      const targets = [{ providerId: 'fake', modelKey: 'gpt-test', timeoutMs: 1000 }];
      const res = await inst.put({ roles: { agent: { targets } } });
      expect(res.status).toBe(200);
      expect(((await res.json()) as Loaded).roles.agent).toMatchObject({ source: 'saved', targets, enabled: true });
      expect((await inst.put({ roles: { agent: { enabled: false } } })).status).toBe(200);

      const fresh = await instance();
      const data = await fresh.load();
      expect(data.roles.agent).toMatchObject({ source: 'saved', enabled: false, targets });
      expect(data.roles.utility?.source).toBe('default');
      expect(fresh.config.get('ai.roles.utility')).toBeUndefined();
      expect(inst.audit.rows).toHaveLength(2);
    });

    it('locks a role whose value comes from the environment', async () => {
      const inst = await instance({ [envName]: 'fake::gpt-test' });
      const current = (await inst.load()).roles.utility!;
      // The page sends every role back: an unchanged locked one is left alone.
      const same = await inst.put({
        roles: { utility: { enabled: current.enabled, targets: current.targets, failOpen: current.failOpen } },
      });
      expect(same.status).toBe(200);
      expect(inst.config.get('ai.roles.utility')).toBeUndefined();

      const changed = await inst.put({ roles: { agent: { enabled: false }, utility: { targets: [] } } });
      expect(changed.status).toBe(409);
      expect(((await changed.json()) as { error: string }).error).toBe('role_locked');
      expect(inst.config.get('ai.roles.agent')).toBeUndefined();
      expect(inst.audit.rows).toHaveLength(0);
    });

    it('saves nothing when one sent role is refused', async () => {
      const inst = await instance();
      for (const bad of [
        { nope: { enabled: true } },
        { utility: { enabled: 'yes' } },
        { utility: { targets: [{ modelKey: '' }] } },
        { utility: { targets: [{ modelKey: 'm', timeoutMs: -1 }] } },
      ]) {
        const res = await inst.put({ roles: { agent: { enabled: false }, ...bad } });
        expect(res.status).toBe(400);
      }
      expect((await inst.put({})).status).toBe(400);
      expect(inst.config.get('ai.roles.agent')).toBeUndefined();
    });

    it('refuses with 409 when configuration is locked', async () => {
      const inst = await instance({}, { INFRA_CONFIG_LOCKED: 'true' });
      const res = await inst.put({ roles: { agent: { enabled: false } } });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe('config_locked');
    });
  });
}

describe('codes of the model role refusals', () => {
  // `af-verify` accepts only codes of this list from a running service.
  it('are part of core errorCodes', () => {
    expect(errorCodes).toMatchObject({ unknown_role: { status: 400 }, role_locked: { status: 409 } });
  });
});
