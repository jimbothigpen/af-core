import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildAgentDefinitionOpenApiRoutes,
  createAgentDefinitionRoutes,
  defineBuiltInAgent,
  type AgentDefinitionRoutesOptions,
} from '../../src/agent/index.js';
import { createActor, deriveKeyRole, type AuditEntryInput } from '../../src/auth/index.js';
import { ConfigManager, createDbConfigStore } from '../../src/config/index.js';
import { createDbClient, runAdvisoryMigrations, type DbClient } from '../../src/db/index.js';
import { createOpenApiDocument } from '../../src/ops/index.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

const URL_ = 'http://wiki.test/api/agents';
const ADMIN_HEADERS = { authorization: 'Bearer wiki_live_admin', 'content-type': 'application/json' };
const READ_HEADERS = { authorization: 'Bearer wiki_live_reader', 'content-type': 'application/json' };

const authorize: AgentDefinitionRoutesOptions['authorize'] = (request) => {
  const key = request.headers.get('authorization')?.replace('Bearer ', '');
  if (!key) return null;
  const scopes = key === 'wiki_live_admin' ? ['wiki:admin'] : ['wiki:read'];
  return createActor({ subject: key, authMethod: 'api_key', scopes, roles: [deriveKeyRole(scopes, 'wiki')] });
};

/** Keys as a service would resolve them: the key name carries the one scope (or grant) it holds. */
const scoped = (field: 'scopes' | 'grants' = 'scopes') => (request: Request) => {
  const scope = request.headers.get('authorization')?.replace('Bearer ', '');
  if (!scope) return null;
  return createActor({ subject: scope, authMethod: 'api_key', roles: ['user'], [field]: [scope] });
};
const bearer = (scope: string) => ({ authorization: `Bearer ${scope}`, 'content-type': 'application/json' });
const ALLOWED = ['wiki:config:write', 'wiki:admin', 'wiki:*', '*'];
const REFUSED = ['wiki:config:read', 'wiki:write', 'other:config:write', 'other:admin', 'other:*', 'admin'];

const settingsAgent = defineBuiltInAgent({
  key: 'settings',
  name: 'Settings',
  description: 'Reads and changes this service’s settings for admins.',
  role: 'settings',
  instructions: 'Confirm every change before saving.',
  tools: ['settings_read', 'settings_update'],
  requiredRight: 'wiki:admin',
  version: 1,
});

