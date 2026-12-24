import { vi, type Mock } from 'vitest';
import {
  createModelSettingsHandlers,
  createSecretsPort,
  type ModelSettingsHandlers,
  type ModelSettingsOptions,
  type ModelSettingsRegistry,
  type ProviderRecord,
} from '../../src/http/index.js';
import type { UIConfigField } from '../../src/types.js';

// Joined so that the scrub check does not read a fixture as a credential.
export const KEY = ['sk', 'test', '0123456789abcdefWXYZ'].join('-');

export const field = (key: string, type: 'string' | 'password' = 'string'): UIConfigField => ({
  type,
  name: key,
  key,
  required: false,
  description: key,
  scope: 'server',
});

export function fakeRegistry(seed: ProviderRecord[] = []) {
  const store = new Map(seed.map((p) => [p.id, structuredClone(p)]));
  let next = 1;
  const registry = {
    getActiveProviders: vi.fn(async () => [...store.values()].map((p) => structuredClone(p))),
    addProvider: vi.fn(async (type: string, name: string, config: Record<string, any>) => {
      const record = { id: `new-${next++}`, type, name, config, chatModels: [], embeddingModels: [] };
      store.set(record.id, structuredClone(record));
      return record;
    }),
    updateProvider: vi.fn(async (id: string, name: string, config: Record<string, any>) => {
      const record = { ...store.get(id)!, name, config };
      store.set(id, structuredClone(record));
      return record;
    }),
    removeProvider: vi.fn(async (id: string) => {
      store.delete(id);
    }),
    addProviderModel: vi.fn(async (id: string, type: 'chat' | 'embedding', model: { key: string; name: string }) => {
      store.get(id)![type === 'chat' ? 'chatModels' : 'embeddingModels'].push(model);
      return model;
    }),
    removeProviderModel: vi.fn(async (id: string, type: 'chat' | 'embedding', key: string) => {
      const p = store.get(id)!;
      const list = type === 'chat' ? 'chatModels' : 'embeddingModels';
      p[list] = p[list].filter((m) => m.key !== key);
    }),
  } satisfies ModelSettingsRegistry;
  return { registry, store };
}

export const openaiRecord = (config: Record<string, any> = {}): ProviderRecord => ({
  id: 'p1',
  type: 'openai',
  name: 'Gateway',
  config: { apiKey: KEY, baseURL: 'https://llm.example.test/v1', ...config },
  chatModels: [{ key: 'm1', name: 'Model 1' }],
  embeddingModels: [],
});

export const admin = { ok: true, isAdmin: true, userId: 'u1', tenantId: 't1' };

export interface Setup {
  handlers: ModelSettingsHandlers;
  registry: ReturnType<typeof fakeRegistry>['registry'];
  store: Map<string, ProviderRecord>;
  audit: Mock<ModelSettingsOptions['audit']>;
}

export function setup(seed: ProviderRecord[] = [openaiRecord()], overrides: Partial<ModelSettingsOptions> = {}): Setup {
  const { registry, store } = fakeRegistry(seed);
  const audit = vi.fn<ModelSettingsOptions['audit']>();
  const handlers = createModelSettingsHandlers({
    registry,
    secrets: createSecretsPort(),
    auth: () => admin,
    audit,
    ...overrides,
  });
  return { handlers, registry, store, audit };
}

export function req(method: string, path: string, body?: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

export const params = (id: string) => ({ params: Promise.resolve({ id }) });
