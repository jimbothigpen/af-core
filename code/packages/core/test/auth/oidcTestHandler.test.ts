import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createOidcTestHandler, type OidcTestHandlerOptions } from '../../src/auth/index.js';
import { createActor } from '../../src/auth/actor.js';

const { safeFetch } = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('../../src/net/safeFetch.js', async (original) => ({ ...(await original<object>()), safeFetch }));

const URL_ = 'https://app.test/api/oidc-tests';
const ISSUER = 'https://idp.example.com';
const admin = () => createActor({ subject: 'root', roles: ['admin'] });

const post = (body: unknown, headers: Record<string, string> = {}, url = URL_): Request =>
  new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const handler = (options: Partial<OidcTestHandlerOptions> = {}) =>
  createOidcTestHandler({ authorize: admin, ...options });

const discovery = (issuer = ISSUER) => ({
  issuer,
  authorization_endpoint: `${issuer}/authorize`,
  token_endpoint: `${issuer}/token`,
  jwks_uri: `${issuer}/jwks`,
});

beforeEach(() => {
  safeFetch.mockReset();
  safeFetch.mockImplementation(async () => Response.json(discovery()));
});

describe('createOidcTestHandler', () => {
  it('runs discovery through safeFetch with private addresses refused', async () => {
    const response = await handler()(post({ issuer: ISSUER }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      latencyMs: expect.any(Number),
      issuer: ISSUER,
      authorizationEndpoint: `${ISSUER}/authorize`,
      tokenEndpoint: `${ISSUER}/token`,
    });
    expect(safeFetch).toHaveBeenCalledWith(
      `${ISSUER}/.well-known/openid-configuration`,
      expect.objectContaining({ allowPrivate: false, timeoutMs: 8000 }),
    );
  });

  it('does not cache discovery between calls', async () => {
    const run = handler();
    await run(post({ issuer: ISSUER }));
    await run(post({ issuer: ISSUER }));
    expect(safeFetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no authentication', () => null, 401],
    ['a non-admin', () => createActor({ subject: 'u', roles: ['user'] }), 403],
    ['a refusal', () => false, 403],
    ['its own response', () => new Response(null, { status: 418 }), 418],
  ])('does no discovery for %s', async (_name, authorize, status) => {
    const response = await handler({ authorize })(post({ issuer: ISSUER }));
    expect(response.status).toBe(status);
    expect(safeFetch).not.toHaveBeenCalled();
  });

  it('refuses a cross-site cookie request and allows a same-origin one', async () => {
    const cross = await handler()(post({ issuer: ISSUER }, { cookie: 's=1', origin: 'https://evil.test' }));
    expect(cross.status).toBe(403);
    expect(safeFetch).not.toHaveBeenCalled();
    const same = await handler()(post({ issuer: ISSUER }, { cookie: 's=1', origin: 'https://app.test' }));
    expect(same.status).toBe(200);
  });

  it.each([{}, { issuer: '  ' }, { issuer: 7 }, []])('answers 400 invalid_request for %j', async (body) => {
    const response = await handler()(post(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_request' });
    expect(safeFetch).not.toHaveBeenCalled();
  });

  it('refuses a body over the limit', async () => {
    const response = await handler({ maxBodyBytes: 10 })(post({ issuer: ISSUER }));
    expect(response.status).toBe(413);
  });

  it('reports a failed discovery without the text of unknown errors', async () => {
    safeFetch.mockRejectedValue(new Error('boom client_secret=hunter2'));
    const response = await handler()(post({ issuer: ISSUER }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: false, latencyMs: expect.any(Number), error: 'OIDC discovery failed' });
  });

  it('reports the status of the provider and hides credentials in the issuer', async () => {
    safeFetch.mockImplementation(async () => new Response('secret page', { status: 404 }));
    const response = await handler()(post({ issuer: 'https://user:hunter2@idp.example.com' }));
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({ ok: false, error: expect.stringContaining('404') });
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('secret page');
  });

  it('serves only POST on its path', async () => {
    expect((await handler()(new Request(URL_))).status).toBe(405);
    expect((await handler()(post({ issuer: ISSUER }, {}, 'https://app.test/other'))).status).toBe(404);
    const moved = handler({ path: '/x/test' });
    expect((await moved(post({ issuer: ISSUER }, {}, 'https://app.test/x/test'))).status).toBe(200);
  });
});
