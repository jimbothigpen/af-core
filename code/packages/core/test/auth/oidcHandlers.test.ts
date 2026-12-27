import { describe, expect, it, vi } from 'vitest';
import { PublicError } from '../../src/ops/errors.js';
import { PUBLIC_ERROR_SYMBOL } from '../../src/ops/publicErrorMark.js';
import {
  DISCOVERY_CACHE_MS,
  createOidcClient,
  createOidcHandlers,
  createSessionManager,
  mergeUserInfoClaims,
  type ExchangeAndVerifyResult,
  type OidcOnUserResult,
  type OidcTokenAuthMethod,
} from '../../src/auth/index.js';
import { futureClaims, generateTestKey, pkceChallenge, signJwt } from './jwt-helpers.js';

const ISSUER = 'https://idp.example.test';
const CLIENT_ID = 'client-1';
const CLIENT_SECRET = 'super-secret-value';
const REDIRECT_URI = 'https://app.example.test/api/auth/callback';
const SESSION_SECRET = 'test-session-secret-at-least-32-chars!!';

const discovery = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/jwks`,
  userinfo_endpoint: `${ISSUER}/userinfo`,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function extractCookiePair(setCookieHeader: string): string {
  return setCookieHeader.split(';')[0] ?? '';
}

interface FakeProviderOptions {
  userInfoStatus?: number;
  nonceOverride?: string;
  /** Replaces the default `email` / `name` claims of the ID token. */
  idTokenProfile?: Record<string, unknown>;
  /** Replaces the default `email` / `name` claims of the UserInfo response. */
  userInfoProfile?: Record<string, unknown>;
  onTokenRequest?: (info: { headers: Headers; body: URLSearchParams }) => void;
}

function createFakeProvider(options: FakeProviderOptions = {}) {
  const key = generateTestKey('RS256');
  const jwks = { keys: [key.publicJwk] };
  const issuedCodes = new Map<string, { nonce: string; codeChallenge: string; redirectUri: string }>();
  let codeCounter = 0;

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return json(discovery);
    }
    if (url === `${ISSUER}/jwks`) {
      return json(jwks);
    }
    if (url === `${ISSUER}/token`) {
      const headers = new Headers(init?.headers);
      const body = new URLSearchParams(String(init?.body ?? ''));
      options.onTokenRequest?.({ headers, body });

      const code = body.get('code') ?? '';
      const record = issuedCodes.get(code);
      if (!record) {
        return json({ error: 'invalid_grant' }, 400);
      }
      const codeVerifier = body.get('code_verifier') ?? '';
      if (pkceChallenge(codeVerifier) !== record.codeChallenge) {
        return json({ error: 'invalid_grant', error_description: 'PKCE mismatch' }, 400);
      }
      const idToken = signJwt(
        futureClaims({
          iss: ISSUER,
          aud: CLIENT_ID,
          sub: 'oidc-user-123',
          ...(options.idTokenProfile ?? { email: 'ada@example.test', name: 'Ada Lovelace' }),
          nonce: options.nonceOverride ?? record.nonce,
        }),
        key,
      );
      return json({
        access_token: 'access-tok-1',
        id_token: idToken,
        token_type: 'Bearer',
      });
    }
    if (url === `${ISSUER}/userinfo`) {
      if (options.userInfoStatus !== undefined) return json({ error: 'down' }, options.userInfoStatus);
      return json({
        sub: 'oidc-user-123',
        ...(options.userInfoProfile ?? { email: 'ada@example.test', name: 'Ada Lovelace' }),
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch;

  function authorize(authUrlString: string): { code: string; state: string } {
    const authUrl = new URL(authUrlString);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    const codeChallenge = authUrl.searchParams.get('code_challenge') ?? '';
    const nonce = authUrl.searchParams.get('nonce') ?? '';
    const state = authUrl.searchParams.get('state') ?? '';
    const redirectUri = authUrl.searchParams.get('redirect_uri') ?? '';
    expect(codeChallenge).not.toBe('');
    expect(nonce).not.toBe('');
    expect(state).not.toBe('');
    const code = `code-${++codeCounter}`;
    issuedCodes.set(code, { nonce, codeChallenge, redirectUri });
    return { code, state };
  }

  return { fetchImpl, authorize };
}

function setup(tokenAuthMethod: OidcTokenAuthMethod = 'client_secret_basic', providerOpts: FakeProviderOptions = {}) {
  const provider = createFakeProvider(providerOpts);
  const client = createOidcClient({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUri: REDIRECT_URI,
    fetch: provider.fetchImpl,
  });
  const sessions = createSessionManager({
    service: 'test-app',
    secret: SESSION_SECRET,
  });
  const onUserCalls: Array<{ subject: string; email?: string }> = [];
  const handlers = createOidcHandlers({
    client,
    sessions,
    paths: { afterLogin: '/home', afterLogout: '/goodbye' },
    tokenAuthMethod,
    onUser: async (identity) => {
      onUserCalls.push({ subject: identity.subject, email: identity.email });
      return {
        sub: identity.subject,
        tenantId: identity.tenantId,
        email: identity.email,
        role: 'member',
      };
    },
  });
  return { provider, client, sessions, handlers, onUserCalls };
}

describe('createOidcHandlers', () => {
  it('completes OIDC sign-in with PKCE, nonce, browser-bound state, and session cookie', async () => {
    const { provider, sessions, handlers, onUserCalls } = setup('client_secret_basic');

    const loginRes = await handlers.login(
      new Request('https://app.example.test/api/auth/login?returnTo=/projects/1'),
    );
    expect(loginRes.status).toBe(302);
    const location = loginRes.headers.get('location')!;
    expect(location).toContain(`${ISSUER}/authorize`);

    const setCookies = loginRes.headers.getSetCookie();
    expect(setCookies.length).toBe(1);
    expect(setCookies[0]).toContain('HttpOnly');
    expect(setCookies[0]).toContain('SameSite=Lax');
    const txCookie = extractCookiePair(setCookies[0]!);

    const { code, state } = provider.authorize(location);

    const cbRes = await handlers.callback(
      new Request(
        `https://app.example.test/api/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
        { headers: { cookie: txCookie } },
      ),
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get('location')).toBe('/projects/1');
    expect(onUserCalls).toEqual([{ subject: 'oidc-user-123', email: 'ada@example.test' }]);

    const cbCookies = cbRes.headers.getSetCookie();
    const sessionCookie = cbCookies.find((c) => c.startsWith(`${sessions.cookieName}=`));
    expect(sessionCookie).toBeDefined();
    const sessionPayload = await sessions.get(
      new Request('https://app.example.test/api/me', {
        headers: { cookie: extractCookiePair(sessionCookie!) },
      }),
    );
    expect(sessionPayload?.sub).toBe('oidc-user-123');
    expect(sessionPayload?.data?.role).toBe('member');

    const logoutRes = await handlers.logout(new Request('https://app.example.test/api/auth/logout', { method: 'POST' }));
    expect(logoutRes.status).toBe(303);
    expect(logoutRes.headers.get('location')).toBe('/goodbye');
    expect(logoutRes.headers.getSetCookie().some((c) => c.includes('Max-Age=0'))).toBe(true);
  });

  it('shares transaction cookie across replicas via txSecret or AUTH_SESSION_SECRET and throws in production when unset', async () => {
    const provider = createFakeProvider();
    const client = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: REDIRECT_URI,
      fetch: provider.fetchImpl,
    });
    const sessions = createSessionManager({ service: 'test-app', secret: SESSION_SECRET });

    expect(() =>
      createOidcHandlers({ client, sessions, env: { NODE_ENV: 'production' } }),
    ).toThrow(/txSecret|AUTH_SESSION_SECRET/);

    const env = { AUTH_SESSION_SECRET: 'shared-replica-secret-value-at-least-32-chars' };
    const handlerA = createOidcHandlers({ client, sessions, env });
    const handlerB = createOidcHandlers({ client, sessions, env });

    const loginRes = await handlerA.login(new Request('https://app.example.test/api/auth/login?returnTo=/日本'));
    const txCookie = extractCookiePair(loginRes.headers.getSetCookie()[0]!);
    const { code, state } = provider.authorize(loginRes.headers.get('location')!);

    const cbRes = await handlerB.callback(
      new Request(
        `https://app.example.test/api/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
        { headers: { cookie: txCookie } },
      ),
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get('location')).toBe('/%E6%97%A5%E6%9C%AC');
  });

  it('validates state before provider errors and never reflects untrusted error text', async () => {
    const { provider, handlers } = setup();
    const loginRes = await handlers.login(new Request('https://app.example.test/api/auth/login'));
    const txCookie = extractCookiePair(loginRes.headers.getSetCookie()[0]!);
    const { state } = provider.authorize(loginRes.headers.get('location')!);

    const badStateRes = await handlers.callback(
      new Request(
        `https://app.example.test/api/auth/callback?error=access_denied&state=wrong`,
        { headers: { cookie: txCookie } },
      ),
    );
    expect(badStateRes.status).toBe(400);
    expect(await badStateRes.json()).toMatchObject({ error: 'invalid_state' });

    const reflectedRes = await handlers.callback(
      new Request(
        `https://app.example.test/api/auth/callback?error=${encodeURIComponent('<b>hi')}&error_description=${encodeURIComponent('Call 0900')}&state=${encodeURIComponent(state)}`,
        { headers: { cookie: txCookie } },
      ),
    );
    expect(reflectedRes.status).toBe(400);
    const reflectedBody = await reflectedRes.text();
    expect(reflectedBody).not.toContain('<b>hi');
    expect(reflectedBody).not.toContain('Call 0900');
    expect(JSON.parse(reflectedBody)).toEqual({
      error: 'provider_error',
      message: 'OIDC provider returned an error',
    });

    const l2 = await handlers.login(new Request('https://app.example.test/api/auth/login'));
    const tc2 = extractCookiePair(l2.headers.getSetCookie()[0]!);
    const a2 = provider.authorize(l2.headers.get('location')!);
    const knownRes = await handlers.callback(
      new Request(
        `https://app.example.test/api/auth/callback?error=access_denied&error_description=secret&state=${encodeURIComponent(a2.state)}`,
        { headers: { cookie: tc2 } },
      ),
    );
    expect(knownRes.status).toBe(400);
    expect(await knownRes.json()).toEqual({
      error: 'access_denied',
      message: 'OIDC provider returned an error',
    });
  });

  it('catches provider/store/hook errors with 502/503, preserves PublicError, and invokes onError safely', async () => {
    const provider = createFakeProvider();
    const sessions = createSessionManager({ service: 'test-app', secret: SESSION_SECRET });
    const events: string[] = [];

    const downClient = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: REDIRECT_URI,
      fetch: async () => {
        throw new Error('connect ECONNREFUSED 192.0.2.1:443');
      },
    });
    const downHandlers = createOidcHandlers({
      client: downClient,
      sessions,
      txSecret: 'test-tx-secret',
      onError: (_err, ctx) => {
        events.push(ctx.step);
        throw new Error('onError boom');
      },
    });
    const loginErrRes = await downHandlers.login(new Request('https://app.example.test/api/auth/login'));
    expect(loginErrRes.status).toBe(502);
    const loginErrText = await loginErrRes.text();
    expect(loginErrText).not.toContain('ECONNREFUSED');
    expect(JSON.parse(loginErrText)).toMatchObject({ error: 'provider_unavailable' });
    expect(events).toEqual(['login']);

    const okClient = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: REDIRECT_URI,
      fetch: provider.fetchImpl,
    });
    const dbFailHandlers = createOidcHandlers({
      client: okClient,
      sessions: {
        cookieName: 'af_test_app_session',
        create: async () => {
          throw new Error('pg: password authentication failed');
        },
        get: async () => null,
        destroy: async () => {
          throw new Error('redis: connection reset');
        },
        revokeSubject: async () => 0,
      },
      txSecret: 'test-tx-secret',
      onError: (_err, ctx) => events.push(ctx.step),
    });
    const l1 = await dbFailHandlers.login(new Request('https://app.example.test/api/auth/login'));
    const tc1 = extractCookiePair(l1.headers.getSetCookie()[0]!);
    const a1 = provider.authorize(l1.headers.get('location')!);
    const cb503 = await dbFailHandlers.callback(
      new Request(
        `https://app.example.test/api/auth/callback?code=${encodeURIComponent(a1.code)}&state=${encodeURIComponent(a1.state)}`,
        { headers: { cookie: tc1 } },
      ),
    );
    expect(cb503.status).toBe(503);
    const cb503Text = await cb503.text();
    expect(cb503Text).not.toContain('pg:');
    expect(JSON.parse(cb503Text)).toMatchObject({ error: 'service_unavailable' });

    const logout503 = await dbFailHandlers.logout(
      new Request('https://app.example.test/api/auth/logout', { method: 'POST' }),
    );
    expect(logout503.status).toBe(503);
    const logout503Text = await logout503.text();
    expect(logout503Text).not.toContain('redis:');
    expect(logout503.headers.getSetCookie().some((c) => c.includes('Max-Age=0'))).toBe(true);
    expect(events).toEqual(['login', 'callback', 'logout']);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const publicErrHandlers = createOidcHandlers({
        client: okClient,
        sessions,
        txSecret: 'test-tx-secret',
        onUser: () => {
          throw new PublicError(409, 'account_conflict', 'Account already linked');
        },
      });
      const l2 = await publicErrHandlers.login(new Request('https://app.example.test/api/auth/login'));
      const tc2 = extractCookiePair(l2.headers.getSetCookie()[0]!);
      const a2 = provider.authorize(l2.headers.get('location')!);
      const publicRes = await publicErrHandlers.callback(
        new Request(
          `https://app.example.test/api/auth/callback?code=${encodeURIComponent(a2.code)}&state=${encodeURIComponent(a2.state)}`,
          { headers: { cookie: tc2 } },
        ),
      );
      expect(publicRes.status).toBe(409);
      expect(await publicRes.json()).toEqual({ error: 'account_conflict', message: 'Account already linked' });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('step=callback'));

      // Cross-entrypoint error (not instanceof PublicError, marked with PUBLIC_ERROR_SYMBOL)
      class ForeignPublicError extends Error {
        readonly [PUBLIC_ERROR_SYMBOL] = true as const;
        readonly status = 409;
        readonly code = 'taken';
      }
      const foreignHandlers = createOidcHandlers({
        client: okClient,
        sessions,
        txSecret: 'test-tx-secret',
        onUser: () => {
          const err = new ForeignPublicError('Name taken');
          expect(err).not.toBeInstanceOf(PublicError);
          throw err;
        },
      });
      const l3 = await foreignHandlers.login(new Request('https://app.example.test/api/auth/login'));
      const tc3 = extractCookiePair(l3.headers.getSetCookie()[0]!);
      const a3 = provider.authorize(l3.headers.get('location')!);
      const foreignRes = await foreignHandlers.callback(
        new Request(
          `https://app.example.test/api/auth/callback?code=${encodeURIComponent(a3.code)}&state=${encodeURIComponent(a3.state)}`,
          { headers: { cookie: tc3 } },
        ),
      );
      expect(foreignRes.status).toBe(409);
      expect(await foreignRes.json()).toEqual({ error: 'taken', message: 'Name taken' });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('enforces resolveOidcAccess (no_role -> 403, firstUserAdmin -> admin)', async () => {
    const provider = createFakeProvider();
    const client = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: REDIRECT_URI,
      fetch: provider.fetchImpl,
      defaultRole: 'none',
    });
    const sessions = createSessionManager({ service: 'test-app', secret: SESSION_SECRET });

    const deniedHandlers = createOidcHandlers({
      client,
      sessions,
      access: { firstUserAdmin: true },
      isFirstUser: () => false,
    });
    const loginRes = await deniedHandlers.login(new Request('https://app.example.test/api/auth/login'));
    const txCookie = extractCookiePair(loginRes.headers.getSetCookie()[0]!);
    const { code, state } = provider.authorize(loginRes.headers.get('location')!);
    const deniedRes = await deniedHandlers.callback(
      new Request(
        `https://app.example.test/api/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
        { headers: { cookie: txCookie } },
      ),
    );
    expect(deniedRes.status).toBe(403);

    const firstHandlers = createOidcHandlers({
      client,
      sessions,
      access: { firstUserAdmin: true },
      isFirstUser: () => true,
    });
    const l2 = await firstHandlers.login(new Request('https://app.example.test/api/auth/login'));
    const tc2 = extractCookiePair(l2.headers.getSetCookie()[0]!);
    const a2 = provider.authorize(l2.headers.get('location')!);
    const okRes = await firstHandlers.callback(
      new Request(
        `https://app.example.test/api/auth/callback?code=${encodeURIComponent(a2.code)}&state=${encodeURIComponent(a2.state)}`,
        { headers: { cookie: tc2 } },
      ),
    );
    expect(okRes.status).toBe(302);
    const sessCookie = extractCookiePair(
      okRes.headers.getSetCookie().find((c) => c.startsWith(`${sessions.cookieName}=`))!,
    );
    const session = await sessions.get(new Request('https://app.example.test/', { headers: { cookie: sessCookie } }));
    expect(session?.data?.roles).toEqual(['admin']);
  });

  it.each([
    ['client configuration', { roleMapping: { admins: 'admin' } }, undefined],
    ['handler option access', {}, { roleMapping: { admins: 'admin' } }],
  ])('answers 503 with retry-after when UserInfo is away and a group rule is set in the %s', async (_name, clientRule, access) => {
    const provider = createFakeProvider({ userInfoStatus: 500 });
    const client = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: REDIRECT_URI,
      fetch: provider.fetchImpl,
      warn: () => {},
      ...clientRule,
    });
    const sessions = createSessionManager({ service: 'test-app', secret: SESSION_SECRET });
    const handlers = createOidcHandlers({ client, sessions, ...(access ? { access } : {}) });
    const login = await handlers.login(new Request('https://app.example.test/api/auth/login'));
    const cookie = extractCookiePair(login.headers.getSetCookie()[0]!);
    const { code, state } = provider.authorize(login.headers.get('location')!);
    const res = await handlers.callback(
      new Request(`https://app.example.test/api/auth/callback?code=${code}&state=${encodeURIComponent(state)}`, {
        headers: { cookie },
      }),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(await res.json()).toMatchObject({ error: 'oidc_unavailable' });
    expect(res.headers.getSetCookie().some((c) => c.startsWith(`${sessions.cookieName}=`))).toBe(false);
  });

  it('sanitizes unsafe returnTo values to /', async () => {
    const { provider, handlers } = setup();
    const loginRes = await handlers.login(
      new Request('https://app.example.test/api/auth/login?returnTo=//evil.com'),
    );
    const txCookie = extractCookiePair(loginRes.headers.getSetCookie()[0]!);
    const { code, state } = provider.authorize(loginRes.headers.get('location')!);

    const cbRes = await handlers.callback(
      new Request(
        `https://app.example.test/api/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
        { headers: { cookie: txCookie } },
      ),
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get('location')).toBe('/');
  });

  it('rejects wrong state', async () => {
    const { provider, handlers, onUserCalls } = setup();
    const loginRes = await handlers.login(new Request('https://app.example.test/api/auth/login'));
    const txCookie = extractCookiePair(loginRes.headers.getSetCookie()[0]!);
    const { code } = provider.authorize(loginRes.headers.get('location')!);

    const cbRes = await handlers.callback(
      new Request(`https://app.example.test/api/auth/callback?code=${encodeURIComponent(code)}&state=wrong-state`, {
        headers: { cookie: txCookie },
      }),
    );
    expect(cbRes.status).toBe(400);
    expect(onUserCalls).toHaveLength(0);
  });

  it('rejects wrong nonce in ID token', async () => {
    const { provider, handlers, onUserCalls } = setup('client_secret_basic', {
      nonceOverride: 'attacker-nonce',
    });
    const loginRes = await handlers.login(new Request('https://app.example.test/api/auth/login'));
    const txCookie = extractCookiePair(loginRes.headers.getSetCookie()[0]!);
    const { code, state } = provider.authorize(loginRes.headers.get('location')!);

    const cbRes = await handlers.callback(
      new Request(
        `https://app.example.test/api/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
        { headers: { cookie: txCookie } },
      ),
    );
    expect(cbRes.status).toBe(401);
    expect(onUserCalls).toHaveLength(0);
  });

  it('rejects state from another browser (missing or mismatched tx cookie)', async () => {
    const { provider, handlers, onUserCalls } = setup();
    const browserARes = await handlers.login(new Request('https://app.example.test/api/auth/login'));
    const { code, state: stateA } = provider.authorize(browserARes.headers.get('location')!);

    // No cookie at all
    const noCookieRes = await handlers.callback(
      new Request(
        `https://app.example.test/api/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(stateA)}`,
      ),
    );
    expect(noCookieRes.status).toBe(400);

    // Browser B's own tx cookie paired with Browser A's state
    const browserBRes = await handlers.login(new Request('https://app.example.test/api/auth/login'));
    const txCookieB = extractCookiePair(browserBRes.headers.getSetCookie()[0]!);
    const crossBrowserRes = await handlers.callback(
      new Request(
        `https://app.example.test/api/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(stateA)}`,
        { headers: { cookie: txCookieB } },
      ),
    );
    expect(crossBrowserRes.status).toBe(400);
    expect(onUserCalls).toHaveLength(0);
  });

  it('supports both client_secret_basic and client_secret_post token auth methods', async () => {
    const basicSeen: Array<{ auth: string | null; bodySecret: string | null }> = [];
    const basicSetup = setup('client_secret_basic', {
      onTokenRequest: ({ headers, body }) => {
        basicSeen.push({ auth: headers.get('authorization'), bodySecret: body.get('client_secret') });
      },
    });
    const r1 = await basicSetup.handlers.login(new Request('https://app.example.test/api/auth/login'));
    const c1 = extractCookiePair(r1.headers.getSetCookie()[0]!);
    const a1 = basicSetup.provider.authorize(r1.headers.get('location')!);
    const cb1 = await basicSetup.handlers.callback(
      new Request(`https://app.example.test/api/auth/callback?code=${a1.code}&state=${a1.state}`, {
        headers: { cookie: c1 },
      }),
    );
    expect(cb1.status).toBe(302);
    expect(basicSeen[0]?.auth).toBe(`Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`);
    expect(basicSeen[0]?.bodySecret).toBeNull();

    const postSeen: Array<{ auth: string | null; bodySecret: string | null }> = [];
    const postSetup = setup('client_secret_post', {
      onTokenRequest: ({ headers, body }) => {
        postSeen.push({ auth: headers.get('authorization'), bodySecret: body.get('client_secret') });
      },
    });
    const r2 = await postSetup.handlers.login(new Request('https://app.example.test/api/auth/login'));
    const c2 = extractCookiePair(r2.headers.getSetCookie()[0]!);
    const a2 = postSetup.provider.authorize(r2.headers.get('location')!);
    const cb2 = await postSetup.handlers.callback(
      new Request(`https://app.example.test/api/auth/callback?code=${a2.code}&state=${a2.state}`, {
        headers: { cookie: c2 },
      }),
    );
    expect(cb2.status).toBe(302);
    expect(postSeen[0]?.auth).toBeNull();
    expect(postSeen[0]?.bodySecret).toBe(CLIENT_SECRET);
  });

  it('caches one client per configuration and caches discovery for 1 hour', () => {
    expect(DISCOVERY_CACHE_MS).toBe(60 * 60_000);
    const opts = {
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
    };
    const c1 = createOidcClient(opts);
    const c2 = createOidcClient({ ...opts });
    const c3 = createOidcClient({ ...opts, clientId: 'client-2' });
    expect(c1).toBe(c2);
    expect(c1).not.toBe(c3);
  });

  it('returns 502 oidc_provider_error without provider address on token/key network fault, timeout, or 5xx, and 401 on invalid code', async () => {
    let tokenMode: 'ok' | 'network' | 'timeout' | '500' = 'ok';
    let jwksMode: 'ok' | 'network' | '500' = 'ok';
    const baseProvider = createFakeProvider();

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${ISSUER}/token`) {
        if (tokenMode === 'network') {
          throw new Error(`connect ECONNREFUSED ${ISSUER}/token`);
        }
        if (tokenMode === 'timeout') {
          throw new DOMException(`Timed out fetching ${ISSUER}/token`, 'TimeoutError');
        }
        if (tokenMode === '500') {
          return json({ error: 'server_error' }, 500);
        }
      }
      if (url === `${ISSUER}/jwks`) {
        if (jwksMode === 'network') {
          throw new Error(`connect ECONNREFUSED ${ISSUER}/jwks`);
        }
        if (jwksMode === '500') {
          return json({ error: 'server_error' }, 500);
        }
      }
      return baseProvider.fetchImpl(input, init);
    }) as typeof fetch;

    const client = createOidcClient({
      issuer: ISSUER,
      clientId: 'client-f26',
      clientSecret: CLIENT_SECRET,
      redirectUri: REDIRECT_URI,
      fetch: fetchImpl,
    });
    const sessions = createSessionManager({ service: 'test-app', secret: SESSION_SECRET });
    const loggedErrors: unknown[] = [];
    const handlers = createOidcHandlers({
      client,
      sessions,
      txSecret: 'test-tx-secret',
      onError: (err, ctx) => {
        if (ctx.step === 'callback') loggedErrors.push(err);
      },
    });

    async function runCallback(overrideCode?: string): Promise<Response> {
      const loginRes = await handlers.login(new Request('https://app.example.test/api/auth/login'));
      const txCookie = extractCookiePair(loginRes.headers.getSetCookie()[0]!);
      const { code, state } = baseProvider.authorize(loginRes.headers.get('location')!);
      return handlers.callback(
        new Request(
          `https://app.example.test/api/auth/callback?code=${encodeURIComponent(overrideCode ?? code)}&state=${encodeURIComponent(state)}`,
          { headers: { cookie: txCookie } },
        ),
      );
    }

    // 1. Token address away (network fault) -> 502 oidc_provider_error
    tokenMode = 'network';
    const tokenNetRes = await runCallback();
    expect(tokenNetRes.status).toBe(502);
    const tokenNetText = await tokenNetRes.text();
    expect(tokenNetText).not.toContain(ISSUER);
    expect(tokenNetText).not.toContain('ECONNREFUSED');
    expect(JSON.parse(tokenNetText)).toEqual({
      error: 'oidc_provider_error',
      message: expect.any(String),
    });

    // 2. Token timeout -> 502 oidc_provider_error
    tokenMode = 'timeout';
    const tokenTimeoutRes = await runCallback();
    expect(tokenTimeoutRes.status).toBe(502);
    const tokenTimeoutText = await tokenTimeoutRes.text();
    expect(tokenTimeoutText).not.toContain(ISSUER);
    expect(JSON.parse(tokenTimeoutText)).toEqual({
      error: 'oidc_provider_error',
      message: expect.any(String),
    });

    // 3. Token 500 -> 502 oidc_provider_error
    tokenMode = '500';
    const token500Res = await runCallback();
    expect(token500Res.status).toBe(502);
    const token500Text = await token500Res.text();
    expect(token500Text).not.toContain(ISSUER);
    expect(JSON.parse(token500Text)).toEqual({
      error: 'oidc_provider_error',
      message: expect.any(String),
    });

    // 4. JWKS (key) 500 -> 502 oidc_provider_error (no provider address)
    tokenMode = 'ok';
    jwksMode = '500';
    const jwks500Res = await runCallback();
    expect(jwks500Res.status).toBe(502);
    const jwks500Text = await jwks500Res.text();
    expect(jwks500Text).not.toContain(ISSUER);
    expect(JSON.parse(jwks500Text)).toEqual({
      error: 'oidc_provider_error',
      message: expect.any(String),
    });

    // 5. JWKS (key) network fault -> 502 oidc_provider_error (no provider address)
    jwksMode = 'network';
    const jwksNetRes = await runCallback();
    expect(jwksNetRes.status).toBe(502);
    const jwksNetText = await jwksNetRes.text();
    expect(jwksNetText).not.toContain(ISSUER);
    expect(JSON.parse(jwksNetText)).toEqual({
      error: 'oidc_provider_error',
      message: expect.any(String),
    });

    // 6. Invalid code -> 401 (no provider address)
    jwksMode = 'ok';
    const invalidCodeRes = await runCallback('invalid-code');
    expect(invalidCodeRes.status).toBe(401);
    const invalidCodeText = await invalidCodeRes.text();
    expect(invalidCodeText).not.toContain(ISSUER);

    expect(loggedErrors).toHaveLength(6);
  });
});

