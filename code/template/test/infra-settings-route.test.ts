import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SCRYPT_PARAMS, hashPassword } from '@agent-fabric/core/auth';

const BASE = 'http://localhost/api/infra-settings';
let tempDir: string;

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'af-template-infra-'));
  process.env.DATA_DIR = tempDir;
  process.env.AUTH_SESSION_SECRET = 'test-session-secret-0123456789abcdef';
  process.env.APP_ENCRYPTION_KEY = 'c3'.repeat(32);
  process.env.AF_BOOTSTRAP_PATH = join(tempDir, 'bootstrap.json');
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('template infrastructure settings route', () => {
  it('shows health to an admin, tests a connection and saves Redis in the database', async () => {
    vi.stubEnv('REDIS_URL', '');
    vi.stubEnv('LOCAL_ADMIN_USERNAME', 'breakglass-admin');
    vi.stubEnv('LOCAL_ADMIN_PASSWORD_HASH', await hashPassword('admin-password-123', { ...DEFAULT_SCRYPT_PARAMS, N: 1024 }));
    const { POST: login } = await import('../src/app/api/auth/login/route');
    const { GET, PATCH } = await import('../src/app/api/infra-settings/route');
    const { POST: test } = await import('../src/app/api/infra-settings/test/route');

    expect((await GET(new Request(BASE))).status).toBe(401);
    const signedIn = await login(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'breakglass-admin', password: 'admin-password-123' }),
    }));
    const headers = {
      cookie: signedIn.headers.get('set-cookie')!.split(';')[0]!,
      'content-type': 'application/json',
      origin: 'http://localhost:3000',
    };

    const read = await GET(new Request(BASE, { headers }));
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({
      locked: false,
      readOnly: ['database'],
      config: { database: { backend: 'sqlite' }, redis: { backend: 'memory', url: '' } },
      status: { database: { ok: true }, redis: { message: 'Not configured' }, storage: { message: 'Not used' } },
    });

    const tried = async (body: unknown) =>
      (await test(new Request(`${BASE}/test`, { method: 'POST', headers, body: JSON.stringify(body) }))).json();
    expect(await tried({ target: 'redis' })).toMatchObject({ ok: true });
    expect(await tried({ target: 's3' })).toMatchObject({ ok: false });
    expect(await tried({ target: 'postgres' })).toMatchObject({ ok: false, error: 'PostgreSQL is not configured' });

    const write = await PATCH(new Request(BASE, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ redis: { backend: 'standalone', url: 'redis://cache.example.test:6379' } }),
    }));
    expect(write.status).toBe(200);
    const { handleInfraRequest, savedRedisConfig } = await import('../src/lib/infra');
    expect(handleInfraRequest).toBeTypeOf('function');
    expect(await savedRedisConfig()).toMatchObject({ backend: 'standalone', url: 'redis://cache.example.test:6379' });
    expect(readdirSync(tempDir)).not.toContain('bootstrap.json');
  });

  it('keeps a password saved as empty, so the environment one is not sent to the new address', async () => {
    const env = {
      ...process.env,
      REDIS_URL: 'redis://env-cache.example.test:6379',
      REDIS_PASSWORD: 'env-redis-password',
      REDIS_SENTINEL_PASSWORD: 'env-sentinel-password',
    };
    const { createDbInfraStore } = await import('@agent-fabric/core/config');
    const { getDb } = await import('../src/lib/server');
    const { savedRedisConfig } = await import('../src/lib/infra');
    const store = createDbInfraStore({
      database: getDb,
      env,
      environment: () => ({
        redis: {
          backend: 'standalone', url: env.REDIS_URL, password: env.REDIS_PASSWORD, db: 0, tls: false,
          sentinelHosts: '', sentinelMaster: 'mymaster', sentinelPassword: env.REDIS_SENTINEL_PASSWORD,
        },
      }),
    });
    await store.save({ redis: { url: 'redis://other.example.test:6379', password: '', sentinelPassword: '' } });

    const redis = await savedRedisConfig(env);
    expect(redis.url).toBe('redis://other.example.test:6379');
    expect(redis.password).toBeUndefined();
    expect(redis.sentinelPassword).toBeUndefined();
    expect(redis.sentinelMaster).toBe('mymaster');
  });
});
