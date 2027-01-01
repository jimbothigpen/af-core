import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createAssistantEntryRoutes,
  createAssistantHandlers,
  createAssistantRoutes,
  createDataAgent,
  createDataAgentHandlers,
  createDataAgentRoutes,
  createSettingsAgent,
  piiGuardFromRoles,
} from '../../src/agent/index.js';
import { handleDataAgentChat } from '../../src/agent/dataAgentRoutes.js';
import type { ChatModel, ChatRequest } from '../../src/ai/index.js';
import { createActor } from '../../src/auth/index.js';
import { createDbClient, runAdvisoryMigrations, type DbClient } from '../../src/db/index.js';

const EMAIL = 'jane.doe@example.com';
const ADDRESS = '192.0.2.7';

const knowledge = [
  { name: 'contacts', description: 'Who to ask', body: `Ask ${EMAIL} about the wiki.` },
  { name: 'pages', description: 'Pages', body: 'How pages work.' },
];

describe('PII guard of the agent entry points', () => {
  let db: DbClient;
  let guarded: string[];
  let guardDown: boolean;
  let asked: ChatRequest[];
  let reranked: Array<{ query: string; documents: string[] }>;

  beforeEach(async () => {
    db = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {} });
    await runAdvisoryMigrations(db);
    guarded = [];
    guardDown = false;
    asked = [];
    reranked = [];
  });

  afterEach(async () => {
    await db.close();
  });

  const guard: ChatModel = {
    model: 'guard-model',
    async complete(request) {
      const text = String(request.messages[1]!.content);
      guarded.push(text);
      if (guardDown) throw new Error('guard down');
      const redactedText = text.replaceAll(EMAIL, '[EMAIL_1]').replaceAll(ADDRESS, '[IP_1]');
      const content = JSON.stringify({ redactedText, hadPii: redactedText !== text, entityTypes: [] });
      return { content, toolCalls: [], finishReason: 'stop', model: 'guard-model' };
    },
  };

  const agentModel: ChatModel = {
    model: 'agent-model',
    async complete(request) {
      asked.push(request);
      return { content: 'ok', toolCalls: [], finishReason: 'stop', model: 'agent-model' };
    },
  };

  const roles = (failOpen = false) => ({
    resolveRole: (role: string) => (role === 'pii_guard' ? guard : agentModel),
    getSlot: (role: string) => ({
      enabled: true,
      targets: role === 'pii_guard' ? [{ modelKey: 'guard-model' }] : [],
      failOpen,
    }),
    resolveReranker: () => ({
      async rerank(request: { query: string; documents: readonly string[] }) {
        reranked.push({ query: request.query, documents: [...request.documents] });
        const results = request.documents.map((document, index) => ({ index, document, score: index })).reverse();
        return { results, reranked: true, skipped: false, failOpen: false };
      },
    }),
  });

  const shared = () => ({
    db,
    service: 'wiki',
    authorize: () => createActor({ subject: 'u1', roles: ['admin'] }),
    audit: () => undefined,
    csrf: false as const,
    onError: () => undefined,
  });
  const dataOptions = (modelRoles: unknown) => ({
    ...shared(),
    tools: [],
    knowledge,
    modelRoles: modelRoles as ReturnType<typeof roles>,
  });
  const settingsOptions = (modelRoles: unknown) => ({
    ...shared(),
    schema: { keys: [] } as never,
    manager: {} as never,
    modelRoles: modelRoles as ReturnType<typeof roles>,
  });

  const ask = (path: string, input: string): Request =>
    new Request(`http://svc.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input }),
    });

  const message = `Find the page of ${EMAIL} on ${ADDRESS}`;
  const masked = 'Find the page of [EMAIL_1] on [IP_1]';

  const expectNothingUnmasked = (): void => {
    const sent = JSON.stringify(reranked);
    expect(sent).not.toContain(EMAIL);
    expect(sent).not.toContain(ADDRESS);
  };

  it.each([
    ['createDataAgentRoutes', '/api/data-agent/chat', () => createDataAgentRoutes(dataOptions(roles()))],
    [
      'createAssistantEntryRoutes',
      '/api/assistant/chat',
      () => createAssistantEntryRoutes({ settings: settingsOptions(roles()), data: dataOptions(roles()) }),
    ],
  ])('%s gives the reranker the masked message and knowledge', async (_name, path, routes) => {
    const response = await routes()(ask(path, message));
    expect(response.status).toBe(200);
    await response.text();
    expect(reranked).toHaveLength(1);
    expect(reranked[0]!.query).toBe(masked);
    expect(reranked[0]!.documents.join('\n')).toContain('Ask [EMAIL_1] about the wiki.');
    expectNothingUnmasked();
    expect(JSON.stringify(asked)).not.toContain(EMAIL);
    // The run reuses what the guard said for the reranker.
    expect(guarded).toEqual([message]);
  });

  it('hides in the query a value the guard found in an earlier turn', async () => {
    const short = 'jane.doe';
    const known = guard.complete;
    guard.complete = async (request) => {
      const text = String(request.messages[1]!.content);
      if (text !== `My login is ${short}`) return known(request);
      const content = JSON.stringify({ redactedText: 'My login is [USERNAME_1]', hadPii: true });
      return { content, toolCalls: [], finishReason: 'stop', model: 'guard-model' };
    };
    try {
      const response = await handleDataAgentChat(ask('/chat', `Which page did ${short} write?`), dataOptions(roles()), [
        { role: 'user', content: `My login is ${short}` },
      ]);
      await response.text();
      expect(reranked).toHaveLength(1);
      expect(reranked[0]!.query).toBe('Which page did [USERNAME_1] write?');
    } finally {
      guard.complete = known;
    }
  });

  it('sends nothing to the reranker when the guard fails and failOpen is false', async () => {
    guardDown = true;
    const response = await createDataAgentRoutes(dataOptions(roles()))(ask('/api/data-agent/chat', message));
    const body = await response.text();
    expect(body).toContain('"type":"error"');
    expect(reranked).toEqual([]);
    expect(asked).toEqual([]);
  });

  const entryPoints: Array<[string, (modelRoles: unknown) => unknown]> = [
    ['createDataAgent', (r) => createDataAgent({ service: 'wiki', tools: [], actor: {}, modelRoles: r as never })],
    ['createSettingsAgent', (r) => createSettingsAgent(settingsOptions(r))],
    ['createAssistantHandlers', (r) => createAssistantHandlers(settingsOptions(r))],
    ['createAssistantRoutes', (r) => createAssistantRoutes(settingsOptions(r))],
    ['createDataAgentHandlers', (r) => createDataAgentHandlers(dataOptions(r))],
    ['createDataAgentRoutes', (r) => createDataAgentRoutes(dataOptions(r))],
    [
      'createAssistantEntryRoutes (settings)',
      (r) => createAssistantEntryRoutes({ settings: settingsOptions(r), data: dataOptions(roles()) }),
    ],
    [
      'createAssistantEntryRoutes (data)',
      (r) => createAssistantEntryRoutes({ settings: settingsOptions(roles()), data: dataOptions(r) }),
    ],
    ['piiGuardFromRoles', (r) => piiGuardFromRoles(r as never)],
  ];

  it.each(entryPoints)('%s refuses model roles without getSlot', (_name, create) => {
    const resolveRoleOnly = { resolveRole: roles().resolveRole, resolveReranker: roles().resolveReranker };
    expect(() => create(resolveRoleOnly)).toThrow(TypeError);
    expect(() => create(resolveRoleOnly)).toThrow(/getSlot/);
  });

  it.each(entryPoints.filter(([name]) => /DataAgent(Handlers|Routes)|\(data\)/.test(name)))(
    '%s refuses model roles without resolveReranker',
    (_name, create) => {
      const { resolveRole, getSlot } = roles();
      expect(() => create({ resolveRole, getSlot })).toThrow(/resolveReranker/);
    },
  );
});
