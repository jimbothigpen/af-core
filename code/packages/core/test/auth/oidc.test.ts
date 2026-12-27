import { describe, expect, it } from 'vitest';
import { PublicError } from '../../src/ops/errors.js';
import {
  OidcError,
  buildOidcRevocationRequest,
  createOidcClient,
  createPkcePair,
  extractGroups,
  identityFromClaims,
  mapRoles,
  mergeUserInfoClaims,
  parseRoleMapping,
  resolveOidcConfig,
  revokeOidcToken,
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

  it('supports OIDC_DEFAULT_ROLE=none and JSON array OIDC_ALLOWED_GROUPS', () => {
    const config = resolveOidcConfig({
      OIDC_ISSUER: ISSUER,
      OIDC_CLIENT_ID: CLIENT_ID,
      OIDC_REDIRECT_URI: 'https://app.example.test/api/auth/callback',
      OIDC_ALLOWED_GROUPS: '["authentik Admins","b"]',
      OIDC_DEFAULT_ROLE: 'NoNe',
    });
    expect(config.allowedGroups).toEqual(['authentik Admins', 'b']);
    expect(config.defaultRole).toBeUndefined();
  });

  it('rejects mistyped OIDC_ALLOWED_GROUPS and OIDC_ROLE_MAPPING without leaking values', () => {
    const base = {
      OIDC_ISSUER: ISSUER,
      OIDC_CLIENT_ID: CLIENT_ID,
      OIDC_REDIRECT_URI: 'https://app.example.test/api/auth/callback',
    };
    expect(() => resolveOidcConfig({ ...base, OIDC_ALLOWED_GROUPS: '["unclosed"' })).toThrow(/OIDC_ALLOWED_GROUPS/);
    expect(() => resolveOidcConfig({ ...base, OIDC_ALLOWED_GROUPS: ' , ' })).toThrow(/OIDC_ALLOWED_GROUPS/);
    const badMapping = '{"secretGroup":';
    try {
      resolveOidcConfig({ ...base, OIDC_ROLE_MAPPING: badMapping });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(OidcError);
      expect((err as Error).message).toContain('OIDC_ROLE_MAPPING');
      expect((err as Error).message).not.toContain(badMapping);
    }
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
    expect(() => parseRoleMapping('{"a":')).toThrow(OidcError);
    expect(() => parseRoleMapping('{}')).toThrow(/OIDC_ROLE_MAPPING/);
    expect(() => parseRoleMapping(' , ')).toThrow(/OIDC_ROLE_MAPPING/);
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

  it('defaults clock skew to 60s and supports a strict 0 skew', () => {
    const now = Math.floor(Date.now() / 1000);
    // exp 30s in the past: tolerated at the 60s default, rejected under strict skew.
    const recentlyExpired = signJwt(futureClaims({ iat: now - 100, exp: now - 30 }), key);
    expect(verifyIdToken(recentlyExpired, { jwks: { keys: [key.publicJwk] } }).sub).toBe('user-1');
    expect(() =>
      verifyIdToken(recentlyExpired, { jwks: { keys: [key.publicJwk] }, clockSkewSeconds: 0 }),
    ).toThrow(/expired/);
    // Exponentially stale is rejected either way.
    const stale = signJwt(futureClaims({ iat: now - 200, exp: now - 90 }), key);
    expect(() => verifyIdToken(stale, { jwks: { keys: [key.publicJwk] } })).toThrow(/expired/);
  });

  it('rejects an exp exactly at the skew boundary (<= semantics)', () => {
    const now = Math.floor(Date.now() / 1000);
    const token = signJwt(futureClaims({ iat: now - 100, exp: now }), key);
    expect(() =>
      verifyIdToken(token, { jwks: { keys: [key.publicJwk] }, clockSkewSeconds: 0, now: new Date(now * 1000) }),
    ).toThrow(/expired/);
    expect(() =>
      verifyIdToken(token, { jwks: { keys: [key.publicJwk] }, clockSkewSeconds: 60, now: new Date((now + 60) * 1000) }),
    ).toThrow(/expired/);
  });

  it('rejects an iat in the future', () => {
    const now = Math.floor(Date.now() / 1000);
    const future = signJwt(futureClaims({ iat: now + 30, exp: now + 300 }), key);
    expect(() =>
      verifyIdToken(future, { jwks: { keys: [key.publicJwk] }, clockSkewSeconds: 0, now: new Date(now * 1000) }),
    ).toThrow(/future/);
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
    expect(identityFromClaims(claims, { defaultRole: 'none' }).roles).toEqual([]);
    expect(identityFromClaims(claims, { defaultRole: null }).roles).toEqual([]);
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

describe('C1 UserInfo subject binding', () => {
  const key = generateTestKey('RS256');
  const jwks = { keys: [key.publicJwk] };
  const redirectUri = 'https://app.example.test/api/auth/callback';

  it('discards UserInfo whose sub does not match the ID token sub', () => {
    const claims = { iss: ISSUER, sub: 'user-1', aud: CLIENT_ID, iat: 1, exp: 2, groups: ['staff'] };
    let warned = 0;
    const merged = mergeUserInfoClaims(claims, { sub: 'attacker', groups: ['admins'] }, 'groups', () => {
      warned += 1;
    });
    expect(warned).toBe(1);
    expect(extractGroups(merged)).toEqual(['staff']);
    expect(merged).not.toHaveProperty('name');
  });

  it('discards UserInfo with a missing sub', () => {
    const claims = { iss: ISSUER, sub: 'user-1', aud: CLIENT_ID, iat: 1, exp: 2 };
    let warned = 0;
    const merged = mergeUserInfoClaims(claims, { groups: ['admins'] }, 'groups', () => {
      warned += 1;
    });
    expect(warned).toBe(1);
    expect(extractGroups(merged)).toEqual([]);
  });

  it('never lets a mismatched UserInfo sub elevate roles or pass the allowed-groups gate', async () => {
    const idToken = signJwt(futureClaims({ nonce: 'n-sub', groups: ['staff'] }), key);
    const c = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri,
      roleMapping: { admins: 'admin', staff: 'editor' },
      allowedGroups: ['admins'],
      warn: () => {},
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/.well-known/openid-configuration')) return json(discovery);
        if (url.endsWith('/token')) return json({ access_token: 'at', id_token: idToken });
        if (url.endsWith('/jwks')) return json(jwks);
        if (url.endsWith('/userinfo')) return json({ sub: 'different-user', groups: ['admins'] });
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch,
    });

    await expect(
      c.exchangeAndVerify({ code: 'abc', codeVerifier: 'v'.repeat(43), nonce: 'n-sub' }),
    ).rejects.toThrow(/allowed group/);
  });
});

describe('M4 discovery validation', () => {
  const redirectUri = 'https://app.example.test/api/auth/callback';
  const fetchDiscovery = (document: unknown) =>
    createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri,
      fetch: mockFetch({ [`${ISSUER}/.well-known/openid-configuration`]: () => json(document) }),
    });

  it('requires issuer in the discovery document', async () => {
    const { issuer: _omit, ...noIssuer } = discovery;
    await expect(fetchDiscovery(noIssuer).discover()).rejects.toThrow(/issuer/);
  });

  it('requires https for jwks_uri, token_endpoint and userinfo_endpoint', async () => {
    await expect(fetchDiscovery({ ...discovery, jwks_uri: 'http://idp.example.test/jwks' }).discover()).rejects.toThrow(
      /insecure|https/,
    );
    await expect(fetchDiscovery({ ...discovery, token_endpoint: 'http://idp.example.test/token' }).discover()).rejects.toThrow(
      /insecure|https/,
    );
    await expect(
      fetchDiscovery({ ...discovery, userinfo_endpoint: 'http://idp.example.test/userinfo' }).discover(),
    ).rejects.toThrow(/insecure|https/);
  });

  it('allows http only for loopback issuers', async () => {
    const loopbackDiscovery = {
      ...discovery,
      jwks_uri: 'http://localhost:9000/jwks',
      token_endpoint: 'http://localhost:9000/token',
      issuer: 'http://localhost:9000',
    };
    const c = createOidcClient({
      issuer: 'http://localhost:9000',
      clientId: CLIENT_ID,
      redirectUri,
      fetch: mockFetch({ 'http://localhost:9000/.well-known/openid-configuration': () => json(loopbackDiscovery) }),
    });
    await expect(c.discover()).resolves.toMatchObject({ issuer: 'http://localhost:9000' });
  });
});

describe('JWKS rotation', () => {
  const redirectUri = 'https://app.example.test/api/auth/callback';

  it('refetches JWKS once on an unknown kid', async () => {
    const oldKey = generateTestKey('RS256', 'kid-old');
    const newKey = generateTestKey('RS256', 'kid-new');
    const token = signJwt(futureClaims({ nonce: 'n-rot' }), newKey);
    let jwksCalls = 0;
    const c = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri,
      warn: () => {},
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/.well-known/openid-configuration')) return json(discovery);
        if (url.endsWith('/jwks')) {
          jwksCalls += 1;
          // Old key on the first call, rotated set on the refresh.
          return json({ keys: jwksCalls === 1 ? [oldKey.publicJwk] : [newKey.publicJwk] });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch,
    });

    const identity = await c.verifyIdToken(token);
    expect(identity.subject).toBe('user-1');
    expect(jwksCalls).toBe(2); // initial + one forced refresh
  });

  it('rate-limits the refresh: a second unknown kid within the interval rethrows', async () => {
    const oldKey = generateTestKey('RS256', 'kid-old');
    const newKey = generateTestKey('RS256', 'kid-new');
    const token = signJwt(futureClaims(), newKey);
    let jwksCalls = 0;
    const c = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri,
      jwksRefreshIntervalMs: 30_000,
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/.well-known/openid-configuration')) return json(discovery);
        if (url.endsWith('/jwks')) {
          jwksCalls += 1;
          return json({ keys: [oldKey.publicJwk] });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch,
    });

    await expect(c.verifyIdToken(token)).rejects.toThrow(/unknown|No matching/);
    await expect(c.verifyIdToken(token)).rejects.toThrow(/unknown|No matching/);
    expect(jwksCalls).toBe(2); // one initial, one forced refresh, then rate-limited
  });
});

