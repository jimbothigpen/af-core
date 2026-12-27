/**
 * OpenID Connect client for `@agent-fabric/core/auth`.
 *
 * Implements discovery, Authorization Code + PKCE (`S256`), `nonce`, and ID
 * token verification against a JWKS using `node:crypto`'s JWK support. Group
 * and role mapping is driven by `OIDC_GROUPS_CLAIM`, `OIDC_ROLE_MAPPING`, and
 * `OIDC_ALLOWED_GROUPS`.
 */

import { createHash, createPublicKey, randomBytes, verify as cryptoVerify, type JsonWebKey } from 'node:crypto';
import { getEnvOrFile } from '../config/env.js';
import { PublicError } from '../ops/errors.js';
import { normalizeTenantId } from './actor.js';
import { base64UrlDecode, base64UrlEncode, isPlainObject } from './util.js';

export const WELL_KNOWN_PATH = '/.well-known/openid-configuration';
export const DISCOVERY_CACHE_MS = 60 * 60_000;
export const DEFAULT_USERINFO_TIMEOUT_MS = 5_000;
/** Timeout for discovery, JWKS and token-endpoint requests (default 10s). */
export const DEFAULT_OIDC_REQUEST_TIMEOUT_MS = 10_000;
/**
 * Default ID-token clock skew in seconds (60). Set `clockSkewSeconds: 0` for a
 * strict `exp`/`iat` boundary when the issuer's clock is known to be accurate.
 */
export const DEFAULT_CLOCK_SKEW_SECONDS = 60;
/** Minimum interval between forced JWKS refreshes on an unknown `kid`. */
export const DEFAULT_JWKS_REFRESH_INTERVAL_MS = 30_000;

export type OidcSigningAlgorithm = 'RS256' | 'RS384' | 'RS512' | 'ES256' | 'ES384' | 'ES512';
export type OidcTokenAuthMethod = 'client_secret_basic' | 'client_secret_post';

const ALGORITHM_CONFIG: Record<OidcSigningAlgorithm, { digest: string; kty: 'RSA' | 'EC'; crv?: string }> = {
  RS256: { digest: 'sha256', kty: 'RSA' },
  RS384: { digest: 'sha384', kty: 'RSA' },
  RS512: { digest: 'sha512', kty: 'RSA' },
  ES256: { digest: 'sha256', kty: 'EC', crv: 'P-256' },
  ES384: { digest: 'sha384', kty: 'EC', crv: 'P-384' },
  ES512: { digest: 'sha512', kty: 'EC', crv: 'P-521' },
};

export const SUPPORTED_ALGORITHMS = Object.keys(ALGORITHM_CONFIG) as OidcSigningAlgorithm[];

export interface OidcDiscoveryDocument {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  end_session_endpoint?: string;
  revocation_endpoint?: string;
  scopes_supported?: string[];
  response_types_supported?: string[];
  code_challenge_methods_supported?: string[];
}

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scopes: string[];
  /** Group claim name; defaults to `groups`. */
  groupsClaim: string;
  /** Role mapping (group → role); parsed from `OIDC_ROLE_MAPPING`. */
  roleMapping: Record<string, string>;
  /** When non-empty, only members of these groups may authenticate. */
  allowedGroups: string[];
  /** Default role when no mapping matches. */
  defaultRole?: string;
  /** Token endpoint client authentication method (defaults to `'client_secret_basic'`). */
  tokenAuthMethod?: OidcTokenAuthMethod;
}

export interface OidcClientOptions extends Partial<Omit<OidcConfig, 'defaultRole'>> {
  /** Issuer URL; required unless supplied via `OIDC_ISSUER`. */
  issuer?: string;
  clientId?: string;
  /** Default role when no mapping matches (`null` or `'none'` disables fallback). */
  defaultRole?: string | null;
  /** Injectable fetch for tests. */
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** Discovery cache TTL in milliseconds. */
  discoveryTtlMs?: number;
  /** UserInfo request timeout in milliseconds. */
  userInfoTimeoutMs?: number;
  /** Discovery, JWKS and token-endpoint timeout in milliseconds (default 10000). */
  requestTimeoutMs?: number;
  /**
   * ID-token clock skew in seconds (default 60). Use `0` for a strict
   * `exp`/`iat` boundary when the issuer's clock is trusted.
   */
  clockSkewSeconds?: number;
  /** Minimum interval between forced JWKS refreshes on an unknown `kid` (default 30000). */
  jwksRefreshIntervalMs?: number;
  /** Warning sink for non-fatal issues; defaults to `console.warn`. */
  warn?: (message: string) => void;
}

export class OidcError extends Error {
  readonly code: string;
  /** HTTP status the provider answered with, when the error comes from a provider response. */
  readonly providerStatus?: number;
  constructor(code: string, message: string, providerStatus?: number) {
    super(message);
    this.name = 'OidcError';
    this.code = code;
    if (providerStatus !== undefined) this.providerStatus = providerStatus;
  }
}

