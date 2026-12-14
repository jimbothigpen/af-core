import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  WELL_KNOWN_PROTECTED_RESOURCE_PATH,
  buildProtectedResourceMetadata,
  createLazyMcpGatewayHandler,
  createMcpHandler,
  createProtectedResourceMetadataHandler,
  formatBearerWwwAuthenticate,
  resolveOAuthAuthorizationServer,
  resolveResourceMetadataUrl,
} from '../../src/mcp/index.js';

const ENV_KEYS = ['AF_OAUTH_AUTHORIZATION_SERVER', 'AF_KEYS_PUBLIC_URL', 'PUBLIC_URL'] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
for (const key of ENV_KEYS) {
  savedEnv[key] = process.env[key];
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveOAuthAuthorizationServer', () => {
  it('returns null when unconfigured and does not fall back to AF_KEYS_PUBLIC_URL', () => {
    expect(resolveOAuthAuthorizationServer({})).toBeNull();
    expect(resolveOAuthAuthorizationServer({ AF_OAUTH_AUTHORIZATION_SERVER: '' })).toBeNull();
    expect(resolveOAuthAuthorizationServer({ AF_KEYS_PUBLIC_URL: 'https://keys.example.test/' })).toBeNull();
  });

  it('prefers explicitUrl, then AF_OAUTH_AUTHORIZATION_SERVER', () => {
    const env = {
      AF_OAUTH_AUTHORIZATION_SERVER: 'https://oauth.example.test/auth/',
      AF_KEYS_PUBLIC_URL: 'https://keys.example.test/',
    };
    expect(resolveOAuthAuthorizationServer(env, 'https://override.example.test/')).toBe('https://override.example.test');
    expect(resolveOAuthAuthorizationServer(env)).toBe('https://oauth.example.test/auth');
    expect(resolveOAuthAuthorizationServer({ AF_OAUTH_AUTHORIZATION_SERVER: 'https://oauth.example.test///' })).toBe(
      'https://oauth.example.test',
    );
    expect(resolveOAuthAuthorizationServer({ AF_OAUTH_AUTHORIZATION_SERVER: 'http://127.0.0.1:8080/' })).toBe(
      'http://127.0.0.1:8080',
    );
  });

  it('supports *_FILE environment variables via getEnvOrFile', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-prm-test-'));
    tempDirs.push(dir);
    const file = join(dir, 'auth-server-url');
    writeFileSync(file, 'https://oauth.example.test/\n', 'utf8');
    expect(resolveOAuthAuthorizationServer({ AF_OAUTH_AUTHORIZATION_SERVER_FILE: file })).toBe(
      'https://oauth.example.test',
    );
  });

  it('fails closed on malformed or non-http(s) URLs', () => {
    expect(() => resolveOAuthAuthorizationServer({}, 'not-a-url')).toThrow(/absolute http\(s\) URL/);
    expect(() => resolveOAuthAuthorizationServer({}, '/relative/path')).toThrow(/absolute http\(s\) URL/);
    expect(() => resolveOAuthAuthorizationServer({}, 'ftp://auth.example.test')).toThrow(/http or https/);
    expect(() => resolveOAuthAuthorizationServer({}, 'javascript:alert(1)')).toThrow(/http or https/);
    expect(() => resolveOAuthAuthorizationServer({}, 'https://user:pass@auth.example.test')).toThrow(/credentials/);
    expect(() => resolveOAuthAuthorizationServer({}, 'https://auth.example.test#frag')).toThrow(/fragment/);
    expect(() =>
      resolveOAuthAuthorizationServer({
        AF_OAUTH_AUTHORIZATION_SERVER: 'ftp://bad.example.test',
      }),
    ).toThrow(/http or https/);
  });
});

