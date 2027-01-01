import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SCRYPT_PARAMS, hashPassword } from '@agent-fabric/core/auth';
import type { RedisConnectionConfig } from '@agent-fabric/core/cache';

const savedRedisConfig = vi.hoisted(() => vi.fn<() => Promise<RedisConnectionConfig>>());
vi.mock('@/lib/infra', () => ({ savedRedisConfig }));

let tempDir: string;
let adminHash: string;

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'af-template-login-redis-'));
  process.env.DATA_DIR = tempDir;
  process.env.AUTH_SESSION_SECRET = 'test-session-secret-0123456789abcdef';
  adminHash = await hashPassword('admin-password-123', { ...DEFAULT_SCRYPT_PARAMS, N: 1024 });
});

beforeEach(() => {
  // A new module instance is a restarted process: the route holds no limiter.
  vi.resetModules();
  savedRedisConfig.mockReset();
  vi.unstubAllEnvs();
  vi.stubEnv('REDIS_URL', '');
  vi.stubEnv('LOCAL_ADMIN_USERNAME', 'breakglass-admin');
  vi.stubEnv('LOCAL_ADMIN_PASSWORD_HASH', adminHash);
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

async function loginRoute() {
  const { POST } = await import('../src/app/api/auth/login/route');
  return async (username = 'breakglass-admin', password = 'admin-password-123') =>
    (await POST(new Request('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }))).status;
}

describe('local login with saved Redis settings', () => {
  it.each([
    ['sentinel without hosts', { backend: 'sentinel' }],
    ['sentinel with a bad host', { backend: 'sentinel', sentinelHosts: 'a:port' }],
    ['standalone without URL', { backend: 'standalone' }],
  ] as const)('signs in with %s, and reads the settings again next time', async (_name, bad) => {
    savedRedisConfig.mockResolvedValueOnce(bad).mockResolvedValue({ backend: 'memory' });
    const login = await loginRoute();
    expect(await login()).toBe(200);
    expect(await login()).toBe(200);
    expect(await login()).toBe(200);
    // Once for the bad setting, once for the corrected one, which is then kept.
    expect(savedRedisConfig).toHaveBeenCalledTimes(2);
  });

  it('does not keep the environment limiter after one database error', async () => {
    savedRedisConfig.mockRejectedValueOnce(new Error('database down')).mockResolvedValue({ backend: 'memory' });
    const login = await loginRoute();
    expect(await login()).toBe(200);
    expect(await login()).toBe(200);
    expect(await login()).toBe(200);
    expect(savedRedisConfig).toHaveBeenCalledTimes(2);
  });

  it('still throttles while the saved setting stays bad', async () => {
    vi.stubEnv('LOCAL_LOGIN_RPM', '2');
    savedRedisConfig.mockResolvedValue({ backend: 'sentinel' });
    const login = await loginRoute();
    expect(await login('nobody-bad-setting', 'wrong')).toBe(401);
    expect(await login('nobody-bad-setting', 'wrong')).toBe(401);
    expect(await login('nobody-bad-setting', 'wrong')).toBe(429);
  });

  it('signs in and still throttles when nobody answers at the saved address', async () => {
    vi.stubEnv('LOCAL_LOGIN_RPM', '2');
    savedRedisConfig.mockResolvedValue({ backend: 'standalone', url: 'redis://127.0.0.1:1' });
    const login = await loginRoute();
    expect(await login()).toBe(200);
    expect(await login('nobody-unreachable', 'wrong')).toBe(401);
    expect(await login('nobody-unreachable', 'wrong')).toBe(401);
    expect(await login('nobody-unreachable', 'wrong')).toBe(429);
  });

  it.each(['REDIS_PASSWORD', 'REDIS_SENTINEL_PASSWORD'])('keeps denying when that Redis is down and %s is empty', async (name) => {
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
    vi.stubEnv(name, '');
    // The real reader of the saved settings, with nothing saved.
    const actual = await vi.importActual<typeof import('../src/lib/infra')>('@/lib/infra');
    savedRedisConfig.mockImplementation(() => actual.savedRedisConfig());
    const login = await loginRoute();
    expect(await login()).toBe(429);
    expect(savedRedisConfig).toHaveBeenCalledTimes(1);
    await expect(savedRedisConfig.mock.results[0]!.value).resolves.toMatchObject({ url: 'redis://127.0.0.1:1' });
  });

  it('keeps denying when the Redis of the environment does not answer', async () => {
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
    const { resolveRedisConfig } = await import('@agent-fabric/core/cache');
    savedRedisConfig.mockResolvedValue(resolveRedisConfig(process.env));
    const login = await loginRoute();
    expect(await login()).toBe(429);
  });
});