/** Parses `OIDC_ROLE_MAPPING` (JSON object or `group=role,group2=role2`). */
export function parseRoleMapping(raw: string | undefined): Record<string, string> {
  if (!raw || raw.trim() === '') return {};
  const trimmed = raw.trim();
  const out: Record<string, string> = {};
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new OidcError('invalid_role_mapping', 'OIDC_ROLE_MAPPING must be a valid JSON object');
    }
    if (!isPlainObject(parsed)) throw new OidcError('invalid_role_mapping', 'OIDC_ROLE_MAPPING must be a JSON object');
    for (const [group, role] of Object.entries(parsed)) {
      if (typeof role === 'string') out[group] = role;
    }
  } else {
    for (const pair of trimmed.split(',')) {
      const [group, role] = pair.split('=').map((part) => part.trim());
      if (group && role) out[group] = role;
    }
  }
  if (Object.keys(out).length === 0) {
    throw new OidcError('invalid_role_mapping', 'OIDC_ROLE_MAPPING must contain at least one group=role mapping');
  }
  return out;
}

/** Parses `OIDC_ALLOWED_GROUPS` (JSON array of non-empty strings or comma/whitespace list). */
export function parseAllowedGroups(raw: string[] | string | undefined): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => item.trim()).filter(Boolean);
  }
  if (!raw) return [];
  const trimmed = raw.trim();
  if (trimmed === '') return [];
  let groups: string[];
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new OidcError(
        'invalid_allowed_groups',
        'OIDC_ALLOWED_GROUPS must be a valid JSON array of non-empty strings',
      );
    }
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string' || item.trim() === '')) {
      throw new OidcError('invalid_allowed_groups', 'OIDC_ALLOWED_GROUPS must be a JSON array of non-empty strings');
    }
    groups = parsed.map((item) => item.trim());
  } else {
    groups = trimmed
      .split(/[,\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (groups.length === 0) {
    throw new OidcError('invalid_allowed_groups', 'OIDC_ALLOWED_GROUPS must contain at least one group name');
  }
  return groups;
}

/** Parses `OIDC_DEFAULT_ROLE`: unset/empty -> `'user'`, `'none'` (any case) or `null` -> `undefined`. */
export function parseDefaultRole(raw: string | null | undefined): string | undefined {
  if (raw === null) return undefined;
  if (raw === undefined) return 'user';
  const trimmed = raw.trim();
  if (!trimmed) return 'user';
  if (trimmed.toLowerCase() === 'none') return undefined;
  return trimmed;
}

function splitList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function mergeOidcConfig(
  env: NodeJS.ProcessEnv,
  overrides: Partial<Omit<OidcConfig, 'defaultRole'>> & { defaultRole?: string | null } = {},
): OidcConfig {
  const issuer = (overrides.issuer ?? getEnvOrFile('OIDC_ISSUER', env))?.trim();
  const clientId = (overrides.clientId ?? getEnvOrFile('OIDC_CLIENT_ID', env))?.trim();
  const redirectUri = (overrides.redirectUri ?? getEnvOrFile('OIDC_REDIRECT_URI', env))?.trim();
  if (!issuer) throw new OidcError('missing_issuer', 'OIDC_ISSUER is required');
  if (!clientId) throw new OidcError('missing_client_id', 'OIDC_CLIENT_ID is required');
  if (!redirectUri) throw new OidcError('missing_redirect_uri', 'OIDC_REDIRECT_URI is required');
  const envScopes = splitList(getEnvOrFile('OIDC_SCOPES', env));
  return {
    issuer: issuer.replace(/\/+$/, ''),
    clientId,
    clientSecret:
      overrides.clientSecret !== undefined ? overrides.clientSecret : getEnvOrFile('OIDC_CLIENT_SECRET', env),
    redirectUri,
    scopes: overrides.scopes ?? (envScopes.length ? envScopes : ['openid', 'profile', 'email']),
    groupsClaim: overrides.groupsClaim ?? (getEnvOrFile('OIDC_GROUPS_CLAIM', env)?.trim() || 'groups'),
    roleMapping: overrides.roleMapping ?? parseRoleMapping(getEnvOrFile('OIDC_ROLE_MAPPING', env)),
    allowedGroups:
      overrides.allowedGroups !== undefined
        ? parseAllowedGroups(overrides.allowedGroups)
        : parseAllowedGroups(getEnvOrFile('OIDC_ALLOWED_GROUPS', env)),
    defaultRole: parseDefaultRole(
      overrides.defaultRole !== undefined ? overrides.defaultRole : getEnvOrFile('OIDC_DEFAULT_ROLE', env),
    ),
    ...(overrides.tokenAuthMethod !== undefined ? { tokenAuthMethod: overrides.tokenAuthMethod } : {}),
  };
}

/** Reads the OIDC configuration from the normalized env contract. */
export function resolveOidcConfig(env: NodeJS.ProcessEnv = process.env): OidcConfig {
  return mergeOidcConfig(env);
}

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  method: 'S256';
}

/** Creates an RFC 7636 `S256` PKCE verifier/challenge pair. */
export function createPkcePair(verifier: string = base64UrlEncode(randomBytes(32))): PkcePair {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) {
    throw new OidcError('invalid_code_verifier', 'PKCE code verifier must be 43-128 unreserved characters');
  }
  const codeChallenge = base64UrlEncode(createHash('sha256').update(verifier).digest());
  return { codeVerifier: verifier, codeChallenge, method: 'S256' };
}

