import { describe, expect, it } from 'vitest';
import {
  createOidcClient,
  createOidcHandlers,
  createSessionManager,
  type SessionRecord,
  type SessionStore,
} from '../../src/auth/index.js';

const APP = 'https://app.example.test';
const SECRET = 'test-session-secret-at-least-32-chars!!';

function memoryStore(): SessionStore {
  const rows = new Map<string, SessionRecord>();
  return {
    async create({ idHash, sub, data = {}, expiresAt }) {
      const now = new Date();
      const row = { idHash, sub, tenantId: 'default', data, createdAt: now, lastAccessedAt: now, expiresAt };
      rows.set(idHash, row);
      return row;
    },
    get: async (idHash) => rows.get(idHash) ?? null,
    touch: async (idHash) => rows.get(idHash) ?? null,
    revoke: async (idHash) => rows.delete(idHash),
    revokeSubject: async () => 0,
  };
}

async function setup() {
  const sessions = createSessionManager({ service: 'svc', secret: SECRET, store: memoryStore() });
  const handlers = createOidcHandlers({
    client: createOidcClient({
      issuer: 'https://idp.example.test',
      clientId: 'client-1',
      redirectUri: `${APP}/api/auth/oidc/callback`,
      env: {},
    }),
    sessions,
    publicUrl: APP,
    txSecret: SECRET,
    env: {},
  });
  const { setCookie } = await sessions.create({ sub: 'u1' });
  const cookie = setCookie.split(';')[0]!;
  const logout = (headers: Record<string, string>) =>
    handlers.logout(new Request(`${APP}/api/auth/oidc/logout`, { method: 'POST', headers }));
  const session = () => sessions.get(new Request(`${APP}/api/me`, { headers: { cookie } }));
  return { cookie, logout, session };
}

describe('OIDC logout CSRF protection', () => {
  it.each<[string, Record<string, string>]>([
    ['a cross-site Origin', { origin: 'https://evil.example.test' }],
    ['Origin: null', { origin: 'null' }],
    ['Origin: null from another site', { origin: 'null', 'sec-fetch-site': 'cross-site' }],
    ['a cross-site Sec-Fetch-Site without Origin', { 'sec-fetch-site': 'cross-site' }],
    ['a same-site Sec-Fetch-Site without Origin', { 'sec-fetch-site': 'same-site' }],
    ['a cross-site Referer without Origin', { referer: 'https://evil.example.test/page' }],
    ['no Origin, Sec-Fetch-Site or Referer', {}],
  ])('rejects a cookie POST with %s and keeps the session', async (_name, headers) => {
    const { cookie, logout, session } = await setup();
    const res = await logout({ cookie, ...headers });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'csrf_rejected' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await session()).not.toBeNull();
  });

  it('rejects a cross-site POST that arrives without cookies and clears none', async () => {
    const { logout } = await setup();
    const res = await logout({ origin: 'https://evil.example.test' });
    expect(res.status).toBe(403);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it.each<[string, Record<string, string>]>([
    ['the public Origin', { origin: APP }],
    ['Sec-Fetch-Site: same-origin', { 'sec-fetch-site': 'same-origin' }],
    ['a same-origin Referer', { referer: `${APP}/settings` }],
    // A form post from a page with `Referrer-Policy: no-referrer`, the default of `applySecurityHeaders`.
    ['Origin: null and Sec-Fetch-Site: same-origin', { origin: 'null', 'sec-fetch-site': 'same-origin' }],
  ])('revokes the session for a cookie POST with %s', async (_name, headers) => {
    const { cookie, logout, session } = await setup();
    const res = await logout({ cookie, ...headers });
    expect(res.status).toBe(204);
    expect(res.headers.getSetCookie().some((c) => c.includes('Max-Age=0'))).toBe(true);
    expect(await session()).toBeNull();
  });
});