describe('buildProtectedResourceMetadata', () => {
  it('returns null when no authorization server is configured (ignoring AF_KEYS_PUBLIC_URL)', () => {
    expect(buildProtectedResourceMetadata({ env: {}, resource: 'https://mcp.example.test' })).toBeNull();
    expect(
      buildProtectedResourceMetadata({
        env: { AF_KEYS_PUBLIC_URL: 'https://keys.example.test' },
        resource: 'https://mcp.example.test',
      }),
    ).toBeNull();
    expect(
      buildProtectedResourceMetadata({
        env: { AF_OAUTH_AUTHORIZATION_SERVER: 'https://oauth.example.test' },
        authorizationServers: [],
        resource: 'https://mcp.example.test',
      }),
    ).toBeNull();
  });

  it('resolves resource from options.resource, PUBLIC_URL, or request.url origin', () => {
    const env = {
      AF_OAUTH_AUTHORIZATION_SERVER: 'https://oauth.example.test/',
      PUBLIC_URL: 'https://env-public.example.test/',
    };

    expect(
      buildProtectedResourceMetadata({
        env,
        resource: 'https://explicit.example.test/mcp/',
        request: new Request('https://req.example.test/api/mcp'),
      }),
    ).toEqual({
      resource: 'https://explicit.example.test/mcp',
      authorization_servers: ['https://oauth.example.test'],
      bearer_methods_supported: ['header'],
    });

    expect(
      buildProtectedResourceMetadata({
        env,
        request: new Request('https://req.example.test/api/mcp'),
      }),
    ).toEqual({
      resource: 'https://env-public.example.test',
      authorization_servers: ['https://oauth.example.test'],
      bearer_methods_supported: ['header'],
    });

    expect(
      buildProtectedResourceMetadata({
        env: { AF_OAUTH_AUTHORIZATION_SERVER: 'https://auth.example.test/' },
        request: new Request('http://127.0.0.1:3000/api/mcp'),
      }),
    ).toEqual({
      resource: 'http://127.0.0.1:3000',
      authorization_servers: ['https://auth.example.test'],
      bearer_methods_supported: ['header'],
    });
  });

  it('includes optional RFC 9728 fields when provided and deduplicates servers', () => {
    expect(
      buildProtectedResourceMetadata({
        env: {},
        resource: 'https://mcp.example.test',
        authorizationServer: 'https://auth1.example.test/',
        authorizationServers: ['https://auth1.example.test', 'https://auth2.example.test/'],
        scopesSupported: ['mcp:read', 'mcp:write'],
        bearerMethodsSupported: ['header'],
        resourceName: 'Example MCP',
        resourceDocumentation: 'https://docs.example.test/mcp',
      }),
    ).toEqual({
      resource: 'https://mcp.example.test',
      authorization_servers: ['https://auth1.example.test', 'https://auth2.example.test'],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp:read', 'mcp:write'],
      resource_name: 'Example MCP',
      resource_documentation: 'https://docs.example.test/mcp',
    });
  });

  it('fails closed when resource is unavailable or URLs are invalid', () => {
    expect(() =>
      buildProtectedResourceMetadata({
        env: {},
        authorizationServer: 'https://auth.example.test',
      }),
    ).toThrow(/without a resource URL/);

    expect(() =>
      buildProtectedResourceMetadata({
        env: {},
        authorizationServers: ['https://auth.example.test', 'ftp://bad.example.test'],
        resource: 'https://mcp.example.test',
      }),
    ).toThrow(/http or https/);

    expect(() =>
      buildProtectedResourceMetadata({
        env: {},
        authorizationServer: 'https://auth.example.test',
        resource: 'ftp://mcp.example.test',
      }),
    ).toThrow(/http or https/);

    expect(() =>
      buildProtectedResourceMetadata({
        env: {},
        authorizationServer: 'https://auth.example.test',
        resource: 'https://mcp.example.test',
        resourceDocumentation: 'javascript:alert(1)',
      }),
    ).toThrow(/http or https/);
  });
});

describe('createProtectedResourceMetadataHandler', () => {
  it('returns 404 JSON when unconfigured', async () => {
    const handler = createProtectedResourceMetadataHandler({ env: {} });
    const response = handler(new Request(`https://mcp.example.test${WELL_KNOWN_PROTECTED_RESOURCE_PATH}`));
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toMatchObject({ error: 'not_configured' });
  });

  it('returns 200 RFC 9728 JSON when configured and supports HEAD', async () => {
    const handler = createProtectedResourceMetadataHandler({
      env: { AF_OAUTH_AUTHORIZATION_SERVER: 'https://oauth.example.test/' },
      scopesSupported: ['read', 'write'],
      cacheControl: 'public, max-age=300',
    });

    const getRes = handler(new Request(`https://mcp.example.test${WELL_KNOWN_PROTECTED_RESOURCE_PATH}`));
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(getRes.headers.get('cache-control')).toBe('public, max-age=300');
    await expect(getRes.json()).resolves.toEqual({
      resource: 'https://mcp.example.test',
      authorization_servers: ['https://oauth.example.test'],
      bearer_methods_supported: ['header'],
      scopes_supported: ['read', 'write'],
    });

    const headRes = handler(
      new Request(`https://mcp.example.test${WELL_KNOWN_PROTECTED_RESOURCE_PATH}`, { method: 'HEAD' }),
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-type')).toBe('application/json; charset=utf-8');
    await expect(headRes.text()).resolves.toBe('');
  });

  it('rejects non-GET/HEAD methods with 405 and Allow: GET, HEAD', async () => {
    const handler = createProtectedResourceMetadataHandler({
      env: {},
      authorizationServer: 'https://auth.example.test',
    });
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const response = handler(
        new Request(`https://mcp.example.test${WELL_KNOWN_PROTECTED_RESOURCE_PATH}`, { method }),
      );
      expect(response.status, method).toBe(405);
      expect(response.headers.get('allow'), method).toBe('GET, HEAD');
      await expect(response.json()).resolves.toMatchObject({ error: 'method_not_allowed' });
    }
  });

  it('fails closed on invalid authorization server URL', () => {
    expect(() =>
      createProtectedResourceMetadataHandler({ authorizationServer: 'ftp://bad.example.test' }),
    ).toThrow(/http or https/);

    const envHandler = createProtectedResourceMetadataHandler({
      env: { AF_OAUTH_AUTHORIZATION_SERVER: 'not-a-url' },
    });
    expect(() => envHandler(new Request(`https://mcp.example.test${WELL_KNOWN_PROTECTED_RESOURCE_PATH}`))).toThrow(
      /absolute http\(s\) URL/,
    );
  });
});

