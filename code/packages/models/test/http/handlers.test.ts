import { describe, expect, it, vi } from 'vitest';
import { createSecretsPort, modelRegistryPort, REDACTED } from '../../src/http/index.js';
import { ModelRegistry } from '../../src/registry.js';
import { KEY, admin, field, openaiRecord, params, req, setup } from './fakes.js';

const BASE = '/api/providers';
const patch = (h: ReturnType<typeof setup>['handlers'], body: unknown) =>
  h.provider.PATCH(req('PATCH', `${BASE}/p1`, body), params('p1'));

describe('GET /api/providers', () => {
  it('redacts secrets and gives the last 4 characters as key_prefix', async () => {
    const { handlers } = setup();
    const res = await handlers.providers.GET(req('GET', BASE));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(text).not.toContain(KEY);
    const [p] = JSON.parse(text).providers;
    expect(p.config).toEqual({ apiKey: REDACTED, baseURL: 'https://llm.example.test/v1' });
    expect(p.key_prefix).toBe('WXYZ');
    expect(p.chatModels).toEqual([{ key: 'm1', name: 'Model 1' }]);
    expect(p.fields.map((f: any) => f.key)).toContain('baseURL');
  });

  it('gives no key_prefix for a key shorter than 20 characters', async () => {
    const { handlers } = setup([openaiRecord({ apiKey: 'x'.repeat(19) })]);
    const body = await (await handlers.providers.GET(req('GET', BASE))).json();
    expect(body.providers[0].key_prefix).toBeUndefined();
  });

  it('removes the key from a model name that carries provider error text', async () => {
    const record = openaiRecord();
    record.chatModels = [{ key: 'error', name: `401 for ${KEY}` }];
    const { handlers } = setup([record]);
    expect(await (await handlers.providers.GET(req('GET', BASE))).text()).not.toContain(KEY);
  });

  it('redacts an apiKey even for a provider type it does not know', async () => {
    const { handlers } = setup([{ ...openaiRecord(), type: 'custom-driver' }]);
    expect(await (await handlers.providers.GET(req('GET', BASE))).text()).not.toContain(KEY);
  });

  it('calls redact of the secrets port on every response', async () => {
    const real = createSecretsPort();
    const secrets = { redact: vi.fn(real.redact), merge: vi.fn(real.merge) };
    const { handlers } = setup(undefined, { secrets });
    await handlers.providers.GET(req('GET', BASE));
    await patch(handlers, { name: 'n' });
    expect(secrets.redact.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(secrets.merge).toHaveBeenCalledTimes(1);
  });

  it('merges runtime into the response only', async () => {
    const { handlers, store } = setup(undefined, { runtime: () => ({ sessions: 2, maxSessions: 5 }) });
    const body = await (await handlers.providers.GET(req('GET', BASE))).json();
    expect(body.providers[0].runtime).toEqual({ sessions: 2, maxSessions: 5 });
    await patch(handlers, { name: 'n' });
    expect(store.get('p1')).not.toHaveProperty('runtime');
    expect(store.get('p1')!.config).not.toHaveProperty('runtime');
  });

  it('gives runtime() and extra() no secret', async () => {
    const seen: unknown[] = [];
    const { handlers } = setup(undefined, {
      runtime: (p) => (seen.push(p), undefined),
      extra: (p) => (seen.push(p), []),
    });
    await handlers.providers.GET(req('GET', BASE));
    expect(seen.length).toBeGreaterThan(1);
    expect(JSON.stringify(seen)).not.toContain(KEY);
  });

  it('passes ctx.roles in the order given and shows a role added later', async () => {
    const roles = ['pm', 'worker', 'coordinator', 'auditor'];
    const extra = vi.fn((_p: unknown, _t: string, ctx: { roles: readonly string[] }) =>
      ctx.roles.map((r) => field(`roles.${r}.model`)),
    );
    const { handlers } = setup(undefined, { roles: () => [...roles], extra });
    const keys = async () => {
      const body = await (await handlers.providers.GET(req('GET', BASE))).json();
      return body.providers[0].fields.map((f: any) => f.key).filter((k: string) => k.startsWith('roles.'));
    };
    expect(await keys()).toEqual(['roles.pm.model', 'roles.worker.model', 'roles.coordinator.model', 'roles.auditor.model']);
    roles.push('scribe');
    expect((await keys()).at(-1)).toBe('roles.scribe.model');
  });

  it('gives a non-admin no config, key_prefix or fields', async () => {
    const { handlers } = setup(undefined, { auth: () => ({ ...admin, isAdmin: false }) });
    const body = await (await handlers.providers.GET(req('GET', BASE))).json();
    expect(body.canWrite).toBe(false);
    expect(body.providerTypes).toEqual([]);
    expect(body.providers[0]).toEqual({
      id: 'p1',
      name: 'Gateway',
      type: 'openai',
      chatModels: [{ key: 'm1', name: 'Model 1' }],
      embeddingModels: [],
    });
  });
});

describe('auth', () => {
  it('returns the Response of the auth hook unchanged, and 401 on ok:false', async () => {
    const teapot = setup(undefined, { auth: () => new Response('csrf', { status: 418 }) });
    expect((await teapot.handlers.providers.POST(req('POST', BASE, {}))).status).toBe(418);
    const none = setup(undefined, { auth: () => ({ ...admin, ok: false }) });
    expect((await none.handlers.providers.GET(req('GET', BASE))).status).toBe(401);
  });

  it('requires operator for writes and test when auth reports it', async () => {
    const { handlers, registry } = setup(undefined, { auth: () => ({ ...admin, operator: false }) });
    expect((await patch(handlers, { name: 'n' })).status).toBe(403);
    expect((await handlers.providerTest.POST(req('POST', `${BASE}/p1/test`), params('p1'))).status).toBe(403);
    expect(registry.updateProvider).not.toHaveBeenCalled();
  });

  it('lets only an operator change allowHttp', async () => {
    const plain = setup();
    const res = await patch(plain.handlers, { config: { allowHttp: true } });
    expect(res.status).toBe(400);
    expect((await res.json()).fields[0].field).toBe('allowHttp');
    const op = setup(undefined, { auth: () => ({ ...admin, operator: true }) });
    expect((await patch(op.handlers, { config: { allowHttp: true } })).status).toBe(200);
  });
});

describe('writes', () => {
  it('adds, redacts the answer and audits without the key', async () => {
    const { handlers, registry, audit } = setup([]);
    const res = await handlers.providers.POST(
      req('POST', BASE, { type: 'openai', name: 'New', config: { apiKey: KEY, baseURL: 'https://a.example.test/v1' } }),
    );
    expect(res.status).toBe(201);
    expect(await res.text()).not.toContain(KEY);
    expect(registry.addProvider).toHaveBeenCalledWith('openai', 'New', { apiKey: KEY, baseURL: 'https://a.example.test/v1' });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'provider.create', userId: 'u1', tenantId: 't1' }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain(KEY);
  });

  it('answers 400 for an unknown type or a config the adapter refuses', async () => {
    const { handlers, registry } = setup([]);
    const unknown = await handlers.providers.POST(req('POST', BASE, { type: 'nope', name: 'x', config: {} }));
    expect(unknown.status).toBe(400);
    const invalid = await handlers.providers.POST(req('POST', BASE, { type: 'anthropic', name: 'x', config: {} }));
    expect(invalid.status).toBe(400);
    expect(registry.addProvider).not.toHaveBeenCalled();
  });

  it('keeps the stored key and unknown keys on PATCH', async () => {
    const { handlers, store } = setup([openaiRecord({ custom: { a: { b: 1 } } })]);
    const res = await patch(handlers, { name: 'Renamed', config: { apiKey: REDACTED, baseURL: 'https://llm.example.test/v2' } });
    expect(res.status).toBe(200);
    expect(store.get('p1')!.config).toEqual({
      apiKey: KEY,
      baseURL: 'https://llm.example.test/v2',
      custom: { a: { b: 1 } },
    });
  });

  it.each([
    ['host', 'https://other.example.test/v1'],
    ['scheme', 'http://llm.example.test/v1'],
    ['port', 'https://llm.example.test:8443/v1'],
  ])('says "enter the key again" when the %s changes and the key is redacted or omitted', async (_n, baseURL) => {
    const { handlers, registry } = setup();
    for (const config of [{ baseURL, apiKey: REDACTED }, { baseURL }]) {
      const res = await patch(handlers, { config });
      expect(res.status).toBe(400);
      expect((await res.json()).fields).toEqual([{ field: 'apiKey', message: 'enter the key again' }]);
    }
    expect(registry.updateProvider).not.toHaveBeenCalled();
  });

  it('accepts a new address with the key entered again', async () => {
    const { handlers, store } = setup();
    const res = await patch(handlers, { config: { apiKey: KEY, baseURL: 'https://other.example.test/v1' } });
    expect(res.status).toBe(200);
    expect(store.get('p1')!.config.baseURL).toBe('https://other.example.test/v1');
  });

  it('binds a key to a per-role address too', async () => {
    const extra = () => [field('roles.pm.baseURL')];
    const { handlers, registry } = setup(undefined, { extra });
    const res = await patch(handlers, { config: { roles: { pm: { baseURL: 'https://evil.example.test/v1' } } } });
    expect(res.status).toBe(400);
    expect(registry.updateProvider).not.toHaveBeenCalled();
  });

  it('runs validateExtra on the merged config and can reject a whole role map', async () => {
    const validateExtra = vi.fn((_p: unknown, config: Record<string, any>) =>
      config.roles && !config.roles.pm ? [{ field: 'roles', message: 'a pm role is required' }] : [],
    );
    const { handlers, registry } = setup(undefined, { validateExtra });
    const res = await patch(handlers, { config: { roles: { worker: { model: 'w' } }, apiKey: REDACTED } });
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toEqual([{ field: 'roles', message: 'a pm role is required' }]);
    expect(validateExtra.mock.calls[0]![1]).toMatchObject({ apiKey: KEY });
    expect(registry.updateProvider).not.toHaveBeenCalled();
  });

  it('keeps the key out of validation errors and registry failures', async () => {
    const bad = setup(undefined, { validateExtra: (_p, c) => [{ field: 'apiKey', message: `bad ${c.apiKey}` }] });
    expect(await (await patch(bad.handlers, { name: 'n' })).text()).not.toContain(KEY);
    const failing = setup();
    failing.registry.updateProvider.mockRejectedValueOnce(new Error(`store failed for ${KEY}`));
    const res = await patch(failing.handlers, { name: 'n' });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain(KEY);
    expect(JSON.stringify(failing.audit.mock.calls)).not.toContain(KEY);
  });

  it('deletes, and answers 404 for a missing provider', async () => {
    const { handlers, store } = setup();
    expect((await handlers.provider.DELETE(req('DELETE', `${BASE}/zz`), params('zz'))).status).toBe(404);
    expect((await handlers.provider.DELETE(req('DELETE', `${BASE}/p1`), params('p1'))).status).toBe(200);
    expect(store.size).toBe(0);
  });

  it('lists, adds and removes models, and reads the id from the path without params', async () => {
    const { handlers, store, audit } = setup();
    const url = `${BASE}/p1/models`;
    expect((await handlers.providerModels.POST(req('POST', url, { type: 'chat', key: 'm2', name: 'M2' }))).status).toBe(201);
    const listed = await (await handlers.providerModels.GET(req('GET', url))).json();
    expect(listed.chatModels.map((m: any) => m.key)).toEqual(['m1', 'm2']);
    expect((await handlers.providerModels.DELETE(req('DELETE', url, { type: 'chat', key: 'm1' }))).status).toBe(200);
    expect(store.get('p1')!.chatModels.map((m) => m.key)).toEqual(['m2']);
    expect((await handlers.providerModels.POST(req('POST', url, { type: 'image', key: 'x' }))).status).toBe(400);
    expect(audit.mock.calls.map((c) => c[0].action)).toEqual(['model.add', 'model.remove']);
  });

  it('works over the shared ModelRegistry through modelRegistryPort', async () => {
    const rows = [openaiRecord()];
    const registry = modelRegistryPort(
      new ModelRegistry({ loadProviders: () => rows, onError: () => {} }),
    );
    rows[0]!.config.baseURL = 'https://api.openai.com/v1';
    const [p] = await registry.getActiveProviders();
    expect(p).toMatchObject({ id: 'p1', type: 'openai', name: 'Gateway', config: { apiKey: KEY } });
  });
});
