import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createActor, deriveKeyRole, type AuditEntryInput } from '../../src/auth/index.js';
import {
  ConfigManager,
  REDACTED,
  applySettingsChanges,
  buildSettingsOpenApiRoutes,
  createDbConfigStore,
  createSettingsRoutes,
  defineSettings,
  type RedisInvalidationHook,
  type SettingsRoutesOptions,
} from '../../src/config/index.js';
import { createDbClient, runAdvisoryMigrations, type DbClient } from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

const schema = defineSettings({
  title: { type: 'string', default: 'Wiki', description: 'Shown in the header' },
  pageSize: { type: 'int', default: 20 },
  ratio: { type: 'number' },
  public: { type: 'boolean', default: false },
  mode: { type: 'choice', options: ['fast', 'deep'], default: 'fast' },
  token: { type: 'string', secret: true },
  search: { type: 'document', secretPaths: ['apiKey'] },
  region: { type: 'string', env: 'WIKI_REGION', default: 'eu' },
  port: { type: 'int', default: 80, restart: true },
});

/** The same settings plus two that decide who may sign in. */
const guarded = defineSettings({
  ...schema.definition,
  admins: { type: 'string', adminOnly: true },
  clientSecret: { type: 'string', secret: true, adminOnly: true },
});

const URL_ = 'http://wiki.test/api/settings';
const KEY_HEADERS = { authorization: 'Bearer wiki_live_admin', 'content-type': 'application/json' };

/** A service's `authorize`: API keys, admin only through `wiki:admin`. */
const authorize: SettingsRoutesOptions['authorize'] = (request) => {
  const key = request.headers.get('authorization')?.replace('Bearer ', '');
  if (!key) return null;
  const scopes = key === 'wiki_live_admin' ? ['wiki:admin'] : ['wiki:read'];
  return createActor({ subject: key, authMethod: 'api_key', scopes, roles: [deriveKeyRole(scopes, 'wiki')] });
};

