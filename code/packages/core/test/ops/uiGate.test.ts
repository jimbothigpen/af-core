import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  UiDisabledError,
  assertUiEnabled,
  createCapabilitiesHandler,
  createHealthHandler,
  createOpenApiHandler,
  createUiGate,
  isApiOrSystemPath,
  isUiEnabled,
} from '../../src/ops/index.js';

describe('isUiEnabled', () => {
  it('defaults to true when UI_ENABLED is unset', () => {
    expect(isUiEnabled({})).toBe(true);
  });

  it('parses boolean values and UI_ENABLED_FILE', () => {
    expect(isUiEnabled({ UI_ENABLED: 'false' })).toBe(false);
    expect(isUiEnabled({ UI_ENABLED: '0' })).toBe(false);
    expect(isUiEnabled({ UI_ENABLED: 'no' })).toBe(false);
    expect(isUiEnabled({ UI_ENABLED: 'true' })).toBe(true);
    expect(isUiEnabled({ UI_ENABLED: '1' })).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), 'af-core-ui-'));
    try {
      const secretFile = join(dir, 'ui_enabled');
      writeFileSync(secretFile, 'false\n', 'utf8');
      expect(isUiEnabled({ UI_ENABLED: 'true', UI_ENABLED_FILE: secretFile })).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('isApiOrSystemPath', () => {
  it('keeps documented API and system routes active', () => {
    expect(isApiOrSystemPath('/api/health')).toBe(true);
    expect(isApiOrSystemPath('/api/ready')).toBe(true);
    expect(isApiOrSystemPath('/api/mcp')).toBe(true);
    expect(isApiOrSystemPath('/api/openapi.json')).toBe(true);
    expect(isApiOrSystemPath('/api/capabilities')).toBe(true);
    expect(isApiOrSystemPath('/api/v1/items/123')).toBe(true);
    expect(isApiOrSystemPath('/api/health?probe=1')).toBe(true);
    expect(isApiOrSystemPath('/api')).toBe(true);
    expect(isApiOrSystemPath('/.well-known/oauth-protected-resource')).toBe(true);
    expect(isApiOrSystemPath('/.well-known/oauth-protected-resource/svc/api/mcp')).toBe(true);
    expect(isApiOrSystemPath('/.well-known')).toBe(true);
  });

  it('returns false for UI and non-/api prefixes', () => {
    expect(isApiOrSystemPath('/')).toBe(false);
    expect(isApiOrSystemPath('/settings')).toBe(false);
    expect(isApiOrSystemPath('/apiv2/items')).toBe(false);
    expect(isApiOrSystemPath('/api-docs')).toBe(false);
    expect(isApiOrSystemPath('/.well-known-other')).toBe(false);
  });
});

describe('assertUiEnabled', () => {
  it('allows any path when UI_ENABLED=true', () => {
    expect(() => assertUiEnabled('/', { UI_ENABLED: 'true' })).not.toThrow();
    expect(() => assertUiEnabled(undefined, { UI_ENABLED: 'true' })).not.toThrow();
  });

  it('throws UiDisabledError (404) for UI paths when UI_ENABLED=false, but allows /api/* and /.well-known/*', () => {
    expect(() => assertUiEnabled('/api/health', { UI_ENABLED: 'false' })).not.toThrow();
    expect(() => assertUiEnabled('/api/openapi.json', { UI_ENABLED: 'false' })).not.toThrow();
    expect(() => assertUiEnabled('/.well-known/oauth-protected-resource', { UI_ENABLED: 'false' })).not.toThrow();

    let caught: unknown;
    try {
      assertUiEnabled('/settings', { UI_ENABLED: 'false' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UiDisabledError);
    expect((caught as UiDisabledError).status).toBe(404);
    expect((caught as UiDisabledError).code).toBe('ui_disabled');

    expect(() => assertUiEnabled(undefined, { UI_ENABLED: 'false' })).toThrow(UiDisabledError);
  });
});

describe('createUiGate', () => {
  it('returns null for all routes when UI_ENABLED=true', () => {
    const gate = createUiGate({ env: { UI_ENABLED: 'true' } });
    expect(gate('/')).toBeNull();
    expect(gate('/settings')).toBeNull();
    expect(gate(new URL('https://app.example.test/'))).toBeNull();
    expect(gate(new Request('https://app.example.test/dashboard'))).toBeNull();
  });

  it('returns 404 JSON for UI routes when UI_ENABLED=false while allowing API paths', async () => {
    const gate = createUiGate({ env: { UI_ENABLED: 'false' } });

    expect(gate('/api/health')).toBeNull();
    expect(gate('/api/ready')).toBeNull();
    expect(gate('/api/mcp')).toBeNull();
    expect(gate('/api/openapi.json')).toBeNull();
    expect(gate('/api/capabilities')).toBeNull();
    expect(gate('/.well-known/oauth-protected-resource')).toBeNull();
    expect(gate('http://h/.well-known/oauth-protected-resource')).toBeNull();
    expect(gate('/.well-known/oauth-protected-resource/svc/api/mcp')).toBeNull();
    expect(gate(new Request('https://app.example.test/api/items?limit=10'))).toBeNull();

    const blocked = gate(new Request('https://app.example.test/settings?tab=general'));
    expect(blocked).not.toBeNull();
    expect(blocked!.status).toBe(404);
    expect(blocked!.headers.get('content-type')).toContain('application/json');
    expect(blocked!.headers.get('cache-control')).toBe('no-store');
    await expect(blocked!.json()).resolves.toMatchObject({ error: 'ui_disabled' });

    const rootBlocked = gate('/');
    expect(rootBlocked?.status).toBe(404);
  });

  it('supports allowPaths prefixes, predicate, and custom status/body', async () => {
    const prefixGate = createUiGate({
      env: { UI_ENABLED: 'false' },
      allowPaths: ['/public-docs', '/healthz'],
      status: 404,
      body: { error: 'disabled', hint: 'headless' },
    });

    expect(prefixGate('/public-docs/guide')).toBeNull();
    expect(prefixGate('/healthz')).toBeNull();
    expect(prefixGate('/healthz-extra')).not.toBeNull();

    const blocked = prefixGate('/ui');
    expect(blocked?.status).toBe(404);
    await expect(blocked!.json()).resolves.toEqual({ error: 'disabled', hint: 'headless' });

    const fnGate = createUiGate({
      env: { UI_ENABLED: 'false' },
      allowPaths: (pathname) => pathname === '/public-status',
    });
    expect(fnGate('/public-status')).toBeNull();
    expect(fnGate('/private')).not.toBeNull();
  });

  it('enforces UI_ENABLED over HTTP while keeping API triad endpoints live', async () => {
    const env: NodeJS.ProcessEnv = { UI_ENABLED: 'false' };
    const gate = createUiGate({ env });
    const health = createHealthHandler({ service: 'af-test', version: '1.0.0' });
    const capabilities = createCapabilitiesHandler({ service: 'af-test', version: '1.0.0', env });
    const openapi = createOpenApiHandler({
      service: 'af-test',
      version: '1.0.0',
      routes: [{ method: 'GET', path: '/api/health' }],
    });

    const server = http.createServer(async (req, res) => {
      const request = new Request(`http://127.0.0.1${req.url ?? '/'}`, { method: req.method });
      const gated = gate(request);
      const pathname = new URL(request.url).pathname;
      const response =
        gated ??
        (pathname === '/api/health'
          ? health()
          : pathname === '/api/capabilities'
            ? capabilities()
            : pathname === '/api/openapi.json'
              ? openapi()
              : new Response('<html>UI</html>', {
                  status: 200,
                  headers: { 'content-type': 'text/html; charset=utf-8' },
                }));

      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      res.end(Buffer.from(await response.arrayBuffer()));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const { port } = server.address() as { port: number };
      const base = `http://127.0.0.1:${port}`;

      const uiDisabledRes = await fetch(`${base}/`);
      expect(uiDisabledRes.status).toBe(404);
      await expect(uiDisabledRes.json()).resolves.toMatchObject({ error: 'ui_disabled' });

      const healthRes = await fetch(`${base}/api/health`);
      expect(healthRes.status).toBe(200);

      const capRes = await fetch(`${base}/api/capabilities`);
      expect(capRes.status).toBe(200);
      await expect(capRes.json()).resolves.toMatchObject({
        runtimeFlags: { uiEnabled: false },
      });

      const openapiRes = await fetch(`${base}/api/openapi.json`);
      expect(openapiRes.status).toBe(200);
      await expect(openapiRes.json()).resolves.toMatchObject({ openapi: '3.1.0' });

      env.UI_ENABLED = 'true';
      const uiEnabledRes = await fetch(`${base}/`);
      expect(uiEnabledRes.status).toBe(200);
      await expect(uiEnabledRes.text()).resolves.toContain('UI');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
