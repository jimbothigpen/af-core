import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createActor, type AuditEntryInput } from '../../src/auth/index.js';
import {
  REDACTED,
  createInfraSettingsRoutes,
  type InfraConfig,
  type InfraSettingsRoutesOptions,
} from '../../src/config/index.js';

const BASE = 'https://app.test/api/infra-settings';

const fromEnv = (): InfraConfig => ({
  version: 1,
  dbBackend: 'postgres',
  postgres: { url: 'postgres://app:pw-db@db.example.test/app', host: '', port: 5432, password: 'pw-db', sslMode: 'require' },
  redis: {
    backend: 'standalone', url: 'redis://cache.example.test:6379', sentinelHosts: '', password: 'pw-redis',
    sentinelPassword: 'pw-sentinel', db: 0, tls: false,
  },
  s3: { enabled: true, endpoint: 'https://s3.example.test', bucket: 'files', accessKey: 'ak-s3', secretKey: 'sk-s3' },
});
const PLAINTEXT = /pw-db|pw-redis|pw-sentinel|ak-s3|sk-s3/;

function setup(options: Partial<InfraSettingsRoutesOptions> = {}, saved: () => InfraConfig = fromEnv, environment: () => InfraConfig = fromEnv) {
  const audit: AuditEntryInput[] = [];
  const save = vi.fn(async (_patch: Partial<InfraConfig>) => {});
  const testers = {
    postgres: vi.fn(async (_section: Record<string, unknown>) => ({ ok: true })),
    redis: vi.fn(async (_section: Record<string, unknown>) => ({ ok: true })),
    s3: vi.fn(async (_section: Record<string, unknown>) => ({ ok: true })),
  };
  const checks = { database: () => ({ ok: true }), redis: () => ({ ok: true }), storage: () => ({ ok: true }) };
  const routes = createInfraSettingsRoutes({
    authorize: () => createActor({ subject: 'root', roles: ['admin'] }),
    audit: (entry) => void audit.push(entry),
    env: {},
    store: { environment, saved, save },
    testers,
    checks,
    ...options,
  });
  const call = async (method: string, body?: unknown, path = '') => {
    const response = await routes(new Request(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
  };
  const patch = (body: unknown) => call('PATCH', body);
  const test = (target: string, config?: unknown) => call('POST', { target, config }, '/test');
  return { call, patch, test, save, testers, audit };
}

describe('createInfraSettingsRoutes over a store', () => {
  it.each(['host', 'url'])('refuses clearing a saved standalone %s even with a remaining port', async (field) => {
  const saved = (): InfraConfig => ({ redis: {
    backend: 'standalone', host: '', url: '', port: 6379,
    [field]: field === 'host' ? 'redis.example.test' : 'redis://redis.example.test:6379',
  } });
  const context = setup({}, saved, () => ({}));
  expect((await context.patch({ redis: { [field]: '' } })).status).toBe(400);
  expect(context.save).not.toHaveBeenCalled();
});

it('accepts a standalone save that has only ever had a port', async () => {
  const saved = (): InfraConfig => ({ redis: { backend: 'standalone', port: 6379 } });
  const context = setup({}, saved, () => ({}));
  expect((await context.patch({ redis: { port: 6380 } })).status).toBe(200);
  expect(context.save).toHaveBeenCalledWith({ redis: { backend: 'standalone', port: 6380 } });
});

it('masks every secret and names the database section `database`, read-only', async () => {
    const { call } = setup();
    const read = await call('GET');
    expect(read.status).toBe(200);
    expect(read.text).not.toMatch(PLAINTEXT);
    expect(read.body.readOnly).toEqual(['database']);
    expect(read.body.config.database.password).toBe(REDACTED);
    expect(read.body.config.redis.url).toBe('redis://cache.example.test:6379');
    expect(read.body.config.postgres).toBeUndefined();
    expect(read.body).toMatchObject({ locked: false, status: { database: { ok: true }, redis: { ok: true }, storage: { ok: true } } });
  });

  it('keeps a stored secret for ******** at the same address', async () => {
    const context = setup();
    const answer = await context.patch({ redis: { password: REDACTED, db: 2 } });
    expect(answer.status).toBe(200);
    expect(answer.text).not.toMatch(PLAINTEXT);
    expect(context.save).toHaveBeenCalledWith({ redis: { ...fromEnv().redis, db: 2 } });
    expect(context.audit).toHaveLength(1);
    expect(context.audit[0]).toMatchObject({ detail: { fields: ['redis'] } });
  });

  it.each([
    ['redis', { url: 'redis://elsewhere:6379' }],
    ['redis', { url: 'redis://elsewhere:6379', password: REDACTED, sentinelPassword: 'new' }],
    ['redis', { sentinelHosts: 'elsewhere:26379', password: 'new' }],
    ['s3', { endpoint: 'https://elsewhere.test' }],
    ['s3', { endpoint: 'https://elsewhere.test', accessKey: 'new' }],
    ['s3', { endpoint: 'https://elsewhere.test', accessKey: REDACTED, secretKey: 'new' }],
  ])('never carries a stored %s secret to another address: %j', async (name, section) => {
    const context = setup();
    const saved = await context.patch({ [name]: section });
    expect(saved.status).toBe(400);
    expect(saved.body.message).toContain('secrets again');
    const tested = await context.test(name, section);
    expect(tested.body).toMatchObject({ ok: false, error: expect.stringContaining('secrets again') });
    expect(context.save).not.toHaveBeenCalled();
    expect(context.testers[name as 'redis' | 's3']).not.toHaveBeenCalled();
  });

  it('accepts a new address when every stored secret is entered again', async () => {
    const context = setup();
    const redis = { url: 'redis://elsewhere:6379', password: 'a', sentinelPassword: 'b' };
    expect((await context.patch({ redis })).status).toBe(200);
    expect((await context.test('redis', redis)).body.ok).toBe(true);
    expect(context.testers.redis).toHaveBeenCalledWith({ ...fromEnv().redis, ...redis });
  });

  it.each([
    ['redis', { url: '', password: 'a', sentinelPassword: 'b' }],
    ['s3', { endpoint: '', accessKey: 'a', secretKey: 'b' }],
  ])('refuses to clear an address the environment sets (%s)', async (name, section) => {
    const context = setup();
    const answer = await context.patch({ [name]: section });
    expect(answer.status).toBe(400);
    expect(answer.body.message).toContain('set by the environment');
    expect(context.save).not.toHaveBeenCalled();
  });

  it.each([
    ['a new endpoint', fromEnv, { endpoint: 'https://elsewhere.test', accessKey: 'a', secretKey: '' }],
    ['switching S3 on', () => ({ ...fromEnv(), s3: { ...fromEnv().s3, enabled: false, accessKey: '', secretKey: '' } }), { enabled: true }],
  ])('requires both S3 keys for %s, so host credentials are never used', async (_name, saved, s3) => {
    const context = setup({}, saved as () => InfraConfig);
    const answer = await context.patch({ s3 });
    expect(answer.status).toBe(400);
    expect(answer.body.message).toBe('Enter both s3 keys for a new S3 endpoint');
    expect(context.save).not.toHaveBeenCalled();
  });

  it.each([
    [{ redis: { backend: 'cluster' } }, 'expected memory, standalone, sentinel'],
    [{ redis: { db: '1' } }, 'redis.db'],
    [{ redis: { db: 1.5 } }, 'redis.db'],
    [{ redis: { tls: 'yes' } }, 'redis.tls'],
    [{ redis: { nope: 'x' } }, 'Unknown field redis.nope'],
    [{ redis: 'x' }, 'redis must be a JSON object'],
    [{ other: {} }, 'Unknown field other'],
    [{ version: 'x' }, 'version'],
  ])('refuses %j', async (body, message) => {
    const context = setup();
    const answer = await context.patch(body);
    expect(answer.status).toBe(400);
    expect(answer.body.message).toContain(message);
    expect(context.save).not.toHaveBeenCalled();
  });

  const memory = (): InfraConfig => ({ redis: { backend: 'memory', url: '', sentinelHosts: '', password: '' } });
  const withParts = (): InfraConfig => ({ redis: { backend: 'memory', url: '', host: '', password: '' } });

  const portOnly = (): InfraConfig => ({
    redis: { backend: 'memory', url: '', host: '', port: 0, sentinelHosts: '', password: '' },
    s3: { enabled: false, endpoint: '', bucket: '', accessKey: '', secretKey: '' },
  });

  it('accepts standalone with only a port, and saves S3 from the same form', async () => {
    const context = setup({}, portOnly, portOnly);
    const redis = { backend: 'standalone', port: 6380 };
    expect((await context.patch({ redis, s3: { bucket: 'files' } })).status).toBe(200);
    expect(context.save).toHaveBeenCalledWith(expect.objectContaining({
      redis: expect.objectContaining(redis),
      s3: expect.objectContaining({ bucket: 'files' }),
    }));
    expect((await context.test('redis', redis)).body).toMatchObject({ ok: true });
  });

  it.each([0, -1, 65536])('refuses standalone with only port %i', async (port) => {
    const context = setup({}, portOnly, portOnly);
    const answer = await context.patch({ redis: { backend: 'standalone', port } });
    expect(answer.status).toBe(400);
    expect(answer.body.message).toContain('redis.url');
    expect(context.save).not.toHaveBeenCalled();
  });

  it.each([
    ['sentinel without hosts', memory, { backend: 'sentinel' }, 'sentinelHosts'],
    ['sentinel with an empty host list', memory, { backend: 'sentinel', sentinelHosts: ' , ' }, 'sentinelHosts'],
    ['sentinel with a bad port', memory, { backend: 'sentinel', sentinelHosts: 'a:26379,b:port' }, 'sentinelHosts'],
    ['standalone without URL', memory, { backend: 'standalone' }, 'redis.url'],
    ['standalone with a blank URL', memory, { backend: 'standalone', url: '  ' }, 'redis.url'],
    ['a URL and a host', withParts, { backend: 'standalone', url: 'redis://a', host: 'b' }, 'both'],
  ])('refuses %s, on save and on test', async (_name, saved, redis, message) => {
    const context = setup({}, saved, saved);
    const answer = await context.patch({ redis });
    expect(answer.status).toBe(400);
    expect(answer.body.message).toContain(message);
    expect((await context.test('redis', redis)).body).toMatchObject({ ok: false, error: expect.stringContaining(message) });
    expect(context.save).not.toHaveBeenCalled();
    expect(context.testers.redis).not.toHaveBeenCalled();
  });

  it.each([
    [memory, { backend: 'sentinel', sentinelHosts: 'a:26379,[::1]:26379' }],
    [memory, { backend: 'standalone', url: 'redis://a:6379' }],
    [withParts, { backend: 'standalone', host: 'a' }],
  ])('saves a usable Redis combination (%#)', async (saved, redis) => {
    const context = setup({}, saved, saved);
    expect((await context.patch({ redis })).status).toBe(200);
  });

  it.each([{ database: {} }, { postgres: { host: 'x' } }, { dbBackend: 'sqlite' }])(
    'does not save database settings: %j',
    async (body) => {
      for (const NODE_ENV of ['development', 'production']) {
        const context = setup({ env: { NODE_ENV } });
        expect((await context.patch({ ...body, redis: { db: 1 } })).status).toBe(400);
        expect(context.save).not.toHaveBeenCalled();
      }
    },
  );

  it('tests only the configured database outside production', async () => {
    const context = setup();
    expect((await context.test('postgres', { url: 'postgres://elsewhere/x', password: REDACTED })).body.ok).toBe(true);
    expect(context.testers.postgres).toHaveBeenCalledWith(fromEnv().postgres);
  });

  it('neither returns, checks nor tests the database in production', async () => {
    const database = vi.fn(() => ({ ok: true }));
    const context = setup({ env: { NODE_ENV: 'production' }, checks: { database, redis: () => ({ ok: true }) } });
    for (const answer of [await context.call('GET'), await context.patch({ redis: { db: 1 } })]) {
      expect(answer.status).toBe(200);
      expect(answer.body.hidden).toEqual(['database']);
      expect(answer.body.config.database).toBeUndefined();
      expect(answer.body.config.dbBackend).toBeUndefined();
      expect(answer.body.status?.database).toBeUndefined();
      expect(answer.text).not.toContain('db.example.test');
    }
    expect((await context.test('postgres')).status).toBe(400);
    expect(database).not.toHaveBeenCalled();
    expect(context.testers.postgres).not.toHaveBeenCalled();
    expect((await context.test('redis')).body.ok).toBe(true);
  });

  it.each(['true', '1', 'yes', 'on'])('locks saving for INFRA_CONFIG_LOCKED=%s', async (value) => {
    const context = setup({ env: { INFRA_CONFIG_LOCKED: value } });
    expect((await context.patch({ redis: {} })).status).toBe(403);
    expect((await context.call('GET')).body.locked).toBe(true);
    expect(context.save).not.toHaveBeenCalled();
  });

  it('is locked without a save function and tests only the configured connection', async () => {
    const context = setup({ store: { environment: fromEnv } });
    expect((await context.call('GET')).body.locked).toBe(true);
    expect((await context.patch({ redis: {} })).status).toBe(403);
    const moved = await context.test('redis', { url: 'redis://elsewhere', password: 'x', sentinelPassword: 'y' });
    expect(moved.body).toMatchObject({ ok: false, error: 'Only the configured connection can be tested' });
    expect(context.testers.redis).not.toHaveBeenCalled();
    expect((await context.test('redis', { password: REDACTED, db: 0 })).body.ok).toBe(true);
  });

  it('lets only the outcome of a check or a test leave', async () => {
    const fail = () => {
      throw new Error('pw-redis at redis-internal.test');
    };
    const onError = vi.fn();
    const context = setup({
      onError,
      checks: { database: fail, redis: () => ({ ok: false, error: 'redis-internal.test' }) },
      testers: { redis: fail },
    });
    const read = await context.call('GET');
    const tested = await context.test('redis');
    expect(read.status).toBe(200);
    expect(read.text + tested.text).not.toContain('redis-internal.test');
    expect(tested.body).toMatchObject({ ok: false, error: 'Connection failed' });
    expect(onError).toHaveBeenCalled();
  });

  it('rejects a store beside the callbacks it replaces, and neither of both', () => {
    const base = { authorize: () => true, audit: () => {} };
    expect(() => createInfraSettingsRoutes({ ...base, store: { environment: fromEnv }, getConfig: () => ({}) })).toThrow(/store/);
    expect(() => createInfraSettingsRoutes(base)).toThrow(/store/);
  });
});

describe('default checks and tests', () => {
  const config = (part: Partial<InfraConfig>) => () => ({ dbBackend: 'sqlite', ...part }) as InfraConfig;
  const defaults = (part: Partial<InfraConfig>) =>
    setup({ store: { environment: config(part), save: () => {} }, testers: undefined, checks: undefined });

  it('reports what is not in use, without touching a disk', async () => {
    const context = defaults({ s3: { enabled: false, endpoint: '' } });
    expect((await context.call('GET')).body.status).toEqual({
      database: { message: 'Not checked' }, redis: { message: 'Not configured' }, storage: { message: 'Not used' },
    });
    expect((await context.test('s3')).body).toMatchObject({ ok: false, error: 'Object storage is not enabled' });
    expect((await context.test('redis')).body).toMatchObject({ ok: false, error: 'Redis is not configured' });
    expect((await context.test('postgres')).body).toMatchObject({ ok: false, error: 'PostgreSQL is not configured' });
  });

  it('checks the database client of the service', async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    const context = setup({ checks: undefined, database: () => ({ backend: 'postgres', pool: { query } }) as never });
    expect((await context.call('GET')).body.status.database).toEqual({ ok: true });
    expect(query).toHaveBeenCalledWith('SELECT 1');
  });

  it('tests the database through the client of the service', async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    const context = setup({ testers: undefined, database: () => ({ backend: 'postgres', pool: { query } }) as never });
    expect((await context.test('postgres')).body.ok).toBe(true);
    expect(query).toHaveBeenCalledWith('SELECT 1');
  });

  it('accepts the memory backend of Redis', async () => {
    const context = defaults({ redis: { backend: 'memory', url: '' } });
    expect((await context.test('redis')).body.ok).toBe(true);
  });

  it('connects to localhost at the port of a port-only standalone config', async () => {
    // Enough of a Redis for PING: one reply per command, and no RESP3.
    const server = createTcpServer((socket) => socket.on('data', (data) => {
      const commands = String(data).match(/^\*\d+\r\n\$\d+\r\n\w+/gm) ?? [];
      socket.write(commands.map((command) => (/hello$/i.test(command) ? "-ERR unknown command 'hello'\r\n" : '+PONG\r\n')).join(''));
    }));
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    const saved = (): InfraConfig => ({ redis: { backend: 'standalone', url: '', host: '', port, sentinelHosts: '' } });
    const { test } = setup({ testers: {} }, saved, saved);
    try {
      expect((await test('redis', {})).body).toMatchObject({ ok: true });
    } finally {
      server.close();
    }
  });

  it('fails a connection nobody answers, without its address or password', async () => {
    const context = defaults({
      dbBackend: 'postgres',
      redis: { backend: 'standalone', url: 'redis://:pw-redis@127.0.0.1:1' },
      postgres: { url: '', host: '127.0.0.1', port: 1, user: 'u', password: 'pw-db', database: 'd', sslMode: 'disable' },
    });
    for (const target of ['redis', 'postgres']) {
      const answer = await context.test(target);
      expect(answer.body).toMatchObject({ ok: false, error: 'Connection failed' });
      expect(answer.text).not.toMatch(/pw-|127\.0\.0\.1/);
    }
  }, 30_000);

  it('tests S3 with the entered keys', async () => {
    const seen: string[] = [];
    const server = createServer((request, response) => {
      seen.push(request.headers.authorization ?? '');
      response.writeHead(200).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const context = defaults({ s3: { enabled: false, endpoint: '', bucket: 'b', region: 'us-east-1', forcePathStyle: true, accessKey: '', secretKey: '' } });
    try {
      const answer = await context.test('s3', { enabled: true, endpoint, accessKey: 'entered-key', secretKey: 'entered-secret' });
      expect(answer.body.ok).toBe(true);
      expect(seen[0]).toContain('entered-key');
    } finally {
      server.close();
    }
  });
});
