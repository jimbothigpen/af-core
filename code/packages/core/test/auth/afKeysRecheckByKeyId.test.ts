import { describe, expect, it, vi } from 'vitest';
import {
  apiKeyAuthToMcp,
  authenticateApiKey,
  createAfKeysClient,
  createAfKeysWebhookAllowedCheck,
} from '../../src/auth/index.js';
import { fakeAfKeys } from '../../src/testing/afKeys.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('af-keys recheck by keyId (Option A)', () => {
  it('propagates key_id from introspect through authenticateApiKey and apiKeyAuthToMcp', async () => {
    const fake = fakeAfKeys();
    const token = fake.issueKey({
      keyId: 'key-central-1',
      subject: 'agent-1',
      tenantId: 'tenant-a',
      grants: ['task:read'],
      scopes: ['task:read'],
    });
    const client = createAfKeysClient({
      url: fake.url,
      introspectToken: fake.introspectToken,
      service: 'af-task',
      fetch: fake.fetch,
    });

    const auth = await authenticateApiKey(
      new Request('https://task.example.test/api/mcp', {
        headers: { authorization: `Bearer ${token}` },
      }),
      { service: 'af-task', afKeys: client },
    );

    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    expect(auth.keyId).toBe('key-central-1');

    const mcpAuth = apiKeyAuthToMcp(auth);
    expect('reject' in mcpAuth).toBe(false);
    if ('reject' in mcpAuth) return;
    expect(mcpAuth.keyId).toBe('key-central-1');
  });

  it('leaves keyId undefined when an old af-keys omits key_id so webhooks fail closed', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        active: true,
        subject: 'agent-legacy',
        tenant_id: 'default',
        grants: ['task:read'],
        scopes: ['task:read'],
      }),
    );
    const client = createAfKeysClient({
      url: 'https://keys.example.test',
      introspectToken: 'introspect-secret',
      service: 'af-task',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const auth = await authenticateApiKey(
      new Request('https://task.example.test/api/mcp', {
        headers: { authorization: 'Bearer af_live_legacy_token' },
      }),
      { service: 'af-task', afKeys: client },
    );

    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    expect(auth.keyId).toBeUndefined();

    const check = createAfKeysWebhookAllowedCheck(client);
    await expect(
      check({ tenantId: 'default', subject: 'agent-legacy', keyId: auth.keyId, event: 'task.updated' }),
    ).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('introspectByKeyId sends { keyId } behind introspectToken with bounded LRU cache', async () => {
    let now = 1_000_000;
    const calls: Array<{ keyId?: unknown; service?: unknown; auth: string | null }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      const body = (await req.json()) as Record<string, unknown>;
      calls.push({
        keyId: body.keyId,
        service: body.service,
        auth: req.headers.get('authorization'),
      });
      return jsonResponse({
        active: true,
        key_id: body.keyId,
        subject: `sub-${String(body.keyId)}`,
        tenant_id: 'default',
        grants: ['events:read'],
        scopes: ['events:read'],
      });
    });

    const client = createAfKeysClient({
      url: 'https://keys.example.test',
      introspectToken: 'introspect-secret',
      service: 'af-task',
      ttlMs: 30_000,
      maxEntries: 2,
      clock: () => now,
      fetch: fetchMock as unknown as typeof fetch,
    });

    // First call hits upstream and caches.
    const r1 = await client.introspectByKeyId('k-1');
    expect(r1.status).toBe('active');
    if (r1.status !== 'active') return;
    expect(r1.keyId).toBe('k-1');
    expect(calls).toEqual([{ keyId: 'k-1', service: undefined, auth: 'Bearer introspect-secret' }]);

    // Within TTL: served from cache.
    now += 10_000;
    const r1Cached = await client.introspectByKeyId('k-1');
    expect(r1Cached.status).toBe('active');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Fill cache to maxEntries = 2, then add k-3 to evict k-1 (LRU).
    await client.introspectByKeyId('k-2');
    await client.introspectByKeyId('k-3');
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await client.introspectByKeyId('k-1');
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // force: true bypasses cache.
    await client.introspectByKeyId('k-1', { force: true });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('introspectByKeyId does not collide with token-based cache entries', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      const body = (await req.json()) as Record<string, unknown>;
      if (typeof body.token === 'string') {
        return jsonResponse({ active: true, key_id: 'same-id', subject: 'by-token', grants: ['a:b'] });
      }
      return jsonResponse({ active: false, key_id: body.keyId });
    });

    const client = createAfKeysClient({
      url: 'https://keys.example.test',
      introspectToken: 'introspect-secret',
      service: 'af-task',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const byToken = await client.introspect('af_live_abc');
    expect(byToken.status).toBe('active');

    const byKeyId = await client.introspectByKeyId('same-id');
    expect(byKeyId.status).toBe('inactive');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fakeAfKeys supports keyId introspection, service scoping, and revokeKeyById', async () => {
    const fake = fakeAfKeys();
    const taskToken = fake.issueIntrospectToken('af-task');
    const wikiToken = fake.issueIntrospectToken('af-wiki');
    const token = fake.issueKey({
      subject: 'agent-2',
      tenantId: 't-1',
      service: 'af-task',
      grants: ['task:read'],
      scopes: ['task:read'],
    } as never);

    const client = createAfKeysClient({
      url: fake.url,
      serviceTokens: {
        'af-task': taskToken,
        'af-wiki': wikiToken,
      },
      service: 'af-task',
      fetch: fake.fetch,
    });

    const introspected = await client.introspect(token);
    expect(introspected.status).toBe('active');
    if (introspected.status !== 'active') return;
    const keyId = introspected.keyId;
    expect(typeof keyId).toBe('string');

    // Same service sees active.
    const active = await client.introspectByKeyId(keyId!);
    expect(active.status).toBe('active');

    // Different service sees inactive.
    const wrongService = await client.introspectByKeyId(keyId!, { service: 'af-wiki', force: true });
    expect(wrongService.status).toBe('inactive');
    expect(wrongService.active).toBe(false);

    // Revoking by keyId makes it inactive.
    fake.revokeKeyById(keyId!);
    const revoked = await client.introspectByKeyId(keyId!, { force: true });
    expect(revoked.status).toBe('inactive');
    expect(revoked.active).toBe(false);
  });

  it('createAfKeysWebhookAllowedCheck handles active, inactive, tenant/scope mismatch, and unavailable', async () => {
    let mode: 'active' | 'inactive' | 'kill' | 'other-tenant' | 'bad-scope' | 'unavailable' | 'old-400' = 'active';
    const client = createAfKeysClient({
      url: 'https://keys.example.test',
      introspectToken: 'introspect-secret',
      service: 'af-task',
      ttlMs: 0,
      staleIfErrorMs: 0,
      maxRetries: 0,
      fetch: (async () => {
        if (mode === 'unavailable') return jsonResponse({ error: 'down' }, 503);
        if (mode === 'old-400') return jsonResponse({ error: 'invalid_request' }, 400);
        if (mode === 'inactive') return jsonResponse({ active: false });
        if (mode === 'kill') return jsonResponse({ active: true, kill_switch: true, tenant_id: 't1', scopes: ['events:read'] });
        if (mode === 'other-tenant') return jsonResponse({ active: true, tenant_id: 't2', scopes: ['events:read'] });
        if (mode === 'bad-scope') return jsonResponse({ active: true, tenant_id: 't1', scopes: ['other:read'] });
        return jsonResponse({ active: true, key_id: 'k1', subject: 'sub-1', tenant_id: 't1', scopes: ['events:read'] });
      }) as typeof fetch,
    });

    const isStillAllowed = createAfKeysWebhookAllowedCheck(client, {
      requiredScopes: ['events:read'],
    });

    await expect(isStillAllowed({ tenantId: 't1', subject: 'sub-1', keyId: undefined, event: 'e.1' })).resolves.toBe(false);
    await expect(isStillAllowed({ tenantId: 't1', subject: 'sub-1', keyId: '', event: 'e.1' })).resolves.toBe(false);

    mode = 'active';
    await expect(isStillAllowed({ tenantId: 't1', subject: 'sub-1', keyId: 'k1', event: 'e.1' })).resolves.toBe(true);

    mode = 'inactive';
    await expect(isStillAllowed({ tenantId: 't1', subject: 'sub-1', keyId: 'k1', event: 'e.1' })).resolves.toBe(false);

    mode = 'kill';
    await expect(isStillAllowed({ tenantId: 't1', subject: 'sub-1', keyId: 'k1', event: 'e.1' })).resolves.toBe(false);

    mode = 'other-tenant';
    await expect(isStillAllowed({ tenantId: 't1', subject: 'sub-1', keyId: 'k1', event: 'e.1' })).resolves.toBe(false);

    mode = 'bad-scope';
    await expect(isStillAllowed({ tenantId: 't1', subject: 'sub-1', keyId: 'k1', event: 'e.1' })).resolves.toBe(false);

    mode = 'unavailable';
    await expect(isStillAllowed({ tenantId: 't1', subject: 'sub-1', keyId: 'k1', event: 'e.1' })).rejects.toThrow(/unavailable/i);

    mode = 'old-400';
    await expect(isStillAllowed({ tenantId: 't1', subject: 'sub-1', keyId: 'k1', event: 'e.1' })).rejects.toThrow(/unavailable/i);
  });
});