/** Generates a cryptographically random `state`/`nonce` value. */
export function createRandomToken(bytes = 32): string {
  return base64UrlEncode(randomBytes(bytes));
}

export interface AuthorizationRequest {
  redirectUri?: string;
  state?: string;
  nonce?: string;
  codeVerifier?: string;
  prompt?: string;
  loginHint?: string;
  extraParams?: Record<string, string>;
}

export interface AuthorizationRequestResult {
  url: string;
  state: string;
  nonce: string;
  codeVerifier: string;
  codeChallenge: string;
}

export interface IdTokenClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  iat: number;
  nonce?: string;
  [claim: string]: unknown;
}

export interface VerifiedIdentity {
  subject: string;
  email?: string;
  name?: string;
  preferredUsername?: string;
  groups: string[];
  roles: string[];
  /** Tenant scope; defaults to `'default'`. */
  tenantId: string;
  claims: IdTokenClaims;
}

/** Claims returned by an OIDC UserInfo endpoint. */
export interface UserInfoClaims extends Record<string, unknown> {
  sub?: string;
  name?: string;
  email?: string;
  preferred_username?: string;
  email_verified?: unknown;
}

export interface ExchangeAndVerifyInput {
  code: string;
  codeVerifier: string;
  redirectUri?: string;
  nonce?: string;
  tokenAuthMethod?: OidcTokenAuthMethod;
  /** Groups decide about access although the client configuration holds no group rule. */
  requireGroups?: boolean;
  /** Claim that carries the groups; defaults to the client's `groupsClaim`. */
  groupsClaim?: string;
}

export interface ExchangeAndVerifyResult extends VerifiedIdentity {
  tokens: TokenResponse;
}

export interface Jwk extends Record<string, unknown> {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
}

export interface Jwks {
  keys: Jwk[];
}

export interface VerifyJwtOptions {
  jwks: Jwks;
  issuer?: string;
  audience?: string | string[];
  nonce?: string;
  /** Allowed clock skew in seconds. Defaults to 60. */
  clockSkewSeconds?: number;
  now?: Date;
  /** Restrict accepted algorithms; defaults to all supported. */
  algorithms?: OidcSigningAlgorithm[];
}

function decodeJsonSegment<T>(segment: string): T {
  try {
    return JSON.parse(base64UrlDecode(segment).toString('utf8')) as T;
  } catch {
    throw new OidcError('invalid_token', 'Malformed JWT segment');
  }
}

interface JwtHeader {
  alg?: string;
  kid?: string;
  typ?: string;
}

/** Verifies a compact JWS signature against a matching JWK. */
export function verifyJwtSignature(token: string, jwks: Jwks, allowed?: OidcSigningAlgorithm[]): JwtHeader {
  const parts = token.split('.');
  if (parts.length !== 3) throw new OidcError('invalid_token', 'JWT must have three segments');
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
  const header = decodeJsonSegment<JwtHeader>(headerB64);
  const alg = header.alg as OidcSigningAlgorithm | undefined;
  if (!alg || !(alg in ALGORITHM_CONFIG)) {
    throw new OidcError('unsupported_alg', `Unsupported JWT alg: ${String(header.alg)}`);
  }
  if (allowed && !allowed.includes(alg)) {
    throw new OidcError('unsupported_alg', `JWT alg ${alg} is not allowed`);
  }
  const config = ALGORITHM_CONFIG[alg];
  const candidates = jwks.keys.filter((key) => {
    if (key.kty !== config.kty) return false;
    if (header.kid && key.kid && key.kid !== header.kid) return false;
    if (key.alg && key.alg !== alg) return false;
    if (config.crv && key.crv !== config.crv) return false;
    return true;
  });
  if (candidates.length === 0) throw new OidcError('unknown_key', 'No matching JWK for JWT');

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
  const signature = base64UrlDecode(signatureB64);

  for (const jwk of candidates) {
    let keyObject;
    try {
      keyObject = createPublicKey({ key: jwk as unknown as JsonWebKey, format: 'jwk' });
    } catch {
      continue;
    }
    try {
      const verified =
        config.kty === 'EC'
          ? cryptoVerify(config.digest, signingInput, { key: keyObject, dsaEncoding: 'ieee-p1363' }, signature)
          : cryptoVerify(config.digest, signingInput, keyObject, signature);
      if (verified) return header;
    } catch {
      // try next candidate
    }
  }
  throw new OidcError('invalid_signature', 'JWT signature verification failed');
}

