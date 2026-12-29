import { describe, expect, it } from 'vitest';
import { ConfigManager } from '../../src/config/manager.js';
import { configManagerOutboundSettings } from '../../src/config/outbound.js';
import { createSettingsRoutes } from '../../src/config/settingsRoutes.js';
import { defineSettings, outboundSettingsDefinition } from '../../src/config/schema.js';
import { createActor } from '../../src/auth/index.js';

const schema = defineSettings({ ...outboundSettingsDefinition });

function setup(env: NodeJS.ProcessEnv = {}) {
  const manager = new ConfigManager({ schema, env });
  const route = createSettingsRoutes({
    schema, manager, env, service: 'wiki', audit: () => undefined,
    authorize: () => createActor({ subject: 'k', authMethod: 'api_key', scopes: ['wiki:admin'], roles: ['admin'] }),
  });
  const call = async (method: string, body?: unknown) => {
    const response = await route(new Request('http://wiki.test/api/settings', {
      method,
      headers: { authorization: 'Bearer k', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    return { status: response.status, body: (await response.json()) as any };
  };
  return { manager, call };
}

describe('outbound settings', () => {
  it('default to allowed with no list, and report nothing saved', async () => {
    const { manager, call } = setup();
    expect(manager.getBool('outbound.allowPrivate')).toBe(true);
    expect(manager.get('outbound.allowedHosts')).toBe('');
    expect((await call('GET')).body.sources['outbound.allowPrivate']).toBe('default');
    expect(configManagerOutboundSettings(manager)).toEqual({});
  });

  it('can be saved through the settings API', async () => {
    const { manager, call } = setup();
    const reply = await call('PATCH', { 'outbound.allowPrivate': false, 'outbound.allowedHosts': 'db.example.test' });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(configManagerOutboundSettings(manager)).toEqual({ allowPrivate: false, allowedHosts: 'db.example.test' });
  });

  it.each([
    [{ OUTBOUND_ALLOW_PRIVATE: 'false' }],
    [{ SCRAPER_ALLOW_INTERNAL_URLS: 'false' }],
    [{ OUTBOUND_ALLOW_PRIVATE: '', SCRAPER_ALLOW_INTERNAL_URLS: 'false' }],
  ])('show and lock a value set by %j', async (env) => {
    const { manager, call } = setup(env);
    expect(manager.getBool('outbound.allowPrivate', true)).toBe(false);
    expect((await call('GET')).body.sources['outbound.allowPrivate']).toBe('environment');
    expect((await call('PATCH', { 'outbound.allowPrivate': true })).status).not.toBe(200);
  });

  it('show the legacy host list', () => {
    expect(setup({ SCRAPER_ALLOWED_INTERNAL_HOSTS: 'db.example.test' }).manager.get('outbound.allowedHosts')).toBe('db.example.test');
  });
});