const get = (headers: Record<string, string> = KEY_HEADERS): Request => new Request(URL_, { headers });
const patch = (body: unknown, headers: Record<string, string> = KEY_HEADERS): Request =>
  new Request(URL_, { method: 'PATCH', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

/** Keys as a service would resolve them: the key name carries the one scope (or grant) it holds. */
const scoped = (field: 'scopes' | 'grants' = 'scopes') => (request: Request) => {
  const scope = request.headers.get('authorization')?.replace('Bearer ', '');
  if (!scope) return null;
  return createActor({ subject: scope, authMethod: 'api_key', roles: ['user'], [field]: [scope] });
};
const bearer = (scope: string) => ({ authorization: `Bearer ${scope}`, 'content-type': 'application/json' });
const ALLOWED = ['wiki:config:write', 'wiki:admin', 'wiki:*', '*'];
const REFUSED = ['wiki:config:read', 'wiki:write', 'other:config:write', 'other:admin', 'other:*', 'admin'];

function bus(): RedisInvalidationHook {
  const handlers: Array<(message: string) => void> = [];
  return {
    publish: (_channel, message) => handlers.forEach((handler) => handler(message)),
    subscribe: (_channel, handler) => void handlers.push(handler),
  };
}

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(`createSettingsRoutes (${backend})`, () => {
    let client: DbClient;
    let pgSchema: PgTestSchema | undefined;
    let audit: AuditEntryInput[];

    beforeEach(async () => {
      if (backend === 'postgres') {
        pgSchema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_settings');
        client = await pgSchema.createClient({ env: {} });
      } else {
        client = await createDbClient({ backend, sqlitePath: ':memory:', env: {} });
      }
      await runAdvisoryMigrations(client);
      audit = [];
    });

    afterEach(async () => {
      if (pgSchema) await pgSchema.drop();
      else await client.close();
    });

    function setup(env: NodeJS.ProcessEnv = {}, extra: Partial<SettingsRoutesOptions> = {}, redis?: RedisInvalidationHook) {
      const fullEnv = { APP_ENCRYPTION_KEY: 'k'.repeat(48), ...env };
      const store = createDbConfigStore(client);
      const used = extra.schema ?? schema;
      const manager = new ConfigManager({ store, schema: used, env: fullEnv, redis });
      const route = createSettingsRoutes({
        schema: used,
        manager,
        authorize,
        env: fullEnv,
        audit: (entry) => void audit.push(entry),
        onError: () => undefined,
        ...extra,
      });
      return { store, manager, route };
    }

    const read = async (route: (request: Request) => Promise<Response>) => (await route(get())).json() as Promise<any>;
    const stored = async () => (await createDbConfigStore(client).loadAll()).map((row) => row.key).sort();

    it('reads fields, typed values and where each comes from', async () => {
      const { route } = setup({ WIKI_REGION: 'us' });
      const response = await route(get());
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = await response.json();
      expect(body.values).toEqual({
        title: 'Wiki', pageSize: 20, ratio: null, public: false, mode: 'fast',
        token: '', search: null, region: 'us', port: 80,
      });
      expect(body.sources).toMatchObject({ title: 'default', region: 'environment' });
      expect(body.fields.map((field: any) => field.key)).toEqual(schema.keys);
      expect(body.fields.find((field: any) => field.key === 'region')).toMatchObject({ locked: true, env: 'WIKI_REGION' });
      expect(body.fields.find((field: any) => field.key === 'port')).toMatchObject({ restart: true, locked: false });
      expect(body.fields.find((field: any) => field.key === 'mode')).toMatchObject({ options: ['fast', 'deep'] });
    });

    it('changes the sent keys, names those needing a restart and writes one audit row', async () => {
      const { route, manager } = setup();
      const response = await route(patch({ title: 'Docs', pageSize: 5, ratio: 0.5, public: true, mode: 'deep', port: 81 }));
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.values).toMatchObject({ title: 'Docs', pageSize: 5, ratio: 0.5, public: true, mode: 'deep', port: 81 });
      expect(body.sources).toMatchObject({ title: 'saved', token: 'default' });
      expect(body.restartRequired).toEqual(['port']);
      expect(manager.getInt('pageSize', 0)).toBe(5);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ action: 'settings.update', resourceType: 'settings', actor: 'wiki_live_admin', authMethod: 'api_key' });
      expect(audit[0]!.detail).toEqual({ keys: ['title', 'pageSize', 'ratio', 'public', 'mode', 'port'], reset: [] });
    });

    it('returns a key to its default with null', async () => {
      const { route } = setup();
      await route(patch({ title: 'Docs' }));
      const body = await (await route(patch({ title: null }))).json();
      expect(body.values.title).toBe('Wiki');
      expect(body.sources.title).toBe('default');
      expect(audit[1]!.detail).toEqual({ keys: [], reset: ['title'] });
    });

    it('refuses a key locked by the environment or by INFRA_CONFIG_LOCKED', async () => {
      const byEnv = setup({ WIKI_REGION: 'us' });
      for (const value of ['ap', null]) {
        const response = await byEnv.route(patch({ title: 'Docs', region: value }));
        expect(response.status).toBe(409);
        expect((await response.json()).error).toBe('config_locked');
      }
      const all = setup({ INFRA_CONFIG_LOCKED: 'true' });
      expect((await all.route(patch({ title: 'Docs' }))).status).toBe(409);
      expect((await read(all.route)).fields.every((field: any) => field.locked)).toBe(true);
      expect(await stored()).toEqual([]);
      expect(audit).toEqual([]);
    });

    it('refuses an unknown key and saves nothing', async () => {
      const { route } = setup();
      for (const body of [{ title: 'Docs', nope: 1 }, '{"title":"Docs","__proto__":1}']) {
        const response = await route(patch(body));
        expect(response.status).toBe(400);
        expect((await response.json()).error).toBe('unknown_setting');
      }
      expect(await stored()).toEqual([]);
    });

    it.each([
      ['title', 1], ['pageSize', '5'], ['pageSize', 1.5], ['ratio', 'x'], ['public', 'yes'],
      ['mode', 'slow'], ['token', 7], ['search', []], ['search', 'text'],
    ])('refuses a wrong type for %s and saves none of the others', async (key, value) => {
      const { route } = setup();
      const response = await route(patch({ port: 81, [key]: value }));
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('validation_error');
      expect(await stored()).toEqual([]);
      expect(audit).toEqual([]);
    });

    it('restores what was there when the store fails in the middle', async () => {
      const { route, store } = setup();
      await route(patch({ title: 'Before', token: 'old-secret', search: { url: 'http://s', apiKey: 'old-key' } }));
      const upsert = store.upsert.bind(store);
      vi.spyOn(store, 'upsert').mockImplementation(async (row) => {
        if (row.key === 'port') throw new Error('disk full');
        await upsert(row);
      });
      const response = await route(patch({ title: 'After', token: 'new-secret', search: { url: 'http://t', apiKey: 'new-key' }, pageSize: 3, port: 81 }));
      expect(response.status).toBe(503);
      const fresh = setup();
      expect((await read(fresh.route)).values).toMatchObject({ title: 'Before', pageSize: 20, port: 80 });
      expect(fresh.manager.get('token')).toBe('old-secret');
      expect(fresh.manager.getDocument('search')).toEqual({ url: 'http://s', apiKey: 'old-key' });
      expect(await stored()).toEqual(['search', 'title', 'token']);
      expect(audit).toHaveLength(1);
    });

    it('keeps secrets hidden and unchanged when the mask comes back', async () => {
      const { route, manager, store } = setup();
      const first = await (await route(patch({ token: 'top-secret', search: { url: 'http://s', apiKey: 'inner-secret' } }))).text();
      const text = await (await route(get())).text();
      for (const out of [first, text, JSON.stringify(audit)]) {
        expect(out).not.toContain('top-secret');
        expect(out).not.toContain('inner-secret');
        expect(out).not.toContain('enc:');
      }
      expect(JSON.parse(text).values).toMatchObject({ token: REDACTED, search: { url: 'http://s', apiKey: REDACTED } });
      expect(JSON.stringify(await store.loadAll())).not.toMatch(/top-secret|inner-secret/);

      await route(patch({ token: REDACTED, search: { url: 'http://t', apiKey: REDACTED } }));
      expect(manager.get('token')).toBe('top-secret');
      expect(manager.getDocument('search')).toEqual({ url: 'http://t', apiKey: 'inner-secret' });
      expect(audit[1]!.detail).toEqual({ keys: ['search'], reset: [] });
    });

    it('refuses the mask inside a document that holds no secret yet', async () => {
      const { route } = setup();
      const response = await route(patch({ title: 'Docs', search: { apiKey: REDACTED } }));
      expect(response.status).toBe(400);
      expect(await stored()).toEqual([]);
    });

    it('shows a change to a second instance without a restart', async () => {
      const redis = bus();
      const one = setup({}, {}, redis);
      const two = setup({}, {}, redis);
      await two.manager.load();
      await two.manager.subscribe();
      await one.route(patch({ title: 'Docs' }));
      await vi.waitFor(() => expect(two.manager.get('title')).toBe('Docs'));
      expect((await read(two.route)).values.title).toBe('Docs');
      // Without Redis the API still answers from the database.
      const three = setup();
      await three.manager.load();
      await one.route(patch({ title: 'Again' }));
      expect((await read(three.route)).values.title).toBe('Again');
    });

    it.each(ALLOWED)('with `service`, a key holding %s reads and writes without a CSRF header', async (scope) => {
      for (const field of ['scopes', 'grants'] as const) {
        const { route } = setup({}, { service: 'wiki', authorize: scoped(field) });
        expect((await route(get(bearer(scope)))).status).toBe(200);
        expect((await route(patch({ title: field }, bearer(scope)))).status).toBe(200);
      }
    });

    it.each(REFUSED)('with `service`, a key holding %s gets 403', async (scope) => {
      const { route } = setup({}, { service: 'wiki', authorize: scoped() });
      for (const request of [get(bearer(scope)), patch({ title: 'x' }, bearer(scope))]) {
        expect((await route(request)).status).toBe(403);
      }
      expect(await stored()).toEqual([]);
    });

    it('without `service`, only the admin role and `*` get through', async () => {
      const { route } = setup({}, { authorize: scoped() });
      for (const scope of ['wiki:config:write', 'wiki:admin']) {
        for (const request of [get(bearer(scope)), patch({ title: 'x' }, bearer(scope))]) {
          expect((await route(request)).status).toBe(403);
        }
      }
      expect((await route(get(bearer('*')))).status).toBe(200);
      expect((await route(patch({ title: 'x' }, bearer('*')))).status).toBe(200);
      expect((await setup().route(patch({ title: 'y' }))).status).toBe(200);
    });

    const guardedSetup = (extra: Partial<SettingsRoutesOptions> = {}) =>
      setup({}, { schema: guarded, service: 'wiki', authorize: scoped(), ...extra });

    it('refuses an admin-only key to a settings right, to set or remove, and writes nothing of the request', async () => {
      const { route } = guardedSetup();
      const writer = bearer('wiki:config:write');
      expect((await route(patch({ title: 'Docs' }, writer))).status).toBe(200);
      expect((await guardedSetup().route(patch({ admins: 'root', clientSecret: 's1' }, bearer('wiki:admin')))).status).toBe(200);
      audit = [];
      const bodies = [
        { admins: 'me' }, { admins: null }, { clientSecret: 'mine' }, { clientSecret: null },
        { title: 'Mixed', admins: 'me' }, { admins: 'me', title: 'Mixed' },
      ];
      for (const body of bodies) {
        const response = await route(patch(body, writer));
        expect(response.status).toBe(403);
        expect((await response.json()).error).toBe('forbidden');
      }
      const fresh = guardedSetup();
      await fresh.manager.load();
      expect([fresh.manager.get('title'), fresh.manager.get('admins'), fresh.manager.get('clientSecret')]).toEqual(['Docs', 'root', 's1']);
      expect(audit).toEqual([]);
    });

    it('lets a settings right read admin-only keys and send the secret mask back', async () => {
      await guardedSetup().route(patch({ clientSecret: 's1' }, bearer('*')));
      const { route, manager } = guardedSetup();
      const writer = bearer('wiki:config:write');
      expect((await (await route(get(writer))).json()).values.clientSecret).toBe(REDACTED);
      expect((await route(patch({ title: 'Docs', clientSecret: REDACTED }, writer))).status).toBe(200);
      expect(manager.get('clientSecret')).toBe('s1');
    });

    it.each(['wiki:admin', 'wiki:*', '*'])('lets a key holding %s set and remove an admin-only key', async (scope) => {
      for (const field of ['scopes', 'grants'] as const) {
        const { route, manager } = guardedSetup({ authorize: scoped(field) });
        expect((await route(patch({ admins: field }, bearer(scope)))).status).toBe(200);
        expect(manager.get('admins')).toBe(field);
        expect((await route(patch({ admins: null }, bearer(scope)))).status).toBe(200);
        expect(manager.get('admins')).toBeUndefined();
      }
    });

    it('lets the admin role change an admin-only key, with or without `service`', async () => {
      for (const service of ['wiki', undefined]) {
        const { route } = guardedSetup({ service, authorize: () => true });
        expect((await route(patch({ admins: 'root' }))).status).toBe(200);
      }
    });

    it('guards admin-only keys in applySettingsChanges, where `<service>:admin` needs `service`', async () => {
      const { manager } = guardedSetup();
      const options = { schema: guarded, manager, audit: () => undefined, env: {} };
      const actor = (scope: string) => createActor({ subject: scope, roles: ['user'], scopes: [scope] });
      const apply = async (scope: string, service?: string) =>
        (await applySettingsChanges({ ...options, service }, actor(scope), { admins: scope })).status;
      expect(await apply('wiki:config:write', 'wiki')).toBe(403);
      expect(await apply('wiki:admin')).toBe(403);
      expect(await stored()).toEqual([]);
      expect(await apply('wiki:admin', 'wiki')).toBe(200);
    });

    it('is only for admins and refuses bad requests', async () => {
      const { route } = setup({}, { maxBodyBytes: 100 });
      for (const request of [get({}), patch({ title: 'x' }, {})]) expect((await route(request)).status).toBe(401);
      const reader = { authorization: 'Bearer wiki_live_reader' };
      for (const request of [get(reader), patch({ title: 'x' }, reader)]) expect((await route(request)).status).toBe(403);
      expect((await route(patch({ title: 'x'.repeat(200) }))).status).toBe(413);
      expect((await route(patch('{'))).status).toBe(400);
      expect((await route(patch([1]))).status).toBe(400);
      const cross = await route(patch({ title: 'x' }, { ...KEY_HEADERS, cookie: 's=1', origin: 'http://evil.test' }));
      expect(cross.status).toBe(403);
      expect((await route(new Request(URL_, { method: 'DELETE' }))).status).toBe(405);
      expect((await route(new Request(`${URL_}/x`))).status).toBe(404);
      expect(await stored()).toEqual([]);
    });
  });
}

describe('buildSettingsOpenApiRoutes', () => {
  it('describes both addresses for API keys and sessions', () => {
    const routes = buildSettingsOpenApiRoutes();
    expect(routes.map((route) => `${route.method} ${route.path}`)).toEqual(['GET /api/settings', 'PATCH /api/settings']);
    for (const route of routes) expect(route.security).toEqual([{ bearerAuth: [] }, { cookieAuth: [] }]);
  });
});
