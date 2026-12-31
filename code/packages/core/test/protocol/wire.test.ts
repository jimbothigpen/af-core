import { describe, expect, it, vi } from 'vitest';
import { createAgUiHandler, createChatCompletionsHandler, createModelsHandler } from '../../src/protocol/index.js';
import { PublicError } from '../../src/ops/errors.js';

const session = { subject: 'user', tenantId: 'tenant' };
const post = (path: string, body: string, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
  new Request(`https://example.test${path}`, { method: 'POST', headers, body });
const chat = (body: unknown, headers?: Record<string, string>) => post('/api/v1/chat/completions', JSON.stringify(body), headers);
const messages = [{ role: 'user', content: 'Hello' }];
const complete = async () => ({ text: 'ok' });

describe('protocol wire compatibility', () => {
  it('answers 415, invalid_json and unauthorized as the services did', async () => {
    const handle = createChatCompletionsHandler({ authenticate: async () => session, complete });
    const plain = await handle(chat({ messages }, { 'content-type': 'text/plain' }));
    expect([plain.status, (await plain.json()).error]).toEqual([415, 'unsupported_media_type']);
    const broken = await handle(post('/api/v1/chat/completions', '{'));
    expect([broken.status, (await broken.json()).error]).toEqual([400, 'invalid_json']);
    const anonymous = await createChatCompletionsHandler({ authenticate: async () => null, complete })(chat({ messages }));
    expect(await anonymous.json()).toEqual({ error: 'unauthorized', message: 'Unauthorized' });
  });

  it('passes a refusal Response of the service through', async () => {
    const authenticate = async () => Response.json({ error: 'revoked', message: 'api key revoked' }, { status: 401 });
    for (const response of [
      await createChatCompletionsHandler({ authenticate, complete })(chat({ messages })),
      await createModelsHandler({ authenticate, listModels: () => [] })(new Request('https://example.test/api/v1/models')),
      await createAgUiHandler({ authenticate, capabilities: () => ({}), run: async function* () {} })(new Request('https://example.test/api/ag-ui', { headers: { authorization: 'Bearer x' } })),
    ]) {
      expect(response.status).toBe(401);
      expect((await response.json()).error).toBe('revoked');
    }
  });

  it('requires scopes of API keys but not of browser sessions', async () => {
    const options = { requiredScopes: ['rsch:research:run'], complete };
    const browser = createChatCompletionsHandler({ ...options, authenticate: async () => session });
    expect((await browser(chat({ messages }))).status).toBe(200);
    expect((await browser(chat({ messages }, { 'content-type': 'application/json', 'x-api-key': 'k' }))).status).toBe(403);
    const key = createChatCompletionsHandler({ ...options, authenticate: async () => ({ ...session, authMethod: 'api_key', scopes: [] }) });
    expect((await key(chat({ messages }))).status).toBe(403);
    const admin = createChatCompletionsHandler({ ...options, authenticate: async () => ({ ...session, authMethod: 'api_key', roles: ['admin'], scopes: ['rsch:admin'] }) });
    expect((await admin(chat({ messages }))).status).toBe(200);
  });

  it('keeps the service status when stream setup fails', async () => {
    const handle = createChatCompletionsHandler({ authenticate: async () => session, complete, stream: async () => {
      throw new PublicError(503, 'service_unavailable', 'No active models configured');
    } });
    const response = await handle(chat({ messages, stream: true }));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'service_unavailable', message: 'No active models configured' });
  });

  it('streams exact frames, falling back to complete, and reports errors in a content chunk', async () => {
    const options = { authenticate: async () => session };
    const frames = async (response: Response) => (await response.text()).split('\n\n').filter(Boolean);
    const fallback = await frames(await createChatCompletionsHandler({ ...options, complete })(chat({ messages, stream: true })));
    expect(JSON.parse(fallback[0]!.slice(6)).choices).toEqual([{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }]);
    expect(fallback).toHaveLength(3);
    const failed = await frames(await createChatCompletionsHandler({ ...options, complete, stream: async function* () {
      throw new PublicError(502, 'search_failed', 'search failed');
    } })(chat({ messages, stream: true })));
    expect(JSON.parse(failed[0]!.slice(6)).choices).toEqual([{ index: 0, delta: { content: '\n[Error: search failed]' }, finish_reason: 'stop' }]);
    expect(failed[1]).toBe('data: [DONE]');
  });

  it('aborts the service and audits once when the client cancels a stream', async () => {
    const audit = vi.fn();
    let signal: AbortSignal | undefined;
    const handle = createChatCompletionsHandler({ authenticate: async () => session, audit, complete, stream: async function* (_, context) {
      signal = context.signal;
      yield 'a';
      await new Promise(() => {});
    } });
    const reader = (await handle(chat({ messages, stream: true }))).body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(signal?.aborted).toBe(true);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'chat.completions', ok: false, error: 'aborted' }));
  });

  it('audits refusals and survives a failing audit hook', async () => {
    const audit = vi.fn(async () => { throw new Error('audit store down'); });
    const logger = { error: vi.fn() };
    const response = await createModelsHandler({ authenticate: async () => null, audit, logger, listModels: () => [] })(new Request('https://example.test/api/v1/models'));
    expect(response.status).toBe(401);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'models.list', ok: false, status: 401 }));
    expect(logger.error).toHaveBeenCalled();
  });

  it('answers unknown AG-UI modes with the mode list and refuses other methods', async () => {
    const handle = createAgUiHandler({ authenticate: async () => session, modes: ['fast', 'deep'], aliases: { speed: 'fast' }, capabilities: (_, context) => ({ mode: context.mode ?? null }), run: async function* () {} });
    const unknown = await handle(new Request('https://example.test/api/ag-ui/Nope'));
    expect(await unknown.json()).toMatchObject({ error: 'not_found', message: 'Unknown AG-UI preset mode "Nope". Valid modes: fast, deep' });
    expect(await (await handle(new Request('https://example.test/api/ag-ui/SPEED'))).json()).toEqual({ mode: 'fast' });
    expect(await (await handle(new Request('https://example.test/api/ag-ui/'))).json()).toEqual({ mode: null });
    expect((await handle(new Request('https://example.test/api/ag-ui/fast/more'))).status).toBe(404);
    const put = await handle(new Request('https://example.test/api/ag-ui', { method: 'PUT' }));
    expect([put.status, put.headers.get('allow')]).toEqual([405, 'GET, POST']);
  });

  it('turns a refusal before the AG-UI stream into its HTTP status', async () => {
    const handle = createAgUiHandler({ authenticate: async () => session, capabilities: () => ({}), run: async () => {
      throw new PublicError(400, 'invalid_request', 'messages required');
    } });
    const response = await handle(post('/api/ag-ui', '{}'));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_request', message: 'messages required' });
  });
});