function audienceMatches(aud: string | string[] | undefined, expected: string | string[]): boolean {
  const expectedList = Array.isArray(expected) ? expected : [expected];
  const actual = Array.isArray(aud) ? aud : aud ? [aud] : [];
  return expectedList.some((value) => actual.includes(value));
}

/** Compares issuers ignoring a trailing slash (IdPs are inconsistent). */
function normalizeIssuer(issuer: unknown): string {
  return typeof issuer === 'string' ? issuer.replace(/\/+$/, '') : '';
}

/**
 * Verifies an ID token: signature, `iss`, `aud`, `exp`/`iat`, and `nonce`.
 * Throws `OidcError` on any failure.
 */
export function verifyIdToken(token: string, options: VerifyJwtOptions): IdTokenClaims {
  verifyJwtSignature(token, options.jwks, options.algorithms);
  const [, payloadB64] = token.split('.') as [string, string, string];
  const claims = decodeJsonSegment<IdTokenClaims>(payloadB64);
  if (typeof claims.sub !== 'string' || claims.sub === '') {
    throw new OidcError('invalid_token', 'ID token is missing sub');
  }
  const nowSeconds = Math.floor((options.now ?? new Date()).getTime() / 1000);
  const skew = options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
  if (typeof claims.exp !== 'number' || claims.exp + skew <= nowSeconds) {
    throw new OidcError('token_expired', 'ID token has expired');
  }
  if (typeof claims.iat !== 'number' || claims.iat - skew > nowSeconds) {
    throw new OidcError('invalid_token', 'ID token iat is in the future');
  }
  if (options.issuer && normalizeIssuer(claims.iss) !== normalizeIssuer(options.issuer)) {
    throw new OidcError('invalid_issuer', `Unexpected ID token issuer: ${String(claims.iss)}`);
  }
  if (options.audience && !audienceMatches(claims.aud, options.audience)) {
    throw new OidcError('invalid_audience', 'ID token audience does not match client id');
  }
  if (options.nonce !== undefined && claims.nonce !== options.nonce) {
    throw new OidcError('invalid_nonce', 'ID token nonce does not match the authorization request');
  }
  return claims;
}

/** Extracts group membership from a claim that may be an array or string. */
export function extractGroups(claims: Record<string, unknown>, groupsClaim = 'groups'): string[] {
  const raw = claims[groupsClaim];
  if (Array.isArray(raw)) return raw.map((item) => String(item)).filter(Boolean);
  if (typeof raw === 'string') return raw.split(/[,\s]+/).filter(Boolean);
  return [];
}

/**
 * Merges UserInfo claims into verified ID-token claims.
 *
 * OIDC Core 1.0 §5.3.2 requires `userinfo.sub` to match the ID token `sub`.
 * UserInfo with a missing or mismatched `sub` is discarded (fail open to the
 * ID-token claims, which remain authoritative); `onSubMismatch` is invoked so
 * the caller can warn without logging the values.
 *
 * When the subjects match, groups are unioned (deduplicated) so a provider that
 * only exposes groups at the UserInfo endpoint still yields the right
 * role/allowed-group outcome; `name`, `email`, and `preferred_username` are
 * filled only when the ID token does not already carry them.
 *
 * A boolean `email_verified` is taken only when it describes the merged email:
 * with an email filled from UserInfo, or when the ID token has the same email
 * and no `email_verified` of its own.
 */
export function mergeUserInfoClaims(
  claims: IdTokenClaims,
  userInfo: UserInfoClaims,
  groupsClaim = 'groups',
  onSubMismatch?: () => void,
): IdTokenClaims {
  const userInfoSub = typeof userInfo.sub === 'string' ? userInfo.sub : '';
  if (userInfoSub === '' || userInfoSub !== claims.sub) {
    onSubMismatch?.();
    return { ...claims };
  }
  const merged: IdTokenClaims = { ...claims };
  const groups = [
    ...new Set([...extractGroups(claims, groupsClaim), ...extractGroups(userInfo, groupsClaim)]),
  ];
  if (groups.length > 0) merged[groupsClaim] = groups;
  for (const field of ['name', 'email', 'preferred_username'] as const) {
    const current = merged[field];
    if (typeof current === 'string' && current !== '') continue;
    const value = userInfo[field];
    if (typeof value === 'string' && value !== '') merged[field] = value;
  }
  if (typeof userInfo.email_verified === 'boolean' && typeof userInfo.email === 'string' && userInfo.email !== '') {
    const emailFromUserInfo = typeof claims.email !== 'string' || claims.email === '';
    if (emailFromUserInfo || (claims.email === userInfo.email && claims.email_verified === undefined)) {
      merged.email_verified = userInfo.email_verified;
    }
  }
  return merged;
}

