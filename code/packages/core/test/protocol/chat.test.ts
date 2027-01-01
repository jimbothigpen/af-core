import { describe, expect, it, vi } from 'vitest';
import { createChatCompletionsHandler } from '../../src/protocol/chat.js';
import { createModelsHandler } from '../../src/protocol/models.js';

const actor = { subject: 'user', tenantId: 'tenant', scopes: ['research:run'] };
const authenticate = async () => actor;
const request = (body: unknown) => new Request('https://example.test/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const messages = [{ role: 'user', content: 'Hello' }];

describe('chat completions protocol', () => {
  it('extracts instructions, text parts, last user and preceding history', async () => {
    const complete = vi.fn(async () => ({ text: 'Answer', sources: [{ title: 'Reference', url: 'https://example.test' }] }));
    const handle = createChatCompletionsHandler({ authenticate, defaultModel: 'balanced', complete });
    const response = await handle(request({ messages: [
      { role: 'system', content: ' First ' },
      { role: 'system', content: [{ type: 'text', text: 'Second' }, { type: 'image_url', text: 'ignored' }] },
      { role: 'user', content: 'Before' },
      { role: 'assistant', content: 'Reply' },
      { role: 'user', content: [{ type: 'text', text: ' Last ' }] },
      { role: 'assistant', content: 'Ignored trailing turn' },
    ], sources: ['web'], format: 'full' }));
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ model: 'balanced', stream: false, format: 'full', sources: ['web'], systemInstructions: 'First\n\nSecond', followUp: 'Last', history: [{ role: 'user', content: 'Before' }, { role: 'assistant', content: 'Reply' }] }), expect.objectContaining({ actor }));
    expect(await response.json()).toMatchObject({ id: expect.stringMatching(/^chatcmpl-/), object: 'chat.completion', model: 'balanced', created: expect.any(Number), choices: [{ index: 0, message: { role: 'assistant', content: 'Answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 }, sources: [{ title: 'Reference', url: 'https://example.test' }] });
  });

  it.each([
    [{}, 'messages required'],
    [{ messages: [] }, 'messages required'],
    [{ messages: [{ role: 'system', content: 'Instructions' }] }, 'user message required'],
    [{ messages, format: 'other' }, "format must be 'brief' or 'full'"],
    [{ messages, format: 'brief', stream: true }, "format 'brief' is not supported with stream: true"],
  ])('rejects invalid input before invoking service', async (body, message) => {
    const complete = vi.fn(async () => ({ text: '' }));
    const response = await createChatCompletionsHandler({ authenticate, complete })(request(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_request', message });
    expect(complete).not.toHaveBeenCalled();
  });

  it('reports the usage the service gives', async () => {
    const usage = { promptTokens: 120, completionTokens: 30, totalTokens: 150 };
    const response = await createChatCompletionsHandler({ authenticate, complete: async () => ({ text: 'Answer', usage }) })(request({ messages }));
    expect(await response.json()).toMatchObject({ usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } });
  });

  it('passes brief and model extensions without rewriting service text', async () => {
    const complete = vi.fn(async () => ({ text: 'Brief with citations' }));
    const response = await createChatCompletionsHandler({ authenticate, complete })(request({ messages, model: ' custom ', format: 'brief', sources: [] }));
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ model: 'custom', format: 'brief', sources: undefined }), expect.anything());
    expect(await response.json()).toMatchObject({ model: 'custom', sources: [], choices: [{ message: { content: 'Brief with citations' } }] });
  });

  it('streams role first, text deltas, stop and DONE with stable metadata', async () => {
    const handle = createChatCompletionsHandler({ authenticate, complete: async () => ({ text: '' }), stream: async function* (input, context) {
      expect(input.stream).toBe(true);
      expect(context.signal).toBeInstanceOf(AbortSignal);
      yield 'Hello';
      yield { content: ' world' };
    } });
    const response = await handle(request({ messages, stream: true }));
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const frames = (await response.text()).trim().split('\n\n').map((frame) => frame.slice(6));
    expect(frames.pop()).toBe('[DONE]');
    const chunks = frames.map((frame) => JSON.parse(frame));
    expect(chunks[0].choices[0].delta.role).toBe('assistant');
    expect(chunks.map((chunk) => chunk.choices[0].delta.content ?? '').join('')).toBe('Hello world');
    expect(chunks.at(-1).choices[0]).toEqual({ index: 0, delta: {}, finish_reason: 'stop' });
    expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(1);
    expect(chunks.every((chunk) => chunk.object === 'chat.completion.chunk')).toBe(true);
  });

  it('bounds bodies, denies anonymous callers and checks scopes and methods', async () => {
    const complete = vi.fn(async () => ({ text: '' }));
    expect((await createChatCompletionsHandler({ authenticate, complete, maxBodyBytes: 2 })(request({ messages }))).status).toBe(413);
    expect((await createChatCompletionsHandler({ authenticate: async () => null, complete })(request({ messages }))).status).toBe(401);
    expect((await createChatCompletionsHandler({ authenticate, complete, requiredScopes: ['write'] })(request({ messages }))).status).toBe(403);
    expect((await createChatCompletionsHandler({ authenticate, complete })(new Request('https://example.test/v1/chat/completions'))).status).toBe(405);
    expect(complete).not.toHaveBeenCalled();
  });

  it('sanitizes service and streaming failures', async () => {
    const logger = { error: vi.fn() };
    const complete = async () => { throw new Error('secret-token'); };
    const response = await createChatCompletionsHandler({ authenticate, logger, complete })(request({ messages }));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('secret-token');
    const streamed = await createChatCompletionsHandler({ authenticate, logger, complete, stream: async function* () { yield 'start'; throw new Error('secret-token'); } })(request({ messages, stream: true }));
    const text = await streamed.text();
    expect(text).toContain('[DONE]');
    expect(text).not.toContain('secret-token');
  });
});

describe('models protocol', () => {
  it('wraps callback models in OpenAI list shape and preserves ownership and creation', async () => {
    const listModels = vi.fn(async () => [{ id: 'fast', owned_by: 'service' }, { id: 'rag:docs', owned_by: 'rag', created: 123 }]);
    const response = await createModelsHandler({ authenticate, listModels })(new Request('https://example.test/v1/models'));
    expect(await response.json()).toEqual({ object: 'list', data: [{ id: 'fast', object: 'model', owned_by: 'service', created: expect.any(Number) }, { id: 'rag:docs', object: 'model', owned_by: 'rag', created: 123 }] });
    expect(listModels).toHaveBeenCalledWith(expect.objectContaining({ actor }));
  });

  it('requires authentication and GET', async () => {
    const listModels = vi.fn(async () => []);
    expect((await createModelsHandler({ authenticate: async () => null, listModels })(new Request('https://example.test/v1/models'))).status).toBe(401);
    expect((await createModelsHandler({ authenticate, listModels })(request({}))).status).toBe(405);
    expect(listModels).not.toHaveBeenCalled();
  });
});