describe('OIDC token revocation', () => {
  it('builds a confidential-client Basic auth revocation request and a public-client form request', () => {
    const confidential = buildOidcRevocationRequest({
      endpoint: `${ISSUER}/revoke`,
      token: 'rt-123',
      clientId: 'cid',
      clientSecret: 'csecret',
      tokenTypeHint: 'refresh_token',
    });
    expect(confidential.url).toBe(`${ISSUER}/revoke`);
    expect(confidential.method).toBe('POST');
    expect(confidential.headers.authorization).toBe(`Basic ${Buffer.from('cid:csecret').toString('base64')}`);
    expect(confidential.body.get('token')).toBe('rt-123');
    expect(confidential.body.get('token_type_hint')).toBe('refresh_token');
    expect(confidential.body.get('client_id')).toBeNull();

    const pub = buildOidcRevocationRequest({
      endpoint: `${ISSUER}/revoke`,
      token: 'at-456',
      clientId: 'cid',
    });
    expect(pub.headers.authorization).toBeUndefined();
    expect(pub.body.get('client_id')).toBe('cid');
    expect(pub.body.get('token')).toBe('at-456');

    expect(() =>
      buildOidcRevocationRequest({ endpoint: `${ISSUER}/revoke`, token: '   ', clientId: 'cid' }),
    ).toThrow(OidcError);
    expect(() =>
      buildOidcRevocationRequest({ endpoint: 'http://idp.example.test/revoke', token: 'at', clientId: 'cid' }),
    ).toThrow(OidcError);
  });

  it('revokeOidcToken sends POST and throws OidcError on non-2xx', async () => {
    let seenMethod = '';
    let seenBody = '';
    const okFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      seenMethod = init?.method ?? '';
      seenBody = String(init?.body ?? '');
      return new Response(null, { status: 200 });
    }) as typeof fetch;

    await expect(
      revokeOidcToken({
        endpoint: `${ISSUER}/revoke`,
        token: 'tok-1',
        clientId: CLIENT_ID,
        tokenTypeHint: 'access_token',
        fetch: okFetch,
      }),
    ).resolves.toBe(true);
    expect(seenMethod).toBe('POST');
    expect(seenBody).toContain('token=tok-1');
    expect(seenBody).toContain('token_type_hint=access_token');

    const failFetch = (async () => new Response('err', { status: 500 })) as typeof fetch;
    await expect(
      revokeOidcToken({
        endpoint: `${ISSUER}/revoke`,
        token: 'tok-1',
        clientId: CLIENT_ID,
        fetch: failFetch,
      }),
    ).rejects.toMatchObject({ code: 'revocation_failed' });
  });

  it('client.revokeToken returns false when unadvertised and true when revocation_endpoint succeeds', async () => {
    const withoutRevoke = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri: 'https://app.example.test/callback',
      fetch: mockFetch({
        [`${ISSUER}/.well-known/openid-configuration`]: () => json(discovery),
      }),
    });
    await expect(withoutRevoke.revokeToken({ token: 'tok-1' })).resolves.toBe(false);

    const withRevoke = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      clientSecret: 'secret-1',
      redirectUri: 'https://app.example.test/callback',
      fetch: mockFetch({
        [`${ISSUER}/.well-known/openid-configuration`]: () =>
          json({ ...discovery, revocation_endpoint: `${ISSUER}/revoke` }),
        [`${ISSUER}/revoke`]: () => new Response(null, { status: 200 }),
      }),
    });
    await expect(withRevoke.revokeToken({ token: 'tok-1', tokenTypeHint: 'refresh_token' })).resolves.toBe(true);
  });
});

