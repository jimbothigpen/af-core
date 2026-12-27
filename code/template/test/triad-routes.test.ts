import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pkg from '../package.json';
import { GET as getCapabilities } from '../src/app/api/capabilities/route';
import { GET as getOpenApi } from '../src/app/api/openapi.json/route';
import { GET as getPrm } from '../src/app/.well-known/oauth-protected-resource/route';

const MIGRATION_STATE_KEY = Symbol.for('af-template.migrationState');

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[MIGRATION_STATE_KEY];
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('template discovery triad routes', () => {
  it('GET /api/capabilities returns runtime flags, scopes, mcpTools, and uiHints with section/widgetHint', async () => {
    const res = getCapabilities();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as {
      service: string;
      version: string;
      runtimeFlags: Record<string, unknown>;
      scopes: Array<{ name: string }>;
      mcpTools: Array<{ name: string }>;
      events?: Array<{ name: string; description?: string; scopes?: string[] }>;
      config: {
        schema: Record<string, unknown>;
        uiHints: Record<string, { section?: string; widgetHint?: string }>;
      };
    };

    expect(body.service).toBe('af-template');
    expect(body.version).toBe(pkg.version);
    expect(body.runtimeFlags.ui).toBe(true);
    expect(body.runtimeFlags.uiEnabled).toBe(true);
    expect(body.runtimeFlags.localLogin).toBe(true);
    expect(body.scopes.map((s) => s.name)).toContain('template:users:manage');
    expect(body.mcpTools.map((t) => t.name)).toContain('template_echo');
    expect(body.events).toContainEqual({
      name: 'example.created',
      description: 'An example was created.',
      scopes: ['template:mcp:invoke'],
    });

    const hints = Object.values(body.config.uiHints);
    expect(hints.length).toBeGreaterThan(0);
    for (const hint of hints) {
      expect(typeof hint.section).toBe('string');
      expect(typeof hint.widgetHint).toBe('string');
    }

    vi.stubEnv('UI_ENABLED', 'false');
    vi.stubEnv('LOCAL_LOGIN_ENABLED', 'false');
    vi.stubEnv('OIDC_ENABLED', 'true');
    vi.stubEnv('OIDC_ISSUER', 'https://idp.example.test');
    vi.stubEnv('OIDC_CLIENT_ID', 'client-123');
    const updated = (await getCapabilities().json()) as { runtimeFlags: Record<string, unknown> };
    expect(updated.runtimeFlags.ui).toBe(false);
    expect(updated.runtimeFlags.uiEnabled).toBe(false);
    expect(updated.runtimeFlags.localLogin).toBe(false);
    expect(updated.runtimeFlags.oidc).toBe(true);
    expect(updated.runtimeFlags.oidcEnabled).toBe(true);
  });

  it('GET /api/openapi.json returns an OpenAPI 3.1.0 document covering all template routes', async () => {
    const res = getOpenApi();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const doc = (await res.json()) as {
      openapi: string;
      info: { title: string; version: string };
      paths: Record<string, Record<string, { responses?: Record<string, unknown> }>>;
    };
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.info.title).toBe('af-template');
    expect(doc.info.version).toBe(pkg.version);

    for (const path of [
      '/api/health',
      '/api/ready',
      '/api/capabilities',
      '/api/openapi.json',
      '/api/mcp',
      '/api/auth/login',
      '/api/auth/logout',
      '/api/auth/capabilities',
      '/api/auth/session',
      '/api/auth/local-users',
      '/api/auth/local-users/password',
      '/api/auth/local-users/{id}',
      '/api/auth/local-users/{id}/reset-password',
    ]) {
      expect(doc.paths[path]).toBeDefined();
    }

    // CORE-031: login documents 413/415/429 and local-users endpoints document 429 (plus 413 on mutations)
    expect(doc.paths['/api/auth/login']?.post?.responses?.['413']).toBeDefined();
    expect(doc.paths['/api/auth/login']?.post?.responses?.['415']).toBeDefined();
    expect(doc.paths['/api/auth/login']?.post?.responses?.['429']).toBeDefined();
    expect(doc.paths['/api/auth/local-users']?.get?.responses?.['429']).toBeDefined();
    expect(doc.paths['/api/auth/local-users']?.post?.responses?.['413']).toBeDefined();
    expect(doc.paths['/api/auth/local-users']?.post?.responses?.['429']).toBeDefined();
    expect(doc.paths['/api/auth/local-users/{id}']?.patch?.responses?.['413']).toBeDefined();
    expect(doc.paths['/api/auth/local-users/{id}']?.patch?.responses?.['429']).toBeDefined();
    expect(doc.paths['/api/auth/local-users/{id}/reset-password']?.post?.responses?.['413']).toBeDefined();
    expect(doc.paths['/api/auth/local-users/{id}/reset-password']?.post?.responses?.['429']).toBeDefined();
    expect(doc.paths['/api/auth/local-users/password']?.post?.responses?.['413']).toBeDefined();
    expect(doc.paths['/api/auth/local-users/password']?.post?.responses?.['429']).toBeDefined();
  });

  it('GET /.well-known/oauth-protected-resource returns 404 unconfigured and 200 when AF_OAUTH_AUTHORIZATION_SERVER is set', async () => {
    vi.stubEnv('AF_OAUTH_AUTHORIZATION_SERVER', '');
    const unconfigured = getPrm(new Request('http://localhost:3000/.well-known/oauth-protected-resource'));
    expect(unconfigured.status).toBe(404);

    vi.stubEnv('AF_OAUTH_AUTHORIZATION_SERVER', 'https://auth.example.test');
    const configured = getPrm(new Request('http://localhost:3000/.well-known/oauth-protected-resource'));
    expect(configured.status).toBe(200);
    const body = (await configured.json()) as { authorization_servers: string[]; resource: string };
    expect(body.authorization_servers).toEqual(['https://auth.example.test']);
  });
});

