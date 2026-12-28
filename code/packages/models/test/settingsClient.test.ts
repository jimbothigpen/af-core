/** The shared Providers and Models pages against the real route handlers. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defineModelRoles } from '@agent-fabric/core/ai';
import { createActor, createInMemoryAuditStore } from '@agent-fabric/core/auth';
import { ConfigManager, createDbConfigStore } from '@agent-fabric/core/config';
import { coreMigrations, createDbClient, runAdvisoryMigrations, type DbClient } from '@agent-fabric/core/db';
import { modelRolesApi, providersApi } from '@agent-fabric/core/ui';
import {
  ModelRegistry,
  createConfigManagerProviderStore,
  createModelRoleRoutes,
  createProviderRoutes,
} from '../src/index.js';

let fake: ReturnType<typeof createServer>;
let baseURL: string;
let db: DbClient;

beforeAll(async () => {
  fake = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/v1/chat/completions') {
      response.end(JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }] }));
    } else if (request.url === '/v1/embeddings') {
      response.writeHead(500).end('{}');
    } else {
      response.end(JSON.stringify({ data: [{ id: 'fake-chat' }] }));
    }
  });
  await new Promise<void>((done) => fake.listen(0, '127.0.0.1', done));
  baseURL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`;
  db = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' });
  await runAdvisoryMigrations(db, { lockKey: 'settings-client-test', migrations: coreMigrations });
  const manager = new ConfigManager({ store: createDbConfigStore(db), env: {}, encryption: { allowInsecureDevKey: true } });
  await manager.load();
  const registry = new ModelRegistry(createConfigManagerProviderStore(manager));
  const roles = defineModelRoles('demo', { env: {}, settings: manager });
  const authorize = () => createActor({ subject: 'admin', roles: ['admin'] });
  const audit = createInMemoryAuditStore();
  const providerRoutes = createProviderRoutes({ registry, authorize, audit });
  const roleRoutes = createModelRoleRoutes({ roles, registry, authorize, audit });
  const realFetch = globalThis.fetch;
  // The pages call relative addresses; those go to the handlers, the rest to the network.
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    if (typeof input !== 'string' || !input.startsWith('/')) return realFetch(input, init);
    const request = new Request(`http://localhost${input}`, init);
    return Promise.resolve(input.startsWith('/api/providers') ? providerRoutes(request) : roleRoutes(request));
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  fake.closeAllConnections();
  fake.close();
  await db.close();
});

describe('the shared settings pages and the model addresses', () => {
  it('adds a provider with the fields the server names, lists it and tests a role', async () => {
    const api = providersApi();
    expect(await api.list()).toEqual([]);
    const openai = (await api.types!()).find((type) => type.key === 'openai')!;
    expect(openai.fields.keys).toEqual(expect.arrayContaining(['apiKey', 'baseURL']));
    await api.create({ type: 'openai', name: 'Fake', config: { apiKey: 'fake-key', baseURL } });
    const [provider] = await api.list();
    expect(provider).toMatchObject({ name: 'Fake', type: 'openai' });

    const slot = (modelKey: string) => ({ enabled: true, targets: [{ providerId: provider!.id, modelKey }], failOpen: false });
    const roles = modelRolesApi();
    expect(await roles.test('agent', slot('fake-chat'))).toMatchObject({ ok: true });
    const failed = await roles.test('embedding', slot('fake-embed'));
    expect(failed.ok).toBe(false);
    expect(failed.message).toMatch(/\S/);
  });
});
