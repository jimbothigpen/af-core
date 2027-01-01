/** Placeholders for the model, real values for tools and the reply. */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createAgentRunner, piiGuardFromRoles, type AgentRunnerConfig } from '../../src/agent/index.js';
import {
  createPiiRestorer,
  defineModelRoles,
  piiRestoreMapping,
  PiiUnavailableError,
  type ChatMessage,
  type ChatModel,
  type ChatRequest,
} from '../../src/ai/index.js';

const JANE = 'jane.doe@example.com';
const JOHN = 'john.roe@example.com';

const reply = (content: string | null, toolCalls: Array<{ id: string; name: string; arguments: string }> = []) => ({
  model: 'fake',
  content,
  toolCalls,
  finishReason: 'stop',
});

/** Redacts each e-mail address, numbering from 1 in every call, as a real guard does. */
function guardModel(redact?: (text: string) => string): ChatModel & { calls: number } {
  const guard = {
    model: 'guard',
    calls: 0,
    async complete(request: ChatRequest) {
      guard.calls += 1;
      const text = request.messages.at(-1)!.content as string;
      let n = 0;
      const redactedText = redact ? redact(text) : text.replace(/[\w.+"-]+@example\.com/g, () => `[EMAIL_${++n}]`);
      return reply(JSON.stringify({ hadPii: redactedText !== text, redactedText, entityTypes: ['EMAIL'] }));
    },
  };
  return guard;
}

function agentModel(turns: Array<(seen: ChatMessage[]) => ReturnType<typeof reply>>) {
  const requests: ChatMessage[][] = [];
  const model: ChatModel = {
    model: 'agent',
    async complete(request) {
      requests.push(structuredClone(request.messages));
      return turns[requests.length - 1]!(request.messages);
    },
  };
  return { model, requests };
}

const assignTurns = (args = '{"assignee":"[EMAIL_1]"}', answer = 'Assigned to [EMAIL_1]') => [
  () => reply(null, [{ id: 'w1', name: 'assign', arguments: args }]),
  () => reply(answer),
];

function setup(model: ChatModel, extra: Partial<AgentRunnerConfig> = {}) {
  const writes: string[] = [];
  const runner = createAgentRunner({
    modelRole: 'agent',
    resolveModel: () => model,
    tools: [
      {
        name: 'assign',
        description: 'Assign a task',
        inputSchema: z.object({ assignee: z.string() }),
        execute: ({ assignee }) => {
          writes.push(assignee);
          return `Assigned ${assignee}`;
        },
      },
    ],
    piiGuard: { model: guardModel() },
    ...extra,
  });
  return { runner, writes };
}

const ask = `Assign the task to ${JANE}`;

describe('agent runner with a PII guard', () => {
  it('shows the model placeholders and gives the tool and the reply the real values', async () => {
    const { model, requests } = agentModel(assignTurns());
    const { runner, writes } = setup(model);
    const input = [{ role: 'user' as const, content: ask }];
    const result = await runner.run({ messages: input });
    expect(input[0]!.content).toBe(ask);
    expect(JSON.stringify(requests)).not.toContain(JANE);
    expect(requests[0]!.at(-1)!.content).toBe('Assign the task to [EMAIL_1]');
    // The tool result names the person; the model sees the same placeholder again.
    expect(requests[1]!.at(-1)!.content).toBe('Assigned [EMAIL_1]');
    expect(writes).toEqual([JANE]);
    expect(result.text).toBe(`Assigned to ${JANE}`);
    expect(JSON.stringify([result.messages, result.steps])).not.toContain('[EMAIL_');
  });

  it('streams the real values', async () => {
    const { model } = agentModel(assignTurns());
    const { runner, writes } = setup(model);
    const events = [];
    for await (const event of runner.stream(ask)) events.push(event);
    expect(writes).toEqual([JANE]);
    expect(events.find((event) => event.type === 'text_delta')).toEqual({ type: 'text_delta', text: `Assigned to ${JANE}` });
    expect(events.find((event) => event.type === 'tool_call')).toMatchObject({ arguments: { assignee: JANE } });
    expect(JSON.stringify(events)).not.toContain('[EMAIL_');
  });

  it('numbers the values of all messages apart, although the guard starts at 1 each time', async () => {
    const { model, requests } = agentModel([() => reply('[EMAIL_2] then [EMAIL_1]')]);
    const { runner } = setup(model);
    const result = await runner.run({
      messages: [
        { role: 'user', content: `I am ${JANE}` },
        { role: 'assistant', content: 'Hello' },
        { role: 'user', content: `Write to ${JOHN}, copy ${JANE}` },
      ],
    });
    expect(requests[0]!.map((message) => message.content)).toEqual([
      'I am [EMAIL_1]',
      'Hello',
      'Write to [EMAIL_2], copy [EMAIL_1]',
    ]);
    expect(result.text).toBe(`${JOHN} then ${JANE}`);
  });

  it('keeps tool arguments valid JSON for a value with a quote', async () => {
    const quoted = 'jane"doe@example.com';
    const { model } = agentModel(assignTurns());
    const { runner, writes } = setup(model);
    await runner.run(`Assign the task to ${quoted}`);
    expect(writes).toEqual([quoted]);
  });

  it('leaves a placeholder the run did not create as it is', async () => {
    const { model, requests } = agentModel([() => reply('[EMAIL_1] [EMAIL_2] [PHONE_7]')]);
    const { runner } = setup(model);
    const result = await runner.run(`The text [EMAIL_1] stays; mail ${JANE}`);
    expect(requests[0]!.at(-1)!.content).toBe('The text [EMAIL_1] stays; mail [EMAIL_2]');
    expect(result.text).toBe(`[EMAIL_1] ${JANE} [PHONE_7]`);
  });

  it('keeps a held checkpoint and the audit entry free of placeholders, and resumes', async () => {
    const audit: unknown[] = [];
    const first = agentModel(assignTurns());
    const held = setup(first.model, { onAudit: (entry) => void audit.push(entry) });
    const paused = await held.runner.run(ask, { control: { afterStep: () => ({ pause: true }) } });
    expect(paused.status).toBe('paused');
    const stored = JSON.stringify(paused.checkpoint);
    expect(stored).not.toContain('[EMAIL_');
    expect(JSON.stringify(audit)).not.toMatch(/EMAIL_|example\.com/);

    const second = agentModel([() => reply('Done for [EMAIL_1]')]);
    const resumed = await setup(second.model).runner.resume(JSON.parse(stored));
    expect(JSON.stringify(second.requests)).not.toContain(JANE);
    expect(resumed.text).toBe(`Done for ${JANE}`);
  });

  const failing: Array<[string, () => ChatModel | undefined]> = [
    ['cannot be reached', () => ({ model: 'guard', complete: async () => Promise.reject(new Error(`boom ${JANE}`)) })],
    ['has no usable model', () => undefined],
    ['rewrites the text', () => guardModel(() => 'Somebody gets [EMAIL_1]')],
  ];

  it.each(failing)('refuses the run when the guard %s, without naming the value', async (_label, guard) => {
    const { model, requests } = agentModel(assignTurns());
    const logged: unknown[] = [];
    const audit: unknown[] = [];
    const errors: unknown[] = [];
    const { runner, writes } = setup(model, {
      piiGuard: { model: guard() },
      onAudit: (entry) => void audit.push(entry),
      onError: (error) => void errors.push(error),
      logger: { error: (...args: unknown[]) => void logged.push(args) },
    });
    const result = await runner.run(ask);
    expect(result.finishReason).toBe('error');
    expect(requests).toEqual([]);
    expect(writes).toEqual([]);
    expect(errors[0]).toBeInstanceOf(PiiUnavailableError);
    expect(JSON.stringify([logged, audit, errors.map(String)])).not.toContain(JANE);
  });

  it.each(failing)('passes the text on with failOpen when the guard %s', async (_label, guard) => {
    const { model, requests } = agentModel([() => reply('ok')]);
    const { runner } = setup(model, { piiGuard: { model: guard(), failOpen: true } });
    expect((await runner.run(ask)).text).toBe('ok');
    expect(requests[0]!.at(-1)!.content).toBe(ask);
  });

  it('is unchanged without a pii_guard model', async () => {
    const roles = defineModelRoles('af-test', { env: {} });
    expect(piiGuardFromRoles(roles)).toBeUndefined();
    const { model, requests } = agentModel([() => reply('[EMAIL_1]')]);
    const { runner } = setup(model, { piiGuard: () => piiGuardFromRoles(roles) });
    expect((await runner.run(ask)).text).toBe('[EMAIL_1]');
    expect(requests[0]!.at(-1)!.content).toBe(ask);
  });

  it('takes the guard and its failOpen from the role', () => {
    const guard = guardModel();
    const slot = { enabled: true, targets: [{ modelKey: 'g' }], failOpen: true };
    expect(piiGuardFromRoles({ resolveRole: () => guard, getSlot: () => slot })).toEqual({ model: guard, failOpen: true });
    expect(piiGuardFromRoles({ resolveRole: () => undefined, getSlot: () => ({ ...slot, failOpen: false }) }))
      .toEqual({ model: undefined, failOpen: false });
    // A hand-written resolver without getSlot cannot say that the role has a model of its own.
    expect(() => piiGuardFromRoles({ resolveRole: () => guard } as never)).toThrow(TypeError);
  });
});

describe('createPiiRestorer', () => {
  it('derives the mapping from the original and the redacted text', () => {
    expect(piiRestoreMapping(`Mail ${JANE} and ${JOHN}.`, 'Mail [EMAIL_1] and [EMAIL_2].'))
      .toEqual({ '[EMAIL_1]': JANE, '[EMAIL_2]': JOHN });
    // Not derivable: no text between two placeholders, or the guard changed other words.
    expect(piiRestoreMapping('Ask Jane Mary Doe', 'Ask [NAME_1] [NAME_2]')).toEqual({});
    expect(piiRestoreMapping(`Mail ${JANE}`, 'Write [EMAIL_1]')).toEqual({});
  });

  it('restores a streamed reply with a placeholder split over chunks', () => {
    const restorer = createPiiRestorer({ '[EMAIL_1]': JANE });
    const text = 'To [EMAIL_1], not [EMAIL_2] or [x] [';
    for (let size = 1; size <= text.length; size += 1) {
      const stream = restorer.stream();
      let out = '';
      for (let at = 0; at < text.length; at += size) out += stream.push(text.slice(at, at + size));
      out += stream.flush();
      expect(out).toBe(`To ${JANE}, not [EMAIL_2] or [x] [`);
    }
  });
});