describe('template readiness and migration state', () => {
  it('GET /api/ready returns 503 while migrations are pending and 200 once done', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'af-template-ready-'));
    try {
      vi.resetModules();
      vi.stubEnv('DATA_DIR', tempDir);
      vi.stubEnv('AUTH_SESSION_SECRET', 'test-session-secret-0123456789abcdef');

      const boot = await import('../src/lib/boot');
      const { GET: getReady } = await import('../src/app/api/ready/route');

      expect(boot.migrationState()).toBe('pending');
      const pendingRes = await getReady();
      expect(pendingRes.status).toBe(503);
      const pendingBody = (await pendingRes.json()) as {
        status: string;
        checks: Record<string, { status: string }>;
      };
      expect(pendingBody.status).toBe('not_ready');
      expect(pendingBody.checks.migrations?.status).toBe('error');

      await boot.runBoot();
      expect(boot.migrationState()).toBe('done');

      const doneRes = await getReady();
      expect(doneRes.status).toBe(200);
      const doneBody = (await doneRes.json()) as {
        status: string;
        checks: Record<string, { status: string }>;
      };
      expect(doneBody.status).toBe('ready');
      expect(doneBody.checks.migrations?.status).toBe('ok');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('GET /api/ready returns 503 on migration failure and turns into 200 after a 30s retry succeeds', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'af-template-ready-retry-'));
    const dataPath = join(tempDir, 'db-dir');
    try {
      // Point DATA_DIR at a regular file so real getDb()/migrate() fails first, then replace with a directory.
      writeFileSync(dataPath, 'not-a-directory');

      vi.useFakeTimers();
      vi.resetModules();
      vi.stubEnv('DATA_DIR', dataPath);
      vi.stubEnv('AUTH_SESSION_SECRET', 'test-session-secret-0123456789abcdef');

      const boot = await import('../src/lib/boot');
      const { GET: getReady } = await import('../src/app/api/ready/route');

      await boot.runBoot();
      expect(boot.migrationState()).toBe('failed');

      const failedRes = await getReady();
      expect(failedRes.status).toBe(503);
      const failedBody = (await failedRes.json()) as {
        status: string;
        checks: Record<string, { status: string }>;
      };
      expect(failedBody.status).toBe('not_ready');
      expect(failedBody.checks.migrations?.status).toBe('error');

      // Make the database path valid before the 30s retry fires.
      rmSync(dataPath, { force: true });
      mkdirSync(dataPath);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(boot.migrationState()).toBe('done');

      const recoveredRes = await getReady();
      expect(recoveredRes.status).toBe(200);
      const recoveredBody = (await recoveredRes.json()) as {
        status: string;
        checks: Record<string, { status: string }>;
      };
      expect(recoveredBody.status).toBe('ready');
      expect(recoveredBody.checks.migrations?.status).toBe('ok');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('GET /api/ready still returns 200 after vi.resetModules() simulates a separate bundle', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'af-template-ready-shared-'));
    try {
      vi.resetModules();
      vi.stubEnv('DATA_DIR', tempDir);
      vi.stubEnv('AUTH_SESSION_SECRET', 'test-session-secret-0123456789abcdef');

      const boot = await import('../src/lib/boot');
      await boot.runBoot();
      expect(boot.migrationState()).toBe('done');

      vi.resetModules();
      const { GET: getReady } = await import('../src/app/api/ready/route');
      const res = await getReady();
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        status: string;
        checks: Record<string, { status: string }>;
      };
      expect(body.status).toBe('ready');
      expect(body.checks.migrations?.status).toBe('ok');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
