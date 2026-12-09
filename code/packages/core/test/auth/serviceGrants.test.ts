import { describe, expect, it } from 'vitest';
import { authenticateApiKey, createAfKeysClient } from '../../src/auth/apiKeys.js';

describe('service-scoped introspection', () => {
  function client(raw: unknown, service?: string) {
    const bodies: unknown[] = [];
    return {
      bodies,
      keys: createAfKeysClient({
        url: 'https://keys.example.test', introspectToken: 'test', service,
        fetch: (async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)));
          return Response.json(raw);
        }) as typeof fetch,
      }),
    };
  }

  it.each(['serviceGrants', 'service_grants', 'grants'])('selects only %s for the requested service', async (field) => {
    const { keys, bodies } = client({ active: true, grants: ['admin'], scopes: ['admin'], [field]: { 'af-wiki': ['read'], 'af-mmry': ['admin'] } }, 'af-wiki');
    expect(await keys.introspect('af_live_test')).toMatchObject({ active: true, grants: ['read'], scopes: ['read'] });
    expect(bodies).toEqual([{ token: 'af_live_test', service: 'af-wiki' }]);
  });

  it('does not fall back to global permissions when the service is absent', async () => {
    const { keys } = client({ active: true, serviceGrants: { other: ['admin'] }, grants: ['admin'], scopes: ['admin'] }, 'af-wiki');
    expect(await keys.introspect('af_live_test')).toMatchObject({ grants: [], scopes: [] });
    expect(await keys.introspect('af_live_test', { service: 'other' })).toMatchObject({ grants: ['admin'] });
  });

  it('does not unwrap maps without a service or inherit prototype properties', async () => {
    const { keys } = client({ active: true, serviceGrants: { other: ['admin'] } });
    expect(await keys.introspect('af_live_test')).toMatchObject({ grants: [], scopes: [] });
    expect(await keys.introspect('af_live_test', { service: 'constructor' })).toMatchObject({ grants: [], scopes: [] });
  });

  it('retains legacy flat grants and revocation behavior', async () => {
    const { keys } = client({ active: true, grants: ['read'], revoked: true }, 'af-wiki');
    expect(await keys.introspect('af_live_test')).toMatchObject({ active: false, grants: ['read'] });
  });

  it('authentication forwards the service and isolates cached responses', async () => {
    const { keys, bodies } = client({ active: true, serviceGrants: { wiki: ['read'], mmry: ['write'] } });
    for (const service of ['wiki', 'mmry', 'wiki']) {
      const result = await authenticateApiKey(new Request('https://example.test', { headers: { authorization: 'Bearer af_live_test' } }), { service, afKeys: keys });
      expect(result).toMatchObject({ ok: true, grants: service === 'wiki' ? ['read'] : ['write'] });
    }
    expect(bodies).toEqual([{ token: 'af_live_test', service: 'wiki' }, { token: 'af_live_test', service: 'mmry' }]);
  });
});