describe('resolveResourceMetadataUrl and formatBearerWwwAuthenticate', () => {
  it('returns null / plain Bearer when unconfigured', () => {
    const request = new Request('https://mcp.example.test/api/mcp');
    expect(resolveResourceMetadataUrl({ env: {} }, request)).toBeNull();
    expect(formatBearerWwwAuthenticate({ env: {} }, request)).toBe('Bearer');
  });

  it('formats Bearer challenge with derived resource_metadata and optional escaped parameters', () => {
    const request = new Request('https://mcp.example.test/api/mcp');
    const url = resolveResourceMetadataUrl(
      { env: { AF_OAUTH_AUTHORIZATION_SERVER: 'https://oauth.example.test' } },
      request,
    );
    expect(url).toBe('https://mcp.example.test/.well-known/oauth-protected-resource');

    expect(
      formatBearerWwwAuthenticate(
        {
          env: { AF_OAUTH_AUTHORIZATION_SERVER: 'https://oauth.example.test' },
          scope: 'mcp:read mcp:write',
          error: 'insufficient_scope',
          errorDescription: 'Need "mcp:write"\\scope\nnext',
        },
        request,
      ),
    ).toBe(
      'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource", scope="mcp:read mcp:write", error="insufficient_scope", error_description="Need \\"mcp:write\\"\\\\scope next"',
    );
  });

  it('inserts /.well-known/oauth-protected-resource before resource path per RFC 9728 §3.1', () => {
    expect(
      resolveResourceMetadataUrl({
        resource: 'https://h.example.test/svc/api/mcp',
        authorizationServer: 'https://as.example.test',
        env: {},
      }),
    ).toBe('https://h.example.test/.well-known/oauth-protected-resource/svc/api/mcp');

    expect(
      resolveResourceMetadataUrl({
        resource: 'https://h.example.test/svc/api/mcp/',
        authorizationServer: 'https://as.example.test',
        env: {},
      }),
    ).toBe('https://h.example.test/.well-known/oauth-protected-resource/svc/api/mcp');

    expect(
      resolveResourceMetadataUrl({
        resource: 'https://h.example.test/',
        authorizationServer: 'https://as.example.test',
        env: {},
      }),
    ).toBe('https://h.example.test/.well-known/oauth-protected-resource');

    expect(
      formatBearerWwwAuthenticate({
        resource: 'https://h.example.test/svc/api/mcp',
        authorizationServer: 'https://as.example.test',
        env: {},
      }),
    ).toBe(
      'Bearer resource_metadata="https://h.example.test/.well-known/oauth-protected-resource/svc/api/mcp"',
    );
  });

  it('prefers explicit resourceMetadataUrl and validates it', () => {
    expect(
      resolveResourceMetadataUrl({
        env: {},
        resourceMetadataUrl: 'https://mcp.example.test/.well-known/oauth-protected-resource/v2',
      }),
    ).toBe('https://mcp.example.test/.well-known/oauth-protected-resource/v2');

    expect(() =>
      resolveResourceMetadataUrl({
        env: {},
        resourceMetadataUrl: 'ftp://bad.example.test/prm',
      }),
    ).toThrow(/http or https/);
  });
});

