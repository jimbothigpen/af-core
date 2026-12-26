import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { IdTokenClaims, OidcDiscoveryDocument, UserInfoClaims } from '../auth/oidc.js';

export interface FakeOidcProviderOptions {
  issuer?: string;
  clientId?: string;
  redirectUri?: string;
  claims?: Partial<IdTokenClaims>;
  userInfo?: UserInfoClaims;
  now?: () => Date;
}

export interface FakeOidcCodeInput {
  nonce?: string;
  codeChallenge?: string;
  redirectUri?: string;
  claims?: Partial<IdTokenClaims>;
}

export interface FakeOidcProvider {
  issuer: string;
  clientId: string;
  redirectUri: string;
  fetch: typeof fetch;
  issueCode(input?: FakeOidcCodeInput): string;
}

export function fakeOidcProvider(options: FakeOidcProviderOptions = {}): FakeOidcProvider {
  const issuer = (options.issuer ?? 'https://oidc.example.test').replace(/\/+$/, '');
  const clientId = options.clientId ?? 'test-client';
  const redirectUri = options.redirectUri ?? 'https://app.example.test/api/auth/callback';
  const now = options.now ?? (() => new Date());
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const kid = randomBytes(16).toString('hex');
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'ES256', use: 'sig' };
  const codes = new Map<string, FakeOidcCodeInput>();
  const accessTokens = new Map<string, UserInfoClaims>();
  const discovery: OidcDiscoveryDocument = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    jwks_uri: `${issuer}/jwks`,
    userinfo_endpoint: `${issuer}/userinfo`,
    scopes_supported: ['openid', 'profile', 'email'],
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
  };
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    request.signal.throwIfAborted();
    const url = new URL(request.url);
    const endpoint = `${url.origin}${url.pathname}`;
    if (endpoint === `${issuer}/.well-known/openid-configuration` && request.method === 'GET') {
      return json(discovery);
    }
    if (endpoint === `${issuer}/jwks` && request.method === 'GET') return json({ keys: [jwk] });
    if (endpoint === `${issuer}/userinfo` && request.method === 'GET') {
      const authorization = request.headers.get('authorization') ?? '';
      const token = /^Bearer\s+(\S+)$/i.exec(authorization)?.[1];
      const claims = token ? accessTokens.get(token) : undefined;
      return claims ? json(claims) : json({ error: 'invalid_token' }, 401);
    }
    if (endpoint !== `${issuer}/token`) return json({ error: 'not_found' }, 404);
    if (request.method !== 'POST') return json({ error: 'invalid_request' }, 405);
    const body = new URLSearchParams(await request.text());
    if (body.get('grant_type') !== 'authorization_code') return json({ error: 'unsupported_grant_type' }, 400);
    if (body.get('client_id') !== clientId) return json({ error: 'invalid_client' }, 401);
    const code = body.get('code') ?? '';
    const issued = codes.get(code);
    if (!issued) return json({ error: 'invalid_grant' }, 400);
    codes.delete(code);
    if (body.get('redirect_uri') !== (issued.redirectUri ?? redirectUri)) {
      return json({ error: 'invalid_grant' }, 400);
    }
    if (issued.codeChallenge !== undefined) {
      const verifier = body.get('code_verifier') ?? '';
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) || challenge !== issued.codeChallenge) {
        return json({ error: 'invalid_grant' }, 400);
      }
    }
    const seconds = Math.floor(now().getTime() / 1000);
    const claims = {
      iss: issuer,
      sub: 'user-1',
      aud: clientId,
      iat: seconds,
      exp: seconds + 3600,
      ...options.claims,
      ...issued.claims,
      ...(issued.nonce !== undefined ? { nonce: issued.nonce } : {}),
    };
    const header = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid })).toString('base64url');
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const signingInput = `${header}.${payload}`;
    const signature = sign('sha256', Buffer.from(signingInput), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    const accessToken = randomBytes(32).toString('base64url');
    accessTokens.set(accessToken, { ...claims, ...options.userInfo });
    return json({
      access_token: accessToken,
      id_token: `${signingInput}.${signature}`,
      token_type: 'Bearer',
      expires_in: 3600,
    });
  }) as typeof fetch;

  return {
    issuer,
    clientId,
    redirectUri,
    fetch: fetchImpl,
    issueCode(input = {}) {
      const code = randomBytes(32).toString('base64url');
      codes.set(code, structuredClone(input));
      return code;
    },
  };
}
