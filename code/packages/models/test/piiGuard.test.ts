import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { STANDARD_MODEL_ROLES } from '@agent-fabric/core/ai';
import { defineModelRoles } from '@agent-fabric/core/ai';
import { PiiUnavailableError, scrubPii } from '../src/piiGuard.js';
import { ModelSlotRunner, RoleCircuitBreaker, circuitKey, type RoleSlotConfig } from '../src/slotRunner.js';

const NINE_ROLES = new Set<string>(STANDARD_MODEL_ROLES.map((r) => r.key));

function createRunner(options: {
  slot?: Omit<RoleSlotConfig, 'failOpen'> & { failOpen?: boolean };
  fetchImpl?: typeof fetch;
}) {
  return new ModelSlotRunner({
    getRoleSlot: (role) => {
      if (!NINE_ROLES.has(role)) {
        throw new Error(`Unknown model role: ${role}`);
      }
      return role === 'pii_guard' ? (options.slot as RoleSlotConfig | undefined) : undefined;
    },
    resolveEndpoint: (target, defaultTimeoutMs) => ({
      baseURL: 'https://gateway.example.com/v1',
      apiKey: 'test-key',
      headers: { Authorization: 'Bearer test-key' },
      modelKey: target.modelKey,
      timeoutMs: target.timeoutMs ?? defaultTimeoutMs,
    }),
    fetchImpl: options.fetchImpl,
    enableSlotProbing: false,
  });
}