describe('MCP server 401 WWW-Authenticate integration', () => {
  const unauthRequest = () =>
    new Request('https://mcp.example.test/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });

  it('emits plain Bearer when unconfigured', async () => {
    delete process.env.AF_OAUTH_AUTHORIZATION_SERVER;
    delete process.env.AF_KEYS_PUBLIC_URL;

    const handler = createMcpHandler({
      name: 'test-mcp',
      version: '1.0.0',
      authenticate: () => null,
      tools: [
        {
          name: 'ping',
          description: 'Ping',
          inputSchema: z.object({}).strict(),
          annotations: { readOnlyHint: true, destructiveHint: false },
          handler: () => ({ ok: true }),
        },
      ],
    });
    const res = await handler(unauthRequest());
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
  });

  it('emits resource_metadata on 401 for createMcpHandler and createLazyMcpGatewayHandler when configured', async () => {
    const mcp = createMcpHandler({
      name: 'test-mcp',
      version: '1.0.0',
      authenticate: () => null,
      protectedResourceMetadata: {
        authorizationServer: 'https://auth.example.test',
      },
      tools: [],
    });
    const mcpRes = await mcp(unauthRequest());
    expect(mcpRes.status).toBe(401);
    expect(mcpRes.headers.get('www-authenticate')).toBe(
      'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource"',
    );

    const gateway = createLazyMcpGatewayHandler({
      name: 'test-gw',
      version: '1.0.0',
      authenticate: () => null,
      protectedResourceMetadata: {
        env: { AF_OAUTH_AUTHORIZATION_SERVER: 'https://oauth.example.test' },
        resource: 'https://gw.example.test/api/mcp',
      },
      catalog: () => [],
      dispatch: () => ({}),
    });
    const gwRes = await gateway(unauthRequest());
    expect(gwRes.status).toBe(401);
    expect(gwRes.headers.get('www-authenticate')).toBe(
      'Bearer resource_metadata="https://gw.example.test/.well-known/oauth-protected-resource/api/mcp"',
    );
  });

  it('reads AF_OAUTH_AUTHORIZATION_SERVER from env when protectedResourceMetadata is true or omitted, unless false', async () => {
    process.env.AF_OAUTH_AUTHORIZATION_SERVER = 'https://oauth.example.test/';

    const defaultHandler = createMcpHandler({
      name: 'default-env',
      version: '1.0.0',
      authenticate: () => null,
      tools: [],
    });
    expect((await defaultHandler(unauthRequest())).headers.get('www-authenticate')).toBe(
      'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource"',
    );

    const optInHandler = createMcpHandler({
      name: 'opt-in-env',
      version: '1.0.0',
      authenticate: () => null,
      protectedResourceMetadata: true,
      tools: [],
    });
    expect((await optInHandler(unauthRequest())).headers.get('www-authenticate')).toBe(
      'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource"',
    );

    const disabledHandler = createMcpHandler({
      name: 'disabled',
      version: '1.0.0',
      authenticate: () => null,
      protectedResourceMetadata: false,
      tools: [],
    });
    expect((await disabledHandler(unauthRequest())).headers.get('www-authenticate')).toBe('Bearer');
  });

  it('emits plain Bearer when only AF_KEYS_PUBLIC_URL is set or when OAuth/PRM env URLs are malformed', async () => {
    process.env.AF_KEYS_PUBLIC_URL = 'https://keys.example.test/';
    const keysOnlyHandler = createMcpHandler({
      name: 'keys-only',
      version: '1.0.0',
      authenticate: () => null,
      tools: [],
    });
    const keysRes = await keysOnlyHandler(unauthRequest());
    expect(keysRes.status).toBe(401);
    expect(keysRes.headers.get('www-authenticate')).toBe('Bearer');

    // CORE-014: malformed env URLs must never throw on unauthenticated MCP POST
    process.env.AF_OAUTH_AUTHORIZATION_SERVER = 'keys.example.test:3000';
    const malformedPreHandler = createMcpHandler({
      name: 'bad-env-pre',
      version: '1.0.0',
      authenticate: () => null,
      tools: [],
    });
    const badPreRes = await malformedPreHandler(unauthRequest());
    expect(badPreRes.status).toBe(401);
    expect(badPreRes.headers.get('www-authenticate')).toBe('Bearer');

    delete process.env.AF_OAUTH_AUTHORIZATION_SERVER;
    const malformedPostHandler = createMcpHandler({
      name: 'bad-env-post',
      version: '1.0.0',
      authenticate: () => null,
      tools: [],
    });
    process.env.AF_OAUTH_AUTHORIZATION_SERVER = 'keys.example.test:3000';
    const badPostRes = await malformedPostHandler(unauthRequest());
    expect(badPostRes.status).toBe(401);
    expect(badPostRes.headers.get('www-authenticate')).toBe('Bearer');

    process.env.AF_OAUTH_AUTHORIZATION_SERVER = 'https://oauth.example.test';
    process.env.PUBLIC_URL = 'not-a-valid-url';
    const badPublicUrlRes = await malformedPostHandler(unauthRequest());
    expect(badPublicUrlRes.status).toBe(401);
    expect(badPublicUrlRes.headers.get('www-authenticate')).toBe('Bearer');
  });

  it('fails closed at construction time when protectedResourceMetadata has an invalid URL', () => {
    expect(() =>
      createMcpHandler({
        name: 'bad-prm',
        version: '1.0.0',
        authenticate: () => null,
        protectedResourceMetadata: { authorizationServer: 'ftp://bad.example.test' },
        tools: [],
      }),
    ).toThrow(/http or https/);
  });
});
