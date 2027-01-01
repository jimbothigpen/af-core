import { describe, expect, it, vi } from 'vitest';
import { createActor, createInMemoryAuditStore, type AuditEntryInput } from '../../src/auth/index.js';
import { REDACTED, createInfraSettingsRoutes, type InfraSettingsRoutesOptions } from '../../src/config/index.js';

const BASE = 'https://app.test/api/infra-settings';
const STATUS = { database: { ok: true }, redis: { ok: false }, storage: { ok: true } };

const stored = () => ({
  database: { url: 'postgres://app:pw-in-url@db.example.test:5432/app', password: 'pw-plain', poolSize: 5 },
  redis: { url: 'redis://cache:6379' },
  s3: { bucket: 'files', accessKeyId: 'AKIA-plain', secretAccessKey: 'sk-plain' },
  vault: { token: 12345, credentials: { value: 'nested-plain' } },
  custom: { handle: 'custom-plain' },
  targets: [{ apiKey: 'array-plain' }],
  dsn: 'host=db user=app password=dsn-plain',
  signed: 'https://s3.test/x?token=query-plain',
});
const PLAINTEXT = /pw-in-url|pw-plain|AKIA-plain|sk-plain|12345|nested-plain|custom-plain|array-plain|dsn-plain|query-plain/;

function setup(options: Partial<InfraSettingsRoutesOptions> = {}) {
  const audit: AuditEntryInput[] = [];
  const mocks = {
    getConfig: vi.fn(async () => stored() as Record<string, unknown>),
    saveConfig: vi.fn(async (_body: Record<string, unknown>) => stored() as Record<string, unknown> | void),
    healthCheck: vi.fn(async () => STATUS),
    testTarget: vi.fn(async (_target: string, _config?: Record<string, unknown>) => ({ ok: true, latencyMs: 3 })),
  };
  const routes = createInfraSettingsRoutes({
    authorize: () => createActor({ subject: 'root', roles: ['admin'] }),
    audit: (entry) => void audit.push(entry),
    env: {},
    secretPaths: ['custom.handle'],
    ...mocks,
    ...options,
  });
  return { routes, audit, ...mocks };
}

