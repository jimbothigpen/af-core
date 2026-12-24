import { describe, expect, it, vi } from 'vitest';
import { REDACTED } from '../../src/http/index.js';
import type { ProviderRecord } from '../../src/http/index.js';
import { KEY, openaiRecord, params, req, setup } from './fakes.js';

function server(opts: { content?: string | null; reasoning?: string; status?: number; error?: string; delayMs?: number } = {}) {
  return vi.fn(async (input: any, init?: any) => {
    const url = String(input instanceof Request ? input.url : input);
    if (opts.delayMs) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, opts.delayMs);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        });
      });
    }
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/models')) return json({ data: [{ id: 'local-a' }, { id: 'local-b' }] });
    if (opts.status) return json({ error: { message: opts.error } }, opts.status);
    return json({
      id: 'c',
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: opts.content === undefined ? 'Hello!' : opts.content, reasoning_content: opts.reasoning },
        },
      ],
    });
  });
}

const local = (config: Record<string, any> = {}): ProviderRecord => ({
  ...openaiRecord(),
  config: { baseURL: 'http://localhost:8080/v1', ...config },
  chatModels: [],
});

async function run(record: ProviderRecord, overrides: Parameters<typeof setup>[1], body?: unknown) {
  const ctx = setup([record], overrides);
  const res = await ctx.handlers.providerTest.POST(req('POST', '/api/providers/p1/test', body), params('p1'));
  const text = await res.text();
  return { ...ctx, status: res.status, text, result: JSON.parse(text) };
}

describe('POST /api/providers/[id]/test', () => {
  it('lists models, completes once and returns the count and a sample', async () => {
    const fetchImpl = server();
    const { status, result, audit } = await run(openaiRecord(), { fetchImpl });
    expect(status).toBe(200);
    expect(result).toEqual({ ok: true, modelsCount: 3, sample: 'Hello!' });
    expect(fetchImpl.mock.calls.filter(([u]) => String(u).endsWith('/chat/completions'))).toHaveLength(1);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'provider.test', outcome: 'success' }));
  });

  it.each([undefined, '', 'not-needed'])('passes a provider with credential none (apiKey %j)', async (apiKey) => {
    const { result } = await run(local(apiKey === undefined ? {} : { apiKey }), { fetchImpl: server() });
    expect(result).toMatchObject({ ok: true, modelsCount: 2 });
  });

  it.each(['', null, '<think>hmm</think>'])('counts a reasoning-only answer (%j) as ok', async (content) => {
    const { result } = await run(local(), { fetchImpl: server({ content, reasoning: 'thinking' }) });
    expect(result).toMatchObject({ ok: true, reasoningOnly: true });
    expect(result.sample).toBeUndefined();
  });

  it('uses only the stored configuration, never values from the request', async () => {
    const fetchImpl = server();
    await run(openaiRecord(), { fetchImpl }, { config: { baseURL: 'https://evil.example.test/v1', apiKey: REDACTED }, model: 'x' });
    for (const [input] of fetchImpl.mock.calls) {
      expect(String(input instanceof Request ? input.url : input)).toContain('https://llm.example.test/v1');
    }
  });

  it('removes the key itself from provider error text, also when no pattern matches', async () => {
    const key = 'plain-opaque-credential-000111222';
    const fetchImpl = server({ status: 401, error: `bad key ${key} (${encodeURIComponent(key)})` });
    const { result, text, audit } = await run(openaiRecord({ apiKey: key }), { fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('bad key');
    expect(text).not.toContain(key);
    expect(JSON.stringify(audit.mock.calls)).not.toContain(key);
  });

  it('gives up after 15 s by default, or after the limit the service sets', async () => {
    const short = await run(openaiRecord(), { fetchImpl: server({ delayMs: 5_000 }), testTimeoutMs: 30 });
    expect(short.result).toMatchObject({ ok: false });
    expect(short.result.error).toMatch(/timed out/i);
    vi.useFakeTimers();
    try {
      const ctx = setup([openaiRecord()], { test: () => new Promise(() => {}) });
      const pending = ctx.handlers.providerTest.POST(req('POST', '/api/providers/p1/test'), params('p1'));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await (await pending).json()).toMatchObject({ ok: false, error: expect.stringMatching(/timed out after 15 s/) });
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the test override, with the stored key, and scrubs what it returns', async () => {
    const test = vi.fn(async (p: ProviderRecord) => ({ ok: true, modelsCount: 1, sample: `echo ${p.config.apiKey}` }));
    const { result, text } = await run(openaiRecord(), { test });
    expect(test).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    expect(text).not.toContain(KEY);
  });

  it('fails when the provider lists no model at all', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 401 }));
    const { result } = await run(local(), { fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('401');
  });

  it('does not count or call the registry\'s "error" placeholder as a model', async () => {
    const record = local();
    record.chatModels = [{ key: 'error', name: 'listing failed' }];
    const { result } = await run(record, { fetchImpl: server() });
    expect(result).toEqual({ ok: true, modelsCount: 2, sample: 'Hello!' });
  });
});