const get = (headers: Record<string, string> = ADMIN_HEADERS): Request => new Request(URL_, { headers });
const patch = (key: string, body: unknown, headers: Record<string, string> = ADMIN_HEADERS): Request =>
  new Request(`${URL_}/${encodeURIComponent(key)}`, {
    method: 'PATCH',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(`createAgentDefinitionRoutes (${backend})`, () => {
    let client: DbClient;
    let pgSchema: PgTestSchema | undefined;
    let audit: AuditEntryInput[];

    beforeEach(async () => {
      if (backend === 'postgres') {
        pgSchema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_agents');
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

    function setup(env: NodeJS.ProcessEnv = {}, extra: Partial<AgentDefinitionRoutesOptions> = {}) {
      const store = createDbConfigStore(client);
      const manager = new ConfigManager({ store, env: { APP_ENCRYPTION_KEY: 'k'.repeat(48), ...env } });
      const route = createAgentDefinitionRoutes({
        agents: [settingsAgent],
        availableTools: ['settings_read', 'settings_update'],
        settings: manager,
        authorize,
        audit: (entry) => void audit.push(entry),
        onError: () => undefined,
        ...extra,
      });
      return { store, manager, route };
    }

    it('lists built-in agents with enabled=true, empty additionalInstructions, and source="built-in"', async () => {
      const { route } = setup();
      const response = await route(get());
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = (await response.json()) as { agents: Array<Record<string, unknown>> };
      expect(body.agents).toEqual([
        {
          key: 'settings',
          name: 'Settings',
          description: 'Reads and changes this service’s settings for admins.',
          role: 'settings',
          modelRole: 'agent',
          instructions: 'Confirm every change before saving.',
          tools: ['settings_read', 'settings_update'],
          requiredRight: 'wiki:admin',
          version: 1,
          enabled: true,
          additionalInstructions: '',
          source: 'built-in',
        },
      ]);
    });

    it('switches an agent off and back on and persists through the settings store', async () => {
      const { route, store } = setup();

      const offRes = await route(patch('settings', { enabled: false }));
      expect(offRes.status).toBe(200);
      const offBody = (await offRes.json()) as Record<string, unknown>;
      expect(offBody.enabled).toBe(false);
      expect(offBody.source).toBe('built-in');
      expect((await store.loadAll()).length).toBe(1);

      const listRes = await route(get());
      const listBody = (await listRes.json()) as { agents: Array<Record<string, unknown>> };
      expect(listBody.agents[0]?.enabled).toBe(false);

      const onRes = await route(patch('settings', { enabled: true }));
      expect(onRes.status).toBe(200);
      expect(((await onRes.json()) as Record<string, unknown>).enabled).toBe(true);
      expect(audit).toHaveLength(2);
    });

    it('stores and clears additional instructions up to 4000 characters without altering tools or rights', async () => {
      const { route } = setup();
      const maxText = 'a'.repeat(4000);

      const saveRes = await route(patch('settings', { additionalInstructions: maxText }));
      expect(saveRes.status).toBe(200);
      const saved = (await saveRes.json()) as Record<string, unknown>;
      expect(saved.additionalInstructions).toBe(maxText);
      expect(saved.instructions).toBe('Confirm every change before saving.');
      expect(saved.tools).toEqual(['settings_read', 'settings_update']);
      expect(saved.requiredRight).toBe('wiki:admin');

      const tooLong = 'b'.repeat(4001);
      const rejectRes = await route(patch('settings', { additionalInstructions: tooLong }));
      expect(rejectRes.status).toBe(400);

      const clearRes = await route(patch('settings', { additionalInstructions: null }));
      expect(clearRes.status).toBe(200);
      expect(((await clearRes.json()) as Record<string, unknown>).additionalInstructions).toBe('');
    });

    it('returns 404 for an unknown agent key', async () => {
      const { route } = setup();
      const response = await route(patch('unknown-agent', { enabled: false }));
      expect(response.status).toBe(404);
    });

    it('requires authentication and admin right for both GET and PATCH', async () => {
      const { route } = setup();

      expect((await route(get({}))).status).toBe(401);
      expect((await route(patch('settings', { enabled: false }, {}))).status).toBe(401);

      expect((await route(get(READ_HEADERS))).status).toBe(403);
      expect((await route(patch('settings', { enabled: false }, READ_HEADERS))).status).toBe(403);
    });

    it.each(ALLOWED)('with `service`, a key holding %s reads and writes without a CSRF header', async (scope) => {
      for (const field of ['scopes', 'grants'] as const) {
        const { route } = setup({}, { service: 'wiki', authorize: scoped(field) });
        expect((await route(get(bearer(scope)))).status).toBe(200);
        expect((await route(patch('settings', { enabled: false }, bearer(scope)))).status).toBe(200);
      }
    });

    it.each(REFUSED)('with `service`, a key holding %s gets 403', async (scope) => {
      const { route } = setup({}, { service: 'wiki', authorize: scoped() });
      expect((await route(get(bearer(scope)))).status).toBe(403);
      expect((await route(patch('settings', { enabled: false }, bearer(scope)))).status).toBe(403);
      expect(audit).toEqual([]);
    });

    it('without `service`, only the admin role and `*` get through', async () => {
      const { route } = setup({}, { authorize: scoped() });
      for (const scope of ['wiki:config:write', 'wiki:admin']) {
        expect((await route(get(bearer(scope)))).status).toBe(403);
        expect((await route(patch('settings', { enabled: false }, bearer(scope)))).status).toBe(403);
      }
      expect((await route(get(bearer('*')))).status).toBe(200);
      expect((await route(patch('settings', { enabled: false }, bearer('*')))).status).toBe(200);
    });

    it('rejects writes when configuration is locked by INFRA_CONFIG_LOCKED', async () => {
      const { route } = setup({ INFRA_CONFIG_LOCKED: 'true' });
      const response = await route(patch('settings', { enabled: false }));
      expect(response.status).toBe(409);
    });
  });
}

describe('createAgentDefinitionRoutes startup & OpenAPI', () => {
  it('throws at start when a tool name does not exist', () => {
    expect(() =>
      createAgentDefinitionRoutes({
        agents: [settingsAgent],
        availableTools: ['settings_read'],
        settings: { get: () => undefined },
        authorize,
      }),
    ).toThrow(/settings_update/);
  });

  it('produces valid OpenAPI 3.1.0 routes for GET /api/agents and PATCH /api/agents/{key}', () => {
    const routes = buildAgentDefinitionOpenApiRoutes();
    const doc = createOpenApiDocument({
      title: 'Test Service',
      version: '1.0.0',
      routes,
    });
    expect(doc.paths['/api/agents']?.get).toBeDefined();
    expect(doc.paths['/api/agents/{key}']?.patch).toBeDefined();
  });
});
