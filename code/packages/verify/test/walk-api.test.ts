import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { API_WALK_STEPS, runWalkApi, startFakeApiWalkServer } from '../src/walk-api.js';

const templateDir = fileURLToPath(new URL('../../../template', import.meta.url));
const hasTemplateBuild = existsSync(join(templateDir, '.next'));

async function startCompliantStubService(): Promise<{ url: string; close: () => Promise<void> }> {
  const openApiPaths: Record<string, Record<string, unknown>> = {
    '/api/health': { get: {} },
    '/api/ready': { get: {} },
    '/api/capabilities': { get: {} },
    '/api/openapi.json': { get: {} },
    '/api/auth/login': { post: {} },
    '/api/auth/logout': { post: {} },
    '/api/auth/session': { get: {} },
    '/api/auth/local-users': { get: {} },
    '/api/keys': { get: {}, post: {} },
    '/api/settings': { get: {}, patch: {} },
    '/api/user/preferences': { get: {}, patch: {} },
    '/api/providers': { get: {}, post: {} },
    '/api/providers/{id}/models': { post: {} },
    '/api/model-roles': { get: {}, put: {} },
    '/api/model-roles/test': { post: {} },
    '/api/mcp-servers': { get: {}, post: {} },
    '/api/agents': { get: {} },
    '/api/assistant/chat': { post: {} },
    '/api/mcp': { post: {} },
    '/api/audit': { get: {} },
  };

  const server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0]!;
    const method = (req.method ?? 'GET').toUpperCase();
    res.setHeader('content-type', 'application/json');

    if (pathname === '/') {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'ui_disabled' }));
      return;
    }
    if (pathname === '/api/health') {
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (pathname === '/api/ready') {
      res.end(JSON.stringify({ status: 'ready' }));
      return;
    }
    if (pathname === '/api/capabilities') {
      res.end(JSON.stringify({ scopes: ['svc:admin'] }));
      return;
    }
    if (pathname === '/api/openapi.json') {
      res.end(JSON.stringify({ openapi: '3.1.0', paths: openApiPaths }));
      return;
    }
    if (pathname === '/api/auth/login' && method === 'POST') {
      res.setHeader('set-cookie', 'af_session=stub-session; Path=/; HttpOnly');
      res.end(JSON.stringify({ authenticated: true }));
      return;
    }
    if (pathname === '/api/auth/logout' && method === 'POST') {
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const hasCookie = (req.headers.cookie ?? '').includes('af_session=stub-session');
    const hasKey = req.headers.authorization === 'Bearer stub-api-key';
    if (!hasCookie && !hasKey) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (pathname === '/api/keys' && method === 'POST') {
      res.statusCode = 201;
      res.end(JSON.stringify({ id: 'key-1', key: 'stub-api-key' }));
      return;
    }
    if (pathname === '/api/providers' && method === 'POST') {
      res.statusCode = 201;
      res.end(JSON.stringify({ id: 'prov-1' }));
      return;
    }
    if (pathname === '/api/mcp-servers' && method === 'POST') {
      res.statusCode = 201;
      res.end(JSON.stringify({ id: 'mcp-1' }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe('walk-api fake server', () => {
  it('serves models, embeddings, chat completions and MCP on a local port', async () => {
    const fake = await startFakeApiWalkServer();
    try {
      const models = await (await fetch(`${fake.url}/v1/models`)).json() as { data: Array<{ id: string }> };
      expect(models.data.length).toBeGreaterThan(0);

      const embRes = await fetch(`${fake.url}/v1/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fake-embed', input: ['hello'] }),
      });
      expect(embRes.status).toBe(200);
      const emb = await embRes.json() as { data: Array<{ embedding: number[] }> };
      expect(emb.data[0]!.embedding.length).toBeGreaterThan(0);

      const chatRes = await fetch(`${fake.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'fake-chat',
          messages: [{ role: 'user', content: 'Set agent.decisions.retentionDays to 33' }],
          tools: [{ type: 'function', function: { name: 'propose_config_diff' } }],
        }),
      });
      expect(chatRes.status).toBe(200);

      const mcpRes = await fetch(`${fake.url}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(mcpRes.status).toBe(200);
      const mcp = await mcpRes.json() as { result: { tools: unknown[] } };
      expect(mcp.result.tools.length).toBeGreaterThan(0);
    } finally {
      await fake.close();
    }
  });
});

describe('walk-api steps', () => {
  it('defines the ordered API-only walk steps', () => {
    expect(API_WALK_STEPS.length).toBeGreaterThanOrEqual(8);
    expect(API_WALK_STEPS.map((s) => s.id)).toContain('ui-disabled');
    expect(API_WALK_STEPS.map((s) => s.id)).toContain('mint-key');
    expect(API_WALK_STEPS.map((s) => s.id)).toContain('api-coverage');
  });

  it('passes all steps against a compliant service with UI_ENABLED=false', async () => {
    const stub = await startCompliantStubService();
    try {
      const result = await runWalkApi({ baseUrl: stub.url });
      expect(result.ok, result.output).toBe(true);
      expect(result.steps.every((s) => s.status === 'passed')).toBe(true);
      expect(result.observedApiRequests.length).toBeGreaterThan(10);
    } finally {
      await stub.close();
    }
  });

  it.skipIf(!hasTemplateBuild)('runs all API steps against template with UI_ENABLED=false on SQLite', async () => {
    const result = await runWalkApi({
      dir: templateDir,
      timeoutMs: 60_000,
    });
    const byId = new Map(result.steps.map((s) => [s.id, s]));
    for (const id of [
      'ui-disabled',
      'public-endpoints',
      'mint-key',
      'settings-and-preferences',
      'providers-and-roles',
      'mcp-servers-and-agents',
      'assistant-and-mcp',
    ]) {
      expect(byId.get(id)?.status, `${id}: ${byId.get(id)?.detail ?? ''}`).toBe('passed');
    }
    // Template on batch/0.4.6 currently rejects API keys on /api/keys and /api/audit (session-only).
    expect(byId.get('api-coverage')?.status).toBe('failed');
    expect(byId.get('api-coverage')?.detail).toContain('/api/keys');
    expect(byId.get('api-coverage')?.detail).toContain('/api/audit');
  }, 90_000);
});