describe('scrubPii', () => {
  it.each([undefined, false, true])('passes text through when no model is configured, failOpen=%s', async (failOpen) => {
    const fetchMock = vi.fn();
    const runner = createRunner({
      slot: { enabled: true, targets: [], failOpen },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(await scrubPii('sensitive text', runner)).toEqual({
      text: 'sensitive text', redacted: false, entityTypes: [], degraded: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes text through for an unconfigured role of the standard catalogue', async () => {
    const roles = defineModelRoles('probe', { env: {} });
    const runner = createRunner({ slot: roles.getSlot('pii_guard') });

    expect(await scrubPii('sensitive text', runner)).toMatchObject({ text: 'sensitive text', degraded: false });
  });

  it('refuses when the saved role setting cannot be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const roles = defineModelRoles('probe', { env: {}, settings: { get: () => '{not json' } });
    const fetchMock = vi.fn();
    const runner = createRunner({
      slot: roles.getSlot('pii_guard'),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await expect(scrubPii('sensitive text', runner)).rejects.toThrow(PiiUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  const savedRunner = (saved: unknown, fetchImpl: typeof fetch) => {
    const roles = defineModelRoles('probe', { env: {}, settings: { get: () => JSON.stringify(saved) } });
    return createRunner({ slot: roles.getSlot('pii_guard'), fetchImpl });
  };
  const malformed: Array<[string, unknown]> = [
    ['a text', 'gateway::pii-1'],
    ['an object', { modelKey: 'pii-1' }],
    ['a number', 7],
    ['null', null],
    ['a list of texts', ['gateway::pii-1']],
    ['a list of entries without modelKey', [{ model: 'pii-1' }, { modelKey: '  ' }]],
    ['a list of null', [null]],
  ];

  it.each(malformed)('refuses when the saved targets are %s', async (_label, targets) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn();
    const runner = savedRunner({ enabled: true, targets }, fetchMock as unknown as typeof fetch);

    await expect(scrubPii('sensitive text', runner)).rejects.toThrow(PiiUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it.each(malformed)('passes degraded with saved failOpen=true when the saved targets are %s', async (_label, targets) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runner = savedRunner({ enabled: true, targets, failOpen: true }, vi.fn() as unknown as typeof fetch);

    expect(await scrubPii('sensitive text', runner)).toEqual({
      text: 'sensitive text', redacted: false, entityTypes: [], degraded: true,
    });
    warn.mockRestore();
  });

  it.each([{ enabled: true, targets: [] }, { enabled: true }, { enabled: false, targets: [] }])(
    'passes text through for the saved empty slot %j',
    async (saved) => {
      const runner = savedRunner(saved, vi.fn() as unknown as typeof fetch);

      expect(await scrubPii('sensitive text', runner)).toMatchObject({ text: 'sensitive text', degraded: false });
    },
  );

  it.each([null, 'gateway::other', { model: 'other' }])(
    'uses the valid targets of a partly valid saved list with the entry %j',
    async (invalid) => {
      const fetchMock = vi.fn(async () =>
        Response.json({ choices: [{ message: { content: '{"hadPii":false,"entityTypes":[]}' } }] }),
      );
      const runner = savedRunner(
        { enabled: true, targets: [invalid, { modelKey: 'pii-1' }] },
        fetchMock as unknown as typeof fetch,
      );

      expect(await scrubPii('sensitive text', runner)).toMatchObject({ degraded: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([undefined, false])('fails closed when all targets fail with failOpen=%s', async (failOpen) => {
    const fetchMock = vi.fn(async () => new Response('down', { status: 503 }));
    const runner = createRunner({
      slot: { enabled: true, targets: [{ modelKey: 'pii-1' }, { modelKey: 'pii-2' }], failOpen },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await expect(scrubPii('sensitive text', runner)).rejects.toThrow(PiiUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, false, true])('handles an enabled slot without usable endpoints with failOpen=%s', async (failOpen) => {
    const fetchMock = vi.fn();
    const runner = new ModelSlotRunner({
      getRoleSlot: () => ({ enabled: true, targets: [{ modelKey: 'unavailable' }], failOpen } as RoleSlotConfig),
      resolveEndpoint: () => null,
      fetchImpl: fetchMock as unknown as typeof fetch,
      enableSlotProbing: false,
    });

    if (failOpen === true) {
      expect(await scrubPii('sensitive text', runner)).toEqual({
        text: 'sensitive text', redacted: false, entityTypes: [], degraded: true,
      });
    } else {
      await expect(scrubPii('sensitive text', runner)).rejects.toThrow(PiiUnavailableError);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([undefined, false, true])('keeps a disabled slot a no-op with failOpen=%s', async (failOpen) => {
    const fetchMock = vi.fn();
    const runner = createRunner({
      slot: { enabled: false, targets: [], failOpen },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(await scrubPii('sensitive text', runner)).toEqual({
      text: 'sensitive text', redacted: false, entityTypes: [], degraded: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns immediately on empty or whitespace input without calling fetch', async () => {
    const fetchMock = vi.fn();
    const runner = createRunner({
      slot: { enabled: true, targets: [{ modelKey: 'pii-1' }], failOpen: true },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(await scrubPii('', runner)).toEqual({
      text: '',
      redacted: false,
      entityTypes: [],
      degraded: false,
    });
    expect(await scrubPii('   ', runner)).toEqual({
      text: '   ',
      redacted: false,
      entityTypes: [],
      degraded: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is a no-op when the pii_guard slot is disabled or has no targets', async () => {
    const fetchMock = vi.fn();
    const disabledRunner = createRunner({
      slot: { enabled: false, targets: [{ modelKey: 'pii-1' }], failOpen: true },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(await scrubPii('user@example.com query', disabledRunner)).toEqual({
      text: 'user@example.com query',
      redacted: false,
      entityTypes: [],
      degraded: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('redacts PII using the configured HTTP endpoint', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe('pii-guard-model');
      expect(body.response_format).toEqual({ type: 'json_object' });
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  redactedText: 'find info about [EMAIL]',
                  hadPii: true,
                  entityTypes: ['email'],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const runner = createRunner({
      slot: {
        enabled: true,
        targets: [{ modelKey: 'pii-guard-model' }],
        failOpen: false,
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const result = await scrubPii('find info about user@example.com', runner);
    expect(result).toEqual({
      text: 'find info about [EMAIL]',
      redacted: true,
      entityTypes: ['email'],
      degraded: false,
    });
  });

  it('fails open when failOpen=true and throws when failOpen=false', async () => {
    const failingFetch = vi.fn(async () => new Response('down', { status: 503 }));

    const failOpenRunner = createRunner({
      slot: { enabled: true, targets: [{ modelKey: 'pii-1' }], failOpen: true },
      fetchImpl: failingFetch as unknown as typeof fetch,
    });
    expect(await scrubPii('sensitive text', failOpenRunner)).toEqual({
      text: 'sensitive text',
      redacted: false,
      entityTypes: [],
      degraded: true,
    });

    const failClosedRunner = createRunner({
      slot: { enabled: true, targets: [{ modelKey: 'pii-1' }], failOpen: false },
      fetchImpl: failingFetch as unknown as typeof fetch,
    });
    await expect(scrubPii('sensitive text', failClosedRunner)).rejects.toThrow(
      /fail-closed/,
    );
  });

  it.each([
    ['empty object', '{}'],
    ['hadPii true without redactedText', '{"hadPii":true,"entityTypes":["email"]}'],
    ['hadPii true with empty redactedText', '{"hadPii":true,"redactedText":"","entityTypes":["email"]}'],
    ['hadPii true with whitespace redactedText', '{"hadPii":true,"redactedText":"   ","entityTypes":["email"]}'],
    ['non-boolean hadPii', '{"hadPii":"true","redactedText":"[EMAIL]"}'],
  ])(
    'rejects malformed reply (%s) under failOpen=false and degrades under failOpen=true',
    async (_label, replyContent) => {
      const fetchMock = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: replyContent } }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      );

      const failClosedRunner = createRunner({
        slot: { enabled: true, targets: [{ modelKey: 'pii-1' }], failOpen: false },
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      await expect(scrubPii('mail me: a@example.com', failClosedRunner)).rejects.toThrow(
        /fail-closed/,
      );

      const failOpenRunner = createRunner({
        slot: { enabled: true, targets: [{ modelKey: 'pii-1' }], failOpen: true },
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      expect(await scrubPii('mail me: a@example.com', failOpenRunner)).toEqual({
        text: 'mail me: a@example.com',
        redacted: false,
        entityTypes: [],
        degraded: true,
      });
    },
  );

  it('falls back to a second target when the first target returns an invalid PII guard reply', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const content =
        body.model === 'pii-bad'
          ? JSON.stringify({ hadPii: true, entityTypes: ['email'] })
          : JSON.stringify({
              hadPii: true,
              redactedText: 'mail me: [EMAIL]',
              entityTypes: ['email'],
            });
      return new Response(
        JSON.stringify({ choices: [{ message: { content } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const runner = createRunner({
      slot: {
        enabled: true,
        targets: [{ modelKey: 'pii-bad' }, { modelKey: 'pii-good' }],
        failOpen: false,
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const result = await scrubPii('mail me: a@example.com', runner);
    expect(result).toEqual({
      text: 'mail me: [EMAIL]',
      redacted: true,
      entityTypes: ['email'],
      degraded: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['exact echoed redactedText', 'mail me: a@example.com', 'mail me: a@example.com'],
    [
      'whitespace-differing echoed redactedText',
      'mail me: a@example.com\n',
      'mail me: a@example.com',
    ],
  ])(
    'rejects %s when hadPii is true under failOpen=false and degrades under failOpen=true',
    async (_label, inputText, echoedRedactedText) => {
      const fetchMock = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      hadPii: true,
                      redactedText: echoedRedactedText,
                      entityTypes: ['email'],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      );

      const failClosedRunner = createRunner({
        slot: { enabled: true, targets: [{ modelKey: 'pii-1' }], failOpen: false },
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      await expect(scrubPii(inputText, failClosedRunner)).rejects.toThrow(
        /fail-closed/,
      );

      const failOpenRunner = createRunner({
        slot: { enabled: true, targets: [{ modelKey: 'pii-1' }], failOpen: true },
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      expect(await scrubPii(inputText, failOpenRunner)).toEqual({
        text: inputText,
        redacted: false,
        entityTypes: [],
        degraded: true,
      });
    },
  );

  it('falls back to a second target when the first target echoes unchanged redactedText', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const content =
        body.model === 'pii-echo'
          ? JSON.stringify({
              hadPii: true,
              redactedText: 'mail me: a@example.com',
              entityTypes: ['email'],
            })
          : JSON.stringify({
              hadPii: true,
              redactedText: 'mail me: [EMAIL]',
              entityTypes: ['email'],
            });
      return new Response(
        JSON.stringify({ choices: [{ message: { content } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const runner = createRunner({
      slot: {
        enabled: true,
        targets: [{ modelKey: 'pii-echo' }, { modelKey: 'pii-good' }],
        failOpen: false,
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const result = await scrubPii('mail me: a@example.com\n', runner);
    expect(result).toEqual({
      text: 'mail me: [EMAIL]',
      redacted: true,
      entityTypes: ['email'],
      degraded: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('accepts hadPii=false without requiring redactedText', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ hadPii: false, entityTypes: [] }) } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const runner = createRunner({
      slot: { enabled: true, targets: [{ modelKey: 'pii-1' }], failOpen: false },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(await scrubPii('hello world', runner)).toEqual({
      text: 'hello world',
      redacted: false,
      entityTypes: [],
      degraded: false,
    });
  });

  it('uses pii_guard for lookup, target priority, and circuit-breaker events', async () => {
    const breaker = new RoleCircuitBreaker();
    breaker.recordFailure(circuitKey('pii_guard', { modelKey: 'pii-cooled' }), new Error('HTTP 500'));

    const orderedModels: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      orderedModels.push(body.model);
      if (body.model === 'pii-ready') {
        return new Response('down', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ hadPii: false, entityTypes: [] }) } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const runner = new ModelSlotRunner({
      getRoleSlot: (role) => {
        if (!NINE_ROLES.has(role)) throw new Error(`Unknown model role: ${role}`);
        return role === 'pii_guard'
          ? {
              enabled: true,
              targets: [{ modelKey: 'pii-cooled' }, { modelKey: 'pii-ready' }],
              failOpen: false,
            }
          : undefined;
      },
      resolveEndpoint: (target, defaultTimeoutMs) => ({
        baseURL: 'https://gateway.example.com/v1',
        apiKey: 'test-key',
        headers: { Authorization: 'Bearer test-key' },
        modelKey: target.modelKey,
        timeoutMs: target.timeoutMs ?? defaultTimeoutMs,
      }),
      fetchImpl: fetchMock as unknown as typeof fetch,
      circuitBreaker: breaker,
      enableSlotProbing: false,
    });

    await expect(scrubPii('hello world', runner)).rejects.toThrow(PiiUnavailableError);
    // pii-cooled is skipped because its pii_guard circuit is open; pii-ready is tried and opened.
    expect(orderedModels).toEqual(['pii-ready']);
    expect(breaker.isOpen(circuitKey('pii_guard', { modelKey: 'pii-cooled' }))).toBe(true);
    expect(breaker.isOpen(circuitKey('pii_guard', { modelKey: 'pii-ready' }))).toBe(true);
  });
});

describe('scrubPii restore mapping', () => {
  const guard = (redactedText: string) =>
    createRunner({
      slot: { enabled: true, targets: [{ modelKey: 'pii-1' }], failOpen: false },
      fetchImpl: (async () =>
        Response.json({
          choices: [{ message: { content: JSON.stringify({ hadPii: true, redactedText, entityTypes: ['EMAIL'] }) } }],
        })) as unknown as typeof fetch,
    });

  it('maps each placeholder to its value, and does not serialise it with the result', async () => {
    const result = await scrubPii('Mail jane.doe@example.com today', guard('Mail [EMAIL_1] today'));
    expect(result.mapping).toEqual({ '[EMAIL_1]': 'jane.doe@example.com' });
    expect(JSON.stringify(result)).not.toContain('jane.doe');
    expect(inspect(result)).not.toContain('jane.doe');
    expect(result).toEqual({ text: 'Mail [EMAIL_1] today', redacted: true, entityTypes: ['EMAIL'], degraded: false });
  });

  it('does not map a placeholder that the text already held', async () => {
    const result = await scrubPii('[EMAIL_1] is jane.doe@example.com', guard('[EMAIL_1] is [EMAIL_1]'));
    expect(result.mapping).toEqual({});
  });
});
