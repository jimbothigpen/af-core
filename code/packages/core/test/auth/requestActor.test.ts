import { describe, expect, it, vi } from 'vitest';
import {
  authenticateActor,
  checkCsrf,
  createInMemoryApiKeyStore,
  generateApiKey,
  type Actor,
  type AfKeysClient,
  type AuthenticateActorOptions,
} from '../../src/auth/index.js';

const SESSION_ACTOR: Actor = { subject: 'alice', tenantId: 'default', roles: ['admin'] };

function keyed(grants: string[]) {
  const generated = generateApiKey('af-demo');
  const store = createInMemoryApiKeyStore([{ id: 'k1', keyHash: generated.hash, keyPrefix: generated.prefix, grants, tenantId: 't1' }]);
  const request = new Request('https://demo.test/api/x', { headers: { authorization: `Bearer ${generated.key}` } });
  return { store, request };
}

describe('authenticateActor', () => {
  it('asks the session when the request carries no API key, without opening the key store', async () => {
    const store = vi.fn();
    const actor = await authenticateActor(new Request('https://demo.test/'), {
      service: 'af-demo',
      store,
      session: async () => SESSION_ACTOR,
    });
    expect(actor).toBe(SESSION_ACTOR);
    expect(store).not.toHaveBeenCalled();
  });

  it('gives the admin role only to a key covering <service>:admin', async () => {
    const admin = keyed(['demo:admin']);
    const session = async () => SESSION_ACTOR;
    await expect(
      authenticateActor(admin.request, { service: 'af-demo', store: async () => admin.store, session }),
    ).resolves.toMatchObject({ subject: 'k1', tenantId: 't1', authMethod: 'api_key', roles: ['admin'] });

    const reader = keyed(['demo:items:read']);
    await expect(
      authenticateActor(reader.request, { service: 'af-demo', store: reader.store, session }),
    ).resolves.toMatchObject({ roles: [], scopes: ['demo:items:read'] });
  });

  it('refuses a bad key with a response and never falls back to the session', async () => {
    const session = vi.fn(async () => SESSION_ACTOR);
    const result = await authenticateActor(
      new Request('https://demo.test/', { headers: { authorization: 'Bearer af-demo_live_nope' } }),
      { service: 'af-demo', store: createInMemoryApiKeyStore(), session },
    );
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(401);
    expect(session).not.toHaveBeenCalled();
  });
});

describe('authenticateActor with an in-process af_live_* resolver', () => {
  const token = 'af_live_abc123';
  const session = async () => SESSION_ACTOR;
  const request = () => new Request('https://keys.test/api/mcp', { headers: { authorization: `Bearer ${token}` } });
  const active = { active: true, keyId: 'k9', tenantId: 't9', grants: ['keys:admin'], scopes: ['keys:admin'] };
  const run = (resolveAfKey: AuthenticateActorOptions['resolveAfKey'], afKeys?: AfKeysClient) =>
    authenticateActor(request(), { service: 'af-keys', resolveAfKey, afKeys, session });

  it('resolves the key without any HTTP call, in place of a configured client', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no HTTP expected'));
    const introspect = vi.fn();
    const resolve = vi.fn(async () => active);
    try {
      await expect(run(resolve, { introspect })).resolves.toEqual({
        subject: 'k9',
        tenantId: 't9',
        authMethod: 'af_keys',
        roles: ['admin'],
        scopes: ['keys:admin'],
      });
      expect(resolve).toHaveBeenCalledWith(token, { service: 'af-keys' });
      expect(introspect).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it.each([
    ['an unknown key', null, 401, 'revoked'],
    ['an inactive key', { active: false }, 401, 'revoked'],
    ['a kill-switched key', { active: false, killSwitch: true }, 403, 'kill_switch'],
    ['an expired key', { ...active, expiresAt: '2000-01-01T00:00:00.000Z' }, 401, 'expired'],
    ['an unreadable expiry', { ...active, expiresAt: 'tomorrow' }, 401, 'invalid_expiry'],
  ])('refuses %s', async (_name, answer, status, code) => {
    const result = (await run(async () => answer)) as Response;
    expect(result.status).toBe(status);
    await expect(result.json()).resolves.toMatchObject({ error: code });
  });

  it('answers 503 with Retry-After when the resolver throws, without logging the key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const result = (await run(async () => {
        throw new Error(`database down for ${token}`);
      })) as Response;
      expect(result.status).toBe(503);
      expect(result.headers.get('retry-after')).toBe('5');
      expect(JSON.stringify(warn.mock.calls)).not.toContain(token);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('checkCsrf', () => {
  const config = { publicUrl: 'https://demo.test', sessionCookieName: 's' };
  const post = (origin: string) =>
    new Request('https://demo.test/api/x', { method: 'POST', headers: { cookie: 's=1', origin } });

  it('returns null for an allowed request and a 403 response for a foreign origin', async () => {
    expect(checkCsrf(post('https://demo.test'), config)).toBeNull();
    const refused = checkCsrf(post('https://evil.test'), config);
    expect(refused?.status).toBe(403);
    await expect(refused!.json()).resolves.toMatchObject({ error: 'csrf_rejected' });
  });
});
