import { describe, expect, it, vi } from 'vitest';
import {
  authenticateActor,
  checkCsrf,
  createInMemoryApiKeyStore,
  generateApiKey,
  type Actor,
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
