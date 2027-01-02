import { describe, expect, it, vi } from 'vitest';
import {
  A2A_INTERFACE_VERSION,
  A2A_JSONRPC_ERROR_CODES,
  A2A_PROTOCOL_VERSION,
  A2aError,
  createA2aHandler,
  createAgentCardHandler,
  validateAgentCard,
  type A2aAuditEvent,
  type A2aSkillDefinition,
} from '../../src/a2a/index.js';

function createExampleSkills(): A2aSkillDefinition[] {
  return [
    {
      id: 'echo',
      name: 'Echo Skill',
      description: 'Echoes the user text back with tenant context.',
      tags: ['echo', 'test'],
      examples: ['Echo hello world'],
      handler: (input, context) => ({
        text: `[${context.tenantId}] ${input.text}`,
      }),
    },
    {
      id: 'count',
      name: 'Count Stream Skill',
      description: 'Streams incremental chunks for a count request.',
      tags: ['stream', 'count'],
      examples: ['Count to 3'],
      handler: () => ({ text: '1, 2, 3' }),
      stream: async function* (input) {
        yield { kind: 'status', state: 'TASK_STATE_WORKING', message: `Starting: ${input.text}` };
        yield { kind: 'artifact', parts: [{ text: 'chunk-1' }], append: false, lastChunk: false };
        yield { kind: 'artifact', parts: [{ text: 'chunk-2' }], append: true, lastChunk: true };
        yield { kind: 'status', state: 'TASK_STATE_COMPLETED', final: true };
      },
    },
  ];
}

