import { describe, expect, it } from 'vitest';
import {
  OidcError,
  createOidcClient,
  createPkcePair,
  extractGroups,
  identityFromClaims,
  mapRoles,
  parseRoleMapping,
  resolveOidcConfig,
  verifyIdToken,
  verifyJwtSignature,
} from '../../src/auth/oidc.js';
import { futureClaims, generateTestKey, pkceChallenge, signJwt, type TestAlg } from './jwt-helpers.js';

const ISSUER = 'https://idp.example.test';
const CLIENT_ID = 'client-1';

const discovery = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/jwks`,
  userinfo_endpoint: `${ISSUER}/userinfo`,
  end_session_endpoint: `${ISSUER}/logout`,
};

function mockFetch(handlers: Record<string, () => Response | Promise<Response>>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const handler = handlers[url];
    if (!handler) throw new Error(`Unexpected fetch: ${url}`);
    return handler();
  }) as typeof fetch;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('resolveOidcConfig', () => {
  it('reads the normalized env contract', () => {
    const config = resolveOidcConfig({
      OIDC_ISSUER: `${ISSUER}/`,
      OIDC_CLIENT_ID: CLIENT_ID,
      OIDC_REDIRECT_URI: 'https://app.example.test/api/auth/callback',
      OIDC_SCOPES: 'openid email groups',
      OIDC_GROUPS_CLAIM: 'roles',
      OIDC_ROLE_MAPPING: 'admins=admin,staff=editor',
      OIDC_ALLOWED_GROUPS: 'admins staff',
    });
    expect(config.issuer).toBe(ISSUER);
    expect(config.scopes).toEqual(['openid', 'email', 'groups']);
    expect(config.groupsClaim).toBe('roles');
    expect(config.roleMapping).toEqual({ admins: 'admin', staff: 'editor' });
    expect(config.allowedGroups).toEqual(['admins', 'staff']);
    expect(config.defaultRole).toBe('user');
  });

  it('throws when required values are missing', () => {
    expect(() => resolveOidcConfig({})).toThrow(/OIDC_ISSUER/);
    expect(() => resolveOidcConfig({ OIDC_ISSUER: ISSUER })).toThrow(/OIDC_CLIENT_ID/);
    expect(() => resolveOidcConfig({ OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: CLIENT_ID })).toThrow(/OIDC_REDIRECT_URI/);
  });
});

describe('parseRoleMapping', () => {
  it('parses JSON and key=value forms', () => {
    expect(parseRoleMapping('{"admins":"admin"}')).toEqual({ admins: 'admin' });
    expect(parseRoleMapping('admins=admin, staff=editor')).toEqual({ admins: 'admin', staff: 'editor' });
    expect(parseRoleMapping(undefined)).toEqual({});
    expect(parseRoleMapping('')).toEqual({});
  });
});

describe('createPkcePair', () => {
  it('derives an S256 challenge from the verifier', () => {
    const verifier = 'a'.repeat(43);
    const pair = createPkcePair(verifier);
    expect(pair.method).toBe('S256');
    expect(pair.codeVerifier).toBe(verifier);
    expect(pair.codeChallenge).toBe(pkceChallenge(verifier));
    expect(pair.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('generates a fresh verifier each call', () => {
    expect(createPkcePair().codeVerifier).not.toBe(createPkcePair().codeVerifier);
  });

  it('rejects verifiers outside the RFC length/charset', () => {
    expect(() => createPkcePair('short')).toThrow(OidcError);
    expect(() => createPkcePair('a'.repeat(129))).toThrow(OidcError);
    expect(() => createPkcePair('a'.repeat(42) + '!')).toThrow(OidcError);
  });
});

describe('JWKS signature verification', () => {
  const algs: TestAlg[] = ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512'];
  for (const alg of algs) {
    it(`verifies ${alg} tokens signed by an ephemeral key`, () => {
      const key = generateTestKey(alg);
      const token = signJwt(futureClaims(), key);
      const header = verifyJwtSignature(token, { keys: [key.publicJwk] });
      expect(header.alg).toBe(alg);
      expect(header.kid).toBe(key.kid);
    });

    it(`rejects ${alg} tokens whose payload was tampered with`, () => {
      const key = generateTestKey(alg);
      const token = signJwt(futureClaims(), key);
      const [header, , signature] = token.split('.') as [string, string, string];
      const tamperedPayload = Buffer.from(JSON.stringify(futureClaims({ sub: 'attacker' }))).toString('base64url');
      expect(() => verifyJwtSignature(`${header}.${tamperedPayload}.${signature}`, { keys: [key.publicJwk] })).toThrow(
        /signature/i,
      );
    });
  }

  it('rejects tokens signed by a different key', () => {
    const signer = generateTestKey('RS256', 'kid-a');
    const other = generateTestKey('RS256', 'kid-b');
    const token = signJwt(futureClaims(), signer);
    expect(() => verifyJwtSignature(token, { keys: [other.publicJwk] })).toThrow(/No matching JWK/);
  });

  it('rejects an unknown kid even when the alg matches', () => {
    const key = generateTestKey('RS256', 'kid-a');
    const token = signJwt(futureClaims(), key);
    const renamed = { ...key.publicJwk, kid: 'kid-z' };
    expect(() => verifyJwtSignature(token, { keys: [renamed] })).toThrow(/No matching JWK/);
  });

  it('rejects the alg=none downgrade', () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify(futureClaims())).toString('base64url');
    expect(() => verifyJwtSignature(`${header}.${payload}.`, { keys: [] })).toThrow(/Unsupported JWT alg/);
  });

  it('honours an algorithm allow-list', () => {
    const key = generateTestKey('RS256');
    const token = signJwt(futureClaims(), key);
    expect(() => verifyJwtSignature(token, { keys: [key.publicJwk] }, ['ES256'])).toThrow(/not allowed/);
  });

  it('rejects malformed tokens', () => {
    expect(() => verifyJwtSignature('not-a-jwt', { keys: [] })).toThrow(/three segments/);
    expect(() => verifyJwtSignature('a.b.c', { keys: [] })).toThrow();
  });
});

describe('verifyIdToken', () => {
  const key = generateTestKey('RS256');

  it('accepts a valid token and returns claims', () => {
    const token = signJwt(futureClaims({ nonce: 'n-1' }), key);
    const claims = verifyIdToken(token, {
      jwks: { keys: [key.publicJwk] },
      issuer: ISSUER,
      audience: CLIENT_ID,
      nonce: 'n-1',
    });
    expect(claims.sub).toBe('user-1');
  });

  it('rejects a nonce mismatch', () => {
    const token = signJwt(futureClaims({ nonce: 'n-1' }), key);
    expect(() =>
      verifyIdToken(token, { jwks: { keys: [key.publicJwk] }, issuer: ISSUER, audience: CLIENT_ID, nonce: 'n-2' }),
    ).toThrow(/nonce/);
  });

  it('rejects an expired token but tolerates clock skew', () => {
    const now = Math.floor(Date.now() / 1000);
    const token = signJwt(futureClaims({ iat: now - 200, exp: now - 90 }), key);
    expect(() =>
      verifyIdToken(token, { jwks: { keys: [key.publicJwk] }, issuer: ISSUER, audience: CLIENT_ID }),
    ).toThrow(/expired/);
    const skewed = signJwt(futureClaims({ iat: now - 100, exp: now - 30 }), key);
    const claims = verifyIdToken(skewed, {
      jwks: { keys: [key.publicJwk] },
      issuer: ISSUER,
      audience: CLIENT_ID,
      clockSkewSeconds: 60,
    });
    expect(claims.sub).toBe('user-1');
  });

  it('rejects an unexpected issuer or audience', () => {
    const token = signJwt(futureClaims(), key);
    expect(() =>
      verifyIdToken(token, { jwks: { keys: [key.publicJwk] }, issuer: 'https://evil.example.test' }),
    ).toThrow(/issuer/);
    expect(() =>
      verifyIdToken(token, { jwks: { keys: [key.publicJwk] }, audience: 'other-client' }),
    ).toThrow(/audience/);
  });

  it('normalizes a trailing slash on the issuer (O1 parity)', () => {
    const token = signJwt(futureClaims({ iss: `${ISSUER}/` }), key);
    const claims = verifyIdToken(token, { jwks: { keys: [key.publicJwk] }, issuer: ISSUER });
    expect(claims.sub).toBe('user-1');
    const reversed = signJwt(futureClaims({ iss: ISSUER }), key);
    expect(verifyIdToken(reversed, { jwks: { keys: [key.publicJwk] }, issuer: `${ISSUER}/` }).sub).toBe('user-1');
  });

  it('defaults clock skew to zero and only tolerates skew when configured', () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = signJwt(futureClaims({ iat: now - 100, exp: now - 1 }), key);
    expect(() => verifyIdToken(expired, { jwks: { keys: [key.publicJwk] } })).toThrow(/expired/);
    const tolerated = verifyIdToken(expired, { jwks: { keys: [key.publicJwk] }, clockSkewSeconds: 60 });
    expect(tolerated.sub).toBe('user-1');
    const future = signJwt(futureClaims({ iat: now + 30, exp: now + 300 }), key);
    expect(() => verifyIdToken(future, { jwks: { keys: [key.publicJwk] }, now: new Date(now * 1000) })).toThrow(
      /future/,
    );
  });

  it('accepts an audience array', () => {
    const token = signJwt(futureClaims({ aud: ['other', CLIENT_ID] }), key);
    const claims = verifyIdToken(token, { jwks: { keys: [key.publicJwk] }, audience: CLIENT_ID });
    expect(claims.sub).toBe('user-1');
  });
});

describe('group and role mapping', () => {
  it('extracts groups from arrays and strings', () => {
    expect(extractGroups({ groups: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(extractGroups({ groups: 'a, b' })).toEqual(['a', 'b']);
    expect(extractGroups({ roles: ['x'] }, 'roles')).toEqual(['x']);
    expect(extractGroups({})).toEqual([]);
  });

  it('maps groups to roles and applies the default', () => {
    expect(mapRoles(['admins', 'unknown'], { admins: 'admin' }, 'user')).toEqual(['admin']);
    expect(mapRoles(['unknown'], {}, 'user')).toEqual(['user']);
    expect(mapRoles(['unknown'], {})).toEqual([]);
  });

  it('enforces OIDC_ALLOWED_GROUPS', () => {
    const claims = { iss: ISSUER, sub: 'u', aud: CLIENT_ID, iat: 0, exp: 1, groups: ['staff'] };
    expect(identityFromClaims(claims, { allowedGroups: ['staff'] }).groups).toEqual(['staff']);
    expect(() => identityFromClaims(claims, { allowedGroups: ['admins'] })).toThrow(OidcError);
  });
});

describe('createOidcClient', () => {
  const key = generateTestKey('RS256');
  const jwks = { keys: [key.publicJwk] };

  function client(extraHandlers: Record<string, () => Response | Promise<Response>> = {}) {
    return createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri: 'https://app.example.test/api/auth/callback',
      fetch: mockFetch({
        [`${ISSUER}/.well-known/openid-configuration`]: () => json(discovery),
        [`${ISSUER}/jwks`]: () => json(jwks),
        ...extraHandlers,
      }),
    });
  }

  it('discovers endpoints and validates the issuer', async () => {
    const doc = await client().discover();
    expect(doc.token_endpoint).toBe(`${ISSUER}/token`);
  });

  it('rejects a discovery document with a mismatched issuer', async () => {
    const bad = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri: 'https://app.example.test/cb',
      fetch: mockFetch({
        [`${ISSUER}/.well-known/openid-configuration`]: () => json({ ...discovery, issuer: 'https://evil.test' }),
      }),
    });
    await expect(bad.discover()).rejects.toThrow(/issuer/);
  });

  it('caches discovery and JWKS until TTL expiry', async () => {
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const c = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri: 'https://app.example.test/cb',
      discoveryTtlMs: 1_000,
      fetch: mockFetch({
        [`${ISSUER}/.well-known/openid-configuration`]: () => {
          discoveryCalls += 1;
          return json(discovery);
        },
        [`${ISSUER}/jwks`]: () => {
          jwksCalls += 1;
          return json(jwks);
        },
      }),
    });
    await c.discover();
    await c.discover();
    await c.getJwks();
    await c.getJwks();
    expect(discoveryCalls).toBe(1);
    expect(jwksCalls).toBe(1);
    await c.getJwks(true);
    expect(jwksCalls).toBe(2);
  });

  it('builds an authorization URL with PKCE S256, state, and nonce', async () => {
    const result = await client().createAuthorizationUrl({ loginHint: 'ada@example.test' });
    const url = new URL(result.url);
    expect(url.origin + url.pathname).toBe(`${ISSUER}/authorize`);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBe(pkceChallenge(result.codeVerifier));
    expect(url.searchParams.get('state')).toBe(result.state);
    expect(url.searchParams.get('nonce')).toBe(result.nonce);
    expect(url.searchParams.get('scope')).toBe('openid profile email');
    expect(url.searchParams.get('login_hint')).toBe('ada@example.test');
  });

  it('exchanges an authorization code with the verifier', async () => {
    let posted: { body: string; auth?: string } | undefined;
    const c = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      clientSecret: 'shh',
      redirectUri: 'https://app.example.test/cb',
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/.well-known/openid-configuration')) return json(discovery);
        posted = { body: String(init?.body), auth: new Headers(init?.headers).get('authorization') ?? undefined };
        return json({ access_token: 'at', id_token: 'idt', token_type: 'Bearer' });
      }) as typeof fetch,
    });
    const tokens = await c.exchangeCode({ code: 'abc', codeVerifier: 'v'.repeat(43) });
    expect(tokens.access_token).toBe('at');
    const params = new URLSearchParams(posted?.body ?? '');
    expect(params.get('grant_type')).toBe('authorization_code');
    expect(params.get('code')).toBe('abc');
    expect(params.get('code_verifier')).toBe('v'.repeat(43));
    expect(posted?.auth).toBe(`Basic ${Buffer.from(`${CLIENT_ID}:shh`).toString('base64')}`);
  });

  it('throws when the token endpoint fails', async () => {
    const c = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri: 'https://app.example.test/cb',
      fetch: mockFetch({
        [`${ISSUER}/.well-known/openid-configuration`]: () => json(discovery),
        [`${ISSUER}/token`]: () => json({ error: 'invalid_grant' }, 400),
      }),
    });
    await expect(c.exchangeCode({ code: 'abc', codeVerifier: 'v'.repeat(43) })).rejects.toThrow(/400/);
  });

  it('verifies an ID token end-to-end and maps identity', async () => {
    const token = signJwt(
      futureClaims({ nonce: 'n-9', groups: ['admins'], email: 'ada@example.test', name: 'Ada' }),
      key,
    );
    const identity = await client().verifyIdToken(token, { nonce: 'n-9' });
    expect(identity.subject).toBe('user-1');
    expect(identity.email).toBe('ada@example.test');
    expect(identity.groups).toEqual(['admins']);
  });

  it('builds a logout URL when end_session_endpoint is advertised', async () => {
    const url = await client().buildLogoutUrl({ idTokenHint: 'idt', postLogoutRedirectUri: 'https://app.example.test' });
    expect(url).toContain(`${ISSUER}/logout`);
    expect(url).toContain('id_token_hint=idt');
  });

  it('returns null from buildLogoutUrl without an end_session_endpoint', async () => {
    const { end_session_endpoint: _omit, ...withoutLogout } = discovery;
    const c = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri: 'https://app.example.test/cb',
      fetch: mockFetch({ [`${ISSUER}/.well-known/openid-configuration`]: () => json(withoutLogout) }),
    });
    expect(await c.buildLogoutUrl()).toBeNull();
  });

  it('rejects a plain-http issuer outside loopback', () => {
    expect(() =>
      createOidcClient({ issuer: 'http://idp.example.test', clientId: CLIENT_ID, redirectUri: 'https://x.test/cb' }),
    ).toThrow(/https/);
    expect(() =>
      createOidcClient({ issuer: 'http://localhost:9000', clientId: CLIENT_ID, redirectUri: 'http://localhost:3000/cb' }),
    ).not.toThrow();
  });
});

describe('OIDC UserInfo enrichment', () => {
  const key = generateTestKey('RS256');
  const jwks = { keys: [key.publicJwk] };
  const redirectUri = 'https://app.example.test/api/auth/callback';

  it('fetches UserInfo with a Bearer token and merges missing identity fields', async () => {
    const idToken = signJwt(futureClaims({ nonce: 'n-1' }), key);
    let authorization: string | undefined;
    const c = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri,
      roleMapping: { admins: 'admin' },
      allowedGroups: ['admins'],
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/.well-known/openid-configuration')) return json(discovery);
        if (url.endsWith('/token')) return json({ access_token: 'at', id_token: idToken, token_type: 'Bearer' });
        if (url.endsWith('/jwks')) return json(jwks);
        if (url.endsWith('/userinfo')) {
          authorization = new Headers(init?.headers).get('authorization') ?? undefined;
          return json({
            sub: 'user-1',
            groups: ['admins'],
            name: 'Ada',
            email: 'ada@example.test',
            preferred_username: 'ada',
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch,
    });

    const result = await c.exchangeAndVerify({ code: 'abc', codeVerifier: 'v'.repeat(43), nonce: 'n-1' });

    expect(authorization).toBe('Bearer at');
    expect(result.subject).toBe('user-1');
    expect(result.groups).toEqual(['admins']);
    expect(result.roles).toEqual(['admin']);
    expect(result.name).toBe('Ada');
    expect(result.email).toBe('ada@example.test');
    expect(result.preferredUsername).toBe('ada');
    expect(result.tokens.access_token).toBe('at');
  });

  it('unions ID-token and UserInfo groups before re-evaluating roles and allowed groups', async () => {
    const idToken = signJwt(futureClaims({ nonce: 'n-2', groups: ['staff'] }), key);
    const c = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri,
      roleMapping: { admins: 'admin', staff: 'editor' },
      allowedGroups: ['admins'],
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/.well-known/openid-configuration')) return json(discovery);
        if (url.endsWith('/token')) return json({ access_token: 'at', id_token: idToken });
        if (url.endsWith('/jwks')) return json(jwks);
        if (url.endsWith('/userinfo')) return json({ sub: 'user-1', groups: ['admins'] });
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch,
    });

    const result = await c.exchangeAndVerify({ code: 'abc', codeVerifier: 'v'.repeat(43), nonce: 'n-2' });

    expect(result.groups).toEqual(['staff', 'admins']);
    expect(result.roles).toEqual(['editor', 'admin']);
  });

  it('fails soft when the UserInfo endpoint errors after the ID token is verified', async () => {
    const idToken = signJwt(
      futureClaims({ nonce: 'n-3', groups: ['admins'], name: 'Ada', email: 'ada@example.test' }),
      key,
    );
    const c = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri,
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/.well-known/openid-configuration')) return json(discovery);
        if (url.endsWith('/token')) return json({ access_token: 'at', id_token: idToken });
        if (url.endsWith('/jwks')) return json(jwks);
        if (url.endsWith('/userinfo')) return json({ error: 'service_unavailable' }, 503);
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch,
    });

    const result = await c.exchangeAndVerify({ code: 'abc', codeVerifier: 'v'.repeat(43), nonce: 'n-3' });

    expect(result.groups).toEqual(['admins']);
    expect(result.name).toBe('Ada');
    expect(result.email).toBe('ada@example.test');
    expect(result.tokens.access_token).toBe('at');
  });

  it('fails soft when the UserInfo request times out', async () => {
    const idToken = signJwt(futureClaims({ nonce: 'n-4', groups: ['admins'] }), key);
    const c = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri,
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/.well-known/openid-configuration')) return json(discovery);
        if (url.endsWith('/token')) return json({ access_token: 'at', id_token: idToken });
        if (url.endsWith('/jwks')) return json(jwks);
        if (url.endsWith('/userinfo')) throw new DOMException('The operation timed out.', 'TimeoutError');
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch,
    });

    const result = await c.exchangeAndVerify({ code: 'abc', codeVerifier: 'v'.repeat(43), nonce: 'n-4' });

    expect(result.groups).toEqual(['admins']);
  });

  it('fails soft and skips the request when userinfo_endpoint is absent', async () => {
    const { userinfo_endpoint: _omit, ...withoutUserInfo } = discovery;
    const idToken = signJwt(futureClaims({ nonce: 'n-5', groups: ['admins'] }), key);
    let userInfoCalls = 0;
    const c = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri,
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/.well-known/openid-configuration')) return json(withoutUserInfo);
        if (url.endsWith('/token')) return json({ access_token: 'at', id_token: idToken });
        if (url.endsWith('/jwks')) return json(jwks);
        if (url.endsWith('/userinfo')) {
          userInfoCalls += 1;
          return json({ groups: ['admins'] });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch,
    });

    const result = await c.exchangeAndVerify({ code: 'abc', codeVerifier: 'v'.repeat(43), nonce: 'n-5' });

    expect(result.groups).toEqual(['admins']);
    expect(userInfoCalls).toBe(0);
    expect(await c.fetchUserInfo('at')).toBeNull();
  });

  it('rejects from fetchUserInfo when the endpoint responds with an error', async () => {
    const c = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri,
      fetch: mockFetch({
        [`${ISSUER}/.well-known/openid-configuration`]: () => json(discovery),
        [`${ISSUER}/userinfo`]: () => json({ error: 'invalid_token' }, 401),
      }),
    });

    await expect(c.fetchUserInfo('at')).rejects.toThrow(/401/);
  });
});