import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TENANT_ID,
  createActor,
  normalizeTenantId,
} from '../../src/auth/actor.js';
import { buildAuditLogRow, createInMemoryAuditStore, writeAuditLog } from '../../src/auth/audit.js';
import {
  authenticateApiKey,
  createAfKeysClient,
  createInMemoryApiKeyStore,
  generateApiKey,
  hashApiKey,
  keyPrefix,
  type ApiKeyRecord,
} from '../../src/auth/apiKeys.js';
import { identityFromClaims, type IdTokenClaims } from '../../src/auth/oidc.js';
import { signSessionToken, verifySessionToken } from '../../src/auth/session.js';

const fixedNow = () => new Date('2026-01-02T03:04:05.000Z');
const SECRET = 'test-session-secret-please-rotate';

describe('actor tenant helpers', () => {
  it('normalizes missing/blank tenant ids to "default"', () => {
    expect(DEFAULT_TENANT_ID).toBe('default');
    expect(normalizeTenantId(undefined)).toBe('default');
    expect(normalizeTenantId('')).toBe('default');
    expect(normalizeTenantId('   ')).toBe('default');
    expect(normalizeTenantId(42)).toBe('default');
    expect(normalizeTenantId(' acme ')).toBe('acme');
  });

  it('createActor defaults the tenant id', () => {
    expect(createActor({ subject: 'u1' }).tenantId).toBe('default');
    expect(createActor({ subject: 'u1', tenantId: 'acme' }).tenantId).toBe('acme');
    expect(createActor({ subject: 'u1', tenantId: null }).tenantId).toBe('default');
  });
});

describe('audit tenant propagation', () => {
  it('defaults audit_logs rows to the default tenant', () => {
    const row = buildAuditLogRow({ action: 'auth.login' }, fixedNow);
    expect(row.tenantId).toBe('default');
  });

  it('persists an explicit tenant id', async () => {
    const store = createInMemoryAuditStore();
    const row = await writeAuditLog(
      { action: 'key.create', actor: 'admin', tenantId: 'acme' },
      { store, now: fixedNow },
    );
    expect(row.tenantId).toBe('acme');
    expect(store.rows[0]?.tenantId).toBe('acme');
  });

  it('normalizes a blank tenant id to "default"', () => {
    const row = buildAuditLogRow({ action: 'x', tenantId: '  ' }, fixedNow);
    expect(row.tenantId).toBe('default');
  });
});

describe('session tenant propagation', () => {
  it('round-trips the tenant id', () => {
    const token = signSessionToken({ sub: 'u1', tenantId: 'acme' }, { secret: SECRET, now: fixedNow });
    const payload = verifySessionToken(token, { secret: SECRET, now: fixedNow });
    expect(payload?.tenantId).toBe('acme');
    expect(payload?.data).toEqual({});
  });

  it('defaults the tenant id when absent', () => {
    const token = signSessionToken({ sub: 'u1' }, { secret: SECRET, now: fixedNow });
    const payload = verifySessionToken(token, { secret: SECRET, now: fixedNow });
    expect(payload?.tenantId).toBe('default');
  });

  it('rejects a token whose tenant id was tampered with', () => {
    const token = signSessionToken({ sub: 'u1', tenantId: 'acme' }, { secret: SECRET, now: fixedNow });
    const [version, encoded, signature] = token.split('.') as [string, string, string];
    const body = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<string, unknown>;
    body.tenantId = 'evil';
    const forged = Buffer.from(JSON.stringify(body)).toString('base64url');
    expect(verifySessionToken(`${version}.${forged}.${signature}`, { secret: SECRET, now: fixedNow })).toBeNull();
  });
});

describe('OIDC identity tenant', () => {
  const claims: IdTokenClaims = {
    iss: 'https://idp.example.test',
    sub: 'user-1',
    aud: 'client',
    exp: 9_999_999_999,
    iat: 1,
  };

  it('defaults to "default" when the token has no tenant claim', () => {
    expect(identityFromClaims(claims).tenantId).toBe('default');
  });

  it('reads the tenant_id claim', () => {
    expect(identityFromClaims({ ...claims, tenant_id: 'acme' }).tenantId).toBe('acme');
  });

  it('honours an explicit tenant id override and a custom claim name', () => {
    expect(identityFromClaims({ ...claims, tenant_id: 'acme' }, { tenantId: 'override' }).tenantId).toBe('override');
    expect(identityFromClaims({ ...claims, org: 'beta' }, { tenantClaim: 'org' }).tenantId).toBe('beta');
  });
});

function bearerRequest(token: string): Request {
  return new Request('https://app.example.test/api/mcp', {
    headers: { authorization: `Bearer ${token}` },
  });
}

function recordFor(key: string, extra: Partial<ApiKeyRecord> = {}): ApiKeyRecord {
  return { id: 'k1', name: 'test', keyHash: hashApiKey(key), keyPrefix: keyPrefix(key), ...extra };
}

describe('API key tenant propagation', () => {
  it('defaults service-local keys to the default tenant', async () => {
    const generated = generateApiKey('rsch');
    const store = createInMemoryApiKeyStore([recordFor(generated.key)]);
    const result = await authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.tenantId).toBe('default');
  });

  it('reports the tenant id stored on the key record', async () => {
    const generated = generateApiKey('rsch');
    const store = createInMemoryApiKeyStore([recordFor(generated.key, { tenantId: 'acme' })]);
    const result = await authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.tenantId).toBe('acme');
  });

  it('prefers the central af-keys tenant, falling back to the local record', async () => {
    const token = 'af_live_centralkey12345'; // af-verify-scrub-ignore
    const store = createInMemoryApiKeyStore([recordFor(token, { tenantId: 'local-tenant' })]);
    const central = {
      async introspect() {
        return { active: true, tenantId: 'central-tenant' };
      },
    };
    const result = await authenticateApiKey(bearerRequest(token), { service: 'rsch', store, afKeys: central });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.tenantId).toBe('central-tenant');

    const fallback = {
      async introspect() {
        return { active: true };
      },
    };
    const local = await authenticateApiKey(bearerRequest(token), { service: 'rsch', store, afKeys: fallback });
    expect(local.ok).toBe(true);
    if (local.ok) expect(local.tenantId).toBe('local-tenant');
  });

  it('introspection normalizes tenant_id from the af-keys response', async () => {
    const impl = (async () =>
      new Response(JSON.stringify({ active: true, tenant_id: 'acme' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const client = createAfKeysClient({ url: 'https://keys.example.test', introspectToken: 't', fetch: impl });
    const result = await client.introspect('af_live_abc12345'); // af-verify-scrub-ignore
    expect(result.tenantId).toBe('acme');
  });

  it('introspection defaults the tenant when af-keys omits it', async () => {
    const impl = (async () =>
      new Response(JSON.stringify({ active: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const client = createAfKeysClient({ url: 'https://keys.example.test', introspectToken: 't', fetch: impl });
    const result = await client.introspect('af_live_abc12345'); // af-verify-scrub-ignore
    expect(result.tenantId).toBe('default');
  });
});