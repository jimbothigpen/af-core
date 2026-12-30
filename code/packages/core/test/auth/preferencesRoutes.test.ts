import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  authenticateApiKey,
  buildPreferencesOpenApiRoutes,
  createActor,
  createDbApiKeyStore,
  createDbPreferencesStore,
  createInMemoryAuditStore,
  createPreferencesRoutes,
  type Actor,
  type PreferencesRoutesOptions,
} from '../../src/auth/index.js';
import {
  apiKeysMigrations,
  coreMigrations,
  localUsersMigrations,
  runAdvisoryMigrations,
  type DbBackend,
  type DbClient,
} from '../../src/db/index.js';
import { temporaryDb, type TemporaryDb } from '../../src/testing/index.js';

const LOCAL_ID = '00000000-0000-4000-8000-000000000001';
const URL_ = 'http://localhost/api/user/preferences';

async function sql(client: DbClient, text: string): Promise<Record<string, unknown>[]> {
  if (client.backend === 'postgres') return (await client.pool.query(text)).rows;
  const statement = client.sqlite.prepare(text);
  if (statement.reader) return statement.all() as Record<string, unknown>[];
  statement.run();
  return [];
}

const json = (value: unknown): unknown => (typeof value === 'string' ? JSON.parse(value) : value);

const oidc = (subject: string, tenantId = 'acme'): Actor => createActor({ subject, tenantId, authMethod: 'oidc' });
const local = (subject: string): Actor => createActor({ subject, tenantId: 'acme', authMethod: 'local' });

const backends: DbBackend[] = process.env.TEST_DATABASE_URL ? ['sqlite', 'postgres'] : ['sqlite'];

