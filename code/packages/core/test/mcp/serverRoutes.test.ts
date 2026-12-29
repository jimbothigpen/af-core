import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createActor, deriveKeyRole, type AuditEntryInput } from '../../src/auth/index.js';
import { coreMigrations, mcpServersMigrations, runAdvisoryMigrations, type DbClient } from '../../src/db/index.js';
import {
  buildMcpServerOpenApiRoutes,
  createMcpHandler,
  createMcpServerRegistry,
  createMcpServerRoutes,
  type McpServerRoutesOptions,
  type McpServerUser,
} from '../../src/mcp/index.js';
import { temporaryDb, type TemporaryDb } from '../../src/testing/db.js';
import { mcpServersApi } from '../../src/ui/mcpServersApi.js';
import { getTestDatabaseUrl } from '../pg/helpers.js';

const BASE = 'http://svc.test/api/mcp-servers';
const ENV = { APP_ENCRYPTION_KEY: 'k'.repeat(48) };
const SECRET = 'Bearer upstream-secret-value';
const MISSING = '00000000-0000-4000-8000-000000000000';

const users: Record<string, McpServerUser> = {
  admin: createActor({ subject: 'root', authMethod: 'api_key', scopes: ['svc:admin'], roles: [deriveKeyRole(['svc:admin'], 'svc')] }),
  alice: { ...createActor({ subject: 'alice', authMethod: 'api_key', roles: ['user'] }), groups: ['research'] },
  bob: { ...createActor({ subject: 'bob', authMethod: 'api_key', roles: ['user'] }), groups: ['sales'] },
  other: createActor({ subject: 'root', tenantId: 't2', roles: ['admin'] }),
  configurer: createActor({ subject: 'ops', authMethod: 'api_key', scopes: ['svc:config:write'], roles: ['user'] }),
  foreign: createActor({ subject: 'else', authMethod: 'api_key', scopes: ['other:admin'], grants: ['other:config:write'], roles: ['user'] }),
};

const authorize: McpServerRoutesOptions['authorize'] = (request) => {
  const key = request.headers.get('authorization')?.replace('Bearer ', '') ?? '';
  return users[key] ?? null;
};