/** Maps groups to roles using `OIDC_ROLE_MAPPING`, falling back to a default. */
export function mapRoles(
  groups: string[],
  roleMapping: Record<string, string>,
  defaultRole?: string,
): string[] {
  const roles = new Set<string>();
  for (const group of groups) {
    const role = roleMapping[group];
    if (role) roles.add(role);
  }
  if (roles.size === 0 && defaultRole) roles.add(defaultRole);
  return [...roles];
}

export interface IdentityOptions {
  groupsClaim?: string;
  roleMapping?: Record<string, string>;
  allowedGroups?: string[];
  defaultRole?: string | null;
  /** Explicit tenant id; otherwise read from the token's `tenant_id` claim. */
  tenantId?: string | null;
  /** Claim carrying the tenant id; defaults to `tenant_id`. */
  tenantClaim?: string;
}

/**
 * Builds a `VerifiedIdentity` from verified claims, enforcing
 * `OIDC_ALLOWED_GROUPS` when configured.
 */
export function identityFromClaims(claims: IdTokenClaims, options: IdentityOptions = {}): VerifiedIdentity {
  const groups = extractGroups(claims, options.groupsClaim ?? 'groups');
  const allowed = options.allowedGroups !== undefined ? parseAllowedGroups(options.allowedGroups) : [];
  if (allowed.length > 0 && !groups.some((group) => allowed.includes(group))) {
    throw new OidcError('group_not_allowed', 'Authenticated user is not a member of any allowed group');
  }
  const tenantClaim = options.tenantClaim ?? 'tenant_id';
  const claimTenant = claims[tenantClaim];
  const defaultRole = options.defaultRole !== undefined ? parseDefaultRole(options.defaultRole) : undefined;
  return {
    subject: claims.sub,
    email: typeof claims.email === 'string' ? claims.email : undefined,
    name: typeof claims.name === 'string' ? claims.name : undefined,
    preferredUsername: typeof claims.preferred_username === 'string' ? claims.preferred_username : undefined,
    groups,
    roles: mapRoles(groups, options.roleMapping ?? {}, defaultRole),
    tenantId: normalizeTenantId(options.tenantId ?? (typeof claimTenant === 'string' ? claimTenant : undefined)),
    claims,
  };
}

export interface TokenResponse {
  access_token: string;
  id_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
}

export interface OidcClient {
  readonly config: OidcConfig;
  discover(force?: boolean): Promise<OidcDiscoveryDocument>;
  getJwks(force?: boolean): Promise<Jwks>;
  createAuthorizationUrl(request?: AuthorizationRequest): Promise<AuthorizationRequestResult>;
  exchangeCode(input: {
    code: string;
    codeVerifier: string;
    redirectUri?: string;
    tokenAuthMethod?: OidcTokenAuthMethod;
  }): Promise<TokenResponse>;
  /** Fetches UserInfo claims; returns `null` when the provider advertises no endpoint. */
  fetchUserInfo(accessToken: string, metadata?: OidcDiscoveryDocument): Promise<UserInfoClaims | null>;
  /** Exchanges a code, verifies the ID token, and enriches identity from UserInfo (fail-soft). */
  exchangeAndVerify(input: ExchangeAndVerifyInput): Promise<ExchangeAndVerifyResult>;
  verifyIdToken(idToken: string, input?: { nonce?: string; jwks?: Jwks }): Promise<VerifiedIdentity>;
  buildLogoutUrl(input?: { idTokenHint?: string; postLogoutRedirectUri?: string; state?: string }): Promise<string | null>;
  /** Revokes an access or refresh token at the provider's RFC 7009 revocation endpoint (`false` if unadvertised). */
  revokeToken(input: { token: string; tokenTypeHint?: OidcTokenTypeHint }): Promise<boolean>;
}

export type OidcTokenTypeHint = 'access_token' | 'refresh_token';

export interface BuildOidcRevocationRequestInput {
  endpoint: string;
  token: string;
  clientId: string;
  clientSecret?: string;
  tokenTypeHint?: OidcTokenTypeHint;
}

export interface OidcRevocationRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: URLSearchParams;
}

