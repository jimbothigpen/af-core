import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { apiKeyAuthToMcp, authenticateApiKey, createAfKeysClient, type ApiKeyStore } from '../../src/auth/index.js';
import { rightsContract } from '../../src/contract/index.js';
import {
  createLazyMcpGatewayHandler,
  createMcpHandler,
  createScopeMatcher,
  defaultScopeMatcher,
} from '../../src/mcp/server.js';
import { fakeAfKeys } from '../../src/testing/afKeys.js';

const keys = createScopeMatcher({ service: 'keys' });

/** held, asked, result */
const TABLE: Array<[string[], string, boolean]> = [
  // exact names
  [['keys:items:read'], 'keys:items:read', true],
  [['keys:items:read'], 'keys:items:write', false],
  [['keys:read'], 'keys:read', true],
  // <service>:* and <service>:admin
  [['keys:*'], 'keys:read', true],
  [['keys:*'], 'keys:items:write', true],
  [['keys:*'], 'keys:admin', true],
  [['keys:admin'], 'keys:read', true],
  [['keys:admin'], 'keys:items:delete', true],
  [['keys:admin'], 'keys:admin', true],
  // all
  [['*'], 'keys:items:read', true],
  [['*'], 'wiki:page:read', true],
  [['*'], 'admin', true],
  // a right of another service
  [['keys:*'], 'wiki:page:read', false],
  [['keys:admin'], 'wiki:page:read', false],
  [['keys:admin'], 'wiki:admin', false],
  [['wiki:*'], 'keys:read', false],
  [['wiki:admin'], 'keys:read', false],
  [['wiki:*'], 'wiki:page:read', false],
  [['wiki:admin'], 'wiki:page:read', false],
  [['wiki:page:read'], 'wiki:page:read', true],
  // prefix traps
  [['keys:*'], 'keys2:read', false],
  [['keys:admin'], 'keys2:read', false],
  [['keys2:*'], 'keys:read', false],
  [['keys:*'], 'keys', false],
  [['keys*'], 'keys:read', false],
  [['keys*'], 'keys2:read', false],
  [['keys:items:*'], 'keys:items:read', false],
  // empty
  [[], 'keys:read', false],
  [[''], 'keys:read', false],
  // upper case
  [['KEYS:*'], 'keys:read', false],
  [['keys:ADMIN'], 'keys:read', false],
  [['Keys:admin'], 'keys:read', false],
  [['keys:*'], 'Keys:read', false],
  [['keys:read'], 'keys:Read', false],
  // the plain word admin
  [['admin'], 'keys:read', false],
  [['admin'], 'keys:admin', false],
  [['admin'], 'admin', false],
  [['admin', 'keys:read'], 'keys:read', true],
  // a wildcard in what is asked for is only a name
  [['keys:read'], 'keys:*', false],
  [['keys:read'], '*', false],
  [['keys:*'], '*', false],
  [['keys:admin'], '*', false],
  // any held right may match
  [['wiki:page:read', 'keys:*'], 'keys:read', true],
];

describe("createScopeMatcher({ service: 'keys' })", () => {
  it.each(TABLE)('held %j asked %s -> %s', (held, asked, expected) => {
    expect(keys(held, asked)).toBe(expected);
  });

  it('reads aliases with the same rules', () => {
    const matcher = createScopeMatcher({ service: 'keys', aliases: { operator: ['keys:*'], old: ['admin'] } });
    expect(matcher(['operator'], 'keys:read')).toBe(true);
    expect(matcher(['operator'], 'wiki:page:read')).toBe(false);
    expect(matcher(['old'], 'keys:read')).toBe(false);
  });

  it('refuses a service name that is no right prefix, and adminScopes with service', () => {
    for (const service of ['', 'keys:', '*', 'Keys', 'a b']) {
      expect(() => createScopeMatcher({ service }), service).toThrow(TypeError);
    }
    expect(() => createScopeMatcher({ service: 'keys', adminScopes: ['admin'] })).toThrow(TypeError);
  });

  it('leaves defaultScopeMatcher as it was', () => {
    expect(defaultScopeMatcher(['admin'], 'keys:read')).toBe(true);
    expect(defaultScopeMatcher(['keys:*'], 'keys:read')).toBe(false);
    expect(defaultScopeMatcher(['keys:admin'], 'keys:read')).toBe(false);
  });

  it('is announced in the rights contract', () => {
    expect(rightsContract.serviceWildcards).toEqual(['*', 'admin']);
  });

  it('agrees with af-keys on what its introspection reports', async () => {
    // hasScope of af-keys (src/lib/auth-helpers.ts, src/lib/scopes.ts), for the wildcard forms of rule 6.
    const afKeys = (held: readonly string[], asked: string): boolean =>
      held.some(
        (granted) =>
          granted === '*' ||
          granted === asked ||
          (granted === 'keys:*' && asked.startsWith('keys:')) ||
          (granted === 'keys:admin' && asked.startsWith('keys:')),
      );
    const fake = fakeAfKeys();
    const store: ApiKeyStore = { findByHash: async () => undefined };
    const client = createAfKeysClient({ url: fake.url, introspectToken: fake.introspectToken, fetch: fake.fetch });
    for (const held of [['keys:*'], ['keys:admin'], ['*'], ['keys:read'], ['wiki:*'], []]) {
      const token = fake.issueKey({ scopes: held, subject: 'u' });
      const result = await authenticateApiKey(
        new Request('http://localhost', { headers: { authorization: `Bearer ${token}` } }),
        { service: 'keys', store, afKeys: client },
      );
      const auth = apiKeyAuthToMcp(result);
      if ('reject' in auth) throw new Error('rejected');
      for (const asked of ['keys:read', 'keys:admin', 'keys:items:write', 'keys2:read', 'wiki:page:read']) {
        expect(keys(auth.scopes, asked), `${held.join()} ${asked}`).toBe(afKeys(held, asked));
      }
    }
  });
});

describe('MCP handlers with { service }', () => {
  const call = async (handler: (request: Request) => Promise<Response>, name: string, args: unknown, mode = 'eager') => {
    const response = await handler(
      new Request('http://localhost/api/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-mcp-mode': mode },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
    );
    return response.text();
  };
  const tool = {
    name: 'keys_list',
    description: 'Lists keys.',
    inputSchema: z.object({}).strict(),
    scopes: ['keys:items:read'],
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    handler: () => 'listed-keys',
  };

  it.each([
    ['keys:admin', true],
    ['keys:*', true],
    ['admin', false],
    ['wiki:admin', false],
  ])('a caller holding %s', async (held, allowed) => {
    const handler = createMcpHandler({
      name: 'af-keys',
      version: '1.0.0',
      authenticate: () => ({ scopes: [held] }),
      scopeMatcher: { service: 'keys' },
      tools: [tool],
    });
    const body = await call(handler, 'keys_list', {});
    expect(body.includes('listed-keys')).toBe(allowed);
    const lazy = createLazyMcpGatewayHandler({
      name: 'af-keys',
      version: '1.0.0',
      authenticate: () => ({ scopes: [held] }),
      scopeMatcher: { service: 'keys' },
      catalog: () => [{ name: tool.name, description: tool.description, inputSchema: {}, scopes: tool.scopes }],
      dispatch: () => 'listed-keys',
    });
    const names = await call(lazy, 'mcp_call_tool', { name: 'keys_list', arguments: {} }, 'lazy');
    expect(names.includes('listed-keys')).toBe(allowed);
  });
});
