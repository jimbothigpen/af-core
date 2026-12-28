import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  LEGACY_SESSION_TOKEN_VERSION,
  SESSION_TOKEN_VERSION,
  createSessionManager,
  deriveSessionKey,
  signSessionToken,
  verifySessionToken,
} from '../../src/auth/session.js';
import { base64UrlEncode } from '../../src/auth/util.js';

const SECRET = 'test-session-secret-please-rotate';
const fixedNow = () => new Date('2026-01-02T03:04:05.000Z');

function legacyToken(payload: Record<string, unknown>, secret = SECRET): string {
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const input = `${LEGACY_SESSION_TOKEN_VERSION}.${encoded}`;
  const signature = createHmac('sha256', secret).update(input).digest('base64url');
  return `${input}.${signature}`;
}

describe('session token purpose separation (X4)', () => {
  it('signs v2 tokens with the typ claim', () => {
    const token = signSessionToken({ sub: 'user-1' }, { secret: SECRET, now: fixedNow });
    expect(token.startsWith(`${SESSION_TOKEN_VERSION}.`)).toBe(true);
    const payload = verifySessionToken(token, { secret: SECRET, now: fixedNow });
    expect(payload?.typ).toBe('session');
  });

  it('rejects an oidc-tx token replayed as a session', () => {
    const tx = signSessionToken(
      { sub: 'oidc-tx', state: 's', nonce: 'n', codeVerifier: 'v', returnTo: '/' },
      { secret: SECRET, purpose: 'oidc-tx', maxAgeSeconds: 600, now: fixedNow },
    );
    expect(verifySessionToken(tx, { secret: SECRET, now: fixedNow })).toBeNull();
    expect(verifySessionToken(tx, { secret: SECRET, purpose: 'oidc-tx', now: fixedNow })?.sub).toBe('oidc-tx');
  });

  it('rejects a csrf token replayed as a session', () => {
    const csrf = signSessionToken({ sub: 'csrf' }, { secret: SECRET, purpose: 'csrf', now: fixedNow });
    expect(verifySessionToken(csrf, { secret: SECRET, now: fixedNow })).toBeNull();
  });

  it('rejects a token whose typ claim was edited to session', () => {
    const tx = signSessionToken({ sub: 'oidc-tx' }, { secret: SECRET, purpose: 'oidc-tx', now: fixedNow });
    const [version, encoded, signature] = tx.split('.') as [string, string, string];
    const body = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<string, unknown>;
    body.typ = 'session';
    const forged = `${version}.${base64UrlEncode(JSON.stringify(body))}.${signature}`;
    expect(verifySessionToken(forged, { secret: SECRET, now: fixedNow })).toBeNull();
  });

  it('derives a distinct key per purpose', () => {
    const session = deriveSessionKey(SECRET, 'session');
    const tx = deriveSessionKey(SECRET, 'oidc-tx');
    const csrf = deriveSessionKey(SECRET, 'csrf');
    expect(session.equals(tx)).toBe(false);
    expect(session.equals(csrf)).toBe(false);
    expect(tx.equals(csrf)).toBe(false);
    expect(session.equals(Buffer.from(SECRET))).toBe(false);
  });

  it('rejects v2 tokens without a typ claim', () => {
    const token = signSessionToken({ sub: 'user-1' }, { secret: SECRET, now: fixedNow });
    const [version, encoded, signature] = token.split('.') as [string, string, string];
    const body = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<string, unknown>;
    delete body.typ;
    const stripped = `${version}.${base64UrlEncode(JSON.stringify(body))}.${signature}`;
    expect(verifySessionToken(stripped, { secret: SECRET, now: fixedNow })).toBeNull();
  });
});

import * as authIndex from '../../src/auth/index.js';

describe('legacy v1 token removal', () => {
  const legacy = legacyToken({ v: 'v1', sub: 'legacy-user', tenantId: 'default', iat: 1767323045, exp: 4102444800 });

  it('rejects v1 tokens even when SESSION_ALLOW_LEGACY_TOKENS=true is set in env', () => {
    expect(verifySessionToken(legacy, { secret: SECRET, now: fixedNow })).toBeNull();
    expect(
      verifySessionToken(legacy, { secret: SECRET, now: fixedNow, env: { SESSION_ALLOW_LEGACY_TOKENS: 'true' } }),
    ).toBeNull();
  });

  it('does not export LEGACY_SESSION_TOKEN_VERSION or LEGACY_TOKEN_ENV', () => {
    expect('LEGACY_SESSION_TOKEN_VERSION' in authIndex).toBe(false);
    expect('LEGACY_TOKEN_ENV' in authIndex).toBe(false);
  });
});

describe('createSessionManager purpose binding', () => {
  it('only accepts session-purpose cookies', () => {
    const manager = createSessionManager({ service: 'keys', secret: SECRET, now: fixedNow });
    const tx = signSessionToken({ sub: 'oidc-tx' }, { secret: SECRET, purpose: 'oidc-tx', now: fixedNow });
    const request = new Request('https://af-keys.test/api/me', { headers: { cookie: `af_keys_session=${tx}` } });
    expect(manager.get(request)).toBeNull();
  });
});
