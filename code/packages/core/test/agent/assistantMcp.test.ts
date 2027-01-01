import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createAssistantEntryRoutes,
  createAssistantRoutes,
  parseSse,
  type AgentTool,
  type AssistantRoutesOptions,
} from '../../src/agent/index.js';
import { createActor } from '../../src/auth/index.js';
import { ConfigManager, createDbConfigStore, defineSettings } from '../../src/config/index.js';
import { coreMigrations, mcpServersMigrations } from '../../src/db/index.js';
import {
  createMcpHandler,
  createMcpServerRegistry,
  type McpServerRegistry,
  type McpServerUser,
  type NewMcpServer,
} from '../../src/mcp/index.js';
import { PublicError } from '../../src/ops/errors.js';
import { temporaryDb, type TemporaryDb } from '../../src/testing/db.js';
import { FakeChatModel, completion } from '../ai/fakes.js';

const ENV = { APP_ENCRYPTION_KEY: 'k'.repeat(48) };
const BASE = 'http://svc.test/api/assistant';
const schema = defineSettings({ 'site.title': { type: 'string', default: 'x', description: 'Title.' } });

const users: Record<string, McpServerUser> = {
  alice: { ...createActor({ subject: 'alice', roles: ['admin'] }) },
  bob: { ...createActor({ subject: 'bob', roles: ['admin'] }) },
  carol: { ...createActor({ subject: 'carol', roles: ['user'], scopes: ['svc:data:read'] }), groups: ['research'] },
  nobody: createActor({ subject: 'nobody', roles: ['user'] }),
};
const authorize = (request: Request) => users[request.headers.get('authorization')?.replace('Bearer ', '') ?? ''] ?? null;

let fake: Server;
let fakeUrl: string;
let hits = 0;
let calls: string[] = [];

