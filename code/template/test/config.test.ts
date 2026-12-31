import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadServiceConfig } from '../src/lib/config';

const dirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('loadServiceConfig', () => {
  it('resolves DATABASE_URL from DATABASE_URL_FILE and does not expose databaseUrlFile', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-template-config-'));
    dirs.push(dir);
    const file = join(dir, 'database-url');
    writeFileSync(file, 'postgres://app:secret@db.example.test:5432/app\n');

    vi.stubEnv('DATABASE_URL', 'postgres://inline:inline@inline.example.test:5432/inline');
    vi.stubEnv('DATABASE_URL_FILE', file);

    const config = loadServiceConfig();
    expect(config.databaseUrl).toBe('postgres://app:secret@db.example.test:5432/app');
    expect(config.dbBackend).toBe('postgres');
    expect('databaseUrlFile' in config).toBe(false);
  });

  it('falls back to an inline DATABASE_URL when no file is configured', () => {
    vi.stubEnv('DATABASE_URL_FILE', '');
    vi.stubEnv('DATABASE_URL', 'postgres://inline:inline@inline.example.test:5432/inline');
    expect(loadServiceConfig().databaseUrl).toBe('postgres://inline:inline@inline.example.test:5432/inline');
  });

  it.each([
    ['postgres', 'postgres'],
    ['postgresql', 'postgres'],
    ['pg', 'postgres'],
    ['sqlite', 'sqlite'],
  ] as const)('accepts DB_BACKEND=%s as %s', (raw, expected) => {
    vi.stubEnv('DB_BACKEND', raw);
    expect(loadServiceConfig().dbBackend).toBe(expected);
  });

  it('infers dbBackend from DATABASE_URL when DB_BACKEND is unset or empty', () => {
    vi.stubEnv('DATABASE_URL', '');
    expect(loadServiceConfig().dbBackend).toBe('sqlite');

    vi.stubEnv('DB_BACKEND', '');
    expect(loadServiceConfig().dbBackend).toBe('sqlite');

    vi.stubEnv('DATABASE_URL', 'postgres://app:secret@db.example.test:5432/app');
    expect(loadServiceConfig().dbBackend).toBe('postgres');
  });

  it('throws and names the value when DB_BACKEND is misspelt', () => {
    vi.stubEnv('DB_BACKEND', 'postgre');
    expect(() => loadServiceConfig()).toThrow(/postgre/);
  });

  it('defaults publicUrl to http://localhost:<PORT> outside production', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('PUBLIC_URL', '');
    vi.stubEnv('PORT', '4123');
    expect(loadServiceConfig().publicUrl).toBe('http://localhost:4123');
  });

  it('omits publicUrl and warns once in production when PUBLIC_URL is unset', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PUBLIC_URL', '');
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const first = loadServiceConfig();
      const second = loadServiceConfig();
      expect(first.publicUrl).toBeUndefined();
      expect(second.publicUrl).toBeUndefined();
      const publicUrlWarnings = stdoutSpy.mock.calls.filter(([chunk]) =>
        typeof chunk === 'string' && chunk.includes('PUBLIC_URL'),
      );
      expect(publicUrlWarnings).toHaveLength(1);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('preserves an explicit http PUBLIC_URL in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PUBLIC_URL', 'http://internal.example.test:3000/');
    expect(loadServiceConfig().publicUrl).toBe('http://internal.example.test:3000');
  });
});

