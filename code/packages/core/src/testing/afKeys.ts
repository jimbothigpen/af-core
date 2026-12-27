import { randomBytes } from 'node:crypto';
import type { AfKeysIntrospection } from '../auth/apiKeys.js';

export interface FakeAfKeysOptions {
  url?: string;
  introspectToken?: string;
  now?: () => Date;
}

export interface FakeAfKeys {
  url: string;
  introspectToken: string;
  fetch: typeof fetch;
  issueKey(input: Partial<AfKeysIntrospection>): string;
  revokeKey(key: string): void;
}

export function fakeAfKeys(options: FakeAfKeysOptions = {}): FakeAfKeys {
  const url = (options.url ?? 'https://keys.example.test').replace(/\/+$/, '');
  const introspectToken = options.introspectToken ?? randomBytes(32).toString('base64url');
  const now = options.now ?? (() => new Date());
  const keys = new Map<string, AfKeysIntrospection>();
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    request.signal.throwIfAborted();
    const parsed = new URL(request.url);
    if (`${parsed.origin}${parsed.pathname}` !== `${url}/api/keys/introspect`) {
      return json({ error: 'not_found' }, 404);
    }
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (bearer !== introspectToken) return json({ error: 'unauthorized' }, 401);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'invalid_request' }, 400);
    }
    if (typeof body !== 'object' || body === null || !('token' in body) || typeof body.token !== 'string') {
      return json({ error: 'invalid_request' }, 400);
    }
    const key = keys.get(body.token);
    if (!key) return json({ active: false });
    const expired = key.expiresAt !== undefined && !(now().getTime() < Date.parse(key.expiresAt));
    return json({
      active: key.active && !key.killSwitch && !expired,
      kill_switch: key.killSwitch,
      grants: key.grants,
      scopes: key.scopes,
      subject: key.subject,
      role: key.role,
      groups: key.groups,
      tenant_id: key.tenantId,
      expires_at: key.expiresAt,
    });
  }) as typeof fetch;

  return {
    url,
    introspectToken,
    fetch: fetchImpl,
    issueKey(input) {
      const key = `af_live_${randomBytes(32).toString('base64url')}`;
      keys.set(key, { active: true, ...structuredClone(input) });
      return key;
    },
    revokeKey(key) {
      keys.delete(key);
    },
  };
}