export interface RevokeOidcTokenInput extends BuildOidcRevocationRequestInput {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Encodes client credentials for HTTP Basic auth per RFC 6749 §2.3.1. */
function encodeBasicClient(id: string, secret: string): string {
  const encodedId = new URLSearchParams({ value: id }).toString().slice('value='.length);
  const encodedSecret = new URLSearchParams({ value: secret }).toString().slice('value='.length);
  return `Basic ${Buffer.from(`${encodedId}:${encodedSecret}`).toString('base64')}`;
}

/**
 * Builds an RFC 7009 OAuth 2.0 Token Revocation POST request.
 *
 * Confidential clients authenticate with HTTP Basic (`client_id:client_secret`);
 * public clients pass `client_id` in the form body.
 */
export function buildOidcRevocationRequest(input: BuildOidcRevocationRequestInput): OidcRevocationRequest {
  requireHttpsOrLoopback(input.endpoint, 'revocation_endpoint');
  const token = input.token.trim();
  if (!token) {
    throw new OidcError('invalid_token', 'Token to revoke must not be empty');
  }
  const body = new URLSearchParams({ token });
  if (input.tokenTypeHint) {
    body.set('token_type_hint', input.tokenTypeHint);
  }
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  };
  if (input.clientSecret) {
    headers.authorization = encodeBasicClient(input.clientId, input.clientSecret);
  } else {
    body.set('client_id', input.clientId);
  }
  return {
    url: input.endpoint,
    method: 'POST',
    headers,
    body,
  };
}

/** Sends an RFC 7009 token revocation request to an OIDC provider. */
export async function revokeOidcToken(input: RevokeOidcTokenInput): Promise<boolean> {
  const req = buildOidcRevocationRequest(input);
  const fetchImpl = input.fetch ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_OIDC_REQUEST_TIMEOUT_MS;
  const response = await fetchImpl(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new OidcError('revocation_failed', `Token revocation endpoint returned ${response.status}`, response.status);
  }
  return true;
}

function requireHttpsOrLoopback(url: string, label: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new OidcError('invalid_url', `${label} must be an absolute URL`);
  }
  const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !loopback) {
    throw new OidcError('insecure_url', `${label} must use https (or loopback for local development)`);
  }
}

/** Validates the endpoints the client will actually call (https, loopback allowed). */
function validateDiscoveryEndpoints(document: OidcDiscoveryDocument): void {
  if (!document.authorization_endpoint || !document.token_endpoint || !document.jwks_uri) {
    throw new OidcError('invalid_discovery', 'OIDC discovery document is missing required endpoints');
  }
  if (typeof document.issuer !== 'string' || document.issuer.trim() === '') {
    throw new OidcError('invalid_discovery', 'OIDC discovery document is missing issuer');
  }
  requireHttpsOrLoopback(document.jwks_uri, 'jwks_uri');
  requireHttpsOrLoopback(document.token_endpoint, 'token_endpoint');
  if (document.userinfo_endpoint) requireHttpsOrLoopback(document.userinfo_endpoint, 'userinfo_endpoint');
  if (document.revocation_endpoint) requireHttpsOrLoopback(document.revocation_endpoint, 'revocation_endpoint');
}

const MAX_OIDC_CLIENT_CACHE = 64;
const oidcClients = new Map<string, OidcClient>();
const oidcClientRefIds = new WeakMap<object, number>();
let nextOidcClientRefId = 1;

function oidcRefId(value: object): string {
  let id = oidcClientRefIds.get(value);
  if (id === undefined) {
    id = nextOidcClientRefId++;
    oidcClientRefIds.set(value, id);
  }
  return `ref:${id}`;
}

function oidcClientCacheKey(
  config: OidcConfig,
  options: Pick<
    OidcClientOptions,
    'fetch' | 'now' | 'warn' | 'discoveryTtlMs' | 'userInfoTimeoutMs' | 'requestTimeoutMs' | 'clockSkewSeconds' | 'jwksRefreshIntervalMs'
  >,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        config,
        discoveryTtlMs: options.discoveryTtlMs ?? DISCOVERY_CACHE_MS,
        userInfoTimeoutMs: options.userInfoTimeoutMs ?? DEFAULT_USERINFO_TIMEOUT_MS,
        requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_OIDC_REQUEST_TIMEOUT_MS,
        clockSkewSeconds: options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS,
        jwksRefreshIntervalMs: options.jwksRefreshIntervalMs ?? DEFAULT_JWKS_REFRESH_INTERVAL_MS,
        fetch: options.fetch ? oidcRefId(options.fetch) : 'default',
        now: options.now ? oidcRefId(options.now) : 'default',
        warn: options.warn ? oidcRefId(options.warn) : 'default',
      }),
      'utf8',
    )
    .digest('hex');
}

