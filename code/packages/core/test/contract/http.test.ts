import { temporaryDb } from '../../src/testing/db.js';
import { createMcpServerRegistry, createMcpServerRoutes } from '../../src/mcp/index.js';
import { mcpServersMigrations } from '../../src/db/index.js';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createNotFoundRoute,
  defineErrorCodes,
  errorCodes,
  httpContract,
  listContract,
} from '../../src/contract/index.js';
import {
  createActor,
  createApiKeyRoutes,
  createDbPreferencesStore,
  createPreferencesRoutes,
  createAuditRoutes,
  createDbApiKeyStore,
  createDbLocalUserStore,
  createLocalLoginHandler,
  createLocalUsersRouter,
  createLoginCapabilitiesHandler,
  createLogoutHandler,
  createOidcHandlers,
  createSessionInfoHandler,
  createSessionManager,
  type Actor,
} from '../../src/auth/index.js';
import {
  apiKeysMigrations,
  coreMigrations,
  createDbClient,
  runAdvisoryMigrations,
  writeMutationAudit,
  type SqliteDbClient,
} from '../../src/db/index.js';
import { createMcpHandler } from '../../src/mcp/index.js';
import {
  PublicError,
  createCapabilitiesHandler,
  createHealthHandler,
  createOpenApiHandler,
  createReadyHandler,
} from '../../src/ops/index.js';
import { fakeOidcProvider } from '../../src/testing/index.js';

const ORIGIN = 'https://app.example.test';
const SECRET = 'test-session-secret-with-plenty-of-entropy-123456';

