import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TENANT_ID,
  SYSTEM_ADMIN_ACTOR,
  actorFromAuth,
  authenticateCoreRouteActor,
  createActor,
  type SessionActor,
  type SessionAuthInput,
} from '../../src/auth/index.js';

describe('SYSTEM_ADMIN_ACTOR', () => {
  it('is an admin in the default tenant with no user', () => {
    const expected: SessionActor = {
      userId: null,
      groups: [],
      role: 'admin',
      oidcEnabled: false,
      tenantId: DEFAULT_TENANT_ID,
    };
    expect(SYSTEM_ADMIN_ACTOR).toEqual(expected);
  });
});

describe('actorFromAuth', () => {
  it('copies the user fields and oidcEnabled', () => {
    const auth: SessionAuthInput = {
      user: { id: 'u1', groups: ['ops', 'dev'], role: 'admin', tenantId: 'acme' },
      oidcEnabled: true,
    };
    expect(actorFromAuth(auth)).toEqual({
      userId: 'u1',
      groups: ['ops', 'dev'],
      role: 'admin',
      oidcEnabled: true,
      tenantId: 'acme',
    });
  });

  it.each<[string, SessionAuthInput]>([
    ['null', { user: null, oidcEnabled: false }],
    ['missing', { oidcEnabled: false }],
    ['empty', { user: {}, oidcEnabled: false }],
  ])('applies defaults when user is %s', (_label, auth) => {
    expect(actorFromAuth(auth)).toEqual({
      userId: null,
      groups: [],
      role: 'user',
      oidcEnabled: false,
      tenantId: DEFAULT_TENANT_ID,
    });
  });

  it.each<[string, string | null | undefined, string | null | undefined, string]>([
    ['prefers auth.tenantId', 'from-auth', 'from-user', 'from-auth'],
    ['falls back to user.tenantId when auth.tenantId is null', null, 'from-user', 'from-user'],
    ['falls back to user.tenantId when auth.tenantId is undefined', undefined, 'from-user', 'from-user'],
    ['defaults when neither is set', null, null, DEFAULT_TENANT_ID],
    ['trims auth.tenantId', '  from-auth  ', 'from-user', 'from-auth'],
    ['trims user.tenantId', null, '  from-user  ', 'from-user'],
    ['normalizes a blank auth.tenantId without falling through', '   ', 'from-user', DEFAULT_TENANT_ID],
    ['normalizes a blank user.tenantId', null, '', DEFAULT_TENANT_ID],
  ])('%s', (_label, authTenant, userTenant, expected) => {
    const actor = actorFromAuth({
      user: { id: 'u1', tenantId: userTenant },
      oidcEnabled: false,
      tenantId: authTenant,
    });
    expect(actor.tenantId).toBe(expected);
  });
});

describe('authenticateCoreRouteActor', () => {
  const keyActor = createActor({ subject: 'key-1', authMethod: 'api_key' });
  const userActor = createActor({ subject: 'u1', authMethod: 'local' });
  const request = (headers: Record<string, string> = {}) =>
    new Request('https://svc.test/api/items', { headers });
  const callbacks = () => ({
    authenticateApiKey: vi.fn(async () => keyActor),
    authenticateSession: vi.fn(async () => userActor),
  });

  it.each<[string, Record<string, string>]>([
    ['Authorization', { authorization: 'Bearer k' }],
    ['X-API-Key', { 'x-api-key': 'k' }],
    ['empty Authorization', { authorization: '' }],
  ])('uses the API key check for a request with %s', async (_name, headers) => {
    const options = callbacks();
    const req = request(headers);
    await expect(authenticateCoreRouteActor(req, options)).resolves.toBe(keyActor);
    expect(options.authenticateApiKey).toHaveBeenCalledWith(req);
    expect(options.authenticateSession).not.toHaveBeenCalled();
  });

  it('uses the session check for a request without key headers', async () => {
    const options = callbacks();
    const req = request({ cookie: 'session=s' });
    await expect(authenticateCoreRouteActor(req, options)).resolves.toBe(userActor);
    expect(options.authenticateSession).toHaveBeenCalledWith(req);
    expect(options.authenticateApiKey).not.toHaveBeenCalled();
  });

  it('returns null for a refused key and does not fall back to the session', async () => {
    const options = { ...callbacks(), authenticateApiKey: vi.fn(async () => null) };
    await expect(
      authenticateCoreRouteActor(request({ authorization: 'Bearer bad' }), options),
    ).resolves.toBeNull();
    expect(options.authenticateSession).not.toHaveBeenCalled();
  });

  it('returns null without a session', async () => {
    const options = { ...callbacks(), authenticateSession: vi.fn(async () => null) };
    await expect(authenticateCoreRouteActor(request(), options)).resolves.toBeNull();
  });

  it('lets isApiKeyHeader replace the default header check', async () => {
    const options = {
      ...callbacks(),
      isApiKeyHeader: (req: Request) => req.headers.has('x-wiki-key'),
    };
    await expect(
      authenticateCoreRouteActor(request({ 'x-wiki-key': 'k' }), options),
    ).resolves.toBe(keyActor);
    await expect(
      authenticateCoreRouteActor(request({ authorization: 'Bearer k' }), options),
    ).resolves.toBe(userActor);
  });
});
