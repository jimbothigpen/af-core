/** Core's own console calls must not print the SQL or parameters of a failed query. */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { createSessionManager, createLogoutHandler } from '../../src/auth/session.js';
import { subscribeChannel } from '../../src/cache/client.js';
import { createLock } from '../../src/cache/lock.js';
import { ConfigManager, type ConfigStore } from '../../src/config/manager.js';
import { createDbClient, createDbSingleton } from '../../src/db/client.js';
import { createMcpHandler } from '../../src/mcp/server.js';
import { createSkillProvider } from '../../src/mcp/skills.js';

vi.mock('pg', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class MockPool extends Emitter {
    static last: MockPool;
    end = async () => undefined;
    constructor() {
      super();
      MockPool.last = this;
    }
  }
  return { default: { Pool: MockPool }, Pool: MockPool };
});

const SQL = 'select "id" from "sessions" where "sessions"."token_hash" = $1';
const HASH = 'f3a9c1d2e4b5a6978877665544332211';
const failed = () =>
  Object.assign(new Error(`Failed query: ${SQL}\nparams: ${HASH}`), { query: SQL, params: [HASH] });

const printed: unknown[][] = [];

beforeEach(() => {
  printed.length = 0;
  vi.spyOn(console, 'warn').mockImplementation((...args) => void printed.push(args));
  vi.spyOn(console, 'error').mockImplementation((...args) => void printed.push(args));
});
afterEach(() => vi.restoreAllMocks());

function expectClean(prefix: string): void {
  const output = printed
    .flat()
    .map((value) => (value instanceof Error ? `${value.message} ${value.stack} ${JSON.stringify(value)}` : String(value)))
    .join('\n');
  expect(output).toContain(prefix);
  expect(output).not.toContain('sessions');
  expect(output).not.toContain(HASH);
}

describe('core console output for a failed query', () => {
  it('ConfigManager background reload', async () => {
    let invalidate: ((message: string) => void) | undefined;
    let fail = false;
    const store: ConfigStore = {
      async loadAll() {
        if (fail) throw failed();
        return [];
      },
      async upsert() {},
      async remove() {},
    };
    const redis = {
      publish: vi.fn(),
      subscribe: vi.fn(async (_channel: string, cb: (message: string) => void) => {
        invalidate = cb;
        return () => {};
      }),
    };
    const manager = new ConfigManager({ store, redis, env: {} });
    await manager.load();
    const unsubscribe = await manager.subscribe();
    fail = true;
    invalidate!('{}');
    await vi.waitFor(() => expect(printed).not.toHaveLength(0));
    unsubscribe();
    expectClean('background reload failed');
  });

  it('logout session revocation', async () => {
    const sm = createSessionManager({ service: 'rsch', secret: 's'.repeat(48) });
    const cookie = sm.create({ sub: 'u1', authMethod: 'local' }).setCookie.split(';')[0]!;
    const fail = () => {
      throw failed();
    };
    const logout = createLogoutHandler({
      service: 'rsch',
      revokeSession: { sessionManager: sm, store: { findByUsername: fail, findById: fail, createUser: fail } },
    });
    const res = await logout(
      new Request('http://localhost/api/auth/logout', { method: 'POST', headers: { cookie } }),
    );
    expect(res.status).toBe(503);
    expectClean('logout session revocation failed');
  });

  it('idle pool client error', async () => {
    await createDbClient({ env: { DATABASE_URL: 'postgres://u@localhost:5432/app' } });
    const { default: mock } = (await import('pg')) as unknown as { default: { Pool: { last: EventEmitter } } };
    mock.Pool.last.emit('error', failed());
    expectClean('[db] primary pool error');
  });

  it('database close', async () => {
    const single = createDbSingleton({
      globalKey: 'console-failed-query',
      open: async () =>
        ({
          close: async () => {
            throw failed();
          },
        }) as never,
    });
    await single.connectDb();
    await single.closeDbConnections();
    expectClean('[db] close failed');
  });

  it('lost advisory lock connection', async () => {
    const connection = Object.assign(new EventEmitter(), {
      query: vi.fn(async (sql: string) => ({ rows: [{ acquired: true, token: sql.includes('xact') ? '7' : undefined }] })),
      release: vi.fn(),
    });
    const pool = { connect: async () => connection } as unknown as pg.Pool;
    const lock = createLock({ pg: pool, onStoreError: 'closed' });
    expect(await lock.acquire('k1', 60_000)).not.toBeNull();
    connection.emit('error', failed());
    expectClean('advisory lock connection lost key=');
  });

  it('redis message handler', () => {
    const client = Object.assign(new EventEmitter(), {
      subscribe: async () => 1,
      unsubscribe: async () => 1,
    });
    subscribeChannel(client as unknown as Redis, 'c1', () => {
      throw failed();
    });
    client.emit('message', 'c1', '{}');
    expectClean('redis message handler failed channel=c1');
  });

  it('MCP skill hooks and an unreadable skill', async () => {
    const body = '---\nname: ops\ndescription: Ops\n---\n# Ops';
    const provider = await createSkillProvider({
      source: {
        load: () => [
          { name: 'ops', description: 'Ops', frontmatter: 'name: ops\ndescription: Ops', size: 1, sha256: 'a'.repeat(64) },
          { name: 'broken', description: 'Broken', files: [{ path: 'references/a.md' }] },
        ],
        readFile: async (skill: string) => {
          if (skill === 'broken') throw failed();
          return body;
        },
        onRead: () => {
          throw failed();
        },
      },
    });
    const handler = createMcpHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate: () => ({ subject: 'user-1', scopes: [], authMethod: 'api_key' }),
      tools: [],
      skills: provider,
    });
    const rpc = (method: string, params: Record<string, unknown>) =>
      handler(
        new Request('http://localhost/api/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        }),
      ).then((res) => res.text());

    await rpc('resources/read', { uri: 'skill://ops/SKILL.md' });
    expectClean('MCP skill onRead hook failed');
    printed.length = 0;
    await rpc('skills/list', {});
    expectClean('skills/list omits unreadable skill "broken"');
  });

  it('MCP skill audit hook', async () => {
    const provider = await createSkillProvider({
      skills: [
        { name: 'payroll', description: 'Payroll', body: '---\nname: payroll\ndescription: Payroll\n---\n# P', scopes: ['p:read'] },
      ],
    });
    let get: ((params: { uri: string }, extra: unknown) => Promise<unknown>) | undefined;
    const server = {
      server: {
        registerCapabilities: () => {},
        setRequestHandler: (method: string, _schema: unknown, cb: typeof get) => {
          if (method === 'skills/get') get = cb;
        },
      },
      registerResource: () => {},
      registerTool: () => {},
    };
    provider.register(server as unknown as Parameters<typeof provider.register>[0], {
      scopes: [],
      onAudit: async () => {
        throw failed();
      },
    });
    await expect(get!({ uri: 'skill://payroll/SKILL.md' }, {})).rejects.toThrow('Unknown skill');
    expectClean('MCP skill audit hook failed');
  });
});