describe('createOidcClient partial options and Basic auth encoding', () => {
  it('merges partial options when only scopes are given', () => {
    const c = createOidcClient({
      scopes: ['openid'],
      env: {
        OIDC_ISSUER: ISSUER,
        OIDC_CLIENT_ID: CLIENT_ID,
        OIDC_REDIRECT_URI: 'https://app.example.test/cb',
        OIDC_SCOPES: 'openid profile email groups',
      },
    });
    expect(c.config.scopes).toEqual(['openid']);
    expect(c.config.issuer).toBe(ISSUER);
    expect(c.config.clientId).toBe(CLIENT_ID);
    expect(c.config.redirectUri).toBe('https://app.example.test/cb');
  });

  it('merges partial options when only issuer is given', () => {
    const override = 'https://override.example.test';
    const c = createOidcClient({
      issuer: `${override}/`,
      env: {
        OIDC_ISSUER: ISSUER,
        OIDC_CLIENT_ID: CLIENT_ID,
        OIDC_REDIRECT_URI: 'https://app.example.test/cb',
      },
    });
    expect(c.config.issuer).toBe(override);
    expect(c.config.clientId).toBe(CLIENT_ID);

    const withoutEnvIssuer = createOidcClient({
      issuer: override,
      env: {
        OIDC_CLIENT_ID: CLIENT_ID,
        OIDC_REDIRECT_URI: 'https://app.example.test/cb',
      },
    });
    expect(withoutEnvIssuer.config.issuer).toBe(override);
  });

  it('fills missing options from env even when issuer, clientId, and redirectUri are given', () => {
    const c = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri: 'https://app.example.test/cb',
      env: {
        OIDC_CLIENT_SECRET: 'env-secret',
        OIDC_SCOPES: 'openid email',
        OIDC_GROUPS_CLAIM: 'roles',
        OIDC_ROLE_MAPPING: 'admins=admin',
        OIDC_ALLOWED_GROUPS: 'admins',
        OIDC_DEFAULT_ROLE: 'member',
      },
    });
    expect(c.config.clientSecret).toBe('env-secret');
    expect(c.config.scopes).toEqual(['openid', 'email']);
    expect(c.config.groupsClaim).toBe('roles');
    expect(c.config.roleMapping).toEqual({ admins: 'admin' });
    expect(c.config.allowedGroups).toEqual(['admins']);
    expect(c.config.defaultRole).toBe('member');
  });

  it('produces the same form-encoded Basic auth header in token and revocation calls for id and secret with : and %', async () => {
    const clientId = "client:id%1 !'()~";
    const clientSecret = "sec:ret%2 !'()~";
    const expectedAuth = `Basic ${Buffer.from('client%3Aid%251+%21%27%28%29%7E:sec%3Aret%252+%21%27%28%29%7E').toString('base64')}`;

    let tokenAuth: string | undefined;
    let revokeAuth: string | undefined;
    const c = createOidcClient({
      issuer: ISSUER,
      clientId,
      clientSecret,
      redirectUri: 'https://app.example.test/cb',
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/.well-known/openid-configuration')) {
          return json({ ...discovery, revocation_endpoint: `${ISSUER}/revoke` });
        }
        if (url.endsWith('/token')) {
          tokenAuth = new Headers(init?.headers).get('authorization') ?? undefined;
          return json({ access_token: 'at', token_type: 'Bearer' });
        }
        if (url.endsWith('/revoke')) {
          revokeAuth = new Headers(init?.headers).get('authorization') ?? undefined;
          return new Response(null, { status: 200 });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch,
    });

    await c.exchangeCode({ code: 'abc', codeVerifier: 'v'.repeat(43) });
    await c.revokeToken({ token: 'at' });
    const req = buildOidcRevocationRequest({
      endpoint: `${ISSUER}/revoke`,
      token: 'at',
      clientId,
      clientSecret,
    });

    expect(tokenAuth).toBe(expectedAuth);
    expect(revokeAuth).toBe(expectedAuth);
    expect(req.headers.authorization).toBe(expectedAuth);
  });
});

