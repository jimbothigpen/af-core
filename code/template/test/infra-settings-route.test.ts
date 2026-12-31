import { mkdtempSync, rmSync } from 'node:fs';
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
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('template infrastructure settings route', () => {
  it('shows health to an admin, tests the connection in use and saves nothing', async () => {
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
      locked: true,
      readOnly: ['database'],
      config: { database: { backend: 'sqlite' } },
      status: { database: { ok: true }, redis: { message: 'Not configured' }, storage: { message: 'Not used' } },
    });

    const write = await PATCH(new Request(BASE, { method: 'PATCH', headers, body: '{}' }));
    expect(write.status).toBe(403);

    const tried = async (body: unknown) =>
      (await test(new Request(`${BASE}/test`, { method: 'POST', headers, body: JSON.stringify(body) }))).json();
    expect(await tried({ target: 'redis' })).toMatchObject({ ok: false });
    expect(await tried({ target: 's3' })).toMatchObject({ ok: false });
    expect(await tried({ target: 'redis', config: { url: 'redis://elsewhere' } })).toMatchObject({
      ok: false,
      error: 'Only the configured connection can be tested',
    });
    expect(await tried({ target: 'postgres' })).toMatchObject({ ok: false, error: 'PostgreSQL is not configured' });
  });
});