/** Creates an OIDC client from an explicit config or the environment (one client per configuration). */
export function createOidcClient(options: OidcClientOptions = {}): OidcClient {
  const env = options.env ?? process.env;
  const config = mergeOidcConfig(env, options);
  requireHttpsOrLoopback(config.issuer, 'OIDC_ISSUER');

  const cacheKey = oidcClientCacheKey(config, options);
  const existing = oidcClients.get(cacheKey);
  if (existing) return existing;

  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  const ttl = options.discoveryTtlMs ?? DISCOVERY_CACHE_MS;
  const userInfoTimeoutMs = options.userInfoTimeoutMs ?? DEFAULT_USERINFO_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_OIDC_REQUEST_TIMEOUT_MS;
  const clockSkewSeconds = options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
  const jwksRefreshIntervalMs = options.jwksRefreshIntervalMs ?? DEFAULT_JWKS_REFRESH_INTERVAL_MS;
  const warn = options.warn ?? ((message: string) => console.warn(message));

  let discoveryCache: { value: OidcDiscoveryDocument; expiresAt: number } | undefined;
  let jwksCache: { value: Jwks; expiresAt: number } | undefined;
  let lastJwksRefreshAt = 0;

  async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetchImpl(url, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(requestTimeoutMs),
    });
    if (!response.ok) {
      throw new OidcError('http_error', `OIDC request to ${url} failed with ${response.status}`, response.status);
    }
    return (await response.json()) as T;
  }

  /** Fetches JWKS and refreshes the cache, rate-limiting forced refreshes. */
  async function loadJwks(force: boolean): Promise<Jwks> {
    const nowMs = now().getTime();
    if (!force && jwksCache && jwksCache.expiresAt > nowMs) return jwksCache.value;
    if (force) lastJwksRefreshAt = nowMs;
    const discovery = await client.discover();
    const jwks = await fetchJson<Jwks>(discovery.jwks_uri, { headers: { accept: 'application/json' } });
    if (!Array.isArray(jwks.keys)) throw new OidcError('invalid_jwks', 'JWKS response is missing keys');
    jwksCache = { value: jwks, expiresAt: nowMs + ttl };
    return jwks;
  }

  /**
   * Verifies an ID token, refetching JWKS once (rate-limited) when the token
   * carries an unknown `kid` — the usual signature of a key rotation.
   */
  async function verifyWithRefresh(token: string, nonce: string | undefined): Promise<IdTokenClaims> {
    const verifyOptions = {
      issuer: config.issuer,
      audience: config.clientId,
      nonce,
      clockSkewSeconds,
      now: now(),
    };
    try {
      return verifyIdToken(token, { jwks: await loadJwks(false), ...verifyOptions });
    } catch (error) {
      const isUnknownKey = error instanceof OidcError && error.code === 'unknown_key';
      if (!isUnknownKey || now().getTime() - lastJwksRefreshAt < jwksRefreshIntervalMs) throw error;
      return verifyIdToken(token, { jwks: await loadJwks(true), ...verifyOptions });
    }
  }

  const client: OidcClient = {
    config,

    async discover(force = false) {
      if (!force && discoveryCache && discoveryCache.expiresAt > now().getTime()) return discoveryCache.value;
      const document = await fetchJson<OidcDiscoveryDocument>(
        `${config.issuer}${WELL_KNOWN_PATH}`,
        { headers: { accept: 'application/json' } },
      );
      validateDiscoveryEndpoints(document);
      if (normalizeIssuer(document.issuer) !== config.issuer) {
        throw new OidcError('invalid_discovery', 'OIDC discovery issuer does not match OIDC_ISSUER');
      }
      discoveryCache = { value: document, expiresAt: now().getTime() + ttl };
      return document;
    },

    async getJwks(force = false) {
      return loadJwks(force);
    },

    async createAuthorizationUrl(request = {}) {
      const discovery = await client.discover();
      const pkce = createPkcePair(request.codeVerifier);
      const state = request.state ?? createRandomToken();
      const nonce = request.nonce ?? createRandomToken();
      const url = new URL(discovery.authorization_endpoint);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', config.clientId);
      url.searchParams.set('redirect_uri', request.redirectUri ?? config.redirectUri);
      url.searchParams.set('scope', config.scopes.join(' '));
      url.searchParams.set('state', state);
      url.searchParams.set('nonce', nonce);
      url.searchParams.set('code_challenge', pkce.codeChallenge);
      url.searchParams.set('code_challenge_method', pkce.method);
      if (request.prompt) url.searchParams.set('prompt', request.prompt);
      if (request.loginHint) url.searchParams.set('login_hint', request.loginHint);
      for (const [key, value] of Object.entries(request.extraParams ?? {})) url.searchParams.set(key, value);
      return { url: url.toString(), state, nonce, codeVerifier: pkce.codeVerifier, codeChallenge: pkce.codeChallenge };
    },

    async exchangeCode(input) {
      const discovery = await client.discover();
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code: input.code,
        redirect_uri: input.redirectUri ?? config.redirectUri,
        client_id: config.clientId,
        code_verifier: input.codeVerifier,
      });
      const headers: Record<string, string> = {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      };
      const authMethod = input.tokenAuthMethod ?? config.tokenAuthMethod ?? 'client_secret_basic';
      if (config.clientSecret) {
        if (authMethod === 'client_secret_post') {
          body.set('client_secret', config.clientSecret);
        } else {
          headers.authorization = encodeBasicClient(config.clientId, config.clientSecret);
        }
      }
      const response = await fetchImpl(discovery.token_endpoint, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      if (!response.ok) {
        throw new OidcError('token_exchange_failed', `Token endpoint returned ${response.status}`, response.status);
      }
      const tokens = (await response.json()) as TokenResponse;
      if (!tokens.access_token) throw new OidcError('invalid_token_response', 'Token response is missing access_token');
      return tokens;
    },

    async fetchUserInfo(accessToken, metadata) {
      const discovery = metadata ?? (await client.discover());
      const endpoint = discovery.userinfo_endpoint;
      if (!endpoint) return null;
      const response = await fetchImpl(endpoint, {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
        signal: AbortSignal.timeout(userInfoTimeoutMs),
      });
      if (!response.ok) {
        throw new OidcError('userinfo_failed', `UserInfo endpoint returned ${response.status}`, response.status);
      }
      const body = (await response.json()) as unknown;
      if (!isPlainObject(body)) {
        throw new OidcError('invalid_userinfo', 'UserInfo response must be a JSON object');
      }
      return body;
    },

    async exchangeAndVerify(input) {
      const tokens = await client.exchangeCode({
        code: input.code,
        codeVerifier: input.codeVerifier,
        ...(input.redirectUri !== undefined ? { redirectUri: input.redirectUri } : {}),
        ...(input.tokenAuthMethod !== undefined ? { tokenAuthMethod: input.tokenAuthMethod } : {}),
      });
      if (!tokens.id_token) {
        throw new OidcError('missing_id_token', 'Token response is missing id_token');
      }
      // Verify the ID token first; only then try to enrich from UserInfo.
      const claims = await verifyWithRefresh(tokens.id_token, input.nonce);
      let mergedClaims = claims;
      try {
        const userInfo = await client.fetchUserInfo(tokens.access_token);
        if (userInfo) {
          mergedClaims = mergeUserInfoClaims(claims, userInfo, config.groupsClaim, () =>
            warn('OIDC UserInfo subject does not match the ID token subject; discarding UserInfo claims'),
          );
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        warn(`OIDC UserInfo request failed: ${detail}`);
        const hasGroupRule =
          input.requireGroups === true || Object.keys(config.roleMapping).length > 0 || config.allowedGroups.length > 0;
        const groups = claims[input.groupsClaim ?? config.groupsClaim];
        const hasGroupsClaim = groups !== undefined && groups !== null;
        if (hasGroupRule && !hasGroupsClaim) {
          throw new PublicError(
            503,
            'oidc_unavailable',
            'OIDC UserInfo endpoint is unavailable and ID token has no groups claim',
            { retryAfter: 5, cause: err },
          );
        }
        // Fail soft: the ID token is already verified and remains authoritative.
      }
      const identity = identityFromClaims(mergedClaims, {
        groupsClaim: config.groupsClaim,
        roleMapping: config.roleMapping,
        allowedGroups: config.allowedGroups,
        defaultRole: config.defaultRole,
      });
      return { ...identity, tokens };
    },

    async verifyIdToken(idToken, input = {}) {
      const claims = input.jwks
        ? verifyIdToken(idToken, {
            jwks: input.jwks,
            issuer: config.issuer,
            audience: config.clientId,
            nonce: input.nonce,
            clockSkewSeconds,
            now: now(),
          })
        : await verifyWithRefresh(idToken, input.nonce);
      return identityFromClaims(claims, {
        groupsClaim: config.groupsClaim,
        roleMapping: config.roleMapping,
        allowedGroups: config.allowedGroups,
        defaultRole: config.defaultRole,
      });
    },

    async buildLogoutUrl(input = {}) {
      const discovery = await client.discover();
      if (!discovery.end_session_endpoint) return null;
      const url = new URL(discovery.end_session_endpoint);
      if (input.idTokenHint) url.searchParams.set('id_token_hint', input.idTokenHint);
      if (input.postLogoutRedirectUri) url.searchParams.set('post_logout_redirect_uri', input.postLogoutRedirectUri);
      if (input.state) url.searchParams.set('state', input.state);
      return url.toString();
    },

    async revokeToken(input) {
      const discovery = await client.discover();
      if (!discovery.revocation_endpoint) return false;
      return revokeOidcToken({
        endpoint: discovery.revocation_endpoint,
        token: input.token,
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        tokenTypeHint: input.tokenTypeHint,
        fetch: fetchImpl,
        timeoutMs: requestTimeoutMs,
      });
    },
  };

  if (oidcClients.size >= MAX_OIDC_CLIENT_CACHE) {
    const oldest = oidcClients.keys().next().value;
    if (oldest !== undefined) oidcClients.delete(oldest);
  }
  oidcClients.set(cacheKey, client);
  return client;
}