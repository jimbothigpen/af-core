/**
 * Model settings: providers and model roles as saved under Settings, and the
 * helpers that call the chosen models. A role without a model is allowed; the
 * service starts and is ready without any.
 */

import {
  OpenAiChatModel,
  createOpenAiClient,
  defineModelRoles,
  type ChatModel,
  type RoleSlotTarget,
  type StandardModelRoleKey,
} from '@agent-fabric/core/ai';
import { ConfigManager, createDbConfigStore } from '@agent-fabric/core/config';
import { createDbAuditStore } from '@agent-fabric/core/db';
import {
  ModelRegistry,
  ModelSlotRunner,
  RerankerClient,
  createConfigManagerProviderStore,
  createGatewayEndpointResolver,
  createModelRoleRoutes,
  createProviderRoutes,
  decideSystemOne,
  extractTextWithOcr,
  scrubPii,
  synthesizeSpeech,
  toChatModel,
  toEmbedder,
  transcribeAudio,
  type RerankResult,
  type SystemOneRequest,
} from '@agent-fabric/models';
import { adminCsrf, authorizeActor, lazy, logRouteError, unavailable } from './admin';
import { config, getDb, migrate } from './server';

const getModelStore = lazy(async (env) => {
  await migrate();
  const db = await getDb();
  // Provider keys are encrypted with APP_ENCRYPTION_KEY; without one, only outside production.
  const manager = new ConfigManager({
    store: createDbConfigStore(db),
    env,
    encryption: { allowInsecureDevKey: true },
  });
  await manager.load();
  const registry = new ModelRegistry(createConfigManagerProviderStore(manager));
  const roles = defineModelRoles(config.service, { env, settings: manager });
  const authorize = (request: Request) => authorizeActor(request, env);
  const audit = createDbAuditStore(db);
  const csrf = adminCsrf(env);
  const service = config.service.replace(/^af-/, '');
  return {
    manager,
    registry,
    roles,
    providerRoutes: createProviderRoutes({ registry, service, authorize, audit, csrf, onError: logRouteError('providers') }),
    modelRoleRoutes: createModelRoleRoutes({ roles, registry, service, authorize, audit, csrf, env }),
  };
});

/** The model settings as they are saved now, also when another process saved them. */
export async function loadModels(env: NodeJS.ProcessEnv = process.env) {
  const models = await getModelStore(env);
  await models.manager.load();
  await models.registry.reload();
  models.roles.invalidate();
  return models;
}

type Models = Awaited<ReturnType<typeof loadModels>>;

/** The saved provider of a target; a target without one takes the first OpenAI-compatible provider. */
function providerOf({ registry }: Models, target: RoleSlotTarget) {
  return target.providerId
    ? registry.activeProviders.find((p) => p.id === target.providerId)
    : registry.activeProviders.find((p) => p.type === 'openai');
}

function chatModel(models: Models, target: RoleSlotTarget, env: NodeJS.ProcessEnv): ChatModel | undefined {
  const provider = providerOf(models, target);
  if (provider) return toChatModel(provider, target.modelKey, { timeoutMs: target.timeoutMs });
  // Without a saved provider, `OPENAI_BASE_URL` and `OPENAI_API_KEY` are used.
  return target.providerId ? undefined : new OpenAiChatModel(createOpenAiClient({ env }), target.modelKey);
}

/** The model of a chat role, with its fallbacks; `undefined` when none is set. */
export function resolveChatRole(models: Models, role: string, env: NodeJS.ProcessEnv): ChatModel | undefined {
  return models.roles.resolveRole(role as StandardModelRoleKey, {
    createModel: (target) => chatModel(models, target, env),
  });
}

/** The `/rerank` model of the role `reranker`, with its fallbacks; `undefined` when none can be used. */
export function resolveReranker({ roles, registry }: Models, env: NodeJS.ProcessEnv): RerankerClient | undefined {
  const slot = roles.getSlot('reranker');
  if (!slot.enabled) return undefined;
  const resolveEndpoint = createGatewayEndpointResolver({
    getConfiguredProviders: () => registry.activeProviders,
    env,
  });
  const targets = slot.targets.flatMap((target) => {
    const endpoint = resolveEndpoint(target, target.timeoutMs ?? 15_000);
    return endpoint
      ? [{ baseUrl: endpoint.baseURL, model: endpoint.modelKey, headers: endpoint.headers, apiKey: endpoint.apiKey }]
      : [];
  });
  return targets.length > 0 ? new RerankerClient({ targets }) : undefined;
}

/** True when the assistant has a model to use. */
export async function hasAgentModel(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const { roles } = await loadModels(env);
  const slot = roles.getSlot('agent');
  return slot.enabled && slot.targets.length > 0;
}

/**
 * The calls a service makes to the chosen models. A helper answers `null` when
 * its role has no model.
 */
export async function getModelHelpers(env: NodeJS.ProcessEnv = process.env) {
  const models = await loadModels(env);
  const { roles, registry } = models;
  const resolveEndpoint = createGatewayEndpointResolver({
    getConfiguredProviders: () => registry.activeProviders,
    env,
  });
  const runner = new ModelSlotRunner({
    getRoleSlot: (name) => roles.getSlot(name as StandardModelRoleKey),
    resolveEndpoint,
  });
  const targetsOf = (role: StandardModelRoleKey) => {
    const slot = roles.getSlot(role);
    return slot.enabled ? slot.targets : [];
  };

  return {
    chat: (role: 'agent' | 'utility'): ChatModel | undefined => resolveChatRole(models, role, env),

    embedder() {
      for (const target of targetsOf('embedding')) {
        const provider = providerOf(models, target);
        if (provider) return toEmbedder(provider, target.modelKey, { timeoutMs: target.timeoutMs });
      }
      return null;
    },

    async rerank(query: string, documents: readonly string[]): Promise<RerankResult | null> {
      const reranker = resolveReranker(models, env);
      if (!reranker) return null;
      const result = await reranker.rerank({ query, documents });
      if (result.failOpen && !roles.getSlot('reranker').failOpen) throw new Error('Reranking failed');
      return result;
    },

    async decide(request: SystemOneRequest) {
      let failure: unknown;
      for (const target of targetsOf('decision')) {
        const endpoint = resolveEndpoint(target, target.timeoutMs ?? 10_000);
        if (!endpoint) continue;
        try {
          return await decideSystemOne(
            { ...request, model: endpoint.modelKey },
            {
              baseUrl: endpoint.baseURL,
              apiKey: endpoint.apiKey,
              headers: endpoint.headers,
              timeoutMs: endpoint.timeoutMs,
            },
          );
        } catch (error) {
          failure = error;
        }
      }
      if (failure && !roles.getSlot('decision').failOpen) throw failure;
      return null;
    },

    transcribe: (audio: Buffer, filename: string, mimeType: string) =>
      transcribeAudio(audio, filename, mimeType, runner),
    speak: (text: string, voice = 'alloy') => synthesizeSpeech(text, voice, runner),
    ocr: (image: Buffer, mimeType: string) => extractTextWithOcr(image, mimeType, runner),
    scrubPii: (text: string) => scrubPii(text, runner),
  };
}

export async function handleModelRequest(
  area: 'providers' | 'modelRoles',
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  let models;
  try {
    models = await loadModels(env);
  } catch (error) {
    return unavailable('Model settings', error);
  }
  return area === 'providers' ? models.providerRoutes(request) : models.modelRoleRoutes(request);
}