async function signIn(
  providerOpts: FakeProviderOptions,
  onUser?: (identity: ExchangeAndVerifyResult) => OidcOnUserResult,
) {
  const provider = createFakeProvider(providerOpts);
  const client = createOidcClient({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUri: REDIRECT_URI,
    fetch: provider.fetchImpl,
  });
  const sessions = createSessionManager({ service: 'test-app', secret: SESSION_SECRET });
  const handlers = createOidcHandlers({ client, sessions, txSecret: 'test-tx-secret', ...(onUser ? { onUser } : {}) });
  const loginRes = await handlers.login(new Request('https://app.example.test/api/auth/login'));
  const txCookie = extractCookiePair(loginRes.headers.getSetCookie()[0]!);
  const { code, state } = provider.authorize(loginRes.headers.get('location')!);
  const res = await handlers.callback(
    new Request(
      `https://app.example.test/api/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      { headers: { cookie: txCookie } },
    ),
  );
  expect(res.status).toBe(302);
  const cookie = extractCookiePair(
    res.headers.getSetCookie().find((c) => c.startsWith(`${sessions.cookieName}=`))!,
  );
  return sessions.get(new Request('https://app.example.test/api/me', { headers: { cookie } }));
}

describe('session name after OIDC sign-in', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['name', { name: 'Ada Lovelace', preferred_username: 'ada', email: 'ada@example.test' }, 'Ada Lovelace'],
    ['preferred_username', { preferred_username: 'ada', email: 'ada@example.test' }, 'ada'],
    ['email', { email: 'ada@example.test' }, 'ada@example.test'],
    ['preferred_username when name is blank', { name: ' ', preferred_username: 'ada' }, 'ada'],
  ];

  describe.each(cases)('taken from %s', (_source, profile, expected) => {
    const providerOpts = { idTokenProfile: profile, userInfoProfile: profile };

    it('without onUser', async () => {
      const session = await signIn(providerOpts);
      expect(session?.data?.name).toBe(expected);
    });

    it('when onUser returns no session data', async () => {
      const session = await signIn(providerOpts, () => undefined);
      expect(session?.data?.name).toBe(expected);
    });

    it.each([
      ['no name', {}],
      ['an undefined name', { name: undefined }],
      ['a null name', { name: null }],
      ['a blank name', { name: '' }],
    ])('when onUser returns %s', async (_label, extra) => {
      const returned = { sub: 'app-user-1', role: 'member', ...extra };
      const session = await signIn(providerOpts, () => returned);
      expect(session?.sub).toBe('app-user-1');
      expect(session?.data).toMatchObject({ role: 'member', name: expected });
      expect(returned).toEqual({ sub: 'app-user-1', role: 'member', ...extra });
    });

    it('keeps the name onUser returns', async () => {
      const session = await signIn(providerOpts, () => ({ sub: 'app-user-1', name: 'Countess' }));
      expect(session?.data?.name).toBe('Countess');
    });
  });

  it('sets no name when the provider sends none of the three claims', async () => {
    const providerOpts = { idTokenProfile: {}, userInfoProfile: {} };
    expect((await signIn(providerOpts))?.data).not.toHaveProperty('name');
    expect((await signIn(providerOpts, () => ({ sub: 'app-user-1' })))?.data ?? {}).not.toHaveProperty('name');
  });
});

describe('email_verified from UserInfo', () => {
  async function verifiedAfterSignIn(providerOpts: FakeProviderOptions) {
    let claims: Record<string, unknown> = {};
    await signIn(providerOpts, (identity) => {
      claims = identity.claims;
      return undefined;
    });
    return claims;
  }

  it('arrives together with an email from UserInfo', async () => {
    const claims = await verifiedAfterSignIn({
      idTokenProfile: {},
      userInfoProfile: { email: 'ada@example.test', email_verified: true },
    });
    expect(claims).toMatchObject({ email: 'ada@example.test', email_verified: true });
  });

  it('arrives when UserInfo has the same email as the ID token', async () => {
    const claims = await verifiedAfterSignIn({
      idTokenProfile: { email: 'ada@example.test' },
      userInfoProfile: { email: 'ada@example.test', email_verified: true },
    });
    expect(claims.email_verified).toBe(true);
  });

  it.each([
    ['a different email', { email: 'other@example.test', email_verified: true }],
    ['no email', { email_verified: true }],
  ])('does not verify the ID token email when UserInfo has %s', async (_label, userInfoProfile) => {
    const claims = await verifiedAfterSignIn({ idTokenProfile: { email: 'ada@example.test' }, userInfoProfile });
    expect(claims.email).toBe('ada@example.test');
    expect(claims).not.toHaveProperty('email_verified');
  });

  const base = { iss: ISSUER, sub: 'u1', aud: CLIENT_ID, exp: 2, iat: 1 };

  it('keeps the value of the ID token', () => {
    const merged = mergeUserInfoClaims(
      { ...base, email: 'ada@example.test', email_verified: false },
      { sub: 'u1', email: 'ada@example.test', email_verified: true },
    );
    expect(merged.email_verified).toBe(false);
  });

  it('takes the value belonging to an email from UserInfo over one the ID token sent without an email', () => {
    const merged = mergeUserInfoClaims(
      { ...base, email_verified: true },
      { sub: 'u1', email: 'ada@example.test', email_verified: false },
    );
    expect(merged.email_verified).toBe(false);
  });

  it('ignores a value that is not a boolean', () => {
    const merged = mergeUserInfoClaims(base, { sub: 'u1', email: 'ada@example.test', email_verified: 'false' });
    expect(merged).not.toHaveProperty('email_verified');
  });
});
