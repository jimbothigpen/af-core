import { createInMemoryApiKeyStore, generateApiKey } from '@agent-fabric/core/auth';
import { fakeAfKeys } from '@agent-fabric/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pkg from '../package.json';
import { DELETE, GET, PATCH, POST, PUT, setApiKeyStore } from '../src/app/api/mcp/route';

function mcpInitializeRequest(token: string, extraHeaders: Record<string, string> = {}): Request {
  return new Request('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    }),
  });
}

describe('/api/mcp method handlers', () => {
  for (const [method, handler] of [
    ['GET', GET],
    ['DELETE', DELETE],
    ['PUT', PUT],
    ['PATCH', PATCH],
  ] as const) {
    it(`${method} answers 405 with Allow: POST`, async () => {
      const response = handler();
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('POST');
      expect(await response.json()).toEqual({ error: 'method_not_allowed', message: 'Method not allowed' });
    });
  }
});

describe('/api/mcp POST authentication and version', () => {
  it('returns 429 with Retry-After when a key exceeds rateLimitRpm', async () => {
    const generated = generateApiKey('af-template');
    setApiKeyStore(
      createInMemoryApiKeyStore([
        {
          id: 'limited-key',
          keyHash: generated.hash,
          keyPrefix: generated.prefix,
          grants: ['*'],
          rateLimitRpm: 1,
        },
      ]),
    );

    const first = await POST(mcpInitializeRequest(generated.key));
    expect(first.status).toBe(200);

    const second = await POST(mcpInitializeRequest(generated.key));
    expect(second.status).toBe(429);
    const retryAfter = Number(second.headers.get('retry-after'));
    expect(Number.isFinite(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
  });

  it('reports package.json version in MCP initialize serverInfo', async () => {
    const generated = generateApiKey('af-template');
    setApiKeyStore(
      createInMemoryApiKeyStore([
        {
          id: 'version-key',
          keyHash: generated.hash,
          keyPrefix: generated.prefix,
          grants: ['*'],
        },
      ]),
    );

    const response = await POST(mcpInitializeRequest(generated.key));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { result?: { serverInfo?: { version?: string } } };
    expect(body.result?.serverInfo?.version).toBe(pkg.version);
  });

  it('returns 401 with Bearer challenge for an invalid key', async () => {
    setApiKeyStore(createInMemoryApiKeyStore());

    const response = await POST(mcpInitializeRequest('invalid-key'));
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('Bearer');
  });
});

describe('/api/mcp origin and rate limit defaults', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('rejects foreign Origin with 403 and allows PUBLIC_URL Origin and no Origin', async () => {
    vi.stubEnv('PUBLIC_URL', 'https://public.example.com/subpath');
    vi.resetModules();
    const route = await import('../src/app/api/mcp/route');
    const generated = generateApiKey('af-template');
    route.setApiKeyStore(
      createInMemoryApiKeyStore([
        {
          id: 'origin-key',
          keyHash: generated.hash,
          keyPrefix: generated.prefix,
          grants: ['*'],
        },
      ]),
    );

    const foreign = await route.POST(mcpInitializeRequest(generated.key, { origin: 'https://evil.example' }));
    expect(foreign.status).toBe(403);

    const own = await route.POST(mcpInitializeRequest(generated.key, { origin: 'https://public.example.com' }));
    expect(own.status).toBe(200);

    const noOrigin = await route.POST(mcpInitializeRequest(generated.key));
    expect(noOrigin.status).toBe(200);
  });

  it('enforces default 120 rpm rate limit per caller and disables it when MCP_RATE_LIMIT_RPM=0', async () => {
    vi.stubEnv('MCP_RATE_LIMIT_RPM', '');
    vi.resetModules();
    const limitedRoute = await import('../src/app/api/mcp/route');
    const generated = generateApiKey('af-template');
    limitedRoute.setApiKeyStore(
      createInMemoryApiKeyStore([
        {
          id: 'default-rpm-key',
          keyHash: generated.hash,
          keyPrefix: generated.prefix,
          grants: ['*'],
        },
      ]),
    );

    for (let i = 0; i < 120; i++) {
      const res = await limitedRoute.POST(mcpInitializeRequest(generated.key));
      expect(res.status).toBe(200);
    }
    const overLimit = await limitedRoute.POST(mcpInitializeRequest(generated.key));
    expect(overLimit.status).toBe(429);
    expect(Number(overLimit.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

    vi.stubEnv('MCP_RATE_LIMIT_RPM', '0');
    vi.resetModules();
    const unlimitedRoute = await import('../src/app/api/mcp/route');
    unlimitedRoute.setApiKeyStore(
      createInMemoryApiKeyStore([
        {
          id: 'unlimited-rpm-key',
          keyHash: generated.hash,
          keyPrefix: generated.prefix,
          grants: ['*'],
        },
      ]),
    );

    for (let i = 0; i < 121; i++) {
      const res = await unlimitedRoute.POST(mcpInitializeRequest(generated.key));
      expect(res.status).toBe(200);
    }
  });
});

describe('/api/mcp central af-keys introspection', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('accepts a central af_live_ key with 200 and rejects a revoked one with 401 when AF_KEYS_URL is set', async () => {
    const fake = fakeAfKeys();
    const activeKey = fake.issueKey({
      grants: ['*'],
      subject: 'central-user',
      role: 'admin',
      tenantId: 'default',
    });
    const revokedKey = fake.issueKey({
      grants: ['*'],
      subject: 'revoked-user',
      role: 'admin',
      tenantId: 'default',
    });
    fake.revokeKey(revokedKey);

    vi.spyOn(globalThis, 'fetch').mockImplementation(fake.fetch);
    vi.stubEnv('AF_KEYS_URL', fake.url);
    vi.stubEnv('AF_KEYS_INTROSPECT_TOKEN', fake.introspectToken);
    vi.resetModules();
    const route = await import('../src/app/api/mcp/route');
    route.setApiKeyStore(createInMemoryApiKeyStore());

    const okRes = await route.POST(mcpInitializeRequest(activeKey));
    expect(okRes.status).toBe(200);

    const revokedRes = await route.POST(mcpInitializeRequest(revokedKey));
    expect(revokedRes.status).toBe(401);
  });

  it('keeps rejecting af_live_ keys with 401 and accepting local keys with 200 when AF_KEYS_URL is unset', async () => {
    vi.stubEnv('AF_KEYS_URL', '');
    vi.stubEnv('AF_KEYS_INTROSPECT_TOKEN', '');
    vi.resetModules();
    const route = await import('../src/app/api/mcp/route');
    const localKey = generateApiKey('af-template');
    route.setApiKeyStore(
      createInMemoryApiKeyStore([
        {
          id: 'local-key',
          keyHash: localKey.hash,
          keyPrefix: localKey.prefix,
          grants: ['*'],
        },
      ]),
    );

    const localRes = await route.POST(mcpInitializeRequest(localKey.key));
    expect(localRes.status).toBe(200);

    const centralRes = await route.POST(mcpInitializeRequest('af_live_central_disabled'));
    expect(centralRes.status).toBe(401);
  });
});