const call = (who: string | null, method: string, path = '', body?: unknown): Request =>
  new Request(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${who}` } : {}) },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });

let fake: Server;
let fakeUrl: string;
let seen: Array<string | undefined> = [];

beforeAll(async () => {
  const handler = createMcpHandler({
    name: 'fake',
    version: '1.0.0',
    authenticate: () => ({ subject: 'x', scopes: ['*'], tenantId: 'default' }),
    tools: [
      { name: 'fake_search', description: 'Search', inputSchema: z.strictObject({}), annotations: { readOnlyHint: true }, handler: () => 'ok' },
      { name: 'fake_write', description: 'Write', inputSchema: z.strictObject({}), annotations: { readOnlyHint: false }, handler: () => 'ok' },
    ],
  });
  fake = createServer((req, res) => {
    void (async () => {
      seen.push(req.headers.authorization);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (req.headers.authorization !== SECRET) {
        res.writeHead(401).end('nope');
        return;
      }
      const reply = await handler(
        new Request(`http://${req.headers.host}${req.url}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
        }),
      );
      res.writeHead(reply.status, Object.fromEntries(reply.headers));
      res.end(Buffer.from(await reply.arrayBuffer()));
    })();
  });
  await new Promise<void>((done) => fake.listen(0, '127.0.0.1', done));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/mcp`;
});

afterAll(() => new Promise<void>((done) => void fake.close(() => done())));

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(`createMcpServerRoutes (${backend})`, () => {
    let db: TemporaryDb;
    let client: DbClient;
    let audit: AuditEntryInput[];

    beforeEach(async () => {
      db = await temporaryDb(backend, {
        databaseUrl: getTestDatabaseUrl(),
        migrations: [...coreMigrations, ...mcpServersMigrations],
      });
      client = db.client;
      audit = [];
      seen = [];
    });
    afterEach(() => db.cleanup());

    function setup(egress: 'public' | 'private' = 'private', extra: Partial<McpServerRoutesOptions> = {}) {
      const registry = createMcpServerRegistry(client, { env: ENV, egress });
      const route = createMcpServerRoutes({ store: registry, authorize, audit: (entry) => void audit.push(entry), onError: () => undefined, ...extra });
      const send = async (who: string | null, method: string, path = '', body?: unknown) => {
        const response = await route(call(who, method, path, body));
        return { status: response.status, body: (await response.json()) as any };
      };
      const add = async (who: string, input: Record<string, unknown> = {}) => {
        const reply = await send(who, 'POST', '', { name: 'Fake', url: fakeUrl, ...input });
        expect(reply.status, JSON.stringify(reply.body)).toBe(201);
        return reply.body;
      };
      const names = async (who: string) => (await send(who, 'GET')).body.items.map((s: any) => s.name).sort();
      const resolved = async (who: string) => (await registry.resolveMcpServers(users[who]!)).map((s) => s.name).sort();
      return { registry, route, send, add, names, resolved };
    }

    async function raw(sql: string): Promise<any[]> {
      return client.backend === 'postgres' ? (await client.pool.query(sql)).rows : client.sqlite.prepare(sql).all();
    }

    it('lets the settings right of the service read and change shared servers', async () => {
      const { send, add } = setup('private', { service: 'svc' });
      const made = await add('configurer', { scope: 'global_optional', enabled: false, authHeaderValue: SECRET, allowedGroups: ['research'] });
      expect(made).toMatchObject({ canEdit: true, url: fakeUrl, hasAuthHeader: true });

      const listed = await send('configurer', 'GET');
      expect(listed.body.items).toEqual([expect.objectContaining({ id: made.id, canEdit: true, allowedGroups: ['research'] })]);
      const changed = await send('configurer', 'PATCH', `/${made.id}`, { name: 'Renamed' });
      expect(changed.status).toBe(200);
      const tested = await send('configurer', 'POST', '/test', { id: made.id });
      expect(tested.body.ok).toBe(true);
      expect(JSON.stringify([made, listed.body, changed.body, tested.body])).not.toContain('upstream-secret-value');
      expect((await send('configurer', 'DELETE', `/${made.id}`)).status).toBe(200);
    });

    it('refuses the admin right of another service when service is set', async () => {
      const { send, add } = setup('private', { service: 'svc' });
      const shared = await add('admin', { scope: 'global_optional', authHeaderValue: SECRET });

      expect((await send('foreign', 'POST', '', { name: 'F', url: fakeUrl, scope: 'global_optional' })).status).toBe(403);
      expect((await send('foreign', 'PATCH', `/${shared.id}`, { name: 'F' })).status).toBe(403);
      expect((await send('foreign', 'POST', '/test', { id: shared.id })).status).toBe(403);
      expect((await send('foreign', 'DELETE', `/${shared.id}`)).status).toBe(403);
      expect((await send('foreign', 'GET')).body.items[0]).toMatchObject({ canEdit: false, url: '', hasAuthHeader: false });
    });

    it('gives the settings right nothing without service', async () => {
      const { send } = setup();
      expect((await send('configurer', 'POST', '', { name: 'F', url: fakeUrl, scope: 'global_optional' })).status).toBe(403);
    });

    it('keeps the auth value encrypted and never gives it out or audits it', async () => {
      const { send, add } = setup();
      const created = await add('alice', { authHeaderValue: SECRET });
      expect(created).toMatchObject({ scope: 'user', authHeaderName: 'Authorization', hasAuthHeader: true, isOwner: true, canEdit: true });
      const [row] = await raw('SELECT encrypted_auth_header_value AS v FROM mcp_client_servers');
      expect(row.v).toMatch(/^enc:v1:/);
      const listed = await send('alice', 'GET');
      const patched = await send('alice', 'PATCH', `/${created.id}`, { name: 'Renamed' });
      expect(patched.body).toMatchObject({ name: 'Renamed', hasAuthHeader: true });
      expect((await send('alice', 'DELETE', `/${created.id}`)).body).toEqual({ id: created.id, deleted: true });
      expect(audit.map((a) => a.action)).toEqual(['mcp_server.create', 'mcp_server.update', 'mcp_server.delete']);
      expect(JSON.stringify([created, listed.body, patched.body, audit])).not.toContain('upstream-secret');
    });

    it('separates own and shared servers, groups and tenants', async () => {
      const { send, add, names, resolved } = setup();
      const own = await add('alice', { name: 'alice-own' });
      await add('bob', { name: 'bob-own', scope: 'user' });
      const required = await add('admin', { name: 'required', scope: 'global_required', authHeaderValue: SECRET });
      const grouped = await add('admin', { name: 'research-only', scope: 'global_optional', allowedGroups: ['research'], defaultEnabled: false });
      await add('admin', { name: 'off', scope: 'global_optional', enabled: false });

      expect(await names('alice')).toEqual(['alice-own', 'required', 'research-only']);
      expect(await names('bob')).toEqual(['bob-own', 'required']);
      expect(await names('admin')).toEqual(['off', 'required', 'research-only']);
      expect(await names('other')).toEqual([]);
      expect(await resolved('alice')).toEqual(['alice-own', 'required', 'research-only']);
      expect(await resolved('bob')).toEqual(['bob-own', 'required']);
      expect(await resolved('other')).toEqual([]);

      const shared = (await send('alice', 'GET')).body.items.find((s: any) => s.id === required.id);
      expect(shared).toMatchObject({ url: '', authHeaderName: '', hasAuthHeader: false, canEdit: false, isOwner: false, allowedGroups: [], effectiveDefault: true });

      expect((await send('alice', 'PATCH', `/${required.id}`, { name: 'x' })).status).toBe(403);
      expect((await send('alice', 'DELETE', `/${required.id}`)).status).toBe(403);
      expect((await send('alice', 'POST', '', { name: 'x', url: fakeUrl, scope: 'global_optional' })).status).toBe(403);
      expect((await send('alice', 'PATCH', `/${own.id}`, { scope: 'global_required' })).status).toBe(403);
      // Another user's own server does not exist for anyone else, admins included.
      for (const who of ['bob', 'admin', 'other']) {
        expect((await send(who, 'PATCH', `/${own.id}`, { name: 'x' })).status).toBe(404);
        expect((await send(who, 'DELETE', `/${own.id}`)).status).toBe(404);
        expect((await send(who, 'POST', '/test', { id: own.id })).status).toBe(404);
      }
      expect((await send('bob', 'PATCH', `/${grouped.id}`, { userDefaultEnabled: true })).status).toBe(404);
      expect((await send('alice', 'POST', '/test', { id: required.id })).status).toBe(403);
    });

    it("keeps a user's own choice apart from the server's default", async () => {
      const { send, add, registry } = setup();
      const server = await add('admin', { name: 'optional', scope: 'global_optional', defaultEnabled: false });
      const required = await add('admin', { name: 'required', scope: 'global_required' });
      const chosen = await send('alice', 'PATCH', `/${server.id}`, { userDefaultEnabled: true });
      expect(chosen.body).toMatchObject({ defaultEnabled: false, userDefaultEnabled: true, effectiveDefault: true });
      expect(await raw('SELECT subject FROM mcp_client_server_choices')).toEqual([{ subject: 'alice' }]);
      expect((await send('admin', 'GET')).body.items.find((s: any) => s.id === server.id).userDefaultEnabled).toBeNull();
      const session = await registry.resolveMcpServers(users.alice!);
      expect(session.find((s) => s.id === server.id)).toMatchObject({ required: false, effectiveDefault: true });
      expect(session.find((s) => s.id === required.id)).toMatchObject({ required: true, effectiveDefault: true });
      const cleared = await send('alice', 'PATCH', `/${server.id}`, { userDefaultEnabled: null });
      expect(cleared.body).toMatchObject({ userDefaultEnabled: null, effectiveDefault: false });
      expect((await send('alice', 'PATCH', `/${required.id}`, { userDefaultEnabled: false })).status).toBe(400);
      await send('alice', 'PATCH', `/${server.id}`, { userDefaultEnabled: true });
      await send('admin', 'DELETE', `/${server.id}`);
      expect(await raw('SELECT subject FROM mcp_client_server_choices')).toEqual([]);
    });

    it('tests a connection and lets a session call only the allowed tools', async () => {
      const { send, add, registry } = setup();
      const inline = await send('alice', 'POST', '/test', { name: '', url: fakeUrl, authHeaderValue: SECRET });
      expect(inline.body).toMatchObject({
        ok: true,
        tools: [
          { name: 'fake_search', description: 'Search', isReadOnly: true },
          { name: 'fake_write', description: 'Write', isReadOnly: false },
        ],
      });
      const server = await add('alice', { authHeaderValue: SECRET, allowedTools: ['fake_search'] });
      expect((await send('alice', 'POST', '/test', { id: server.id })).body.ok).toBe(true);
      expect(seen.every((value) => value === SECRET)).toBe(true);
      const wrong = await send('alice', 'POST', '/test', { url: fakeUrl, authHeaderValue: 'Bearer wrong' });
      expect(wrong).toMatchObject({ status: 200, body: { ok: false, tools: [] } });
      expect(wrong.body.message).toContain('401');

      const [session] = await registry.resolveMcpServers(users.alice!);
      expect((await session!.client.listTools()).tools.map((t) => t.name)).toEqual(['fake_search']);
      await expect(session!.client.callTool({ name: 'fake_search', arguments: {} })).resolves.toBeDefined();
      await expect(session!.client.callTool({ name: 'fake_write', arguments: {} })).rejects.toThrow(/not allowed/);
    });

    it('does not send a stored auth value to a new origin', async () => {
      const { send, add } = setup();
      const server = await add('alice', { authHeaderValue: SECRET });
      const moved = await send('alice', 'PATCH', `/${server.id}`, { url: 'http://127.0.0.2:9/mcp' });
      expect(moved.status).toBe(400);
      const again = await send('alice', 'PATCH', `/${server.id}`, { url: 'http://127.0.0.2:9/mcp', authHeaderValue: 'Bearer new' });
      expect(again.status).toBe(200);
      const cleared = await send('alice', 'PATCH', `/${server.id}`, { authHeaderValue: '' });
      expect(cleared.body.hasAuthHeader).toBe(false);
    });

    it('refuses a private address unless the deployment allows it', async () => {
      const allowed = setup('private');
      const server = await allowed.add('alice', { authHeaderValue: SECRET });
      const { send, registry } = setup('public');
      const created = await send('alice', 'POST', '', { name: 'x', url: fakeUrl });
      expect(created).toMatchObject({ status: 400, body: { error: 'blocked_address' } });
      for (const body of [{ url: fakeUrl }, { id: server.id }]) {
        expect(await send('alice', 'POST', '/test', body)).toMatchObject({ status: 400, body: { error: 'blocked_address' } });
      }
      const [session] = await registry.resolveMcpServers(users.alice!);
      await expect(session!.client.listTools()).rejects.toThrow(/private or reserved/);
      expect(seen).toEqual([]);
    });

    it('refuses bad requests through apiError and writes nothing', async () => {
      const { send, route } = setup();
      expect(await send(null, 'GET')).toMatchObject({ status: 401, body: { error: 'unauthorized' } });
      const bad: unknown[] = [
        '{', [], { url: fakeUrl }, { name: 'x' }, { name: 'x', url: 'file:///etc/passwd' },
        { name: 'x', url: 'http://user:pw@127.0.0.1/' }, { name: 'x', url: fakeUrl, extra: 1 },
        { name: 'x', url: fakeUrl, authHeaderName: 'Host', authHeaderValue: 'y' },
        { name: 'x', url: fakeUrl, authHeaderValue: 'a\r\nb: c' },
        { name: 'x', url: fakeUrl, timeoutMs: 10 ** 9 }, { name: 'x', url: fakeUrl, allowedTools: 'all' },
      ];
      for (const body of bad) {
        expect((await send('alice', 'POST', '', body)).status, JSON.stringify(body)).toBe(400);
      }
      expect((await send('alice', 'POST', '', { name: 'x'.repeat(100_000), url: fakeUrl })).status).toBe(413);
      expect((await send('alice', 'PATCH', `/${MISSING}`, { name: 'x' })).status).toBe(404);
      expect((await send('alice', 'DELETE', '/not-a-uuid')).status).toBe(404);
      expect((await send('alice', 'PUT')).status).toBe(405);
      const crossSite = call('alice', 'POST', '', { name: 'x', url: fakeUrl });
      crossSite.headers.set('cookie', 'session=1');
      crossSite.headers.set('origin', 'http://evil.test');
      expect((await route(crossSite)).status).toBe(403);
      expect(await raw('SELECT id FROM mcp_client_servers')).toEqual([]);
      expect(audit).toEqual([]);
    });

    it('reports usedBy in GET /api/mcp-servers, empty by default', async () => {
      const plain = setup();
      await plain.add('alice');
      expect((await plain.send('alice', 'GET')).body.usedBy).toEqual([]);
      const named = setup('private', { usedBy: ['research agent', 'notes function'] });
      expect((await named.send('alice', 'GET')).body.usedBy).toEqual(['research agent', 'notes function']);
      expect((await named.send('alice', 'GET', '?limit=1')).body.usedBy).toEqual(['research agent', 'notes function']);
    });

    it('serves the panel client', async () => {
      const { route } = setup('private', { usedBy: ['research agent'] });
      const original = globalThis.fetch;
      globalThis.fetch = ((input: string, init: RequestInit) =>
        route(new Request(new URL(input, BASE), { ...init, headers: { ...(init.headers as object), authorization: 'Bearer alice' } }))) as typeof fetch;
      try {
        const api = mcpServersApi();
        await api.create({ name: 'Mine', url: fakeUrl, authHeaderValue: SECRET });
        const [server] = await api.list();
        expect(api.getUsedBy?.()).toEqual(['research agent']);
        await api.update(server!.id, { name: 'Ours' });
        expect((await api.list())[0]!.name).toBe('Ours');
        await api.remove(server!.id);
        expect(await api.list()).toEqual([]);
        await expect(api.remove(server!.id)).rejects.toThrow(/not found/i);
      } finally {
        globalThis.fetch = original;
      }
    });
  });

  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(`mcpServersMigrations over a legacy table (${backend})`, () => {
    let db: TemporaryDb;
    beforeEach(async () => {
      db = await temporaryDb(backend, { databaseUrl: getTestDatabaseUrl(), migrations: coreMigrations });
    });
    afterEach(() => db.cleanup());

    const run = async (sql: string) => {
      if (db.client.backend === 'postgres') await db.client.pool.query(sql);
      else db.client.sqlite.exec(sql);
    };

    async function legacy(id: string) {
      const c = backend === 'sqlite'
        ? ['authHeaderName', 'authHeaderEnc', 'allowedTools', 'allowedGroups', 'timeoutMs', 'ownerUserId', 'defaultEnabled', 'createdAt', 'updatedAt']
        : ['auth_header_name', 'auth_header_enc', 'allowed_tools', 'allowed_groups', 'timeout_ms', 'owner_user_id', 'default_enabled', 'created_at', 'updated_at'];
      const flag = backend === 'sqlite' ? 'integer' : 'boolean';
      const list = backend === 'sqlite' ? 'text' : 'jsonb';
      await run(`CREATE TABLE mcp_client_servers (id text PRIMARY KEY, name text NOT NULL, url text NOT NULL, enabled ${flag} NOT NULL,
        ${c[0]} text NOT NULL, ${c[1]} text, ${c[2]} ${list} NOT NULL, ${c[3]} ${list} NOT NULL, ${c[4]} integer NOT NULL,
        scope text NOT NULL, ${c[5]} text, ${c[6]} ${flag} NOT NULL, ${c[7]} text NOT NULL, ${c[8]} text NOT NULL,
        tenant_id text NOT NULL DEFAULT 'default')`);
      const yes = backend === 'sqlite' ? '1' : 'true';
      await run(`INSERT INTO mcp_client_servers VALUES ('${id}', 'Old', 'https://mcp.example.com/', ${yes}, 'X-Key', 'enc:v1:a:b:c',
        '["t"]', '["g"]', 5000, 'global_optional', NULL, ${yes}, '2026-01-02T03:04:05.000Z', '2026-01-02T03:04:05.000Z', 'default')`);
    }

    it('keeps the rows and moves the choices out of the user preferences', async () => {
      const id = '11111111-1111-4111-8111-111111111111';
      const user = '22222222-2222-4222-8222-222222222222';
      await legacy(id);
      const now = backend === 'sqlite' ? '0' : 'now()';
      await run(`INSERT INTO users (id, email, role, preferences, created_at, updated_at)
        VALUES ('${user}', 'u@example.com', 'user', '{"mcpDefaultServerIds":{"${id}":false,"gone":true}}', ${now}, ${now})`);
      await runAdvisoryMigrations(db.client, { migrations: [...coreMigrations, ...mcpServersMigrations], env: {} });
      const registry = createMcpServerRegistry(db.client, { env: ENV });
      expect(await registry.list('default')).toMatchObject([
        { id, name: 'Old', enabled: true, scope: 'global_optional', defaultEnabled: true, authHeaderName: 'X-Key',
          encryptedAuthHeaderValue: 'enc:v1:a:b:c', allowedTools: ['t'], allowedGroups: ['g'], timeoutMs: 5000 },
      ]);
      expect([...(await registry.choices('default', user))]).toEqual([[id, false]]);
    });

    it('stops before changing anything when an id does not fit', async () => {
      await legacy('mcp-1');
      const migrate = runAdvisoryMigrations(db.client, { migrations: [...coreMigrations, ...mcpServersMigrations], env: {} });
      if (backend === 'postgres') await expect(migrate).rejects.toThrow(/mcp_client_servers\.id/);
      else await expect(migrate).resolves.toBeDefined();
    });
  });
}

describe('buildMcpServerOpenApiRoutes', () => {
  it('describes every address', () => {
    expect(buildMcpServerOpenApiRoutes().map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /api/mcp-servers',
      'POST /api/mcp-servers',
      'POST /api/mcp-servers/test',
      'PATCH /api/mcp-servers/{id}',
      'DELETE /api/mcp-servers/{id}',
    ]);
  });
});