describe('session cookie Secure flag', () => {
  async function issueSessionCookie(envOverrides: Record<string, string | undefined>): Promise<string> {
    vi.resetModules();
    const dir = mkdtempSync(join(tmpdir(), 'af-template-cookie-'));
    dirs.push(dir);
    vi.stubEnv('DATA_DIR', dir);
    vi.stubEnv('DATABASE_URL', '');
    // Production behaviour on SQLite.
    vi.stubEnv('AF_TEST_ALLOW_LOCAL_STATE', 'true');
    vi.stubEnv('DB_BACKEND', 'sqlite');
    vi.stubEnv('AUTH_SESSION_SECRET', 'test-session-secret-0123456789abcdef');
    for (const [key, value] of Object.entries(envOverrides)) {
      vi.stubEnv(key, value ?? '');
      if (value === undefined) {
        delete process.env[key];
      }
    }

    const { getStoredSessionManager } = await import('../src/lib/auth');
    const sessions = await getStoredSessionManager();
    const { setCookie } = await sessions.create({ sub: 'user-1' });
    expect(setCookie).toBeTruthy();
    return setCookie;
  }

  it('marks session cookies Secure in production when PUBLIC_URL is unset', async () => {
    const cookie = await issueSessionCookie({
      NODE_ENV: 'production',
      PUBLIC_URL: undefined,
      AF_TEMPLATE_AUTH_COOKIE_SECURE: undefined,
    });
    expect(cookie).toMatch(/;\s*Secure\b/i);
  });

  it('allows disabling Secure in production without PUBLIC_URL via AF_TEMPLATE_AUTH_COOKIE_SECURE=false', async () => {
    const cookie = await issueSessionCookie({
      NODE_ENV: 'production',
      PUBLIC_URL: undefined,
      AF_TEMPLATE_AUTH_COOKIE_SECURE: 'false',
    });
    expect(cookie).not.toMatch(/;\s*Secure\b/i);
  });

  it('keeps session cookies non-Secure in production when PUBLIC_URL uses http://', async () => {
    const cookie = await issueSessionCookie({
      NODE_ENV: 'production',
      PUBLIC_URL: 'http://internal.example.test:3000',
      AF_TEMPLATE_AUTH_COOKIE_SECURE: undefined,
    });
    expect(cookie).not.toMatch(/;\s*Secure\b/i);
  });

  it('keeps session cookies non-Secure in development when PUBLIC_URL is unset', async () => {
    const cookie = await issueSessionCookie({
      NODE_ENV: 'development',
      PUBLIC_URL: undefined,
      AF_TEMPLATE_AUTH_COOKIE_SECURE: undefined,
    });
    expect(cookie).not.toMatch(/;\s*Secure\b/i);
  });
});

describe('OIDC routes without PUBLIC_URL in production', () => {
  it('returns 503 from login and callback routes when PUBLIC_URL is unset in production', async () => {
    vi.resetModules();
    const dir = mkdtempSync(join(tmpdir(), 'af-template-oidc-'));
    dirs.push(dir);
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PUBLIC_URL', '');
    vi.stubEnv('DATA_DIR', dir);
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('DB_BACKEND', 'sqlite');
    vi.stubEnv('AUTH_SESSION_SECRET', 'test-session-secret-0123456789abcdef');
    vi.stubEnv('OIDC_ENABLED', 'true');
    vi.stubEnv('OIDC_ISSUER', 'https://idp.example.test');
    vi.stubEnv('OIDC_CLIENT_ID', 'client-1');

    const { GET: loginGet } = await import('../src/app/api/auth/oidc/login/route');
    const { GET: callbackGet } = await import('../src/app/api/auth/oidc/callback/route');

    const loginRes = await loginGet(new Request('http://localhost/api/auth/oidc/login'));
    expect(loginRes.status).toBe(503);
    expect(await loginRes.json()).toMatchObject({ error: 'service_unavailable' });

    const callbackRes = await callbackGet(new Request('http://localhost/api/auth/oidc/callback?code=c&state=s'));
    expect(callbackRes.status).toBe(503);
    expect(await callbackRes.json()).toMatchObject({ error: 'service_unavailable' });
  });
});
describe('the version the service shows', () => {
  it('is the one /api/health reports, not one the service reads itself', async () => {
    vi.stubEnv('SERVICE_VERSION', '7.7.7');
    vi.resetModules();
    const { config } = await import('../src/lib/server');
    expect(config.version).toBe('7.7.7');
  });
});