const send = (method: string, body?: unknown, url = BASE, headers: Record<string, string> = {}): Request =>
  new Request(url, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const OPERATIONS: Array<[string, string, unknown]> = [
  ['GET', BASE, undefined],
  ['PATCH', BASE, { redis: {} }],
  ['POST', BASE, { redis: {} }],
  ['POST', `${BASE}/test`, { target: 'redis' }],
];

describe('createInfraSettingsRoutes', () => {
  it('returns redacted config, status and lock state', async () => {
    const response = await setup().routes(send('GET'));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const text = await response.text();
    expect(text).not.toMatch(PLAINTEXT);
    const body = JSON.parse(text);
    expect(body).toMatchObject({ status: STATUS, locked: false });
    expect(body.config.database).toEqual({ url: REDACTED, password: REDACTED, poolSize: 5 });
    expect(body.config.redis.url).toBe('redis://cache:6379');
    expect(body.config.s3.bucket).toBe('files');
  });

  it('asks authorize for the matching action', async () => {
    const authorize = vi.fn(() => true);
    const { routes } = setup({ authorize });
    for (const [method, url, body] of OPERATIONS) await routes(send(method, body, url));
    expect(authorize.mock.calls.map((call) => (call as unknown[])[1])).toEqual(['read', 'update', 'update', 'test']);
  });

  it.each([
    [401, () => null],
    [403, () => createActor({ subject: 'u', roles: ['user'] })],
  ])('answers %i on every route without admin', async (status, authorize) => {
    const context = setup({ authorize });
    for (const [method, url, body] of OPERATIONS) {
      expect((await context.routes(send(method, body, url))).status).toBe(status);
    }
    expect(context.getConfig).not.toHaveBeenCalled();
    expect(context.saveConfig).not.toHaveBeenCalled();
    expect(context.testTarget).not.toHaveBeenCalled();
    expect(context.healthCheck).not.toHaveBeenCalled();
  });

  it('refuses cross-site cookie mutations', async () => {
    const context = setup();
    for (const [method, url, body] of OPERATIONS.slice(1)) {
      const response = await context.routes(send(method, body, url, { cookie: 's=1', origin: 'https://evil.test' }));
      expect(response.status).toBe(403);
    }
    expect(context.saveConfig).not.toHaveBeenCalled();
    expect(context.testTarget).not.toHaveBeenCalled();
  });

  it.each(['PATCH', 'POST'])('%s saves, audits names only and returns redacted config', async (method) => {
    const context = setup();
    const body = { redis: { password: 'new-password-value' } };
    const response = await context.routes(send(method, body));
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toMatch(PLAINTEXT);
    expect(JSON.parse(text)).toMatchObject({ restartRequired: true, config: { s3: { secretAccessKey: REDACTED } } });
    expect(context.saveConfig).toHaveBeenCalledWith(body);
    expect(context.audit).toEqual([expect.objectContaining({ action: 'infra_config.update', actor: 'root' })]);
    expect(JSON.stringify(context.audit)).not.toContain('new-password-value');
  });

  it('writes the audit entry to a store and reads back config when saveConfig returns nothing', async () => {
    const store = createInMemoryAuditStore();
    const insert = vi.spyOn(store, 'insert');
    const context = setup({ audit: store, saveConfig: async () => {} });
    const response = await context.routes(send('PATCH', { redis: {} }));
    expect(await response.json()).toMatchObject({ config: { s3: { bucket: 'files' } } });
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('refuses to save when INFRA_CONFIG_LOCKED, but still reads and tests', async () => {
    const context = setup({ env: { INFRA_CONFIG_LOCKED: 'true' } });
    for (const method of ['PATCH', 'POST']) {
      const response = await context.routes(send(method, { redis: {} }));
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: 'infra_config_locked' });
    }
    expect(context.saveConfig).not.toHaveBeenCalled();
    expect(context.audit).toEqual([]);
    expect(await (await context.routes(send('GET'))).json()).toMatchObject({ locked: true });
    expect((await context.routes(send('POST', { target: 's3' }, `${BASE}/test`))).status).toBe(200);
  });

  it('rejects a save body that is not an object', async () => {
    const context = setup();
    expect((await context.routes(send('PATCH', [1]))).status).toBe(400);
    expect(context.saveConfig).not.toHaveBeenCalled();
  });

  it.each(['postgres', 'redis', 's3'])('tests the %s target', async (target) => {
    const context = setup();
    const response = await context.routes(send('POST', { target, config: { url: 'x' } }, `${BASE}/test`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, latencyMs: 3 });
    expect(context.testTarget).toHaveBeenCalledWith(target, target === 'postgres' ? undefined : { url: 'x' });
  });

  it.each([{}, { target: 'mysql' }, { target: 'redis', config: 'x' }])('rejects the test body %j', async (body) => {
    const context = setup();
    expect((await context.routes(send('POST', body, `${BASE}/test`))).status).toBe(400);
    expect(context.testTarget).not.toHaveBeenCalled();
  });

  it('adds latencyMs and hides the text of a failed test', async () => {
    const context = setup({
      testTarget: async () => {
        throw new Error('cannot reach postgres://app:pw-plain@db.example.test');
      },
    });
    const response = await context.routes(send('POST', { target: 'postgres' }, `${BASE}/test`));
    expect(await response.json()).toEqual({ ok: false, latencyMs: expect.any(Number), error: 'Connection test failed' });
  });

  it('redacts credentials a test result or status carries', async () => {
    const context = setup({
      testTarget: async () => ({ ok: false, error: 'bad postgres://app:pw-plain@db.example.test' }),
      healthCheck: async () => ({ ...STATUS, database: { ok: false, error: 'redis://:pw-plain@h' } }),
    });
    for (const request of [send('GET'), send('POST', { target: 'postgres' }, `${BASE}/test`)]) {
      expect(await (await context.routes(request)).text()).not.toContain('pw-plain');
    }
  });

  it('answers 503 without error text when a dependency fails', async () => {
    const onError = vi.fn();
    const context = setup({
      onError,
      getConfig: async () => {
        throw new Error('pw-plain');
      },
    });
    const response = await context.routes(send('GET'));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('pw-plain');
    expect(onError).toHaveBeenCalled();
  });

  it('handles unknown paths, methods and a custom basePath', async () => {
    const { routes } = setup();
    expect((await routes(send('GET', undefined, `${BASE}/other`))).status).toBe(404);
    expect((await routes(send('DELETE'))).status).toBe(405);
    expect((await routes(send('GET', undefined, `${BASE}/test`))).status).toBe(405);
    const moved = setup({ basePath: '/admin/infra/' }).routes;
    expect((await moved(send('GET', undefined, 'https://app.test/admin/infra'))).status).toBe(200);
  });

  it('keeps database settings out of production: not returned, saved or tested', async () => {
    const context = setup({ env: { NODE_ENV: 'production' } });
    for (const response of [await context.routes(send('GET')), await context.routes(send('PATCH', { redis: {} }))]) {
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.config.database).toBeUndefined();
      expect(body.hidden).toEqual(['database']);
      expect(body.status?.database).toBeUndefined();
    }
    expect((await context.routes(send('PATCH', { database: {} }))).status).toBe(400);
    expect((await context.routes(send('POST', { target: 'postgres' }, `${BASE}/test`))).status).toBe(400);
    expect(context.saveConfig).toHaveBeenCalledTimes(1);
    expect(context.testTarget).not.toHaveBeenCalled();
  });

  it('shows the database read-only outside production and tests the configured one', async () => {
    const context = setup();
    expect(await (await context.routes(send('GET'))).json()).toMatchObject({ readOnly: ['database'] });
    for (const body of [{ database: {} }, { postgres: {} }, { dbBackend: 'sqlite' }]) {
      expect((await context.routes(send('PATCH', body))).status).toBe(400);
    }
    expect(context.saveConfig).not.toHaveBeenCalled();
    await context.routes(send('POST', { target: 'postgres', config: { url: 'x' } }, `${BASE}/test`));
    expect(context.testTarget).toHaveBeenCalledWith('postgres', undefined);
  });
});
