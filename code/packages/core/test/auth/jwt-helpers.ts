import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { Jwk } from '../../src/auth/oidc.js';
import { base64UrlEncode } from '../../src/auth/util.js';

export type TestAlg = 'RS256' | 'RS384' | 'RS512' | 'ES256' | 'ES384' | 'ES512';

const DIGESTS: Record<TestAlg, string> = {
  RS256: 'sha256',
  RS384: 'sha384',
  RS512: 'sha512',
  ES256: 'sha256',
  ES384: 'sha384',
  ES512: 'sha512',
};

const CURVES: Partial<Record<TestAlg, string>> = {
  ES256: 'P-256',
  ES384: 'P-384',
  ES512: 'P-521',
};

export interface TestKeyPair {
  alg: TestAlg;
  kid: string;
  privateKey: KeyObject;
  publicJwk: Jwk;
}

export function generateTestKey(alg: TestAlg, kid = `kid-${alg}`): TestKeyPair {
  const curve = CURVES[alg];
  const { privateKey, publicKey } = curve
    ? generateKeyPairSync('ec', { namedCurve: curve })
    : generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicJwk = publicKey.export({ format: 'jwk' }) as Jwk;
  return { alg, kid, privateKey, publicJwk: { ...publicJwk, kid, alg, use: 'sig' } };
}

export function signJwt(
  claims: Record<string, unknown>,
  key: TestKeyPair,
  header: Record<string, unknown> = {},
): string {
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: key.alg, kid: key.kid, typ: 'JWT', ...header }));
  const payloadB64 = base64UrlEncode(JSON.stringify(claims));
  const signingInput = `${headerB64}.${payloadB64}`;
  const signature = sign(DIGESTS[key.alg], Buffer.from(signingInput), {
    key: key.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

export function pkceChallenge(verifier: string): string {
  return base64UrlEncode(createHash('sha256').update(verifier).digest());
}

export function futureClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return { iss: 'https://idp.example.test', sub: 'user-1', aud: 'client-1', iat: now, exp: now + 300, ...overrides };
}