describe('@agent-fabric/core/a2a', () => {
  it('serves a valid A2A v1.0.0 Agent Card at /.well-known/agent-card.json', async () => {
    const skills = createExampleSkills();
    const cardHandler = createAgentCardHandler({
      name: 'Example Service Agent',
      description: 'A2A test agent with two skills.',
      version: '1.0.0',
      url: 'https://example.test/api/a2a',
      skills,
    });

    const postRes = await cardHandler(
      new Request('https://example.test/.well-known/agent-card.json', { method: 'POST' }),
    );
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get('allow')).toBe('GET');

    const res = await cardHandler(new Request('https://example.test/.well-known/agent-card.json'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');

    const card = await res.json();
    expect(card.name).toBe('Example Service Agent');
    expect(card.version).toBe('1.0.0');
    expect(card.supportedInterfaces).toEqual([
      {
        url: 'https://example.test/api/a2a',
        protocolBinding: 'JSONRPC',
        protocolVersion: A2A_INTERFACE_VERSION,
      },
    ]);
    expect(card.defaultInputModes).toEqual(['text/plain', 'application/json']);
    expect(card.defaultOutputModes).toEqual(['text/plain', 'application/json']);
    expect(card.capabilities).toEqual({
      streaming: true,
      pushNotifications: false,
      extendedAgentCard: false,
    });
    expect(card.skills).toHaveLength(2);
    expect(card.skills[0]).toMatchObject({
      id: 'echo',
      name: 'Echo Skill',
      tags: ['echo', 'test'],
    });

    const validation = validateAgentCard(card);
    expect(validation.valid).toBe(true);
    expect(A2A_PROTOCOL_VERSION).toBe('1.0.0');
  });

  it('answers SendMessage for a named skill with tenant and emits audit', async () => {
    const auditEvents: A2aAuditEvent[] = [];
    const handler = createA2aHandler({
      skills: createExampleSkills(),
      authorize: async () => ({
        subject: 'user-1',
        tenantId: 'tenant-acme',
        scopes: ['example:read'],
        authMethod: 'api_key',
      }),
      audit: (event) => {
        auditEvents.push(event);
      },
    });

    const res = await handler(
      new Request('https://example.test/api/a2a', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'SendMessage',
          params: {
            message: {
              messageId: 'msg-1',
              role: 'ROLE_USER',
              parts: [{ text: 'hello' }],
            },
            metadata: { skillId: 'echo' },
          },
        }),
      }),
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.jsonrpc).toBe('2.0');
    expect(body.id).toBe('req-1');
    expect(body.result.message.role).toBe('ROLE_AGENT');
    expect(body.result.message.parts).toEqual([{ text: '[tenant-acme] hello' }]);

    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]).toMatchObject({
      action: 'a2a.message.send',
      method: 'SendMessage',
      skillId: 'echo',
      subject: 'user-1',
      tenantId: 'tenant-acme',
      ok: true,
    });
  });

  it('streams SSE events for SendStreamingMessage', async () => {
    const handler = createA2aHandler({
      skills: createExampleSkills(),
      authorize: async () => ({ subject: 'user-1', tenantId: 'default' }),
      audit: vi.fn(),
    });

    const res = await handler(
      new Request('https://example.test/api/a2a', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 42,
          method: 'SendStreamingMessage',
          params: {
            message: {
              messageId: 'msg-2',
              role: 'ROLE_USER',
              parts: [{ text: 'go' }],
            },
            metadata: { skillId: 'count' },
          },
        }),
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const raw = await res.text();
    const events = raw
      .split('\n\n')
      .map((chunk) => chunk.trim())
      .filter((chunk) => chunk.startsWith('data:'))
      .map((chunk) => JSON.parse(chunk.slice(5).trim()));

    expect(events).toHaveLength(4);
    expect(events[0].id).toBe(42);
    expect(events[0].result.statusUpdate.status.state).toBe('TASK_STATE_WORKING');
    expect(events[1].result.artifactUpdate.artifact.parts).toEqual([{ text: 'chunk-1' }]);
    expect(events[2].result.artifactUpdate.append).toBe(true);
    expect(events[3].result.statusUpdate.final).toBe(true);
    expect(events[3].result.statusUpdate.status.state).toBe('TASK_STATE_COMPLETED');
  });

  it('returns JSON-RPC Method not found (-32601) for an unknown method', async () => {
    const handler = createA2aHandler({
      skills: createExampleSkills(),
      authorize: async () => ({ subject: 'user-1' }),
    });

    const res = await handler(
      new Request('https://example.test/api/a2a', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'req-unknown',
          method: 'UnknownMethod',
          params: {},
        }),
      }),
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      jsonrpc: '2.0',
      id: 'req-unknown',
      error: {
        code: A2A_JSONRPC_ERROR_CODES.METHOD_NOT_FOUND,
        message: 'Method not found: UnknownMethod',
      },
    });
  });

  it('returns JSON-RPC Parse error (-32700) for broken JSON', async () => {
    const handler = createA2aHandler({
      skills: createExampleSkills(),
      authorize: async () => ({ subject: 'user-1' }),
    });

    const res = await handler(
      new Request('https://example.test/api/a2a', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"jsonrpc":"2.0", broken',
      }),
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: A2A_JSONRPC_ERROR_CODES.PARSE_ERROR,
        message: 'Parse error',
      },
    });
  });

  it('refuses anonymous and bad-key callers before answering 400 on empty, non-JSON, or non-JSON-RPC bodies', async () => {
    const skills = createExampleSkills();
    const invalidBodies = ['', 'not json', JSON.stringify({ jsonrpc: '1.0', id: 'bad-rpc', method: 'SendMessage' })];

    const anonHandler = createA2aHandler({
      skills,
      authorize: async () => null,
    });
    for (const body of invalidBodies) {
      const res = await anonHandler(
        new Request('https://example.test/api/a2a', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        }),
      );
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toContain('Bearer');
    }

    const badKeyHandler = createA2aHandler({
      skills,
      authorize: async () => ({ allow: false, status: 403, code: 'forbidden', message: 'Invalid API key' }),
    });
    for (const body of invalidBodies) {
      const res = await badKeyHandler(
        new Request('https://example.test/api/a2a', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer bad-key' },
          body,
        }),
      );
      expect(res.status).toBe(403);
    }

    const okHandler = createA2aHandler({
      skills,
      authorize: async () => ({ subject: 'user-1' }),
    });
    const emptyRes = await okHandler(
      new Request('https://example.test/api/a2a', { method: 'POST', body: '' }),
    );
    expect(emptyRes.status).toBe(400);
    expect(await emptyRes.json()).toMatchObject({
      error: { code: A2A_JSONRPC_ERROR_CODES.PARSE_ERROR },
    });

    const nonJsonRes = await okHandler(
      new Request('https://example.test/api/a2a', { method: 'POST', body: 'not json' }),
    );
    expect(nonJsonRes.status).toBe(400);
    expect(await nonJsonRes.json()).toMatchObject({
      error: { code: A2A_JSONRPC_ERROR_CODES.PARSE_ERROR },
    });

    const nonRpcRes = await okHandler(
      new Request('https://example.test/api/a2a', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '1.0', id: 'bad-rpc', method: 'SendMessage' }),
      }),
    );
    expect(nonRpcRes.status).toBe(400);
    expect(await nonRpcRes.json()).toMatchObject({
      id: 'bad-rpc',
      error: { code: A2A_JSONRPC_ERROR_CODES.INVALID_REQUEST },
    });
  });

  it('rejects callers without right (401/403) and rejects oversized bodies (413)', async () => {
    const skills = createExampleSkills();
    skills[0] = { ...skills[0]!, scopes: ['example:write'] };

    const unauthHandler = createA2aHandler({
      skills,
      authorize: async () => null,
    });
    const unauthRes = await unauthHandler(
      new Request('https://example.test/api/a2a', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'SendMessage',
          params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hi' }] }, metadata: { skillId: 'echo' } },
        }),
      }),
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get('www-authenticate')).toContain('Bearer');

    const forbiddenHandler = createA2aHandler({
      skills,
      authorize: async () => ({ subject: 'user-2', scopes: ['example:read'] }),
    });
    const forbiddenRes = await forbiddenHandler(
      new Request('https://example.test/api/a2a', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'SendMessage',
          params: { message: { messageId: 'm2', role: 'ROLE_USER', parts: [{ text: 'hi' }] }, metadata: { skillId: 'echo' } },
        }),
      }),
    );
    expect(forbiddenRes.status).toBe(403);

    const boundedHandler = createA2aHandler({
      skills,
      authorize: async () => ({ subject: 'user-1', scopes: ['example:write'] }),
      maxBodyBytes: 64,
    });
    const largeRes = await boundedHandler(
      new Request('https://example.test/api/a2a', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'SendMessage',
          params: { message: { messageId: 'm3', role: 'ROLE_USER', parts: [{ text: 'x'.repeat(200) }] } },
        }),
      }),
    );
    expect(largeRes.status).toBe(413);
  });

  it('streams SSE events for SubscribeToTask', async () => {
    const auditEvents: A2aAuditEvent[] = [];
    const handler = createA2aHandler({
      skills: createExampleSkills(),
      authorize: async () => ({ subject: 'user-1', tenantId: 'tenant-acme' }),
      audit: (event) => {
        auditEvents.push(event);
      },
      tasks: {
        subscribeToTask: async ({ id }, context) => {
          expect(id).toBe('task-123');
          expect(context.tenantId).toBe('tenant-acme');
          return (async function* () {
            yield { kind: 'status', state: 'TASK_STATE_WORKING', message: `Resumed ${id}` };
            yield { kind: 'artifact', parts: [{ text: 'delta-1' }], append: false, lastChunk: true };
            yield { kind: 'status', state: 'TASK_STATE_COMPLETED', final: true };
          })();
        },
      },
    });

    const res = await handler(
      new Request('https://example.test/api/a2a', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'sub-1',
          method: 'SubscribeToTask',
          params: { id: 'task-123' },
        }),
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const raw = await res.text();
    const events = raw
      .split('\n\n')
      .map((chunk) => chunk.trim())
      .filter((chunk) => chunk.startsWith('data:'))
      .map((chunk) => JSON.parse(chunk.slice(5).trim()));

    expect(events).toHaveLength(3);
    expect(events[0].id).toBe('sub-1');
    expect(events[0].result.statusUpdate.taskId).toBe('task-123');
    expect(events[0].result.statusUpdate.status.state).toBe('TASK_STATE_WORKING');
    expect(events[1].result.artifactUpdate.taskId).toBe('task-123');
    expect(events[1].result.artifactUpdate.artifact.parts).toEqual([{ text: 'delta-1' }]);
    expect(events[2].result.statusUpdate.final).toBe(true);
    expect(events[2].result.statusUpdate.status.state).toBe('TASK_STATE_COMPLETED');

    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]).toMatchObject({
      action: 'a2a.task.subscribe',
      method: 'SubscribeToTask',
      subject: 'user-1',
      tenantId: 'tenant-acme',
      ok: true,
    });
  });

  it('returns TASK_NOT_FOUND when SubscribeToTask cannot find the task', async () => {
    const handler = createA2aHandler({
      skills: createExampleSkills(),
      authorize: async () => ({ subject: 'user-1' }),
      tasks: {
        subscribeToTask: async () => {
          throw new A2aError(A2A_JSONRPC_ERROR_CODES.TASK_NOT_FOUND, 'Task not found');
        },
      },
    });

    const res = await handler(
      new Request('https://example.test/api/a2a', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'sub-missing',
          method: 'SubscribeToTask',
          params: { id: 'missing-task' },
        }),
      }),
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      jsonrpc: '2.0',
      id: 'sub-missing',
      error: {
        code: A2A_JSONRPC_ERROR_CODES.TASK_NOT_FOUND,
        message: 'Task not found',
      },
    });
  });

  it('returns UNSUPPORTED_OPERATION when SubscribeToTask rejects a terminal task', async () => {
    const handler = createA2aHandler({
      skills: createExampleSkills(),
      authorize: async () => ({ subject: 'user-1' }),
      tasks: {
        subscribeToTask: async () => {
          throw new A2aError(A2A_JSONRPC_ERROR_CODES.UNSUPPORTED_OPERATION, 'Task is in a terminal state');
        },
      },
    });

    const res = await handler(
      new Request('https://example.test/api/a2a', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'sub-terminal',
          method: 'SubscribeToTask',
          params: { id: 'done-task' },
        }),
      }),
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      jsonrpc: '2.0',
      id: 'sub-terminal',
      error: {
        code: A2A_JSONRPC_ERROR_CODES.UNSUPPORTED_OPERATION,
        message: 'Task is in a terminal state',
      },
    });
  });

  it('returns UNSUPPORTED_OPERATION for SubscribeToTask when streaming is disabled', async () => {
    const handler = createA2aHandler({
      skills: createExampleSkills(),
      authorize: async () => ({ subject: 'user-1' }),
      streaming: false,
      tasks: {
        subscribeToTask: async function* () {
          yield { kind: 'status', state: 'TASK_STATE_WORKING' };
        },
      },
    });

    const res = await handler(
      new Request('https://example.test/api/a2a', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'sub-disabled',
          method: 'SubscribeToTask',
          params: { id: 'task-123' },
        }),
      }),
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      jsonrpc: '2.0',
      id: 'sub-disabled',
      error: {
        code: A2A_JSONRPC_ERROR_CODES.UNSUPPORTED_OPERATION,
        message: 'Streaming is not supported by this agent',
      },
    });
  });

  it('returns METHOD_NOT_FOUND for SubscribeToTask when subscribeToTask is omitted', async () => {
    const handler = createA2aHandler({
      skills: createExampleSkills(),
      authorize: async () => ({ subject: 'user-1' }),
    });

    const res = await handler(
      new Request('https://example.test/api/a2a', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'sub-omitted',
          method: 'SubscribeToTask',
          params: { id: 'task-123' },
        }),
      }),
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      jsonrpc: '2.0',
      id: 'sub-omitted',
      error: {
        code: A2A_JSONRPC_ERROR_CODES.METHOD_NOT_FOUND,
        message: 'Method not found: SubscribeToTask',
      },
    });
  });

  it('masks internal error messages in SSE stream and still emits audit when client cancels', async () => {
    const audits: A2aAuditEvent[] = [];
    const handler = createA2aHandler({
      skills: createExampleSkills(),
      authorize: async () => ({ subject: 'user-1' }),
      audit: (event) => {
        audits.push(event);
      },
      tasks: {
        subscribeToTask: async function* () {
          yield { kind: 'status', state: 'TASK_STATE_WORKING', message: 'working' };
          throw new Error('sensitive db connection string');
        },
      },
    });

    const res = await handler(
      new Request('https://example.test/api/a2a', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'sub-err',
          method: 'SubscribeToTask',
          params: { id: 'task-123' },
        }),
      }),
    );

    const text = await res.text();
    expect(text).not.toContain('sensitive db connection string');
    expect(text).toContain('"message":"Internal error"');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ ok: false, errorCode: A2A_JSONRPC_ERROR_CODES.INTERNAL_ERROR });

    // Cancel mid-stream: should not throw or skip audit
    const auditsCancel: A2aAuditEvent[] = [];
    let releaseSecond!: () => void;
    const secondReady = new Promise<void>((r) => {
      releaseSecond = r;
    });
    const cancelHandler = createA2aHandler({
      skills: createExampleSkills(),
      authorize: async () => ({ subject: 'user-1' }),
      audit: (event) => {
        auditsCancel.push(event);
      },
      tasks: {
        subscribeToTask: async function* () {
          yield { kind: 'status', state: 'TASK_STATE_WORKING', message: 'working' };
          await secondReady;
          yield { kind: 'status', state: 'TASK_STATE_COMPLETED', final: true };
        },
      },
    });

    const cancelRes = await cancelHandler(
      new Request('https://example.test/api/a2a', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'sub-cancel',
          method: 'SubscribeToTask',
          params: { id: 'task-123' },
        }),
      }),
    );

    const reader = cancelRes.body!.getReader();
    await reader.read();
    await reader.cancel();
    releaseSecond();
    await new Promise((r) => setTimeout(r, 20));
    expect(auditsCancel).toHaveLength(1);
    expect(auditsCancel[0]).toMatchObject({ ok: true, action: 'a2a.task.subscribe' });
  });

  it('dispatches the methods of a service and refuses core method names', async () => {
    const skills = createExampleSkills();
    const authorize = () => ({ subject: 'uma', tenantId: 'acme' });
    const handler = createA2aHandler({
      skills,
      authorize,
      methods: { 'tasks/get': (params, context) => ({ params, tenant: context.tenantId }), 'tasks/none': () => undefined },
    });
    const call = (method: string) =>
      handler(
        new Request('https://example.test/api/a2a', {
          method: 'POST',
          body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params: { id: 't1' } }),
        }),
      ).then((response) => response.json());

    expect(await call('tasks/get')).toEqual({ jsonrpc: '2.0', id: 7, result: { params: { id: 't1' }, tenant: 'acme' } });
    expect(await call('tasks/none')).toEqual({ jsonrpc: '2.0', id: 7, result: null });
    expect(await call('toString')).toMatchObject({ error: { code: A2A_JSONRPC_ERROR_CODES.METHOD_NOT_FOUND } });

    for (const name of ['SendMessage', 'SendStreamingMessage', 'SubscribeToTask']) {
      expect(() => createA2aHandler({ skills, authorize, methods: { [name]: () => null } })).toThrow(name);
    }
    expect(() =>
      createA2aHandler({
        skills,
        authorize,
        methods: { GetTask: () => null },
        tasks: { getTask: () => { throw new Error('unused'); } },
      }),
    ).toThrow('GetTask');
  });
});