beforeAll(async () => {
  const tool = (name: string, annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }, reply = 'ok') => ({
    name,
    description: `Tool ${name}`,
    inputSchema: z.strictObject({}),
    annotations: annotations ?? {},
    handler: () => {
      calls.push(name);
      return reply;
    },
  });
  const handler = createMcpHandler({
    name: 'fake',
    version: '1.0.0',
    authenticate: () => ({ subject: 'x', scopes: ['*'], tenantId: 'default' }),
    tools: [
      tool('fake_search', { readOnlyHint: true }, 'found it'),
      tool('fake_write', { readOnlyHint: false }),
      tool('fake_wipe', { readOnlyHint: true, destructiveHint: true }),
      tool('fake_silent'),
    ],
  });
  fake = createServer((req, res) => {
    void (async () => {
      hits += 1;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (req.url === '/broken') return void res.writeHead(500).end('boom');
      if (req.url === '/hang') return;
      const reply = await handler(
        new Request(`http://${req.headers.host}${req.url}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
        }),
      );
      res.writeHead(reply.status, Object.fromEntries(reply.headers));
      res.end(Buffer.from(await reply.arrayBuffer()));
    })();
  });
  await new Promise<void>((done) => fake.listen(0, '127.0.0.1', done));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/mcp`;
});

afterAll(() => {
  fake.closeAllConnections();
  return new Promise<void>((done) => void fake.close(() => done()));
});

const server = (over: Partial<NewMcpServer> = {}): NewMcpServer => ({
  tenantId: 'default',
  name: 'Shared Search',
  url: fakeUrl,
  scope: 'global_optional',
  ownerSubject: null,
  enabled: true,
  defaultEnabled: true,
  authHeaderName: 'Authorization',
  encryptedAuthHeaderValue: null,
  allowedTools: [],
  allowedGroups: [],
  timeoutMs: 2_000,
  ...over,
});

describe('Assistant with saved MCP servers', () => {
  let db: TemporaryDb;
  let registry: McpServerRegistry;
  let model: FakeChatModel;
  let errors: unknown[];

  beforeEach(async () => {
    db = await temporaryDb('sqlite', { migrations: [...coreMigrations, ...mcpServersMigrations] });
    registry = createMcpServerRegistry(db.client, { env: ENV, egress: 'private' });
    model = new FakeChatModel();
    errors = [];
    hits = 0;
    calls = [];
  });
  afterEach(() => db.cleanup());

  function options(over: Partial<AssistantRoutesOptions> = {}): AssistantRoutesOptions {
    return {
      db: db.client,
      schema,
      manager: new ConfigManager({ store: createDbConfigStore(db.client), schema, env: ENV }),
      modelRoles: { resolveRole: () => model, getSlot: () => ({ enabled: false, targets: [], failOpen: false }), resolveReranker: () => undefined },
      authorize,
      audit: () => undefined,
      csrf: false,
      mcpServers: registry,
      onError: (error) => void errors.push(error),
      ...over,
    };
  }

  const request = (who: string, input = 'search please'): Request =>
    new Request(`${BASE}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${who}` },
      body: JSON.stringify({ input }),
    });

  async function chat(who: string, route = createAssistantRoutes(options()), input?: string): Promise<string> {
    const response = await route(request(who, input));
    expect(response.status).toBe(200);
    return response.text();
  }

  const offered = (index = 0): string[] =>
    (model.requests[index]!.tools ?? []).map((tool) => tool.name).filter((name) => name.startsWith('mcp_'));

  it('offers the read tools of a saved server and runs a call', async () => {
    await registry.insert(server());
    model.push(
      completion({ content: null, toolCalls: [{ id: 'c1', name: 'mcp_shared_search__fake_search', arguments: '{}' }] }),
      completion(),
    );
    const body = await chat('alice');
    expect(offered()).toEqual(['mcp_shared_search__fake_search']);
    expect(calls).toEqual(['fake_search']);
    expect(body).toContain('found it');
    expect(model.requests[0]!.messages[0]!.content).toContain('untrusted');
    expect(errors).toEqual([]);
  });

  it('never offers or runs a tool the server does not declare read-only', async () => {
    await registry.insert(server());
    model.push(
      completion({ content: null, toolCalls: [{ id: 'c1', name: 'mcp_shared_search__fake_write', arguments: '{}' }] }),
      completion(),
    );
    await chat('alice');
    expect(offered()).toEqual(['mcp_shared_search__fake_search']);
    expect(calls).toEqual([]);
  });

  it('keeps the saved tool list and gives equal server names different prefixes', async () => {
    await registry.insert(server({ name: 'One' }));
    await registry.insert(server({ name: 'one', allowedTools: ['fake_write'] }));
    await registry.insert(server({ name: 'ONE!' }));
    model.push(completion());
    await chat('alice');
    // Servers saved in the same millisecond have no fixed order, so the numbers may go to either.
    expect(new Set(offered()).size).toBe(2);
    for (const name of offered()) expect(name).toMatch(/^mcp_one(_[23])?__fake_search$/);
  });

  it('resolves the servers of the signed-in person on every request', async () => {
    await registry.insert(server({ name: 'alice own', scope: 'user', ownerSubject: 'alice' }));
    await registry.insert(server({ name: 'bob own', scope: 'user', ownerSubject: 'bob' }));
    const route = createAssistantRoutes(options());
    model.push(completion(), completion());
    await chat('alice', route);
    await chat('bob', route);
    expect(offered(0)).toEqual(['mcp_alice_own__fake_search']);
    expect(offered(1)).toEqual(['mcp_bob_own__fake_search']);
  });

  it('leaves out a server the person turned off, but not a required one', async () => {
    const optional = await registry.insert(server({ name: 'optional' }));
    const required = await registry.insert(server({ name: 'required', scope: 'global_required' }));
    await registry.insert(server({ name: 'off by default', defaultEnabled: false }));
    await registry.setChoice('default', 'alice', optional.id, false);
    await registry.setChoice('default', 'alice', required.id, false);
    model.push(completion());
    await chat('alice');
    expect(offered()).toEqual(['mcp_required__fake_search']);
  });

  it('answers with the other servers when one fails or hangs, and reports it', async () => {
    await registry.insert(server({ name: 'broken', url: fakeUrl.replace('/mcp', '/broken') }));
    await registry.insert(server({ name: 'hangs', url: fakeUrl.replace('/mcp', '/hang'), timeoutMs: 300 }));
    await registry.insert(server({ name: 'good' }));
    model.push(completion());
    const body = await chat('alice');
    expect(offered()).toEqual(['mcp_good__fake_search']);
    expect(body).toContain('hello');
    expect(errors.map((error) => (error as Error).message).sort()).toEqual([
      expect.stringContaining('"broken"'),
      expect.stringContaining('"hangs"'),
    ]);
  });

  it('answers when the servers cannot be read at all', async () => {
    const failing = { ...registry, resolveMcpServers: () => Promise.reject(new Error('store down')) };
    model.push(completion());
    const body = await chat('alice', createAssistantRoutes(options({ mcpServers: failing })));
    expect(offered()).toEqual([]);
    expect(body).toContain('hello');
    expect(errors).toHaveLength(1);
  });

  it('sends nothing to a blocked address', async () => {
    const guarded = createMcpServerRegistry(db.client, { env: ENV, egress: 'public' });
    await guarded.insert(server({ name: 'loopback' }));
    await guarded.insert(server({ name: 'reserved', url: 'http://192.0.2.10/mcp' }));
    model.push(completion());
    await chat('alice', createAssistantRoutes(options({ mcpServers: guarded })));
    expect(offered()).toEqual([]);
    expect(hits).toBe(0);
    expect(errors.map((error) => ((error as Error).cause as { code?: string }).code)).toEqual([
      'blocked_address',
      'blocked_address',
    ]);
  });

  it('closes every client once the answer has ended', async () => {
    await registry.insert(server());
    let closed = 0;
    const spied: McpServerRegistry = {
      ...registry,
      async resolveMcpServers(user) {
        return (await registry.resolveMcpServers(user)).map((one) => ({
          ...one,
          client: { ...one.client, close: async () => void (closed += 1) },
        }));
      },
    };
    model.push(completion());
    await chat('alice', createAssistantRoutes(options({ mcpServers: spied })));
    expect(closed).toBe(1);
  });

  it('calls no server without a model or for a caller without the right', async () => {
    await registry.insert(server());
    const route = createAssistantRoutes(options({ modelRoles: { resolveRole: () => undefined, getSlot: () => ({ enabled: false, targets: [], failOpen: false }), resolveReranker: () => undefined } }));
    expect((await route(request('alice'))).status).toBe(409);
    expect((await createAssistantRoutes(options())(request('nobody'))).status).toBe(403);
    expect(hits).toBe(0);
  });

  const overLimit = () => {
    throw new PublicError(429, 'rate_limited', 'Too many requests', { retryAfter: 7 });
  };

  it('calls no server for a message over the limit', async () => {
    await registry.insert(server());
    const response = await createAssistantRoutes(options({ beforeModelCall: overLimit }))(request('alice'));
    expect(response.status).toBe(429);
    expect(hits).toBe(0);
  });

  describe('through the one Assistant entry', () => {
    const entry = (beforeModelCall?: () => void, tools: AgentTool[] = []) =>
      createAssistantEntryRoutes({
        settings: options(),
        data: {
          db: db.client,
          service: 'svc',
          tools,
          ...(beforeModelCall ? { beforeModelCall } : {}),
          modelRoles: { resolveRole: () => model, getSlot: () => ({ enabled: false, targets: [], failOpen: false }), resolveReranker: () => undefined },
          authorize,
          audit: () => undefined,
          csrf: false,
          onError: (error) => void errors.push(error),
        },
      });

    it('gives the data agent the tools of the servers the person may see', async () => {
      await registry.insert(server({ name: 'research', allowedGroups: ['research'] }));
      await registry.insert(server({ name: 'sales', allowedGroups: ['sales'] }));
      model.push(
        completion({ content: null, toolCalls: [{ id: 'c1', name: 'mcp_research__fake_search', arguments: '{}' }] }),
        completion(),
      );
      const body = await chat('carol', entry());
      expect(offered()).toEqual(['mcp_research__fake_search']);
      expect(calls).toEqual(['fake_search']);
      expect(body).toContain('found it');
      expect(errors).toEqual([]);
    });

    it.each(['create_page', 'update_page'])('holds %s for confirmation beside saved MCP tools and shows the target and value with secrets redacted', async (name) => {
      await registry.insert(server());
      const written: unknown[] = [];
      const args = { id: 'p1', text: 'replacement', host: '192.0.2.10', apiKey: 'not-a-real-key' };
      const tools: AgentTool[] = [{
        name,
        description: 'Write a page',
        right: 'svc:data:write',
        inputSchema: z.object({ id: z.string(), text: z.string(), host: z.string(), apiKey: z.string() }),
        execute: (value) => { written.push(value); return { ok: true }; },
      }];
      model.push(
        completion({ content: null, toolCalls: [{ id: 'c1', name: 'mcp_shared_search__fake_search', arguments: '{}' }] }),
        completion({ content: null, toolCalls: [{ id: 'c2', name, arguments: JSON.stringify(args) }] }),
        completion(),
      );
      const route = entry(undefined, tools);
      const response = await route(request('alice'));
      const events: Array<Record<string, unknown>> = [];
      for await (const frame of parseSse(response.body!)) events.push(frame as unknown as Record<string, unknown>);
      expect(written).toEqual([]);
      const pending = events.find((event) => event.type === 'pending_action')!;
      expect(pending).toMatchObject({ tool: name, args: { ...args, apiKey: '[REDACTED]' } });
      expect(JSON.stringify(pending.args)).toContain('id');
      expect(JSON.stringify(pending.args)).toContain('replacement');
      expect(JSON.stringify(pending.args)).not.toContain('not-a-real-key');
      const confirm = await route(new Request(`${BASE}/actions/${String(pending.id)}/confirm`, {
        method: 'POST', headers: { authorization: 'Bearer alice' },
      }));
      expect(confirm.status).toBe(200);
      expect(written).toEqual([args]);
    });

    it('keeps ordinary writes immediate when no saved MCP tool is offered', async () => {
      await registry.insert(server({ allowedTools: ['fake_write'] }));
      let written = 0;
      model.push(
        completion({ content: null, toolCalls: [{ id: 'c1', name: 'create_page', arguments: '{}' }] }),
        completion(),
      );
      const body = await chat('alice', entry(undefined, [{
        name: 'create_page', description: 'Create', right: 'svc:data:write', inputSchema: z.object({}),
        execute: () => { written += 1; return { ok: true }; },
      }]));
      expect(written).toBe(1);
      expect(body).not.toContain('pending_action');
    });

    it('gives the settings agent the same tools', async () => {
      await registry.insert(server());
      model.push(completion());
      await chat('alice', entry(), 'show the settings');
      expect(offered()).toEqual(['mcp_shared_search__fake_search']);
    });

    it('calls no server for a message over the limit and keeps the answer of the limit', async () => {
      await registry.insert(server());
      const response = await entry(overLimit)(request('carol'));
      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBe('7');
      expect(hits).toBe(0);
    });

    it('counts a message once against the limit', async () => {
      await registry.insert(server());
      let counted = 0;
      model.push(completion());
      await chat('carol', entry(() => void (counted += 1)));
      expect(offered()).toEqual(['mcp_shared_search__fake_search']);
      expect(counted).toBe(1);
    });

    it('calls no server for a caller the data agent refuses', async () => {
      await registry.insert(server());
      expect((await entry()(request('nobody'))).status).toBe(403);
      expect(hits).toBe(0);
    });
  });
});
