import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SCRYPT_PARAMS, hashPassword } from '@agent-fabric/core/auth';

const URL_ = 'http://localhost/api/user/preferences';
let tempDir: string;

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'af-template-preferences-'));
  process.env.DATA_DIR = tempDir;
  process.env.AUTH_SESSION_SECRET = 'test-session-secret-0123456789abcdef';
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('template preferences route', () => {
  it('serves a session, and an API key with the right for its owner', async () => {
    vi.stubEnv('LOCAL_ADMIN_USERNAME', 'breakglass-admin');
    vi.stubEnv('LOCAL_ADMIN_PASSWORD_HASH', await hashPassword('admin-password-123', { ...DEFAULT_SCRYPT_PARAMS, N: 1024 }));
    const { POST: login } = await import('../src/app/api/auth/login/route');
    const { GET, PATCH } = await import('../src/app/api/user/preferences/route');
    const { POST: createKey } = await import('../src/app/api/keys/route');

    expect((await GET(new Request(URL_))).status).toBe(401);
    const signedIn = await login(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'breakglass-admin', password: 'admin-password-123' }),
    }));
    const cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!;
    const write = (headers: Record<string, string>, body: unknown) =>
      PATCH(new Request(URL_, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }));
    expect((await write({ cookie }, { theme: 'dark' })).status).toBe(200);

    const key = async (scopes: string[]) => {
      const res = await createKey(new Request('http://localhost/api/keys', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: scopes.join(' ') || 'none', scopes }),
      }));
      expect(res.status).toBe(201);
      return { authorization: `Bearer ${((await res.json()) as { key: string }).key}` };
    };
    const reader = await key(['template:preferences:read']);
    const read = await GET(new Request(URL_, { headers: reader }));
    expect(await read.json()).toEqual({ preferences: { theme: 'dark' } });
    expect((await write(reader, { theme: 'light' })).status).toBe(403);
    expect((await write(await key(['template:preferences:write']), { theme: 'light' })).status).toBe(200);
    expect((await GET(new Request(URL_, { headers: await key([]) }))).status).toBe(403);
    expect((await GET(new Request(URL_, { headers: { authorization: 'Bearer nonsense' } }))).status).toBe(401);
  });

  it('describes the address in the OpenAPI document', async () => {
    const { GET } = await import('../src/app/api/openapi.json/route');
    const doc = (await GET().json()) as { paths: Record<string, Record<string, unknown>> };
    expect(Object.keys(doc.paths['/api/user/preferences'] ?? {}).sort()).toEqual(['get', 'patch']);
  });
});
