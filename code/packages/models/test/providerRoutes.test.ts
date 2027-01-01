import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createActor,
  createInMemoryAuditStore,
  type Actor,
} from '@agent-fabric/core/auth';
import {
  CONFIG_INVALIDATE_CHANNEL,
  ConfigManager,
  REDACTED,
  createDbConfigStore,
  type RedisInvalidationHook,
} from '@agent-fabric/core/config';
import {
  coreMigrations,
  createDbClient,
  runAdvisoryMigrations,
  type DbClient,
} from '@agent-fabric/core/db';
import { createOpenApiDocument } from '@agent-fabric/core/ops';
import {
  BaseModelProvider,
  MODEL_KINDS,
  ModelRegistry,
  buildProviderOpenApiRoutes,
  createConfigManagerProviderStore,
  createProviderRoutes,
  type ProviderConstructor,
  type UIConfigField,
} from '../src/index.js';

const ENCRYPTION_KEY = 'a'.repeat(64);
const SECRET_API_KEY = 'test-super-secret-test-key-123456';
const SECOND_API_KEY = 'test-updated-secret-test-key-789012';
const SECRET_REFERENCE = 'bao:secret/providers/openai#apiKey';
const OTHER_ORIGIN = 'http://192.0.2.10:8000/v1';

class PasscodeProvider extends BaseModelProvider<Record<string, any>> {
  async getDefaultModels() {
    return { chat: [], embedding: [] };
  }
  async getModelList() {
    return { chat: [], embedding: [] };
  }
  async loadChatModel(): Promise<never> {
    throw new Error('not used');
  }
  async loadEmbeddingModel(): Promise<never> {
    throw new Error('not used');
  }
  static override parseAndValidate(raw: any) {
    if (!raw || typeof raw !== 'object') {
      throw new Error('Invalid config provided. Expected object');
    }
    return { ...raw };
  }
  static override getProviderConfigFields(): UIConfigField[] {
    return [
      { type: 'string', name: 'Base URL', key: 'baseURL', required: true, description: '', scope: 'server' },
      { type: 'password', name: 'Passcode', key: 'passcode', required: false, description: '', scope: 'server' },
    ];
  }
  static override getProviderMetadata() {
    return { key: 'passcode', name: 'Passcode' };
  }
}

function createInMemoryPubSub(): {
  hookFor: () => RedisInvalidationHook;
  publishedChannels: string[];
} {
  const subscribers = new Map<string, Set<(message: string) => void>>();
  const publishedChannels: string[] = [];

  return {
    publishedChannels,
    hookFor(): RedisInvalidationHook {
      return {
        publish(channel, message) {
          publishedChannels.push(channel);
          const handlers = subscribers.get(channel);
          if (!handlers) return;
          for (const handler of handlers) {
            handler(message);
          }
        },
        subscribe(channel, handler) {
          let set = subscribers.get(channel);
          if (!set) {
            set = new Set();
            subscribers.set(channel, set);
          }
          set.add(handler);
          return () => {
            set?.delete(handler);
          };
        },
      };
    },
  };
}

function jsonReq(
  path: string,
  method: string,
  body?: unknown,
  headers?: Record<string, string>,
): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

