import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('API catch-all 404 route', () => {
  it('returns 404 JSON not_found for unknown API paths', async () => {
    const mod = await import('../src/app/api/[...path]/route');
    for (const handler of [mod.GET, mod.POST, mod.PUT, mod.PATCH, mod.DELETE]) {
      const response = handler(new Request('http://localhost:3000/api/does-not-exist'));
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'not_found', message: 'Not found' });
    }
  });
});

describe('contract error responses on auth routes', () => {
  it('returns { error, message } with cache-control: no-store on OIDC disabled and login 405', async () => {
    vi.stubEnv('OIDC_ENABLED', 'false');
    const { GET: oidcLoginGet } = await import('../src/app/api/auth/oidc/login/route');
    const { GET: oidcCallbackGet } = await import('../src/app/api/auth/oidc/callback/route');
    const { GET: loginGet } = await import('../src/app/api/auth/login/route');

    const loginRes = await oidcLoginGet(new Request('http://localhost:3000/api/auth/oidc/login'));
    expect(loginRes.status).toBe(403);
    expect(loginRes.headers.get('cache-control')).toBe('no-store');
    expect(await loginRes.json()).toMatchObject({ error: 'oidc_disabled', message: expect.any(String) });

    const cbRes = await oidcCallbackGet(new Request('http://localhost:3000/api/auth/oidc/callback'));
    expect(cbRes.status).toBe(403);
    expect(cbRes.headers.get('cache-control')).toBe('no-store');
    expect(await cbRes.json()).toMatchObject({ error: 'oidc_disabled', message: expect.any(String) });

    const methodRes = loginGet();
    expect(methodRes.status).toBe(405);
    expect(methodRes.headers.get('allow')).toBe('POST');
    expect(methodRes.headers.get('cache-control')).toBe('no-store');
    expect(await methodRes.json()).toMatchObject({ error: 'method_not_allowed', message: expect.any(String) });
  });
});

describe('/states page env contract', () => {
  it('enables /states only when AF_TEMPLATE_STATES_PAGE=true', async () => {
    const { default: StatesReferencePage } = await import('../src/app/states/page');
    vi.stubEnv('AF_TEMPLATE_STATES_PAGE', 'false');
    expect(() => StatesReferencePage()).toThrow();

    vi.stubEnv('AF_TEMPLATE_STATES_PAGE', 'true');
    expect(() => StatesReferencePage()).not.toThrow();
  });
});
