import { describe, expect, it, vi } from 'vitest';
import { authenticateApiKey, createAfKeysClient } from '../../src/auth/apiKeys.js';
import { fakeAfKeys } from '../../src/testing/afKeys.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('per-service introspection credentials on AfKeysTriStateClient', () => {
  it('authenticates each service with its own serviceTokens credential and omits self-declared body.service', async () => {
    const calls: Array<{ auth: string | null; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      const body = (await req.json()) as Record<string, unknown>;
      calls.push({ auth: req.headers.get('authorization'), body });
      const auth = req.headers.get('authorization');
      if (auth === 'Bearer tok-wiki') {
        return jsonResponse({ active: true, service_grants: { 'af-wiki': ['wiki:read'] } });
      }
      if (auth === 'Bearer tok-mmry') {
        return jsonResponse({ active: true, service_grants: { 'af-mmry': ['mmry:write'] } });
      }
      return jsonResponse({ error: 'unauthorized' }, 401);
    });

    const client = createAfKeysClient({
      url: 'https://keys.example.test',
      serviceTokens: {
        'af-wiki': 'tok-wiki',
        'af-mmry': 'tok-mmry',
      },
      fetch: fetchMock as unknown as typeof fetch,
    });

    const wikiAuth = await authenticateApiKey(
      new Request('https://wiki.example.test/api/mcp', { headers: { authorization: 'Bearer af_live_test' } }),
      { service: 'af-wiki', afKeys: client },
    );
    expect(wikiAuth).toMatchObject({ ok: true, grants: ['wiki:read'] });

    const mmryAuth = await authenticateApiKey(
      new Request('https://mmry.example.test/api/mcp', { headers: { authorization: 'Bearer af_live_test' } }),
      { service: 'af-mmry', afKeys: client },
    );
    expect(mmryAuth).toMatchObject({ ok: true, grants: ['mmry:write'] });

    const byKeyId = await client.introspectByKeyId('key-123', { service: 'af-wiki' });
    expect(byKeyId).toMatchObject({ status: 'active', active: true, grants: ['wiki:read'] });

    expect(calls).toEqual([
      { auth: 'Bearer tok-wiki', body: { token: 'af_live_test' } },
      { auth: 'Bearer tok-mmry', body: { token: 'af_live_test' } },
      { auth: 'Bearer tok-wiki', body: { keyId: 'key-123' } },
    ]);
  });

  it('does not send self-declared service in body when introspectToken and service are configured', async () => {
    const calls: Array<{ auth: string | null; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      const body = (await req.json()) as Record<string, unknown>;
      calls.push({ auth: req.headers.get('authorization'), body });
      return jsonResponse({ active: true, service_grants: { 'af-task': ['task:read'] } });
    });

    const client = createAfKeysClient({
      url: 'https://keys.example.test',
      introspectToken: 'tok-task',
      service: 'af-task',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const res = await client.introspect('af_live_task_1');
    expect(res).toMatchObject({ status: 'active', active: true, grants: ['task:read'] });

    const resById = await client.introspectByKeyId('key-task-1');
    expect(resById).toMatchObject({ status: 'active', active: true, grants: ['task:read'] });

    expect(calls).toEqual([
      { auth: 'Bearer tok-task', body: { token: 'af_live_task_1' } },
      { auth: 'Bearer tok-task', body: { keyId: 'key-task-1' } },
    ]);
  });

  it('fails closed without calling fetch when serviceTokens lacks the requested service', async () => {
    const fetchMock = vi.fn();
    const warnings: string[] = [];
    const client = createAfKeysClient({
      url: 'https://keys.example.test',
      serviceTokens: { 'af-wiki': 'tok-wiki' },
      warn: (msg) => warnings.push(msg),
      fetch: fetchMock as unknown as typeof fetch,
    });

    const result = await client.introspect('af_live_test', { service: 'af-rsch', now: 0 });
    expect(result).toMatchObject({
      status: 'unavailable',
      active: false,
      unavailable: { reason: 'introspect_auth_failed' },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain('tok-wiki');
  });

  it('fakeAfKeys enforces per-service introspection credentials and rejects self-declared body.service', async () => {
    const fake = fakeAfKeys();
    const taskToken = fake.issueIntrospectToken('af-task');
    const wikiToken = fake.issueIntrospectToken('af-wiki');
    expect(taskToken).not.toBe(wikiToken);

    const key = fake.issueKey({
      subject: 'agent-1',
      tenantId: 't-1',
      service: 'af-task',
      grants: ['task:read'],
      scopes: ['task:read'],
    });

    const client = createAfKeysClient({
      url: fake.url,
      serviceTokens: {
        'af-task': taskToken,
        'af-wiki': wikiToken,
      },
      fetch: fake.fetch,
    });

    const taskScoped = await client.introspect(key, { service: 'af-task' });
    expect(taskScoped.status).toBe('active');
    if (taskScoped.status !== 'active') return;

    const wikiScoped = await client.introspect(key, { service: 'af-wiki', force: true });
    expect(wikiScoped.status).toBe('inactive');

    const byKeyIdTask = await client.introspectByKeyId(taskScoped.keyId!, { service: 'af-task' });
    expect(byKeyIdTask.status).toBe('active');

    const byKeyIdWiki = await client.introspectByKeyId(taskScoped.keyId!, { service: 'af-wiki', force: true });
    expect(byKeyIdWiki.status).toBe('inactive');

    // Self-declared service in the JSON body is rejected by fakeAfKeys.
    const selfDeclaredRes = await fake.fetch(`${fake.url}/api/keys/introspect`, {
      method: 'POST',
      headers: { authorization: `Bearer ${taskToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ keyId: taskScoped.keyId, service: 'af-task' }),
    });
    expect(selfDeclaredRes.status).toBe(400);
  });
});