describe.each(backends)('preferences routes (%s)', (backend) => {
  let db: TemporaryDb;

  beforeEach(async () => {
    db = await temporaryDb(backend, { migrations: [...coreMigrations, ...apiKeysMigrations] });
    const time = backend === 'postgres' ? 'now()' : '0';
    await sql(db.client, `INSERT INTO local_users (id, tenant_id, username, password_hash, role, created_at, updated_at)
      VALUES ('${LOCAL_ID}', 'acme', 'ada', 'hash', 'user', ${time}, ${time})`);
  });

  afterEach(async () => {
    await db.cleanup();
  });

  function setup(extra: Partial<PreferencesRoutesOptions> = {}) {
    const audit = createInMemoryAuditStore();
    let actor: Actor | null = oidc('sub-1');
    const route = createPreferencesRoutes({
      store: createDbPreferencesStore(db.client),
      authorize: () => actor,
      audit,
      ...extra,
    });
    const get = async (who = actor) => {
      actor = who;
      const res = await route(new Request(URL_));
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    const patch = async (body: unknown, who = actor, headers: Record<string, string> = {}) => {
      actor = who;
      const res = await route(new Request(URL_, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }));
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    return { route, get, patch, audit };
  }

  it('keeps the preferences of an OIDC user in users.preferences', async () => {
    const { get, patch } = setup();
    expect(await get()).toEqual({ status: 200, body: { preferences: {} } });
    expect(await sql(db.client, 'SELECT id FROM users')).toHaveLength(0);

    const wanted = {
      theme: 'dark', density: 'compact', language: 'de-CH',
      voice: { name: 'alloy', readAloud: true }, instructions: 'Answer briefly.',
    };
    expect(await patch(wanted)).toEqual({ status: 200, body: { preferences: wanted } });
    expect((await get()).body.preferences).toEqual(wanted);

    const rows = await sql(db.client, 'SELECT oidc_subject, tenant_id, preferences FROM users');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ oidc_subject: 'sub-1', tenant_id: 'acme' });
    expect(json(rows[0]!.preferences)).toEqual(wanted);
  });

  it('uses the users row a service already has for the subject', async () => {
    const time = backend === 'postgres' ? 'now()' : '0';
    await sql(db.client, `INSERT INTO users (id, tenant_id, oidc_subject, preferences, created_at, updated_at)
      VALUES ('00000000-0000-4000-8000-000000000009', 'acme', 'sub-9', '{"mcpDefaultServerIds":["x"]}', ${time}, ${time})`);
    const { get, patch } = setup();
    // Keys that are not known are not shown, and survive a write.
    expect((await get(oidc('sub-9'))).body.preferences).toEqual({});
    await patch({ theme: 'light' });
    const rows = await sql(db.client, 'SELECT preferences FROM users');
    expect(rows).toHaveLength(1);
    expect(json(rows[0]!.preferences)).toEqual({ mcpDefaultServerIds: ['x'], theme: 'light' });
  });

  it('keeps the preferences of a local user in local_users.preferences', async () => {
    const { get, patch } = setup();
    expect((await patch({ theme: 'light' }, local(LOCAL_ID))).status).toBe(200);
    expect((await get()).body.preferences).toEqual({ theme: 'light' });
    const [row] = await sql(db.client, 'SELECT preferences FROM local_users');
    expect(json(row!.preferences)).toEqual({ theme: 'light' });
    expect(await sql(db.client, 'SELECT id FROM users')).toHaveLength(0);
  });

  it('serves the environment admin, who has no row of its own', async () => {
    const { get, patch } = setup();
    expect((await patch({ theme: 'dark' }, local('env:admin'))).status).toBe(200);
    expect((await get()).body.preferences).toEqual({ theme: 'dark' });
    expect((await get(oidc('env:admin'))).body.preferences).toEqual({});
  });

  it('does not reach another user or another tenant', async () => {
    const { get, patch } = setup();
    await patch({ instructions: 'mine' }, oidc('sub-1'));
    await patch({ instructions: 'ada' }, local(LOCAL_ID));
    expect((await get(oidc('sub-2'))).body.preferences).toEqual({});
    expect((await get(oidc('sub-1', 'other'))).body.preferences).toEqual({});
    expect((await get(createActor({ subject: LOCAL_ID, tenantId: 'other', authMethod: 'local' }))).body.preferences).toEqual({});
    await patch({ instructions: 'theirs' }, oidc('sub-2'));
    expect((await get(oidc('sub-1'))).body.preferences).toEqual({ instructions: 'mine' });
    expect((await patch({ userId: 'sub-1' }, oidc('sub-2'))).status).toBe(400);
    expect((await get(createActor({ tenantId: 'acme' }))).status).toBe(403);
  });

  it('works with an API key, for the owner of the key', async () => {
    const keys = createDbApiKeyStore(db.client, { tenantId: 'acme', service: 'svc' });
    const created = await keys.create({ name: 'k', userId: null, createdBy: LOCAL_ID, scopes: ['svc:preferences:write'] });
    const route = createPreferencesRoutes({
      store: createDbPreferencesStore(db.client),
      audit: createInMemoryAuditStore(),
      authorize: async (request) => {
        const result = await authenticateApiKey(request, { service: 'svc', store: keys });
        if (!result.ok) return null;
        return { subject: LOCAL_ID, tenantId: result.tenantId, authMethod: result.authMethod };
      },
    });
    const res = await route(new Request(URL_, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${created.key}`, 'content-type': 'application/json' },
      body: '{"theme":"dark"}',
    }));
    expect(res.status).toBe(200);
    const [row] = await sql(db.client, 'SELECT preferences FROM local_users');
    expect(json(row!.preferences)).toEqual({ theme: 'dark' });
    expect((await route(new Request(URL_))).status).toBe(401);
  });

  it('refuses unknown keys and wrong values, and writes nothing', async () => {
    const { patch, audit } = setup();
    for (const body of [
      { colour: 'red' }, { colour: null }, '{"__proto__":{"a":1}}', { voice: { speed: 2 } }, { theme: 'blue' },
      { density: 3 }, { instructions: 'x'.repeat(4001) }, {}, [], '"x"',
    ]) {
      const answer = await patch(body);
      expect(answer.status, JSON.stringify(body).slice(0, 40)).toBe(400);
      expect(typeof answer.body.message).toBe('string');
    }
    expect((await patch('{')).body.error).toBe('invalid_json');
    expect(await sql(db.client, 'SELECT id FROM users')).toHaveLength(0);
    expect(audit.rows).toHaveLength(0);
  });

  it('takes metric and imperial as measurement units, and removes them with null', async () => {
    const { get, patch } = setup();
    await patch({ theme: 'dark' });
    for (const measurementUnits of ['metric', 'imperial']) {
      expect(await patch({ measurementUnits })).toEqual({
        status: 200, body: { preferences: { theme: 'dark', measurementUnits } },
      });
      expect((await get()).body.preferences).toEqual({ theme: 'dark', measurementUnits });
    }
    for (const measurementUnits of ['nautical', '', 1]) {
      const answer = await patch({ measurementUnits });
      expect(answer.status, JSON.stringify(measurementUnits)).toBe(400);
      expect(answer.body.message).toMatch(/^measurementUnits: /);
    }
    expect((await get()).body.preferences).toEqual({ theme: 'dark', measurementUnits: 'imperial' });
    expect(await patch({ measurementUnits: null })).toEqual({ status: 200, body: { preferences: { theme: 'dark' } } });
    expect((await get()).body.preferences).toEqual({ theme: 'dark' });
  });

  it('refuses more than 16 KB in all, and a body over the bound', async () => {
    const schema = z.object({ notes: z.string(), more: z.string() });
    const { get, patch } = setup({ schema });
    expect((await patch({ notes: 'n'.repeat(9000) })).status).toBe(200);
    const answer = await patch({ more: 'm'.repeat(9000) });
    expect(answer).toMatchObject({ status: 413, body: { error: 'payload_too_large' } });
    expect(Object.keys((await get()).body.preferences)).toEqual(['notes']);
    expect((await patch({ instructions: 'x'.repeat(100_000) })).status).toBe(413);
  });

  it('merges a patch, removes with null, and takes keys of the service', async () => {
    const schema = z.object({ startPage: z.enum(['home', 'inbox']) });
    const { get, patch } = setup({ schema });
    await patch({ startPage: 'inbox', voice: { name: 'alloy' }, theme: 'dark' });
    await patch({ voice: { readAloud: true }, theme: null });
    expect((await get()).body.preferences).toEqual({ startPage: 'inbox', voice: { name: 'alloy', readAloud: true } });
    expect((await patch({ startPage: 'else' })).status).toBe(400);
    expect(() => setup({ schema: z.object({ theme: z.string() }) })).toThrow(/theme/);
  });

  it('keeps both of two writes made at once', async () => {
    const { get, patch } = setup();
    await Promise.all([patch({ theme: 'dark' }), patch({ density: 'compact' })]);
    expect((await get()).body.preferences).toEqual({ theme: 'dark', density: 'compact' });
    expect(await sql(db.client, 'SELECT id FROM users')).toHaveLength(1);
  });

  it('writes one audit row per write, without values', async () => {
    const { get, patch, audit } = setup();
    await patch({ instructions: 'very private text', theme: 'dark' });
    await get();
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ actor: 'sub-1', action: 'preferences.update', tenantId: 'acme' });
    expect(JSON.stringify(audit.rows[0])).toContain('instructions');
    expect(JSON.stringify(audit.rows[0])).not.toContain('very private');
  });

  it('passes refusals of authorize on, checks CSRF and the method', async () => {
    const { route, patch } = setup({ authorize: (_request, action) => (action === 'write' ? new Response(null, { status: 403 }) : null) });
    const refused = await route(new Request(URL_));
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ error: 'unauthorized' });
    expect((await route(new Request(URL_, { method: 'PATCH', body: '{}' }))).status).toBe(403);
    const wrong = await route(new Request(URL_, { method: 'DELETE' }));
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get('allow')).toBe('GET, PATCH');
    expect(await setup().patch({ theme: 'dark' }, oidc('sub-1'), { cookie: 'a=b', origin: 'https://evil.example' }))
      .toMatchObject({ status: 403 });
    void patch;
  });

  it('adds the column to a local_users table that was there before', async () => {
    const old = await temporaryDb(backend, {
      migrations: localUsersMigrations.filter((m) => !m.id.includes('preferences')),
    });
    try {
      await runAdvisoryMigrations(old.client, { migrations: localUsersMigrations, env: {} });
      expect(await sql(old.client, 'SELECT preferences FROM local_users')).toEqual([]);
    } finally {
      await old.cleanup();
    }
  });
});

describe('buildPreferencesOpenApiRoutes', () => {
  it('describes both methods, for a key and for a session', () => {
    const routes = buildPreferencesOpenApiRoutes({ schema: z.object({ startPage: z.string() }) });
    expect(routes.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /api/user/preferences', 'PATCH /api/user/preferences',
    ]);
    for (const route of routes) expect(route.security).toEqual([{ cookieAuth: [] }, { bearerAuth: [] }]);
  });
});