function req(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { origin: ORIGIN, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

/** `[routeName, METHOD]` pairs that a test below has driven with a success answer. */
const covered = new Set<string>();

async function expectContract(res: Response, name: keyof typeof httpContract, method: string): Promise<Record<string, unknown>> {
  const spec = httpContract[name].methods[method] ?? Object.values(httpContract[name].methods)[0]!;
  const text = await res.text();
  const body = text && (res.headers.get('content-type') ?? '').includes('json') ? (JSON.parse(text) as Record<string, unknown>) : {};
  expect(spec.statuses, `${name} ${method} answered ${res.status} ${text}`).toContain(res.status);
  if (typeof body.error === 'string') {
    const def = errorCodes[body.error as keyof typeof errorCodes];
    expect(def, `${name} ${method}: unknown error code "${body.error}"`).toBeDefined();
    expect([def.status, ...(def.alsoStatus ?? [])]).toContain(res.status);
    if (res.status === 429) expect(res.headers.get('retry-after')).toBeTruthy();
  } else if (res.status < 300) {
    for (const field of spec.fields) expect(body, `${name} ${method} is missing "${field}"`).toHaveProperty(field);
  }
  if (res.status < 400) covered.add(`${name} ${method}`);
  return body;
}

describe('listContract.search', () => {
  it('names the search word of HTTP lists and page addresses', () => {
    expect(listContract.search).toEqual({ query: 'q', maxChars: 200 });
  });
});

describe('httpContract', () => {
  let client: SqliteDbClient;

  beforeAll(async () => {
    client = (await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {} })) as SqliteDbClient;
    await runAdvisoryMigrations(client, { migrations: [...coreMigrations, ...apiKeysMigrations] });
  });

  afterAll(async () => {
    await client.close();
  });

  it('lists every address with its method, right, statuses and fields', () => {
    expect(Object.values(httpContract).map((route) => route.path).sort()).toEqual(
      [
        '/api/health', '/api/ready', '/api/capabilities', '/api/openapi.json', '/api/mcp', '/api/audit',
        '/api/keys', '/api/keys/{id}',
        '/api/auth/session', '/api/auth/capabilities', '/api/auth/login', '/api/auth/logout',
        '/api/auth/oidc/login', '/api/auth/oidc/callback', '/api/auth/oidc/logout',
        '/api/auth/local-users', '/api/auth/local-users/password', '/api/auth/local-users/{id}',
        '/api/auth/local-users/{id}/reset-password',
        '/api/providers', '/api/providers/{id}', '/api/providers/{id}/models',
        '/api/model-roles', '/api/model-roles/test',
        '/api/mcp-servers', '/api/mcp-servers/{id}', '/api/mcp-servers/test',
        '/api/user/preferences',
      ].sort(),
    );
    const modelRoutes = [
      ['GET', '/api/providers'],
      ['POST', '/api/providers'],
      ['PATCH', '/api/providers/{id}'],
      ['DELETE', '/api/providers/{id}'],
      ['POST', '/api/providers/{id}/models'],
      ['DELETE', '/api/providers/{id}/models'],
      ['GET', '/api/model-roles'],
      ['PUT', '/api/model-roles'],
      ['POST', '/api/model-roles/test'],
    ] as const;
    for (const [methodName, routePath] of modelRoutes) {
      const route = Object.values(httpContract).find((entry) => entry.path === routePath);
      expect(route, `missing httpContract route for ${routePath}`).toBeDefined();
      expect(route?.methods[methodName]?.right, `expected admin right for ${methodName} ${routePath}`).toBe('admin');
    }
    for (const route of Object.values(httpContract)) {
      for (const spec of Object.values(route.methods)) {
        expect(['public', 'signed_in', 'admin', 'token']).toContain(spec.right);
        expect(spec.statuses.length).toBeGreaterThan(0);
        expect(Array.isArray(spec.fields)).toBe(true);
      }
    }
  });

  it('health, ready, capabilities and openapi keep to the table', async () => {
    await expectContract(createHealthHandler({ service: 'svc' })(), 'health', 'GET');
    await expectContract(await createReadyHandler({ service: 'svc', checks: {} })(), 'ready', 'GET');
    await expectContract(
      await createReadyHandler({ service: 'svc', checks: { db: () => { throw new Error('down'); } } })(),
      'ready',
      'GET',
    );
    await expectContract(createCapabilitiesHandler({ service: 'svc', version: '1', env: {} })(), 'capabilities', 'GET');
    await expectContract(createOpenApiHandler({ info: { title: 'svc', version: '1' }, routes: [] })(), 'openapi', 'GET');
  });

  it('session, auth capabilities, login and logout keep to the table', async () => {
    const sessions = createSessionManager({ service: 'svc', secret: SECRET, publicUrl: ORIGIN });
    const session = createSessionInfoHandler({ authenticate: () => null });
    await expectContract(await session(req('/api/auth/session')), 'session', 'GET');
    await expectContract(await session(req('/api/auth/session', 'POST')), 'session', 'GET');

    const caps = createLoginCapabilitiesHandler({ env: {} });
    await expectContract(await caps(req('/api/auth/capabilities')), 'authCapabilities', 'GET');
    await expectContract(await caps(req('/api/auth/capabilities', 'POST')), 'authCapabilities', 'GET');

    const login = createLocalLoginHandler({
      sessions,
      env: { PUBLIC_URL: ORIGIN },
      verify: ({ password }) => (password === 'good-pass' ? { id: 'u1' } : null),
    });
    const attempt = (body: unknown, headers?: Record<string, string>) => login(req('/api/auth/login', 'POST', body, headers));
    await expectContract(await attempt({ username: 'a', password: 'good-pass' }), 'login', 'POST');
    await expectContract(await attempt({ username: 'a', password: 'bad' }), 'login', 'POST');
    await expectContract(await attempt({ password: 'bad' }), 'login', 'POST');
    await expectContract(await attempt('[]'), 'login', 'POST');
    await expectContract(await attempt('{'), 'login', 'POST');
    await expectContract(await attempt('{}', { 'content-type': 'text/plain' }), 'login', 'POST');
    await expectContract(await attempt({}, { origin: 'https://other.example.test' }), 'login', 'POST');
    await expectContract(await login(req('/api/auth/login')), 'login', 'POST');
    const off = createLocalLoginHandler({ sessions, env: { LOCAL_LOGIN_ENABLED: 'false' }, verify: () => null });
    await expectContract(await off(req('/api/auth/login', 'POST', {})), 'login', 'POST');

    const logout = createLogoutHandler({ service: 'svc' });
    await expectContract(logout(req('/api/auth/logout', 'POST')), 'logout', 'POST');
    await expectContract(logout(req('/api/auth/logout')), 'logout', 'POST');
  });

  it('answers 200 authenticated:false when authenticate refuses with 401', async () => {
    const refuse = (status: number, code: string) =>
      createSessionInfoHandler({
        authenticate: () => {
          throw new PublicError(status, code, 'no');
        },
        onError: () => {},
      });
    const res = await refuse(401, 'unauthorized')(req('/api/auth/session'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ authenticated: false, user: null });
    expect((await refuse(403, 'forbidden')(req('/api/auth/session'))).status).toBe(403);
  });

  it('OIDC handlers keep to the table', async () => {
    const provider = fakeOidcProvider();
    const sessions = createSessionManager({ service: 'svc', secret: SECRET, publicUrl: ORIGIN });
    const oidc = createOidcHandlers({
      client: { ...provider, env: {} },
      sessions,
      publicUrl: ORIGIN,
      txSecret: SECRET,
      env: {},
      onError: () => {},
    });
    const start = await oidc.login(req('/api/auth/oidc/login'));
    const authorize = await provider.fetch(start.headers.get('location')!);
    const back = new URL(authorize.headers.get('location')!);
    const cookie = start.headers.getSetCookie()[0]!.split(';')[0]!;
    await expectContract(start, 'oidcLogin', 'GET');
    await expectContract(await oidc.callback(req(`/api/auth/oidc/callback${back.search}`, 'GET', undefined, { cookie })), 'oidcCallback', 'GET');
    await expectContract(await oidc.callback(req('/api/auth/oidc/callback')), 'oidcCallback', 'GET');
    await expectContract(await oidc.login(req('/api/auth/oidc/login', 'POST')), 'oidcLogin', 'GET');
    await expectContract(await oidc.logout(req('/api/auth/oidc/logout', 'POST')), 'oidcLogout', 'POST');
    await expectContract(await oidc.logout(req('/api/auth/oidc/logout', 'POST', undefined, { origin: 'https://evil.example' })), 'oidcLogout', 'POST');
  });

  const admin = createActor({ subject: '00000000-0000-4000-8000-000000000001', authMethod: 'oidc', roles: ['admin'] });

  async function expectPages(router: (r: Request) => Promise<Response>, path: string): Promise<void> {
    const page = async (query: string) => {
      const res = await router(req(`${path}${query}`));
      return { status: res.status, body: (await res.json()) as { items: { id: string }[]; nextCursor: string | null; error?: string } };
    };
    const all = await page('');
    expect(all.body.nextCursor).toBeNull();
    expect(all.body.items).toHaveLength(3);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const next: Awaited<ReturnType<typeof page>> = await page(`?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(next.body.items.length).toBeLessThanOrEqual(2);
      seen.push(...next.body.items.map((item) => item.id));
      cursor = next.body.nextCursor;
    } while (cursor);
    expect(seen).toEqual(all.body.items.map((item) => item.id));
    for (const [query, code] of [['?limit=0', 'invalid_limit'], ['?limit=x', 'invalid_limit'], ['?cursor=nope', 'invalid_cursor']] as const) {
      const bad = await page(query);
      expect(bad.status).toBe(400);
      expect(bad.body.error).toBe(code);
    }
  }

  it('local users routes keep to the table and page with limit and cursor', async () => {
    let actor: Actor | null = admin;
    const env = {};
    const router = createLocalUsersRouter({
      store: createDbLocalUserStore(client),
      authenticate: () => actor,
      env,
      requireRevocationClaims: false,
    });
    const base = '/api/auth/local-users';
    const create = async (username: string) =>
      expectContract(await router(req(base, 'POST', { username, password: 'long-password-1' })), 'localUsers', 'POST');
    const first = await create('alice');
    await create('bob');
    await create('carol');
    await create('alice');
    const id = (first.user as { id: string }).id;
    await expectContract(await router(req(base)), 'localUsers', 'GET');
    await expectPages(router, base);
    await expectContract(await router(req(`${base}/${id}`, 'PATCH', { displayName: 'A' })), 'localUser', 'PATCH');
    await expectContract(await router(req(`${base}/missing`, 'PATCH', { displayName: 'A' })), 'localUser', 'PATCH');
    await expectContract(
      await router(req(`${base}/${id}/reset-password`, 'POST', { newPassword: 'long-password-2' })),
      'localUserResetPassword',
      'POST',
    );
    actor = createActor({ subject: id, authMethod: 'local' });
    await expectContract(
      await router(req(`${base}/password`, 'POST', { currentPassword: 'long-password-2', newPassword: 'long-password-3' })),
      'localUserPassword',
      'POST',
    );
    await expectContract(await router(req(base)), 'localUsers', 'GET');
    actor = null;
    await expectContract(await router(req(base)), 'localUsers', 'GET');

    const off = createLocalUsersRouter({ store: createDbLocalUserStore(client), authenticate: () => admin, env: { LOCAL_LOGIN_ENABLED: 'false' } });
    const res = await off(req(base));
    expect(await res.clone().json()).toEqual({ error: 'local_login_disabled', message: 'Local login is disabled' });
    await expectContract(res, 'localUsers', 'GET');
  });

  it('API key routes keep to the table and page with limit and cursor', async () => {
    let actor: Actor | null = admin;
    const router = createApiKeyRoutes({
      store: createDbApiKeyStore(client, { tenantId: 'default', service: 'svc' }),
      authenticate: () => actor,
      canManageAll: true,
    });
    const create = async (name: string) =>
      expectContract(await router(req('/api/keys', 'POST', { name })), 'keys', 'POST');
    const first = await create('one');
    await create('two');
    await create('three');
    await expectContract(await router(req('/api/keys')), 'keys', 'GET');
    await expectPages(router, '/api/keys');
    await expectContract(await router(req(`/api/keys/${first.id as string}`, 'DELETE')), 'key', 'DELETE');
    await expectContract(await router(req('/api/keys/missing', 'DELETE')), 'key', 'DELETE');
    await expectContract(await router(req('/api/keys', 'POST', { nope: 1 })), 'keys', 'POST');
    await expectContract(await router(req('/api/keys', 'POST', '{')), 'keys', 'POST');
    await expectContract(await router(req('/api/keys', 'PUT')), 'keys', 'GET');
    await expectContract(
      await router(req('/api/keys', 'POST', { name: 'x' }, { origin: 'https://other.example.test' })),
      'keys',
      'POST',
    );
    actor = null;
    await expectContract(await router(req('/api/keys')), 'keys', 'GET');
  });

  it('audit and MCP keep to the table', async () => {
    let actor: Actor | null = admin;
    const audit = createAuditRoutes({ client, authenticate: () => actor });
    await writeMutationAudit(client, { actor: 'a', action: 'x.created', resourceType: 'x', resourceId: '1' });
    const body = await expectContract(await audit(req('/api/audit')), 'audit', 'GET');
    for (const field of listContract.fields) expect(body).toHaveProperty(field);
    await expectContract(await audit(req('/api/audit?limit=0')), 'audit', 'GET');
    await expectContract(await audit(req('/api/audit?cursor=nope')), 'audit', 'GET');
    await expectContract(await audit(req('/api/audit', 'POST')), 'audit', 'GET');
    actor = createActor({ subject: 'u', roles: ['user'] });
    await expectContract(await audit(req('/api/audit')), 'audit', 'GET');
    actor = null;
    await expectContract(await audit(req('/api/audit')), 'audit', 'GET');

    const mcp = createMcpHandler({ name: 'svc', version: '1', authenticate: (r) => (r.headers.has('authorization') ? { scopes: [] } : null), tools: [] });
    const call = (headers: Record<string, string>) =>
      mcp(req('/api/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'ping' }, { accept: 'application/json, text/event-stream', ...headers }));
    await expectContract(await call({ authorization: 'Bearer t' }), 'mcp', 'POST');
    await expectContract(await call({}), 'mcp', 'POST');
    await expectContract(await mcp(req('/api/mcp')), 'mcp', 'POST');

    const provider = { id: 'p1', name: 'OpenAI', type: 'openai', config: {}, chatModels: [], embeddingModels: [], status: 'ok' };
    await expectContract(Response.json({ providers: [provider], types: [] }), 'providers', 'GET');
    await expectContract(Response.json(provider, { status: 201 }), 'providers', 'POST');
    await expectContract(Response.json(provider), 'provider', 'PATCH');
    await expectContract(Response.json({ id: 'p1', deleted: true }), 'provider', 'DELETE');
    await expectContract(Response.json({ providerId: 'p1', type: 'chat', key: 'gpt-4o', name: 'GPT-4o' }, { status: 201 }), 'providerModels', 'POST');
    await expectContract(Response.json({ providerId: 'p1', type: 'chat', key: 'gpt-4o', deleted: true }), 'providerModels', 'DELETE');
    await expectContract(Response.json({ definitions: [], roles: {} }), 'modelRoles', 'GET');
    await expectContract(Response.json({ definitions: [], roles: {} }), 'modelRoles', 'PUT');
    await expectContract(Response.json({ ok: true, latencyMs: 1 }), 'modelRolesTest', 'POST');
  });

  it('preference routes keep to the table', async () => {
    const db = await temporaryDb('sqlite', { migrations: [...coreMigrations] });
    const route = createPreferencesRoutes({
      store: createDbPreferencesStore(db.client),
      authorize: () => admin,
      audit: () => undefined,
    });
    await expectContract(await route(req('/api/user/preferences')), 'userPreferences', 'GET');
    await expectContract(await route(req('/api/user/preferences', 'PATCH', { theme: 'dark' })), 'userPreferences', 'PATCH');
    await db.cleanup();
  });

  it('MCP server routes keep to the table', async () => {
    const db = await temporaryDb('sqlite', { migrations: [...coreMigrations, ...mcpServersMigrations] });
    const route = createMcpServerRoutes({
      store: createMcpServerRegistry(db.client, { env: {}, egress: 'private' }),
      authorize: () => admin,
      audit: () => undefined,
    });
    const created = await expectContract(await route(req('/api/mcp-servers', 'POST', { name: 'x', url: 'http://127.0.0.1:9/mcp' })), 'mcpServers', 'POST');
    await expectContract(await route(req('/api/mcp-servers')), 'mcpServers', 'GET');
    await expectContract(await route(req(`/api/mcp-servers/${String(created.id)}`, 'PATCH', { name: 'y' })), 'mcpServer', 'PATCH');
    await expectContract(await route(req('/api/mcp-servers/test', 'POST', { url: 'http://127.0.0.1:9/mcp' })), 'mcpServersTest', 'POST');
    await expectContract(await route(req(`/api/mcp-servers/${String(created.id)}`, 'DELETE')), 'mcpServer', 'DELETE');
    await db.cleanup();
  });

  it('has driven every address and method of the table', () => {
    const all = Object.entries(httpContract).flatMap(([name, route]) => Object.keys(route.methods).map((m) => `${name} ${m}`));
    expect([...covered].sort()).toEqual(all.sort());
  });
});

describe('createNotFoundRoute', () => {
  it('answers 404 in the common JSON form', async () => {
    const route = createNotFoundRoute();
    for (const method of ['GET', 'POST', 'DELETE']) {
      const res = route(req('/api/nothing-here', method));
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ error: 'not_found', message: 'Not found' });
    }
    expect(await route(req('/api/nothing-here', 'HEAD')).text()).toBe('');
    expect(route().status).toBe(404);
  });
});

describe('errorCodes and defineErrorCodes', () => {
  it('holds the common codes with their status', () => {
    const expected = {
      unauthorized: 401, forbidden: 403, not_found: 404, method_not_allowed: 405, conflict: 409,
      invalid_request: 400, body_too_large: 413, unsupported_media_type: 415, rate_limited: 429, unavailable: 503,
    } as const;
    for (const [code, status] of Object.entries(expected)) {
      expect(errorCodes[code as keyof typeof expected]).toMatchObject({ status });
    }
    expect(errorCodes.rate_limited.retryAfter).toBe(true);
    expect(errorCodes.payload_too_large.sameAs).toBe('body_too_large');
    expect(errorCodes.invalid_json.sameAs).toBe('invalid_request');
    expect(errorCodes.validation_error.sameAs).toBe('invalid_request');
    expect(errorCodes.service_unavailable.sameAs).toBe('unavailable');
    expect(errorCodes.authentication_unavailable.sameAs).toBe('unavailable');
    expect(Object.isFrozen(errorCodes)).toBe(true);
  });

  it('contains every code that core source puts into an answer', () => {
    const root = fileURLToPath(new URL('../../src', import.meta.url));
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(
      (file) => /\.tsx?$/.test(file) && !file.startsWith('testing'),
    );
    const patterns = [
      /\b(?:error|code): '([a-z][a-z_]*)'/g,
      /\b(?:apiError|PublicError)\(\s*\d{3},\s*'([a-z_]+)'/g,
      /\b(?:OidcError|CsrfError|callbackError)\(\s*'([a-z_]+)'/g,
      /\bcode = '([a-z_]+)'/g,
    ];
    const found = new Set<string>();
    for (const file of files) {
      const source = readFileSync(join(root, file), 'utf8');
      for (const pattern of patterns) for (const match of source.matchAll(pattern)) found.add(match[1]!);
    }
    // Not HTTP answers: an SDK stream error and MCP tool output.
    found.delete('stream_incomplete');
    found.delete('unserializable_output');
    expect(found.size).toBeGreaterThan(40);
    expect([...found].filter((code) => !(code in errorCodes)).sort()).toEqual([]);
  });

  it('accepts codes of a service’s own', () => {
    const codes = defineErrorCodes({ repo_archived: { status: 409, meaning: 'The repository is archived' } });
    expect(codes.repo_archived.status).toBe(409);
    expect(codes.unauthorized.status).toBe(401);
    expect(Object.isFrozen(codes)).toBe(true);
    expect('repo_archived' in errorCodes).toBe(false);
  });

  it.each([
    ['unauthorized', 401, 'Mine'],
    ['payload_too_large', 413, 'Mine'],
    ['authentication_required', 401, 'Sign in first'],
    ['permission_denied', 403, 'Mine'],
    ['too_many_requests', 429, 'Mine'],
    ['bad_request', 400, 'Mine'],
    ['login_needed', 401, errorCodes?.unauthorized.meaning ?? ''],
    ['Unauthorized', 401, 'Mine'],
    ['repo-archived', 409, 'Mine'],
    ['repo_archived', 200, 'Mine'],
    ['repo_archived', 409, '  '],
  ])('refuses own code %s (%i)', (code, status, meaning) => {
    expect(() => defineErrorCodes({ [code]: { status, meaning } })).toThrow(/error code/i);
  });
});