describe('F25 UserInfo failure handling', () => {
  const key = generateTestKey('RS256');
  const jwks = { keys: [key.publicJwk] };
  const redirectUri = 'https://app.example.test/api/auth/callback';

  function makeFailingUserInfoClient(options: {
    idTokenClaims: Record<string, unknown>;
    roleMapping?: Record<string, string>;
    allowedGroups?: string[];
  }) {
    const idToken = signJwt(futureClaims(options.idTokenClaims), key);
    const warnings: string[] = [];
    const client = createOidcClient({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      redirectUri,
      roleMapping: options.roleMapping,
      allowedGroups: options.allowedGroups,
      warn: (message) => warnings.push(message),
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/.well-known/openid-configuration')) return json(discovery);
        if (url.endsWith('/token')) return json({ access_token: 'at', id_token: idToken });
        if (url.endsWith('/jwks')) return json(jwks);
        if (url.endsWith('/userinfo')) return json({ error: 'internal_error' }, 500);
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch,
    });
    return { client, warnings };
  }

  it('throws 503 oidc_unavailable with retryAfter 5 and logs when UserInfo returns 500, roleMapping is set, and ID token has no groups', async () => {
    const { client, warnings } = makeFailingUserInfoClient({
      idTokenClaims: { nonce: 'n-f25-1' },
      roleMapping: { admins: 'admin' },
    });

    await expect(
      client.exchangeAndVerify({ code: 'abc', codeVerifier: 'v'.repeat(43), nonce: 'n-f25-1' }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(PublicError);
      expect(err).toMatchObject({ status: 503, code: 'oidc_unavailable', retryAfter: 5 });
      return true;
    });
    expect(warnings.length).toBeGreaterThanOrEqual(1);
  });

  it('throws 503 oidc_unavailable with retryAfter 5 and logs when UserInfo returns 500, allowedGroups is set, and ID token has no groups', async () => {
    const { client, warnings } = makeFailingUserInfoClient({
      idTokenClaims: { nonce: 'n-f25-2' },
      allowedGroups: ['admins'],
    });

    await expect(
      client.exchangeAndVerify({ code: 'abc', codeVerifier: 'v'.repeat(43), nonce: 'n-f25-2' }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(PublicError);
      expect(err).toMatchObject({ status: 503, code: 'oidc_unavailable', retryAfter: 5 });
      return true;
    });
    expect(warnings.length).toBeGreaterThanOrEqual(1);
  });

  it('allows sign-in and logs when UserInfo returns 500, roleMapping is set, and ID token carries groups', async () => {
    const { client, warnings } = makeFailingUserInfoClient({
      idTokenClaims: { nonce: 'n-f25-3', groups: ['admins'] },
      roleMapping: { admins: 'admin' },
    });

    const result = await client.exchangeAndVerify({ code: 'abc', codeVerifier: 'v'.repeat(43), nonce: 'n-f25-3' });

    expect(result.groups).toEqual(['admins']);
    expect(result.roles).toEqual(['admin']);
    expect(warnings.length).toBeGreaterThanOrEqual(1);
  });

  it('allows sign-in and logs when UserInfo returns 500 and no group rule is set', async () => {
    const { client, warnings } = makeFailingUserInfoClient({
      idTokenClaims: { nonce: 'n-f25-4' },
    });

    const result = await client.exchangeAndVerify({ code: 'abc', codeVerifier: 'v'.repeat(43), nonce: 'n-f25-4' });

    expect(result.groups).toEqual([]);
    expect(result.roles).toEqual(['user']);
    expect(warnings.length).toBeGreaterThanOrEqual(1);
  });
});