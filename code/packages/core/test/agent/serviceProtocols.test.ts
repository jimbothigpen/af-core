import { describe, expect, it } from 'vitest';
import { createActor } from '../../src/auth/actor.js';
import { createServiceProtocols } from '../../src/agent/serviceProtocols.js';

describe('createServiceProtocols', () => {
  const send = (body: unknown) =>
    new Request('http://svc.test/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('reports a plain failure with status and no upstream body when chat returns an empty or HTML error', async () => {
    const cases: Array<{ name: string; upstream: () => Response; forbiddenText?: string }> = [
      {
        name: 'empty body',
        upstream: () => new Response('', { status: 502 }),
      },
      {
        name: 'HTML body',
        upstream: () =>
          new Response('<html><body><h1>502 Bad Gateway</h1><p>upstream secret</p></body></html>', {
            status: 502,
            headers: { 'content-type': 'text/html' },
          }),
        forbiddenText: 'upstream secret',
      },
    ];

    for (const { upstream, forbiddenText } of cases) {
      const { chatCompletions } = createServiceProtocols({
        service: 'wiki',
        authorize: () => createActor({ subject: 'u1', roles: ['user'] }),
        env: {},
        chat: async () => upstream(),
      });

      const response = await chatCompletions(
        send({ model: 'wiki-assistant', messages: [{ role: 'user', content: 'Hello' }] }),
      );
      expect(response.status).toBe(502);
      const body = (await response.json()) as { error?: { message?: string; code?: string } };
      const serialized = JSON.stringify(body);
      expect(serialized).toContain('502');
      if (forbiddenText) {
        expect(serialized).not.toContain(forbiddenText);
        expect(serialized).not.toContain('<html>');
      }
    }
  });
});
