import { describe, expect, it, vi } from 'vitest';
import { PublicError } from '../../src/ops/errors.js';
import { PUBLIC_ERROR_SYMBOL } from '../../src/ops/publicErrorMark.js';
import {
  createLocalLoginThrottler,
  createLoginCapabilitiesHandler,
  createLocalLoginHandler,
  createSessionInfoHandler,
  createSessionManager,
  hashPassword,
  resetLocalLoginThrottle,
  type Actor,
  type FirstRunStore,
  type LocalUserRecord,
} from '../../src/auth/index.js';

const TEST_SECRET = 'test-session-secret-with-plenty-of-entropy-123456';

function jsonPost(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: new URL(url).origin,
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('createLocalLoginHandler', () => {
  it('sets session cookie and returns normalized user on valid credentials', async () => {
    resetLocalLoginThrottle();
    const sessions = createSessionManager({ service: 'testsvc', secret: TEST_SECRET, publicUrl: 'https://app.example' });
    const onSignedIn = vi.fn();
    const user: LocalUserRecord = {
      id: 'usr-1',
      username: 'alice',
      passwordHash: 'hash',
      role: 'admin',
      isActive: true,
      tenantId: 'acme',
      displayName: 'Alice Example',
      sessionVersion: 3,
    };

    const handler = createLocalLoginHandler({
      sessions,
      verify: async ({ username, password }) => (username === 'alice' && password === 'correct-pass' ? user : null),
      onSignedIn,
    });

    const response = await handler(jsonPost('https://app.example/api/auth/login', {
      username: 'alice',
      password: 'correct-pass',
    }));

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const setCookie = response.headers.get('set-cookie');
    expect(setCookie).toBeTruthy();
    expect(setCookie).toContain('af_testsvc_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');

    const body = await response.json();
    expect(body).toEqual({
      authenticated: true,
      user: {
        id: 'usr-1',
        label: 'Alice Example',
        role: 'admin',
        authMethod: 'local',
        tenantId: 'acme',
      },
    });

    expect(onSignedIn).toHaveBeenCalledTimes(1);
    expect(onSignedIn.mock.calls[0]?.[0]).toMatchObject({ user });
  });

  it('gives the exact same 401 reply form for wrong password on known and unknown users', async () => {
    resetLocalLoginThrottle();
    const sessions = createSessionManager({ service: 'testsvc', secret: TEST_SECRET });
    const passwordHash = await hashPassword('right-password-123');
    const knownUser: LocalUserRecord = {
      id: 'usr-1',
      username: 'alice',
      passwordHash,
      role: 'user',
      isActive: true,
      tenantId: 'default',
    };

    const handler = createLocalLoginHandler({
      sessions,
      verify: async ({ username, password }) => {
        if (username === 'alice' && password === 'right-password-123') return knownUser;
        return null;
      },
    });

    const wrongPassKnown = await handler(jsonPost('https://app.example/api/auth/login', {
      username: 'alice',
      password: 'wrong-password',
    }));
    const wrongPassUnknown = await handler(jsonPost('https://app.example/api/auth/login', {
      username: 'nobody',
      password: 'wrong-password',
    }));

    expect(wrongPassKnown.status).toBe(401);
    expect(wrongPassUnknown.status).toBe(401);
    expect(wrongPassKnown.headers.get('set-cookie')).toBeNull();
    expect(wrongPassUnknown.headers.get('set-cookie')).toBeNull();
    expect(wrongPassKnown.headers.get('cache-control')).toBe('no-store');
    expect(wrongPassUnknown.headers.get('cache-control')).toBe('no-store');

    const bodyKnown = await wrongPassKnown.json();
    const bodyUnknown = await wrongPassUnknown.json();
    expect(bodyKnown).toEqual(bodyUnknown);
    expect(bodyKnown).toEqual({
      error: 'invalid_credentials',
      message: 'Invalid username or password',
    });
  });

  it('returns 429 with Retry-After when throttle limit is exceeded', async () => {
    const sessions = createSessionManager({ service: 'testsvc', secret: TEST_SECRET });
    const throttle = createLocalLoginThrottler({ rpm: 2, windowMs: 60_000 });
    const verify = vi.fn(async () => null);

    const handler = createLocalLoginHandler({
      sessions,
      verify,
      throttle,
    });

    const makeReq = () =>
      jsonPost('https://app.example/api/auth/login', {
        username: 'throttled-user',
        password: 'bad',
      });

    expect((await handler(makeReq())).status).toBe(401);
    expect((await handler(makeReq())).status).toBe(401);

    const limited = await handler(makeReq());
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(limited.headers.get('cache-control')).toBe('no-store');
    expect(await limited.json()).toEqual({ error: 'rate_limited' });
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('enforces core-303 browser CSRF and media-type checks on sign-in', async () => {
    resetLocalLoginThrottle();
    const sessions = createSessionManager({ service: 'testsvc', secret: TEST_SECRET });
    const verify = vi.fn(async () => null);
    const handler = createLocalLoginHandler({ sessions, verify });

    const crossOrigin = await handler(
      jsonPost('https://app.example/api/auth/login', { username: 'a', password: 'b' }, {
        origin: 'https://evil.example',
      }),
    );
    expect(crossOrigin.status).toBe(403);
    expect((await crossOrigin.json()).error).toBe('csrf_origin_mismatch');

    const nullOrigin = await handler(
      jsonPost('https://app.example/api/auth/login', { username: 'a', password: 'b' }, {
        origin: 'null',
      }),
    );
    expect(nullOrigin.status).toBe(403);

    const wrongMedia = await handler(
      new Request('https://app.example/api/auth/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'https://app.example',
        },
        body: 'username=a&password=b',
      }),
    );
    expect(wrongMedia.status).toBe(415);
    expect((await wrongMedia.json()).error).toBe('unsupported_media_type');
    expect(verify).not.toHaveBeenCalled();
  });

  it('rejects non-POST with 405 and LOCAL_LOGIN_ENABLED=false with 403', async () => {
    const sessions = createSessionManager({ service: 'testsvc', secret: TEST_SECRET });
    const verify = vi.fn(async () => null);

    const disabledHandler = createLocalLoginHandler({
      sessions,
      verify,
      env: { LOCAL_LOGIN_ENABLED: 'false' },
    });

    const getRes = await disabledHandler(new Request('https://app.example/api/auth/login', { method: 'GET' }));
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');

    const postRes = await disabledHandler(
      jsonPost('https://app.example/api/auth/login', { username: 'alice', password: 'secret' }),
    );
    expect(postRes.status).toBe(403);
    expect((await postRes.json()).error).toBe('local_login_disabled');
    expect(verify).not.toHaveBeenCalled();
  });

  it('supports mapResponse to preserve legacy login response fields', async () => {
    resetLocalLoginThrottle();
    const sessions = createSessionManager({ service: 'testsvc', secret: TEST_SECRET });
    const user: LocalUserRecord = {
      id: 'usr-legacy',
      username: 'legacy',
      passwordHash: 'hash',
      role: 'admin',
      isActive: true,
      tenantId: 'default',
    };

    const handler = createLocalLoginHandler({
      sessions,
      verify: async () => user,
      mapResponse: (_payload, { user: signedInUser }) => ({
        legacyUserId: signedInUser.id,
        username: signedInUser.username,
      }),
    });

    const res = await handler(
      jsonPost('https://app.example/api/auth/login', { username: 'legacy', password: 'pw' }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain('af_testsvc_session=');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ legacyUserId: 'usr-legacy', username: 'legacy' });
  });
});

describe('createSessionInfoHandler', () => {
  it('returns 200 with authenticated: false and user: null when nobody is signed in', async () => {
    const handler = createSessionInfoHandler({
      authenticate: async () => null,
    });

    const res = await handler(new Request('https://app.example/api/auth/session'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ authenticated: false, user: null });
  });

  it('returns 200 with normalized { id, label, role, authMethod, tenantId } for signed-in actor', async () => {
    const actor: Actor = {
      subject: 'oidc|123',
      tenantId: 'tenant-a',
      authMethod: 'oidc',
      roles: ['admin'],
    };

    const handler = createSessionInfoHandler({
      authenticate: async () => ({ ...actor, displayName: 'Jane Doe' }),
    });

    const res = await handler(new Request('https://app.example/api/auth/session'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      authenticated: true,
      user: {
        id: 'oidc|123',
        label: 'Jane Doe',
        role: 'admin',
        authMethod: 'oidc',
        tenantId: 'tenant-a',
      },
    });
  });

  it('supports mapResponse and rejects non-GET with 405', async () => {
    const handler = createSessionInfoHandler({
      authenticate: async () => null,
      mapResponse: (payload) => ({ signedIn: payload.authenticated, profile: payload.user }),
    });

    const getRes = await handler(new Request('https://app.example/api/auth/session'));
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ signedIn: false, profile: null });

    const postRes = await handler(new Request('https://app.example/api/auth/session', { method: 'POST' }));
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get('allow')).toBe('GET');
  });
});

