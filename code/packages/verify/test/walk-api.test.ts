import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { API_WALK_STEPS, runWalkApi, startFakeApiWalkServer } from '../src/walk-api.js';

const templateDir = fileURLToPath(new URL('../../../template', import.meta.url));
const hasTemplateBuild = existsSync(join(templateDir, '.next'));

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

  it.skipIf(!hasTemplateBuild)('runs all API steps against template with UI_ENABLED=false on SQLite', async () => {
    const result = await runWalkApi({
      dir: templateDir,
      timeoutMs: 60_000,
    });
    expect(result.ok, result.output).toBe(true);
    expect(result.steps.every((s) => s.status === 'passed')).toBe(true);
    expect(result.observedApiRequests.length).toBeGreaterThan(5);
  }, 90_000);
});
