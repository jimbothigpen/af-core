import { describe, expect, it, vi } from 'vitest';
import {
  createOidcHandlers,
  createOidcRoutes,
  createSessionManager,
  type OidcHandlersOptions,
} from '../../src/auth/index.js';

const SECRET = 'test-session-secret-at-least-32-chars!!';
const APP = 'https://app.example.test';
let counter = 0;

function setup(extra: Partial<OidcHandlersOptions> = {}, discoveryExtra: Record<string, unknown> = {}, down = false) {
  const issuer = `https://idp-routes-${++counter}.example.test`;
  const fetchImpl = (async () => {
    if (down) return new Response('down', { status: 500 });
    return Response.json({
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      ...discoveryExtra,
    });
  }) as typeof fetch;
  const sessions = createSessionManager({ service: 'routes', secret: SECRET, publicUrl: APP });
  const handlers = createOidcHandlers({
    client: { issuer, clientId: 'client-1', redirectUri: `${APP}/api/auth/oidc/callback`, fetch: fetchImpl },
    sessions,
    txSecret: SECRET,
    publicUrl: APP,
    ...extra,
  });
  return { issuer, handlers };
}

const post = (headers: Record<string, string> = {}) =>
  new Request(`${APP}/api/auth/oidc/logout`, { method: 'POST', headers });

describe('createOidcHandlers login errors', () => {
  it('redirects to the configured error page when the provider is unavailable', async () => {
    const { handlers } = setup({ paths: { error: '/login' } }, {}, true);
    const res = await handlers.login(new Request(`${APP}/api/auth/oidc/login`));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${APP}/login?error=provider_unavailable`);
  });
});

describe('createOidcHandlers logout', () => {
  it('refuses a cross-origin POST', async () => {
    const { handlers } = setup();
    expect((await handlers.logout(post({ origin: 'https://evil.example' }))).status).toBe(403);
    expect((await handlers.logout(post({ origin: APP }))).status).toBe(204);
  });

  it('ends the provider session when providerLogout is set', async () => {
    const issuerHolder = setup(
      { providerLogout: true, paths: { afterLogout: '/login' } },
      { end_session_endpoint: 'https://idp.example.test/logout' },
    );
    const res = await issuerHolder.handlers.logout(post());
    expect(res.status).toBe(303);
    const url = new URL(res.headers.get('location')!);
    expect(url.origin + url.pathname).toBe('https://idp.example.test/logout');
    expect(url.searchParams.get('client_id')).toBe('client-1');
    expect(url.searchParams.get('post_logout_redirect_uri')).toBe(`${APP}/login`);
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');

    const json = await issuerHolder.handlers.logout(post({ accept: 'application/json' }));
    expect(json.status).toBe(200);
    expect((await json.json()) as { redirectTo: string }).toMatchObject({ redirectTo: url.toString() });
  });

  it('answers a fetch with JSON, since it cannot follow a redirect to the provider', async () => {
    const { handlers } = setup({ providerLogout: true }, { end_session_endpoint: 'https://idp.example.test/logout' });
    const res = await handlers.logout(post({ 'sec-fetch-mode': 'cors' }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { redirectTo: string }).redirectTo).toContain('https://idp.example.test/logout');
    expect((await handlers.logout(post({ 'sec-fetch-mode': 'navigate' }))).status).toBe(303);
  });

  it('still signs out locally when the provider has no end-session endpoint or is down', async () => {
    for (const down of [false, true]) {
      const { handlers } = setup({ providerLogout: true, paths: { afterLogout: '/login' } }, {}, down);
      const res = await handlers.logout(post());
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe('/login');
      expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
    }
  });
});

describe('createOidcRoutes', () => {
  it('answers 403 oidc_disabled without building handlers', async () => {
    const resolve = vi.fn();
    const routes = createOidcRoutes(resolve, { enabled: () => false });
    for (const res of [
      await routes.login(new Request(`${APP}/api/auth/oidc/login`)),
      await routes.callback(new Request(`${APP}/api/auth/oidc/callback`)),
    ]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'oidc_disabled' });
    }
    expect(resolve).not.toHaveBeenCalled();
  });

  it('delegates to the resolved handlers', async () => {
    const { handlers } = setup();
    const routes = createOidcRoutes(async () => handlers);
    expect((await routes.login(new Request(`${APP}/api/auth/oidc/login`))).status).toBe(302);
    expect((await routes.logout(post())).status).toBe(204);
  });

  it('turns a setup failure into the error page for GET and 503 for POST', async () => {
    const onError = vi.fn();
    const routes = createOidcRoutes(
      () => {
        throw new Error('db down');
      },
      { errorUrl: () => `${APP}/login`, onError },
    );
    const res = await routes.callback(new Request(`${APP}/api/auth/oidc/callback`));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${APP}/login?error=service_unavailable`);
    expect((await routes.logout(post())).status).toBe(503);
    expect(onError).toHaveBeenCalledTimes(2);
  });
});
