import { describe, expect, it, vi } from 'vitest';
import { createAgUiHandler } from '../../src/protocol/agui.js';

const actor = { subject: 'user', tenantId: 'tenant', scopes: ['research:run'] };
const request = (path = '', body: unknown = { messages: [] }) => new Request(`https://example.test/api/ag-ui${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('AG-UI protocol handler', () => {
  it('exposes public discovery, normalizes aliases and retains capability extensions', async () => {
    const authenticate = vi.fn(async () => actor);
    const handle = createAgUiHandler({ authenticate, modes: ['fast', 'web-search'], aliases: { speed: 'fast', web_search: 'web-search' }, capabilities: (_, ctx) => ({ protocolVersion: '1.0', identity: { name: 'agent' }, endpoint: `https://public.test/api/ag-ui/${ctx.mode}`, a2ui: { supported: true } }), run: async function* () {} });
    const response = await handle(new Request('https://example.test/api/ag-ui/speed'));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
    expect(await response.json()).toMatchObject({ endpoint: 'https://public.test/api/ag-ui/fast', a2ui: { supported: true } });
    expect(authenticate).not.toHaveBeenCalled();
    expect((await handle(request('/unknown'))).status).toBe(404);
  });

  it('checks presented keys on public discovery without session fallback', async () => {
    const handle = createAgUiHandler({ authenticate: async () => null, capabilities: () => ({}), run: async function* () {} });
    expect((await handle(new Request('https://example.test/api/ag-ui', { headers: { 'x-api-key': 'revoked' } }))).status).toBe(401);
    expect((await handle(request())).status).toBe(401);
  });

  it('streams typed events verbatim and passes auth, mode and signal to agent', async () => {
    const audit = vi.fn();
    const handle = createAgUiHandler({ authenticate: async () => actor, audit, requiredScopes: ['research:run'], modes: ['fast'], capabilities: () => ({}), run: async function* (input, ctx) {
      expect(input).toEqual({ messages: [] });
      expect(ctx.actor).toEqual(actor);
      expect(ctx.mode).toBe('fast');
      yield { type: 'RUN_STARTED', threadId: 'thread', runId: 'run' };
      yield { type: 'RUN_FINISHED', threadId: 'thread', runId: 'run', outcome: 'success' };
    } });
    const response = await handle(request('/fast'));
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(await response.text()).toBe('data: {"type":"RUN_STARTED","threadId":"thread","runId":"run"}\n\ndata: {"type":"RUN_FINISHED","threadId":"thread","runId":"run","outcome":"success"}\n\n');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ ok: true, status: 200, tenantId: 'tenant' }));
  });

  it('bounds JSON, checks rights, and never runs agent after rate refusal', async () => {
    const run = vi.fn(async function* () {});
    const base = { authenticate: async () => actor, capabilities: () => ({}), run };
    expect((await createAgUiHandler({ ...base, maxBodyBytes: 2 })(request())).status).toBe(413);
    expect((await createAgUiHandler({ ...base, requiredScopes: ['write'] })(request())).status).toBe(403);
    const limiter = { check: vi.fn(async () => ({ allowed: false, info: { limit: 1, remaining: 0, resetAt: 1, retryAfter: 12 } })) };
    const response = await createAgUiHandler({ ...base, rateLimit: { limiter, limit: 1, windowMs: 60000 } })(request());
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('12');
    expect(run).not.toHaveBeenCalled();
  });

  it('sanitizes callback and stream failures and audits them', async () => {
    const audit = vi.fn();
    const logger = { error: vi.fn() };
    const handle = createAgUiHandler({ authenticate: async () => actor, audit, logger, capabilities: () => ({}), run: async function* () { throw new Error('secret-token'); } });
    const response = await handle(request());
    const body = await response.text();
    expect(body).toContain('RUN_ERROR');
    expect(body).not.toContain('secret-token');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
  });
});
