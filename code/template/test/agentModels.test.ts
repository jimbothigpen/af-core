/**
 * The roles `pii_guard` and `reranker` reach the agents of the template, which
 * has its own `modelRoles` (upgrade guide step 4), on SQLite.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SCRYPT_PARAMS, hashPassword } from '@agent-fabric/core/auth';
import { parseSse } from '@agent-fabric/core/agent';

// A second entry, so that there is something to rank.
vi.mock('../src/lib/examples', async (original) => {
  const examples = await original<typeof import('../src/lib/examples')>();
  return {
    ...examples,
    exampleKnowledge: [...examples.exampleKnowledge, { name: 'second', description: 'Second entry.', body: 'SECOND-BODY' }],
  };
});

const BASE = 'http://localhost';
const PASSWORD = 'agents-password-123';
const EMAIL = 'jane.doe@example.com';

interface ModelRequest {
  model: string;
  messages: Array<{ role: string; content?: unknown }>;
}

const requests: ModelRequest[] = [];
const ranked: Array<{ model?: string; documents: string[] }> = [];
let fake: Server;
let dir: string;
let cookie: string;

const completion = (model: string, content: string) =>
  JSON.stringify({
    id: 'x',
    object: 'chat.completion',
    created: 0,
    model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
  });

beforeAll(async () => {
  fake = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => (text += String(chunk)));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.endsWith('/rerank')) {
        const body = JSON.parse(text) as { model?: string; documents: string[] };
        ranked.push(body);
        const count = body.documents.length;
        res.end(JSON.stringify({ results: body.documents.map((_, i) => ({ index: count - 1 - i, relevance_score: 1 - i / count })) }));
        return;
      }
      const body = JSON.parse(text) as ModelRequest;
      requests.push(body);
      if (body.model !== 'guard-model') return void res.end(completion(body.model, 'Done.'));
      const original = String(body.messages.at(-1)!.content);
      const redactedText = original.replaceAll(EMAIL, '[EMAIL_1]');
      res.end(completion(body.model, JSON.stringify({ hadPii: redactedText !== original, redactedText, entityTypes: ['EMAIL'] })));
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));

  dir = mkdtempSync(join(tmpdir(), 'af-template-models-'));
  vi.stubEnv('DATA_DIR', dir);
  vi.stubEnv('DB_BACKEND', 'sqlite');
  vi.stubEnv('DATABASE_URL', '');
  vi.stubEnv('AUTH_SESSION_SECRET', 'test-session-secret-0123456789abcdef');
  vi.stubEnv('APP_ENCRYPTION_KEY', 'test-encryption-passphrase');
  vi.stubEnv('LOCAL_ADMIN_USERNAME', 'agents-admin');
  vi.stubEnv('LOCAL_ADMIN_PASSWORD_HASH', await hashPassword(PASSWORD, { ...DEFAULT_SCRYPT_PARAMS, N: 1024 }));
  vi.stubEnv('OPENAI_BASE_URL', `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`);
  vi.stubEnv('OPENAI_API_KEY', 'fake-key');
  vi.stubEnv('AF_TEMPLATE_ROLE_AGENT', 'fake-model');
  vi.stubEnv('AF_TEMPLATE_ROLE_PII_GUARD', 'guard-model');
  vi.stubEnv('AF_TEMPLATE_ROLE_RERANKER', 'rerank-model');

  const { POST } = await import('../src/app/api/auth/login/route');
  const res = await POST(
    new Request(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'agents-admin', password: PASSWORD }),
    }),
  );
  expect(res.status).toBe(200);
  cookie = res.headers.get('set-cookie')!.split(';')[0]!;
}, 120_000);

afterAll(async () => {
  const { getDb } = await import('../src/lib/server');
  await (await getDb()).close();
  vi.unstubAllEnvs();
  fake.closeAllConnections();
  await new Promise((resolve) => fake.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

describe('model roles of the template agents', () => {
  it('shows the model placeholders and ranks the knowledge', async () => {
    const { POST } = await import('../src/app/api/assistant/[...path]/route');
    const res = await POST(
      new Request(`${BASE}/api/assistant/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ input: `List the examples of ${EMAIL}` }),
      }),
    );
    expect(res.status).toBe(200);
    for await (const frame of parseSse(res.body!)) void frame;

    const answered = requests.filter((request) => request.model !== 'guard-model');
    expect(answered).toHaveLength(1);
    expect(JSON.stringify(answered)).toContain('[EMAIL_1]');
    expect(JSON.stringify(answered)).not.toContain(EMAIL);

    expect(ranked).toHaveLength(1);
    expect(ranked[0]!.model).toBe('rerank-model');
    const prompt = String(answered[0]!.messages.find((message) => message.role === 'system')?.content);
    expect(prompt.indexOf('## second')).toBeGreaterThan(-1);
    expect(prompt.indexOf('## second')).toBeLessThan(prompt.indexOf('## examples'));
  });
});