describe('createLoginCapabilitiesHandler', () => {
  it('reports local, oidc, and bootstrap on and off based on env and store', async () => {
    const emptyStore: Pick<FirstRunStore, 'countUsers'> = { countUsers: async () => 0 };
    const populatedStore: Pick<FirstRunStore, 'countUsers'> = { countUsers: async () => 1 };

    // Default env: local on, oidc off, bootstrap on when store is empty
    const h1 = createLoginCapabilitiesHandler({ env: {}, store: emptyStore });
    const r1 = await h1(new Request('https://app.example/api/auth/capabilities'));
    expect(r1.status).toBe(200);
    expect(r1.headers.get('cache-control')).toBe('no-store');
    expect(await r1.json()).toEqual({ local: true, oidc: false, bootstrap: true });

    // Public OIDC client (issuer + client id, no secret, OIDC_ENABLED unset) -> oidc: true
    // Populated store -> bootstrap: false
    const h2 = createLoginCapabilitiesHandler({
      env: {
        OIDC_ISSUER: 'https://idp.example',
        OIDC_CLIENT_ID: 'public-web-client',
      },
      store: populatedStore,
    });
    expect(await (await h2(new Request('https://app.example/api/auth/capabilities'))).json()).toEqual({
      local: true,
      oidc: true,
      bootstrap: false,
    });

    // OIDC_ENABLED=false turns oidc off even when issuer and client id are set
    // LOCAL_LOGIN_ENABLED=false turns local off
    const h3 = createLoginCapabilitiesHandler({
      env: {
        LOCAL_LOGIN_ENABLED: 'false',
        OIDC_ISSUER: 'https://idp.example',
        OIDC_CLIENT_ID: 'public-web-client',
        OIDC_ENABLED: 'false',
      },
      store: populatedStore,
    });
    expect(await (await h3(new Request('https://app.example/api/auth/capabilities'))).json()).toEqual({
      local: false,
      oidc: false,
      bootstrap: false,
    });

    // LOCAL_ADMIN_* env disables first-run bootstrap even on empty store
    const h4 = createLoginCapabilitiesHandler({
      env: {
        LOCAL_ADMIN_USERNAME: 'admin',
        LOCAL_ADMIN_PASSWORD_HASH: 'scrypt$16384$8$1$salt$hash',
      },
      store: emptyStore,
    });
    expect(await (await h4(new Request('https://app.example/api/auth/capabilities'))).json()).toEqual({
      local: true,
      oidc: false,
      bootstrap: false,
    });
  });

  it('supports mapResponse and rejects non-GET with 405', async () => {
    const handler = createLoginCapabilitiesHandler({
      env: {
        OIDC_ISSUER: 'https://idp.example',
        OIDC_CLIENT_ID: 'client-1',
      },
      mapResponse: ({ local: localEnabled, oidc: oidcEnabled }) => ({ localEnabled, oidcEnabled }),
    });

    const getRes = await handler(new Request('https://app.example/api/auth/capabilities'));
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('cache-control')).toBe('no-store');
    expect(await getRes.json()).toEqual({ localEnabled: true, oidcEnabled: true });

    const postRes = await handler(new Request('https://app.example/api/auth/capabilities', { method: 'POST' }));
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get('allow')).toBe('GET');
  });
});

