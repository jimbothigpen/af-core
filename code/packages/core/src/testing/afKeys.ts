import { randomBytes } from 'node:crypto';
import type { AfKeysIntrospection } from '../auth/apiKeys.js';

export interface FakeAfKeysOptions {
  url?: string;
  introspectToken?: string;
  serviceTokens?: Readonly<Record<string, string>>;
  now?: () => Date;
}

export interface FakeAfKeysKeyInput extends Partial<AfKeysIntrospection> {
  /** Optional service restriction enforced via the caller's per-service credential. */
  service?: string;
}

export interface FakeAfKeys {
  url: string;
  introspectToken: string;
  serviceTokens: Record<string, string>;
  issueIntrospectToken(service: string): string;
  fetch: typeof fetch;
  issueKey(input: FakeAfKeysKeyInput): string;
  revokeKey(key: string): void;
  revokeKeyById(keyId: string): void;
}

type StoredFakeKey = AfKeysIntrospection & { keyId: string; service?: string };

export function fakeAfKeys(options: FakeAfKeysOptions = {}): FakeAfKeys {
  const url = (options.url ?? 'https://keys.example.test').replace(/\/+$/, '');
  const introspectToken = options.introspectToken ?? randomBytes(32).toString('base64url');
  const serviceTokens: Record<string, string> = {};
  const tokenToService = new Map<string, string>();
  if (options.serviceTokens) {
    for (const [service, token] of Object.entries(options.serviceTokens)) {
      if (token) {
        serviceTokens[service] = token;
        tokenToService.set(token, service);
      }
    }
  }
  const now = options.now ?? (() => new Date());
  const keys = new Map<string, StoredFakeKey>();
  const keysById = new Map<string, { token: string; record: StoredFakeKey }>();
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
    if (!bearer) return json({ error: 'unauthorized' }, 401);
    const callerService = tokenToService.get(bearer);
    if (callerService === undefined && bearer !== introspectToken) {
      return json({ error: 'unauthorized' }, 401);
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'invalid_request' }, 400);
    }
    if (typeof body !== 'object' || body === null) {
      return json({ error: 'invalid_request' }, 400);
    }
    const payload = body as { token?: unknown; keyId?: unknown; service?: unknown };
    if (payload.service !== undefined) {
      return json({ error: 'invalid_request' }, 400);
    }
    let key: StoredFakeKey | undefined;
    if (typeof payload.token === 'string' && payload.token.length > 0) {
      const candidate = keys.get(payload.token);
      if (candidate && (candidate.service === undefined || callerService === undefined || candidate.service === callerService)) {
        key = candidate;
      }
    } else if (typeof payload.keyId === 'string' && payload.keyId.length > 0) {
      const entry = keysById.get(payload.keyId);
      if (entry && (entry.record.service === undefined || callerService === undefined || entry.record.service === callerService)) {
        key = entry.record;
      }
    } else {
      return json({ error: 'invalid_request' }, 400);
    }
    if (!key) return json({ active: false });
    const expired = key.expiresAt !== undefined && !(now().getTime() < Date.parse(key.expiresAt));
    return json({
      active: key.active && !key.killSwitch && !expired,
      key_id: key.keyId,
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
    serviceTokens,
    issueIntrospectToken(service) {
      const existing = serviceTokens[service];
      if (existing) return existing;
      const token = `af_introspect_${service}_${randomBytes(24).toString('base64url')}`;
      serviceTokens[service] = token;
      tokenToService.set(token, service);
      return token;
    },
    fetch: fetchImpl,
    issueKey(input) {
      const key = `af_live_${randomBytes(32).toString('base64url')}`;
      const keyId = typeof input.keyId === 'string' && input.keyId.trim().length > 0
        ? input.keyId.trim()
        : `key_${randomBytes(8).toString('hex')}`;
      const record: StoredFakeKey = { active: true, ...structuredClone(input), keyId };
      keys.set(key, record);
      keysById.set(keyId, { token: key, record });
      return key;
    },
    revokeKey(key) {
      const record = keys.get(key);
      if (record) keysById.delete(record.keyId);
      keys.delete(key);
    },
    revokeKeyById(keyId) {
      const entry = keysById.get(keyId);
      if (entry) keys.delete(entry.token);
      keysById.delete(keyId);
    },
  };
}