describe('providerRoutes', () => {
  let fakeServer: Server;
  let fakeBaseUrl: string;
  let shouldFailDiscovery = false;

  beforeAll(async () => {
    fakeServer = createServer((req, res) => {
      if (shouldFailDiscovery) {
        res.statusCode = 502;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: 'bad_gateway' }));
        return;
      }
      if (req.url === '/v1/models' && req.method === 'GET') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            data: [
              { id: 'gpt-4o-mini', object: 'model' },
              { id: 'text-embedding-3-small', object: 'model' },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => {
      fakeServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = fakeServer.address() as AddressInfo;
    fakeBaseUrl = `http://127.0.0.1:${addr.port}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      fakeServer.close((err) => (err ? reject(err) : resolve()));
    });
  });

  beforeEach(() => {
    shouldFailDiscovery = false;
  });

  for (const backend of ['sqlite', 'postgres'] as const) {
    const pgUrl = process.env.TEST_DATABASE_URL?.trim();
    describe.skipIf(backend === 'postgres' && !pgUrl)(`storage (${backend})`, () => {
      let client: DbClient;
      let pgSchema: string | undefined;

      beforeEach(async () => {
        if (backend === 'postgres') {
          const pg = await import('pg');
          pgSchema = `af_models_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          const pool = new pg.default.Pool({ connectionString: pgUrl! });
          await pool.query(`CREATE SCHEMA IF NOT EXISTS "${pgSchema}"`);
          await pool.end();
          const url = new URL(pgUrl!);
          url.searchParams.set('options', `-csearch_path=${pgSchema}`);
          client = await createDbClient({
            backend: 'postgres',
            databaseUrl: url.toString(),
            assertHa: false,
            env: {},
          });
        } else {
          client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {} });
        }
        await runAdvisoryMigrations(client, { migrations: coreMigrations });
      });

      afterEach(async () => {
        await client?.close();
        if (backend === 'postgres' && pgSchema && pgUrl) {
          const pg = await import('pg');
          const pool = new pg.default.Pool({ connectionString: pgUrl });
          await pool.query(`DROP SCHEMA IF EXISTS "${pgSchema}" CASCADE`);
          await pool.end();
        }
      });

      async function setupInstance(
        pubsub = createInMemoryPubSub(),
        initialActor: Actor | null = createActor({
          subject: 'admin-1',
          roles: ['admin'],
          authMethod: 'oidc',
        }),
        service?: string,
        providerTypes?: Record<string, ProviderConstructor<any>>,
      ) {
        let currentActor: Actor | null = initialActor;
        const store = createDbConfigStore(client);
        const configManager = new ConfigManager({
          store,
          redis: pubsub.hookFor(),
          env: {},
          encryption: { key: ENCRYPTION_KEY },
        });
        await configManager.load();
        await configManager.subscribe();

        const providerStore = createConfigManagerProviderStore(
          configManager,
          providerTypes ? { providers: providerTypes } : undefined,
        );
        const registry = new ModelRegistry({
          ...providerStore,
          ...(providerTypes ? { providers: providerTypes } : {}),
          onError: () => {},
        });
        const unsubscribe = configManager.onChange(() => {
          void registry.reload();
        });

        const audit = createInMemoryAuditStore();
        const router = createProviderRoutes({
          registry,
          authorize: () => currentActor,
          audit,
          service,
        });

        return {
          store,
          configManager,
          registry,
          audit,
          router,
          pubsub,
          setActor(next: Actor | null) {
            currentActor = next;
          },
          dispose() {
            unsubscribe();
            configManager.unsubscribe();
          },
        };
      }

      type TestInstance = Awaited<ReturnType<typeof setupInstance>>;

      async function storedProviderConfig(inst: TestInstance, id: string): Promise<Record<string, unknown>> {
        const doc = await inst.configManager.getFreshDocument<{
          providers: Array<{ id: string; config: Record<string, unknown> }>;
        }>('models.providers');
        const provider = doc?.providers.find((p) => p.id === id);
        expect(provider).toBeDefined();
        return provider!.config;
      }

      it('enforces admin right (403) and authentication (401) on all six handlers', async () => {
        const inst = await setupInstance();
        try {
          // 401 when unauthenticated
          inst.setActor(null);
          expect((await inst.router(jsonReq('/api/providers', 'GET'))).status).toBe(401);
          expect((await inst.router(jsonReq('/api/providers', 'POST', {}))).status).toBe(401);
          expect((await inst.router(jsonReq('/api/providers/p1', 'PATCH', {}))).status).toBe(401);
          expect((await inst.router(jsonReq('/api/providers/p1', 'DELETE'))).status).toBe(401);
          expect((await inst.router(jsonReq('/api/providers/p1/models', 'POST', {}))).status).toBe(401);
          expect((await inst.router(jsonReq('/api/providers/p1/models', 'DELETE', {}))).status).toBe(401);

          // 403 when missing admin right
          inst.setActor(createActor({ subject: 'user-1', roles: ['user'], scopes: ['wiki:read'] }));
          for (const res of [
            await inst.router(jsonReq('/api/providers', 'GET')),
            await inst.router(jsonReq('/api/providers', 'POST', { type: 'openai', name: 'OAI', config: {} })),
            await inst.router(jsonReq('/api/providers/p1', 'PATCH', { name: 'X' })),
            await inst.router(jsonReq('/api/providers/p1', 'DELETE')),
            await inst.router(jsonReq('/api/providers/p1/models', 'POST', { key: 'm1', name: 'M1', type: 'chat' })),
            await inst.router(jsonReq('/api/providers/p1/models', 'DELETE', { key: 'm1', type: 'chat' })),
          ]) {
            expect(res.status).toBe(403);
            const body = (await res.json()) as Record<string, unknown>;
            expect(body.error).toBe('forbidden');
            expect(typeof body.message).toBe('string');
          }

          // API key with admin scope is allowed
          inst.setActor(
            createActor({
              subject: 'key-1',
              authMethod: 'api_key',
              scopes: ['core:admin'],
            }),
          );
          const okRes = await inst.router(jsonReq('/api/providers', 'GET'));
          expect(okRes.status).toBe(200);
        } finally {
          inst.dispose();
        }
      });

      const apiKeyActor = (...scopes: string[]) => createActor({ subject: 'key-1', authMethod: 'api_key', scopes });

      it('lets the settings right of the service read and change providers', async () => {
        for (const scope of ['svc:config:write', 'svc:admin']) {
          const inst = await setupInstance(createInMemoryPubSub(), apiKeyActor(scope), 'svc');
          try {
            const created = await inst.router(
              jsonReq('/api/providers', 'POST', {
                type: 'openai',
                name: scope,
                config: { apiKey: SECRET_API_KEY, baseURL: fakeBaseUrl },
              }),
            );
            expect(created.status).toBe(201);
            const listed = await inst.router(jsonReq('/api/providers', 'GET'));
            expect(listed.status).toBe(200);
            const text = (await created.text()) + (await listed.text());
            expect(text).toContain(REDACTED);
            expect(text).not.toContain(SECRET_API_KEY);
          } finally {
            inst.dispose();
          }
        }
      });

      it('takes only the rights of its own service when service is set', async () => {
        const inst = await setupInstance(createInMemoryPubSub(), null, 'svc');
        try {
          for (const scope of ['other:admin', 'other:config:write', 'core:admin', 'admin']) {
            inst.setActor(apiKeyActor(scope));
            expect((await inst.router(jsonReq('/api/providers', 'GET'))).status).toBe(403);
            expect((await inst.router(jsonReq('/api/providers', 'POST', {}))).status).toBe(403);
            expect((await inst.router(jsonReq('/api/providers/p1', 'PATCH', {}))).status).toBe(403);
            expect((await inst.router(jsonReq('/api/providers/p1', 'DELETE'))).status).toBe(403);
            expect((await inst.router(jsonReq('/api/providers/p1/models', 'POST', {}))).status).toBe(403);
            expect((await inst.router(jsonReq('/api/providers/p1/models', 'DELETE', {}))).status).toBe(403);
          }
        } finally {
          inst.dispose();
        }
      });

      it('gives the settings right nothing without service', async () => {
        const inst = await setupInstance(createInMemoryPubSub(), apiKeyActor('svc:config:write'));
        try {
          expect((await inst.router(jsonReq('/api/providers', 'GET'))).status).toBe(403);
          inst.setActor(apiKeyActor('other:admin'));
          expect((await inst.router(jsonReq('/api/providers', 'GET'))).status).toBe(200);
        } finally {
          inst.dispose();
        }
      });

      it('returns 404 for unknown provider or model id and 400 for bad bodies', async () => {
        const inst = await setupInstance();
        try {
          // 404 on unknown provider id
          expect((await inst.router(jsonReq('/api/providers/missing', 'PATCH', { name: 'X' }))).status).toBe(404);
          expect((await inst.router(jsonReq('/api/providers/missing', 'DELETE'))).status).toBe(404);
          expect(
            (await inst.router(jsonReq('/api/providers/missing/models', 'POST', { key: 'm1', name: 'M1', type: 'chat' }))).status,
          ).toBe(404);
          expect(
            (await inst.router(jsonReq('/api/providers/missing/models', 'DELETE', { key: 'm1', type: 'chat' }))).status,
          ).toBe(404);

          // 400 on bad bodies
          expect((await inst.router(jsonReq('/api/providers', 'POST', '{bad-json'))).status).toBe(400);
          expect((await inst.router(jsonReq('/api/providers', 'POST', { type: 'unknown', name: 'Bad', config: {} }))).status).toBe(400);
          expect((await inst.router(jsonReq('/api/providers', 'POST', { type: 'openai', name: '', config: {} }))).status).toBe(400);

          // Create a valid provider to test PATCH & model 400/404
          const createdRes = await inst.router(
            jsonReq('/api/providers', 'POST', {
              type: 'openai',
              name: 'Local Fake',
              config: { apiKey: SECRET_API_KEY, baseURL: fakeBaseUrl },
            }),
          );
          expect(createdRes.status).toBe(201);
          const created = (await createdRes.json()) as { id: string };

          expect((await inst.router(jsonReq(`/api/providers/${created.id}`, 'PATCH', { name: '' }))).status).toBe(400);
          expect(
            (await inst.router(jsonReq(`/api/providers/${created.id}/models`, 'POST', { key: '', name: 'M', type: 'chat' }))).status,
          ).toBe(400);
          expect(
            (await inst.router(jsonReq(`/api/providers/${created.id}/models`, 'POST', { key: 'm1', name: 'M', type: 'bogus' }))).status,
          ).toBe(400);
          expect(
            (await inst.router(jsonReq(`/api/providers/${created.id}/models`, 'DELETE', { key: 'nonexistent', type: 'chat' }))).status,
          ).toBe(404);
          expect(
            (await inst.router(jsonReq(`/api/providers/${created.id}/models`, 'DELETE', { key: '', type: 'chat' }))).status,
          ).toBe(400);
        } finally {
          inst.dispose();
        }
      });

      it('creates, lists, updates with ******** preservation, manages all 7 model kinds, and never leaks keys', async () => {
        const inst = await setupInstance();
        try {
          // 1. POST /api/providers
          const createRes = await inst.router(
            jsonReq('/api/providers', 'POST', {
              type: 'openai',
              name: 'Fake OpenAI',
              config: { apiKey: SECRET_API_KEY, baseURL: fakeBaseUrl },
            }),
          );
          expect(createRes.status).toBe(201);
          const createdText = await createRes.text();
          expect(createdText).not.toContain(SECRET_API_KEY);
          const created = JSON.parse(createdText) as {
            id: string;
            name: string;
            type: string;
            config: Record<string, unknown>;
          };
          expect(created.config.apiKey).toBe(REDACTED);
          expect(created.config.baseURL).toBe(fakeBaseUrl);

          // Stored row in DB must be encrypted (not plaintext SECRET_API_KEY)
          const rawRows = await inst.store.loadAll();
          expect(JSON.stringify(rawRows)).not.toContain(SECRET_API_KEY);

          // 2. GET /api/providers returns types, providers, and discovered models
          const listRes = await inst.router(jsonReq('/api/providers', 'GET'));
          expect(listRes.status).toBe(200);
          const listText = await listRes.text();
          expect(listText).not.toContain(SECRET_API_KEY);
          const listed = JSON.parse(listText) as {
            types: Array<{ key: string; name: string; fields: { definition: Record<string, unknown> } }>;
            providers: Array<{
              id: string;
              name: string;
              type: string;
              config: Record<string, unknown>;
              chatModels: Array<{ key: string }>;
              embeddingModels: Array<{ key: string }>;
              status: string;
              error?: string;
            }>;
          };
          expect(listed.types.length).toBeGreaterThan(0);
          expect(listed.types.some((t) => t.key === 'openai' && t.fields?.definition?.apiKey)).toBe(true);
          expect(listed.providers).toHaveLength(1);
          expect(listed.providers[0]?.config.apiKey).toBe(REDACTED);
          expect(listed.providers[0]?.status).toBe('ok');
          expect(listed.providers[0]?.chatModels.some((m) => m.key === 'gpt-4o-mini')).toBe(true);

          // 3. Failing provider still appears in GET with error
          shouldFailDiscovery = true;
          await inst.registry.reload();
          const failedListRes = await inst.router(jsonReq('/api/providers', 'GET'));
          expect(failedListRes.status).toBe(200);
          const failedList = (await failedListRes.json()) as {
            providers: Array<{ status: string; error?: string }>;
          };
          expect(failedList.providers).toHaveLength(1);
          expect(failedList.providers[0]?.status).toBe('error');
          expect(typeof failedList.providers[0]?.error).toBe('string');
          shouldFailDiscovery = false;

          // 4. PATCH /api/providers/{id} with ******** keeps the key
          const patchRes = await inst.router(
            jsonReq(`/api/providers/${created.id}`, 'PATCH', {
              name: 'Fake OpenAI Renamed',
              config: { apiKey: REDACTED, baseURL: fakeBaseUrl },
            }),
          );
          expect(patchRes.status).toBe(200);
          const patchText = await patchRes.text();
          expect(patchText).not.toContain(SECRET_API_KEY);
          const patched = JSON.parse(patchText) as { name: string; config: Record<string, unknown> };
          expect(patched.name).toBe('Fake OpenAI Renamed');
          expect(patched.config.apiKey).toBe(REDACTED);

          // Verify decrypted key in ConfigManager is still SECRET_API_KEY
          const doc = await inst.configManager.getFreshDocument<{
            providers: Array<{ config: { apiKey: string } }>;
          }>('models.providers');
          expect(doc?.providers[0]?.config.apiKey).toBe(SECRET_API_KEY);

          // 4b. A stored key goes only to the origin it was entered for
          for (const baseURL of ['https://other.example.test/v1', undefined]) {
            const moved = await inst.router(
              jsonReq(`/api/providers/${created.id}`, 'PATCH', { config: { apiKey: REDACTED, baseURL } }),
            );
            expect(moved.status).toBe(400);
            expect(await moved.json()).toMatchObject({ error: 'validation_error', message: 'Enter "apiKey" again for a new address' });
          }
          expect(
            (
              await inst.router(
                jsonReq(`/api/providers/${created.id}`, 'PATCH', { config: { apiKey: REDACTED, baseURL: `${fakeBaseUrl}/` } }),
              )
            ).status,
          ).toBe(200);

          // 5. PATCH with a new key updates it and still never leaks it
          const patchNewKeyRes = await inst.router(
            jsonReq(`/api/providers/${created.id}`, 'PATCH', {
              name: 'Fake OpenAI Renamed',
              config: { apiKey: SECOND_API_KEY, baseURL: fakeBaseUrl },
            }),
          );
          expect(patchNewKeyRes.status).toBe(200);
          expect(await patchNewKeyRes.text()).not.toContain(SECOND_API_KEY);

          // 6. POST & DELETE /api/providers/{id}/models for all 7 model kinds
          for (const kind of MODEL_KINDS) {
            const addModelRes = await inst.router(
              jsonReq(`/api/providers/${created.id}/models`, 'POST', {
                key: `custom-${kind}`,
                name: `Custom ${kind}`,
                type: kind,
              }),
            );
            expect(addModelRes.status).toBe(201);
          }

          const afterModelsRes = await inst.router(jsonReq('/api/providers', 'GET'));
          const afterModels = (await afterModelsRes.json()) as {
            providers: Array<{ models?: Record<string, Array<{ key: string }>> }>;
          };
          for (const kind of MODEL_KINDS) {
            expect(afterModels.providers[0]?.models?.[kind]?.some((m) => m.key === `custom-${kind}`)).toBe(true);
            const delModelRes = await inst.router(
              jsonReq(`/api/providers/${created.id}/models`, 'DELETE', {
                key: `custom-${kind}`,
                type: kind,
              }),
            );
            expect(delModelRes.status).toBe(200);
          }

          // 7. DELETE /api/providers/{id}
          const delRes = await inst.router(jsonReq(`/api/providers/${created.id}`, 'DELETE'));
          expect(delRes.status).toBe(200);
          const emptyList = (await (await inst.router(jsonReq('/api/providers', 'GET'))).json()) as {
            providers: unknown[];
          };
          expect(emptyList.providers).toHaveLength(0);

          // 8. Every write produced one audit row and none contain key values
          expect(inst.audit.rows.length).toBeGreaterThanOrEqual(3 + MODEL_KINDS.length * 2 + 1);
          const auditSerialized = JSON.stringify(inst.audit.rows);
          expect(auditSerialized).not.toContain(SECRET_API_KEY);
          expect(auditSerialized).not.toContain(SECOND_API_KEY);
        } finally {
          inst.dispose();
        }
      });

      it('keeps a stored plain apiKey when the update omits it or sends an empty string', async () => {
        const inst = await setupInstance();
        try {
          const createdRes = await inst.router(
            jsonReq('/api/providers', 'POST', {
              type: 'openai',
              name: 'Keep Plain Key',
              config: { apiKey: SECRET_API_KEY, baseURL: fakeBaseUrl },
            }),
          );
          expect(createdRes.status).toBe(201);
          const created = (await createdRes.json()) as { id: string };

          for (const config of [
            { baseURL: fakeBaseUrl },
            { apiKey: '', baseURL: fakeBaseUrl },
          ]) {
            const res = await inst.router(jsonReq(`/api/providers/${created.id}`, 'PATCH', { config }));
            expect(res.status).toBe(200);
            expect(((await res.json()) as { config: Record<string, unknown> }).config.apiKey).toBe(REDACTED);
            expect((await storedProviderConfig(inst, created.id)).apiKey).toBe(SECRET_API_KEY);
          }
        } finally {
          inst.dispose();
        }
      });

      it('keeps a stored secret reference when the update omits it or sends an empty string', async () => {
        const inst = await setupInstance();
        try {
          const createdRes = await inst.router(
            jsonReq('/api/providers', 'POST', {
              type: 'openai',
              name: 'Keep Secret Reference',
              config: { apiKey: SECRET_REFERENCE, baseURL: fakeBaseUrl },
            }),
          );
          expect(createdRes.status).toBe(201);
          const created = (await createdRes.json()) as { id: string };

          for (const config of [
            { baseURL: fakeBaseUrl },
            { apiKey: '', baseURL: fakeBaseUrl },
          ]) {
            const res = await inst.router(jsonReq(`/api/providers/${created.id}`, 'PATCH', { config }));
            expect(res.status).toBe(200);
            expect(((await res.json()) as { config: Record<string, unknown> }).config.apiKey).toBe(REDACTED);
            expect((await storedProviderConfig(inst, created.id)).apiKey).toBe(SECRET_REFERENCE);
          }
        } finally {
          inst.dispose();
        }
      });

      it('clears a secret only with JSON null, applying registry secret fields beyond apiKey', async () => {
        const inst = await setupInstance(createInMemoryPubSub(), undefined, undefined, {
          passcode: PasscodeProvider,
        });
        try {
          const baseURL = 'http://192.0.2.10:8000/v1';
          const createdRes = await inst.router(
            jsonReq('/api/providers', 'POST', {
              type: 'passcode',
              name: 'Passcode Provider',
              config: { passcode: 'passcode-secret-1', baseURL },
            }),
          );
          expect(createdRes.status).toBe(201);
          const created = (await createdRes.json()) as { id: string };

          for (const config of [
            { baseURL },
            { passcode: '', baseURL },
          ]) {
            const res = await inst.router(jsonReq(`/api/providers/${created.id}`, 'PATCH', { config }));
            expect(res.status).toBe(200);
            expect((await storedProviderConfig(inst, created.id)).passcode).toBe('passcode-secret-1');
          }

          const cleared = await inst.router(
            jsonReq(`/api/providers/${created.id}`, 'PATCH', {
              config: { passcode: null, baseURL },
            }),
          );
          expect(cleared.status).toBe(200);
          const clearedConfig = await storedProviderConfig(inst, created.id);
          expect(clearedConfig.passcode).toBeUndefined();
          expect('passcode' in clearedConfig).toBe(false);
        } finally {
          inst.dispose();
        }
      });

      it('keeps keyless providers working without a stored secret', async () => {
        const inst = await setupInstance();
        try {
          const createdRes = await inst.router(
            jsonReq('/api/providers', 'POST', {
              type: 'openai',
              name: 'Keyless OpenAI-Compatible',
              config: { baseURL: fakeBaseUrl },
            }),
          );
          expect(createdRes.status).toBe(201);
          const created = (await createdRes.json()) as { id: string };
          expect((await storedProviderConfig(inst, created.id)).apiKey).toBe('not-needed');

          const patched = await inst.router(
            jsonReq(`/api/providers/${created.id}`, 'PATCH', {
              name: 'Keyless Renamed',
              config: { baseURL: fakeBaseUrl },
            }),
          );
          expect(patched.status).toBe(200);
          expect((await storedProviderConfig(inst, created.id)).apiKey).toBe('not-needed');

          const moved = await inst.router(
            jsonReq(`/api/providers/${created.id}`, 'PATCH', {
              config: { baseURL: OTHER_ORIGIN },
            }),
          );
          expect(moved.status).toBe(200);
          const movedConfig = await storedProviderConfig(inst, created.id);
          expect(movedConfig.baseURL).toBe(OTHER_ORIGIN);
          expect(movedConfig.apiKey).toBe('not-needed');
        } finally {
          inst.dispose();
        }
      });

      it('refuses to reuse a stored key on a new address unless the update clears it', async () => {
        const inst = await setupInstance();
        try {
          const createdRes = await inst.router(
            jsonReq('/api/providers', 'POST', {
              type: 'openai',
              name: 'Move Origin',
              config: { apiKey: SECRET_API_KEY, baseURL: fakeBaseUrl },
            }),
          );
          expect(createdRes.status).toBe(201);
          const created = (await createdRes.json()) as { id: string };

          for (const config of [
            { baseURL: OTHER_ORIGIN },
            { apiKey: '', baseURL: OTHER_ORIGIN },
            { apiKey: REDACTED, baseURL: OTHER_ORIGIN },
          ]) {
            const res = await inst.router(jsonReq(`/api/providers/${created.id}`, 'PATCH', { config }));
            expect(res.status).toBe(400);
            expect(await res.json()).toMatchObject({
              error: 'validation_error',
              message: 'Enter "apiKey" again for a new address',
            });
          }
          expect((await storedProviderConfig(inst, created.id))).toMatchObject({
            apiKey: SECRET_API_KEY,
            baseURL: fakeBaseUrl,
          });

          const cleared = await inst.router(
            jsonReq(`/api/providers/${created.id}`, 'PATCH', {
              config: { apiKey: null, baseURL: OTHER_ORIGIN },
            }),
          );
          expect(cleared.status).toBe(200);
          const clearedConfig = await storedProviderConfig(inst, created.id);
          expect(clearedConfig.baseURL).toBe(OTHER_ORIGIN);
          expect(clearedConfig.apiKey).toBe('not-needed');
          expect(clearedConfig.apiKey).not.toBe(SECRET_API_KEY);
        } finally {
          inst.dispose();
        }
      });

      it('refuses to reuse a stored secret reference on a new address when the key is omitted', async () => {
        const inst = await setupInstance();
        try {
          const createdRes = await inst.router(
            jsonReq('/api/providers', 'POST', {
              type: 'openai',
              name: 'Move Secret Reference',
              config: { apiKey: SECRET_REFERENCE, baseURL: fakeBaseUrl },
            }),
          );
          expect(createdRes.status).toBe(201);
          const created = (await createdRes.json()) as { id: string };

          for (const config of [
            { baseURL: OTHER_ORIGIN },
            { apiKey: '', baseURL: OTHER_ORIGIN },
          ]) {
            const res = await inst.router(jsonReq(`/api/providers/${created.id}`, 'PATCH', { config }));
            expect(res.status).toBe(400);
            expect(await res.json()).toMatchObject({
              error: 'validation_error',
              message: 'Enter "apiKey" again for a new address',
            });
          }
          expect((await inst.router(
            jsonReq(`/api/providers/${created.id}`, 'PATCH', {
              config: { baseURL: fakeBaseUrl },
            }),
          )).status).toBe(200);
          expect((await storedProviderConfig(inst, created.id)).apiKey).toBe(SECRET_REFERENCE);
        } finally {
          inst.dispose();
        }
      });

      it('applies the new-address rule and explicit clear to any registry secret field', async () => {
        const inst = await setupInstance(createInMemoryPubSub(), undefined, undefined, {
          passcode: PasscodeProvider,
        });
        try {
          const firstURL = 'http://192.0.2.10:8000/v1';
          const secondURL = 'http://192.0.2.11:8000/v1';
          const createdRes = await inst.router(
            jsonReq('/api/providers', 'POST', {
              type: 'passcode',
              name: 'Move Passcode',
              config: { passcode: 'passcode-secret-2', baseURL: firstURL },
            }),
          );
          expect(createdRes.status).toBe(201);
          const created = (await createdRes.json()) as { id: string };

          for (const config of [
            { baseURL: secondURL },
            { passcode: '', baseURL: secondURL },
          ]) {
            const res = await inst.router(jsonReq(`/api/providers/${created.id}`, 'PATCH', { config }));
            expect(res.status).toBe(400);
            expect(await res.json()).toMatchObject({
              error: 'validation_error',
              message: 'Enter "passcode" again for a new address',
            });
          }
          expect((await storedProviderConfig(inst, created.id))).toMatchObject({
            passcode: 'passcode-secret-2',
            baseURL: firstURL,
          });

          const cleared = await inst.router(
            jsonReq(`/api/providers/${created.id}`, 'PATCH', {
              config: { passcode: null, baseURL: secondURL },
            }),
          );
          expect(cleared.status).toBe(200);
          const clearedConfig = await storedProviderConfig(inst, created.id);
          expect(clearedConfig.baseURL).toBe(secondURL);
          expect('passcode' in clearedConfig).toBe(false);

          const keylessUpdate = await inst.router(
            jsonReq(`/api/providers/${created.id}`, 'PATCH', {
              name: 'Keyless Passcode',
              config: { baseURL: firstURL },
            }),
          );
          expect(keylessUpdate.status).toBe(200);
          expect((await storedProviderConfig(inst, created.id)).baseURL).toBe(firstURL);
        } finally {
          inst.dispose();
        }
      });

      it('propagates writes to a second instance via CONFIG_INVALIDATE_CHANNEL', async () => {
        const pubsub = createInMemoryPubSub();
        const inst1 = await setupInstance(pubsub);
        const inst2 = await setupInstance(pubsub);
        try {
          const createRes = await inst1.router(
            jsonReq('/api/providers', 'POST', {
              type: 'openai',
              name: 'Replica Provider',
              config: { apiKey: SECRET_API_KEY, baseURL: fakeBaseUrl },
            }),
          );
          expect(createRes.status).toBe(201);
          expect(pubsub.publishedChannels).toContain(CONFIG_INVALIDATE_CHANNEL);

          // inst2 reloads in the background: wait for the result, not for a fixed time
          const list2 = await vi.waitFor(
            async () => {
              const res = await inst2.router(jsonReq('/api/providers', 'GET'));
              expect(res.status).toBe(200);
              const body = (await res.json()) as {
                providers: Array<{ name: string; config: Record<string, unknown> }>;
              };
              expect(body.providers).toHaveLength(1);
              return body;
            },
            { timeout: 5000, interval: 25 },
          );
          expect(list2.providers[0]?.name).toBe('Replica Provider');
          expect(list2.providers[0]?.config.apiKey).toBe(REDACTED);
        } finally {
          inst1.dispose();
          inst2.dispose();
        }
      });
    });
  }

  it('registers all six provider endpoints in OpenAPI', () => {
    const doc = createOpenApiDocument({
      title: 'Test Service',
      version: '1.0.0',
      routes: buildProviderOpenApiRoutes(),
    });
    const paths = doc.paths as Record<string, Record<string, unknown>>;
    expect(paths['/api/providers']?.get).toBeDefined();
    expect(paths['/api/providers']?.post).toBeDefined();
    expect(paths['/api/providers/{id}']?.patch).toBeDefined();
    expect(paths['/api/providers/{id}']?.delete).toBeDefined();
    expect(paths['/api/providers/{id}/models']?.post).toBeDefined();
    expect(paths['/api/providers/{id}/models']?.delete).toBeDefined();
  });
});