describe('auth routes error handling, session cleanup, and Response mapResponse', () => {
  it('catches raw exceptions with 503 + onError, preserves marked PublicError, destroys session if onSignedIn fails, and refuses missing user id', async () => {
    const errors: string[] = [];
    const destroyed: string[] = [];
    const sessions = {
      cookieName: 'af_test_session',
      create: async () => ({ token: 'tok-1', setCookie: 'af_test_session=tok-1; Path=/; HttpOnly' }),
      get: async () => null,
      destroy: async (req: Request) => {
        destroyed.push(req.headers.get('cookie') ?? '');
        return 'af_test_session=; Max-Age=0';
      },
      revokeSubject: async () => 0,
    };

    // Missing id -> 503, no session created
    const noIdHandler = createLocalLoginHandler({
      sessions,
      verify: async () => ({ username: 'alice' }),
      onError: (_err, ctx) => errors.push(ctx.step),
    });
    const noIdRes = await noIdHandler(
      new Request('https://app.example/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://app.example' },
        body: JSON.stringify({ username: 'alice', password: 'pw' }),
      }),
    );
    expect(noIdRes.status).toBe(503);
    expect(noIdRes.headers.get('cache-control')).toBe('no-store');
    expect(await noIdRes.json()).toMatchObject({ error: 'service_unavailable' });
    expect(destroyed).toHaveLength(0);

    // onSignedIn fails after session created -> session destroyed + 503
    const onSignedInFail = createLocalLoginHandler({
      sessions,
      verify: async () => ({ id: 'u1', username: 'alice', roles: ['admin', 'editor'], displayName: 'Alice', email: 'a@x.test' }),
      onSignedIn: async () => {
        throw new Error('db: connection refused');
      },
      onError: (_err, ctx) => errors.push(ctx.step),
    });
    const failRes = await onSignedInFail(
      new Request('https://app.example/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://app.example' },
        body: JSON.stringify({ username: 'alice', password: 'pw' }),
      }),
    );
    expect(failRes.status).toBe(503);
    expect(await failRes.text()).not.toContain('connection refused');
    expect(destroyed).toEqual(['af_test_session=tok-1']);

    // Foreign PublicError keeps status/code/retryAfter
    class ForeignPublicError extends Error {
      readonly [PUBLIC_ERROR_SYMBOL] = true as const;
      readonly status = 429;
      readonly code = 'locked';
      readonly retryAfter = 30;
    }
    const pubHandler = createLocalLoginHandler({
      sessions,
      verify: async () => {
        throw new ForeignPublicError('Locked');
      },
      onError: (_err, ctx) => errors.push(ctx.step),
    });
    const pubRes = await pubHandler(
      new Request('https://app.example/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://app.example' },
        body: JSON.stringify({ username: 'alice', password: 'pw' }),
      }),
    );
    expect(pubRes.status).toBe(429);
    expect(pubRes.headers.get('retry-after')).toBe('30');
    expect(await pubRes.json()).toEqual({ error: 'locked', message: 'Locked' });

    // Session & capabilities unexpected errors -> 503 (e.g., missing OIDC_ISSUER_FILE)
    const sessionErrHandler = createSessionInfoHandler({
      authenticate: async () => {
        throw new Error('redis timeout');
      },
      onError: (_err, ctx) => errors.push(ctx.step),
    });
    const sErrRes = await sessionErrHandler(new Request('https://app.example/api/auth/session'));
    expect(sErrRes.status).toBe(503);
    expect(sErrRes.headers.get('cache-control')).toBe('no-store');

    const capErrHandler = createLoginCapabilitiesHandler({
      env: { OIDC_ISSUER_FILE: '/nonexistent/oidc-issuer-file' },
      onError: (_err, ctx) => errors.push(ctx.step),
    });
    const cErrRes = await capErrHandler(new Request('https://app.example/api/auth/capabilities'));
    expect(cErrRes.status).toBe(503);
    expect(cErrRes.headers.get('cache-control')).toBe('no-store');
    expect(errors).toEqual(['login', 'login', 'login', 'session', 'capabilities']);
  });

  it('preserves set-cookie and cache-control: no-store when mapResponse returns a Response, and stores all roles + name + email', async () => {
    let savedSession: Record<string, unknown> | undefined;
    const sessions = {
      cookieName: 'af_test_session',
      create: async (data: Record<string, unknown>) => {
        savedSession = data;
        return { token: 'tok-2', setCookie: 'af_test_session=tok-2; Path=/; HttpOnly' };
      },
      get: async () => null,
      destroy: async () => 'af_test_session=; Max-Age=0',
      revokeSubject: async () => 0,
    };

    const handler = createLocalLoginHandler({
      sessions: sessions as never,
      verify: async () => ({
        id: 'u1',
        username: 'alice',
        displayName: 'Alice Smith',
        email: 'alice@example.test',
        roles: ['admin', 'editor'],
      }),
      mapResponse: () => new Response(JSON.stringify({ custom: true }), { status: 200 }),
    });

    const res = await handler(
      new Request('https://app.example/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://app.example' },
        body: JSON.stringify({ username: 'alice', password: 'pw' }),
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.getSetCookie()).toContain('af_test_session=tok-2; Path=/; HttpOnly');
    expect(await res.json()).toEqual({ custom: true });
    expect(savedSession).toMatchObject({
      sub: 'u1',
      roles: ['admin', 'editor'],
      name: 'Alice Smith',
      email: 'alice@example.test',
    });
  });
});
