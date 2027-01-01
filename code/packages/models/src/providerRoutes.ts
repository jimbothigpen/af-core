import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  assertCsrf,
  createActor,
  normalizeTenantId,
  writeAuditLog,
  type Actor,
  type AuditEntryInput,
  type AuditStore,
  type CsrfConfig,
} from '@agent-fabric/core/auth';
import {
  REDACTED,
  defineSettings,
  type ConfigManager,
  type SettingFieldDefinition,
  type SettingsSchema,
} from '@agent-fabric/core/config';
import { mayConfigureService } from '@agent-fabric/core/contract';
import {
  PublicError,
  apiError,
  isPublicError,
  isSensitiveKey,
  json,
  readJsonWithLimit,
  type OpenApiRoute,
} from '@agent-fabric/core/ops';
import type { ProviderConstructor } from './base/provider.js';
import { providers as defaultProviders } from './providers/index.js';
import type { ModelRegistry, ModelRegistryOptions } from './registry.js';
import {
  MODEL_KINDS,
  type ConfigModelProvider,
  type Model,
  type ModelKind,
  type ModelProviderUISection,
  type ProviderStatus,
  type UIConfigField,
} from './types.js';

const DEFAULT_PROVIDERS_SETTING_KEY = 'models.providers';
const DEFAULT_BASE_PATH = '/api/providers';
const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const;
const COMMON_SECRET_KEYS = [
  'apiKey',
  'api_key',
  'secret',
  'token',
  'password',
  'clientSecret',
  'client_secret',
  'privateKey',
  'private_key',
] as const;

export type ProviderRouteAction =
  | 'list'
  | 'create'
  | 'update'
  | 'remove'
  | 'addModel'
  | 'removeModel';

export type ProviderRoutesAuditSink =
  | AuditStore
  | ((input: AuditEntryInput) => Promise<unknown> | unknown);

export type ProviderAuthorize = (
  request: Request,
  action: ProviderRouteAction,
) => Promise<Actor | Response | boolean | null> | Actor | Response | boolean | null;

export interface ProviderTypeRouteItem {
  key: string;
  name: string;
  fields: SettingsSchema;
}

export interface ProviderRouteItem {
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown>;
  chatModels: Model[];
  embeddingModels: Model[];
  models?: Partial<Record<ModelKind, Model[]>>;
  status: ProviderStatus;
  error?: string;
}

export interface ProviderListResponsePayload {
  providers: ProviderRouteItem[];
  types: ProviderTypeRouteItem[];
}

export interface ProviderRoutesOptions {
  /** ModelRegistry backed by a persistent store (e.g. `createConfigManagerProviderStore`). */
  registry: ModelRegistry;
  /** Authenticates and authorizes the caller; reading and writing require the admin right (see `service`). */
  authorize: ProviderAuthorize;
  /**
   * Short lower-case service name. When given, the caller needs the admin right
   * or a right covering `<service>:config:write`, and no other right counts.
   */
  service?: string;
  /** Optional audit sink for `provider.*` and `provider_model.*` write events. */
  audit?: ProviderRoutesAuditSink;
  /** Base path prefix for `createProviderRoutes`; defaults to `'/api/providers'`. */
  basePath?: string;
  /** CSRF config for mutating requests; pass `false` to disable. Defaults to `{}`. */
  csrf?: CsrfConfig | false;
  /** Maximum JSON request body size in bytes; defaults to `DEFAULT_MAX_JSON_BYTES`. */
  maxBodyBytes?: number;
  /** Clock override for audit timestamps. */
  now?: () => Date;
  /** Optional error hook called on unexpected failures. */
  onError?: (error: unknown, context: { step: ProviderRouteAction }) => void;
}

export interface ProviderHandlers {
  list(request: Request): Promise<Response>;
  create(request: Request): Promise<Response>;
  update(request: Request, providerId: string): Promise<Response>;
  remove(request: Request, providerId: string): Promise<Response>;
  addModel(request: Request, providerId: string): Promise<Response>;
  removeModel(request: Request, providerId: string): Promise<Response>;
  collection(request: Request): Promise<Response>;
  item(request: Request, providerId: string): Promise<Response>;
  models(request: Request, providerId: string): Promise<Response>;
}

export interface ConfigManagerProviderStoreOptions {
  /** Setting key inside `ConfigManager` (default `'models.providers'`). */
  settingKey?: string;
  /** Provider constructors used to discover `password` config fields for encryption. */
  providers?: Record<string, ProviderConstructor<any>>;
  /** Additional dot-separated secret paths inside the stored document. */
  secretPaths?: readonly string[];
  /** Custom ID generator for new providers (defaults to `crypto.randomUUID`). */
  idGenerator?: () => string;
}

type StoredProvidersDocument = {
  providers: ConfigModelProvider[];
  [key: string]: unknown;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function collectSecretFieldKeys(
  providerMap: Record<string, ProviderConstructor<any>>,
): Set<string> {
  const keys = new Set<string>(COMMON_SECRET_KEYS);
  for (const Provider of Object.values(providerMap)) {
    for (const field of Provider.getProviderConfigFields()) {
      if (field.type === 'password') {
        keys.add(field.key);
      }
    }
  }
  return keys;
}

function isSecretConfigKey(key: string, secretKeys: ReadonlySet<string>): boolean {
  return secretKeys.has(key) || isSensitiveKey(key);
}

function redactProviderConfig(
  config: Record<string, unknown>,
  secretKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (isSecretConfigKey(key, secretKeys) && typeof value === 'string' && value.length > 0) {
      out[key] = REDACTED;
    } else {
      out[key] = value;
    }
  }
  return out;
}

function originOf(value: unknown): string | null {
  if (typeof value !== 'string' || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return `${url.protocol}//${url.host}`;
}

/** Whether `incoming` sends requests to another origin than `existing` did. */
function changesAddress(
  incoming: Record<string, unknown>,
  existing: Record<string, unknown>,
  secretKeys: ReadonlySet<string>,
): boolean {
  const keys = new Set([...Object.keys(existing), ...Object.keys(incoming)]);
  for (const key of keys) {
    if (isSecretConfigKey(key, secretKeys)) continue;
    if (originOf(incoming[key]) !== originOf(existing[key])) return true;
  }
  return false;
}

function hasStoredSecretValue(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

/** A real stored key; the placeholder for a provider without a key is not one. */
function isStoredKeyValue(value: unknown): boolean {
  return hasStoredSecretValue(value) && value !== 'not-needed';
}

function resolveRedactedConfigValues(
  incoming: Record<string, unknown>,
  existing: Record<string, unknown>,
  secretKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...incoming };
  const moved = changesAddress(incoming, existing, secretKeys);
  const candidateKeys = new Set<string>(secretKeys);
  for (const key of [...Object.keys(existing), ...Object.keys(incoming)]) {
    if (isSecretConfigKey(key, secretKeys)) candidateKeys.add(key);
  }
  for (const key of candidateKeys) {
    const hasIncoming = Object.hasOwn(incoming, key);
    const value = hasIncoming ? incoming[key] : undefined;
    const existingValue = existing[key];

    // JSON null is the explicit clear action: the key is removed from the config.
    if (hasIncoming && value === null) {
      delete out[key];
      continue;
    }

    // An omitted or empty key keeps the stored value.
    if (!hasIncoming || value === '') {
      if (!hasStoredSecretValue(existingValue)) continue;
      // A stored key goes only to the origin it was entered for.
      if (moved && isStoredKeyValue(existingValue)) {
        throw new PublicError(400, 'validation_error', `Enter "${key}" again for a new address`);
      }
      out[key] = existingValue;
      continue;
    }

    if (value === REDACTED) {
      // A stored key goes only to the origin it was entered for.
      if (moved) throw new PublicError(400, 'validation_error', `Enter "${key}" again for a new address`);
      if (typeof existingValue !== 'string' || existingValue === '') {
        throw new PublicError(
          400,
          'validation_error',
          `Cannot preserve redacted secret for "${key}" without an existing value`,
        );
      }
      out[key] = existingValue;
    }
  }
  return out;
}

function assertNoRedactedOnCreate(
  config: Record<string, unknown>,
  secretKeys: ReadonlySet<string>,
): void {
  for (const [key, value] of Object.entries(config)) {
    if (isSecretConfigKey(key, secretKeys) && value === REDACTED) {
      throw new PublicError(
        400,
        'validation_error',
        `Secret field "${key}" cannot be "${REDACTED}" when creating a provider`,
      );
    }
  }
}

function uiFieldToSettingField(field: UIConfigField): SettingFieldDefinition {
  const label = field.name ? { label: field.name } : {};
  if (field.type === 'password') {
    return {
      type: 'string',
      ...label,
      secret: true,
      ...(field.default !== undefined ? { default: field.default } : {}),
      ...(field.env ? { env: field.env } : {}),
      description: field.description,
    };
  }
  if (field.type === 'switch') {
    return {
      type: 'boolean',
      ...label,
      ...(field.default !== undefined ? { default: field.default } : {}),
      ...(field.env ? { env: field.env } : {}),
      description: field.description,
    };
  }
  if (field.type === 'select') {
    return {
      type: 'choice',
      ...label,
      options: field.options.map((o) => o.value),
      ...(field.default !== undefined ? { default: field.default } : {}),
      ...(field.env ? { env: field.env } : {}),
      description: field.description,
    };
  }
  return {
    type: 'string',
    ...label,
    ...(field.default !== undefined ? { default: field.default } : {}),
    ...(field.env ? { env: field.env } : {}),
    description: field.description,
  };
}

function toProviderTypeRouteItems(sections: readonly ModelProviderUISection[]): ProviderTypeRouteItem[] {
  return sections.map((section) => {
    const def: Record<string, SettingFieldDefinition> = {};
    for (const field of section.fields) {
      def[field.key] = uiFieldToSettingField(field);
    }
    return {
      key: section.key,
      name: section.name,
      fields: defineSettings(def),
    };
  });
}

function isModelKind(value: unknown): value is ModelKind {
  return typeof value === 'string' && (MODEL_KINDS as readonly string[]).includes(value);
}

function cloneModelsByKind(
  provider: ConfigModelProvider,
  discoveredChat: Model[],
  discoveredEmbedding: Model[],
): Partial<Record<ModelKind, Model[]>> {
  const models: Partial<Record<ModelKind, Model[]>> = {
    ...(provider.models ?? {}),
    chat: [...discoveredChat],
    embedding: [...discoveredEmbedding],
  };
  return models;
}

/**
 * Adapts a `ConfigManager` into `ModelRegistry` persistence hooks.
 *
 * Provider secrets (such as `apiKey`) are encrypted inside `ConfigManager` via
 * `setDocument(..., { secretPaths })` and propagated across replicas over
 * `CONFIG_INVALIDATE_CHANNEL`.
 */
export function createConfigManagerProviderStore(
  configManager: ConfigManager,
  options: ConfigManagerProviderStoreOptions = {},
): Pick<
  ModelRegistryOptions,
  | 'loadProviders'
  | 'saveProvider'
  | 'updateProvider'
  | 'removeProvider'
  | 'addProviderModel'
  | 'removeProviderModel'
> {
  const settingKey = options.settingKey ?? DEFAULT_PROVIDERS_SETTING_KEY;
  const providerMap = options.providers ?? defaultProviders;
  const generateId = options.idGenerator ?? (() => randomUUID());
  const secretKeys = collectSecretFieldKeys(providerMap);
  const secretPaths = new Set<string>(options.secretPaths ?? []);
  for (const key of secretKeys) {
    secretPaths.add(`providers.config.${key}`);
  }

  const readProvidersSync = (): ConfigModelProvider[] => {
    const doc = configManager.getDocument<StoredProvidersDocument>(settingKey);
    return Array.isArray(doc?.providers) ? doc.providers : [];
  };

  const readProvidersFresh = async (): Promise<ConfigModelProvider[]> => {
    const doc = await configManager.getFreshDocument<StoredProvidersDocument>(settingKey);
    return Array.isArray(doc?.providers) ? doc.providers : [];
  };

  const writeProviders = async (providers: ConfigModelProvider[]): Promise<void> => {
    await configManager.setDocument(
      settingKey,
      { providers },
      { secretPaths: [...secretPaths] },
    );
  };

  return {
    loadProviders: readProvidersSync,

    async saveProvider(type, name, config) {
      const current = await readProvidersFresh();
      const created: ConfigModelProvider = {
        id: generateId(),
        name,
        type,
        config,
        chatModels: [],
        embeddingModels: [],
      };
      await writeProviders([...current, created]);
      return created;
    },

    async updateProvider(providerId, name, config) {
      const current = await readProvidersFresh();
      const idx = current.findIndex((p) => p.id === providerId);
      if (idx === -1) {
        throw new PublicError(404, 'not_found', 'Provider not found');
      }
      const existing = current[idx]!;
      const updated: ConfigModelProvider = {
        ...existing,
        name,
        config,
      };
      const next = [...current];
      next[idx] = updated;
      await writeProviders(next);
      return updated;
    },

    async removeProvider(providerId) {
      const current = await readProvidersFresh();
      const next = current.filter((p) => p.id !== providerId);
      if (next.length === current.length) {
        throw new PublicError(404, 'not_found', 'Provider not found');
      }
      await writeProviders(next);
    },

    async addProviderModel(providerId, kind, model) {
      const current = await readProvidersFresh();
      const idx = current.findIndex((p) => p.id === providerId);
      if (idx === -1) {
        throw new PublicError(404, 'not_found', 'Provider not found');
      }
      const existing = current[idx]!;
      const existingModels: Partial<Record<ModelKind, Model[]>> = { ...(existing.models ?? {}) };
      const kindList =
        kind === 'chat'
          ? [...(existing.chatModels ?? [])]
          : kind === 'embedding'
            ? [...(existing.embeddingModels ?? [])]
            : [...(existingModels[kind] ?? [])];

      const filtered = kindList.filter((m) => m.key !== model.key);
      filtered.push({ key: model.key, name: model.name });

      const updated: ConfigModelProvider = {
        ...existing,
        ...(kind === 'chat' ? { chatModels: filtered } : {}),
        ...(kind === 'embedding' ? { embeddingModels: filtered } : {}),
        models: {
          ...existingModels,
          [kind]: filtered,
        },
      };
      const next = [...current];
      next[idx] = updated;
      await writeProviders(next);
      return { key: model.key, name: model.name, type: kind };
    },

    async removeProviderModel(providerId, kind, modelKey) {
      const current = await readProvidersFresh();
      const idx = current.findIndex((p) => p.id === providerId);
      if (idx === -1) {
        throw new PublicError(404, 'not_found', 'Provider not found');
      }
      const existing = current[idx]!;
      const existingModels: Partial<Record<ModelKind, Model[]>> = { ...(existing.models ?? {}) };
      const kindList =
        kind === 'chat'
          ? [...(existing.chatModels ?? [])]
          : kind === 'embedding'
            ? [...(existing.embeddingModels ?? [])]
            : [...(existingModels[kind] ?? [])];

      const nextKindList = kindList.filter((m) => m.key !== modelKey);
      if (nextKindList.length === kindList.length) {
        throw new PublicError(404, 'not_found', 'Model not found');
      }

      const updated: ConfigModelProvider = {
        ...existing,
        ...(kind === 'chat' ? { chatModels: nextKindList } : {}),
        ...(kind === 'embedding' ? { embeddingModels: nextKindList } : {}),
        models: {
          ...existingModels,
          [kind]: nextKindList,
        },
      };
      const next = [...current];
      next[idx] = updated;
      await writeProviders(next);
    },
  };
}

function isAdminActor(actor: Actor): boolean {
  if (Array.isArray(actor.roles) && actor.roles.includes('admin')) {
    return true;
  }
  const hasAdminGrant = (grants?: readonly string[]) =>
    Array.isArray(grants) &&
    grants.some((g) => g === '*' || g === 'admin' || g.endsWith(':admin'));
  return hasAdminGrant(actor.scopes) || hasAdminGrant(actor.grants);
}

async function authorizeRequest(
  request: Request,
  options: ProviderRoutesOptions,
  action: ProviderRouteAction,
  requireCsrf: boolean,
): Promise<{ actor: Actor; tenantId: string } | Response> {
  const result = await options.authorize(request, action);
  if (result instanceof Response) return result;
  if (result === null || result === undefined) {
    return apiError(401, 'unauthorized', 'Authentication required');
  }
  if (result === false) {
    return apiError(403, 'forbidden', 'Admin right required');
  }
  const actor =
    result === true
      ? createActor({ subject: 'admin', roles: ['admin'] })
      : result;

  if (!(options.service === undefined ? isAdminActor(actor) : mayConfigureService(actor, options.service))) {
    return apiError(403, 'forbidden', 'Admin right required');
  }

  if (requireCsrf && options.csrf !== false) {
    assertCsrf(request, options.csrf ?? {});
  }

  return { actor, tenantId: normalizeTenantId(actor.tenantId) };
}

async function emitAudit(
  options: ProviderRoutesOptions,
  actor: Actor,
  tenantId: string,
  action: string,
  resourceType: 'provider' | 'provider_model',
  resourceId: string,
  summary: string,
  detail: Record<string, unknown>,
): Promise<void> {
  if (!options.audit) return;
  const entry: AuditEntryInput = {
    actor: actor.subject ?? null,
    authMethod: actor.authMethod ?? null,
    resourceType,
    resourceId,
    action,
    summary,
    detail,
    tenantId,
  };
  if (typeof options.audit === 'function') {
    await options.audit(entry);
    return;
  }
  await writeAuditLog(entry, { store: options.audit, now: options.now });
}

function handleRouteError(
  error: unknown,
  options: ProviderRoutesOptions,
  step: ProviderRouteAction,
): Response {
  try {
    options.onError?.(error, { step });
  } catch {
    // Ignore onError hook failures.
  }
  if (isPublicError(error)) {
    return apiError(error.status, error.code, error.message, {
      retryAfter: error.retryAfter,
    });
  }
  return apiError(503, 'service_unavailable', 'Provider service unavailable');
}

function getSecretKeysForRegistry(registry: ModelRegistry): Set<string> {
  const keys = new Set<string>(COMMON_SECRET_KEYS);
  for (const section of registry.getProviderTypes()) {
    for (const field of section.fields) {
      if (field.type === 'password') {
        keys.add(field.key);
      }
    }
  }
  return keys;
}

function methodNotAllowed(allow: string): Response {
  return apiError(405, 'method_not_allowed', 'Method not allowed', {
    headers: { allow },
  });
}

function jsonNoStore(data: unknown, status = 200): Response {
  return json(data, status, NO_STORE_HEADERS);
}

function parseProviderId(rawId: string): string | null {
  const trimmed = rawId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** `GET <basePath>` — lists configured providers (with discovered models/errors) and provider types. */
export async function handleListProviders(
  request: Request,
  options: ProviderRoutesOptions,
): Promise<Response> {
  try {
    const auth = await authorizeRequest(request, options, 'list', false);
    if (auth instanceof Response) return auth;

    const secretKeys = getSecretKeysForRegistry(options.registry);
    const active = await options.registry.getActiveProviders();
    const configuredById = new Map(
      options.registry.getConfiguredProviders().map((p) => [p.id, p]),
    );
    const activeById = new Map(active.map((p) => [p.id, p]));

    const providers: ProviderRouteItem[] = [];
    for (const [id, configured] of configuredById) {
      const discovered = activeById.get(id);
      const chatModels = discovered?.chatModels ?? configured.chatModels ?? [];
      const embeddingModels = discovered?.embeddingModels ?? configured.embeddingModels ?? [];
      providers.push({
        id: configured.id,
        name: configured.name,
        type: configured.type,
        config: redactProviderConfig(configured.config ?? {}, secretKeys),
        chatModels,
        embeddingModels,
        models: cloneModelsByKind(configured, chatModels, embeddingModels),
        status: discovered?.status ?? configured.status ?? 'ok',
        ...(discovered?.error !== undefined
          ? { error: discovered.error }
          : configured.error !== undefined
            ? { error: configured.error }
            : {}),
      });
    }

    const types = toProviderTypeRouteItems(options.registry.getProviderTypes());
    const payload: ProviderListResponsePayload = { providers, types };
    return jsonNoStore(payload, 200);
  } catch (error) {
    return handleRouteError(error, options, 'list');
  }
}

/** `POST <basePath>` — creates a configured provider. */
export async function handleCreateProvider(
  request: Request,
  options: ProviderRoutesOptions,
): Promise<Response> {
  try {
    const auth = await authorizeRequest(request, options, 'create', true);
    if (auth instanceof Response) return auth;
    const { actor, tenantId } = auth;

    const body = await readJsonWithLimit(request, { maxBytes: options.maxBodyBytes });
    if (!isPlainObject(body)) {
      throw new PublicError(400, 'validation_error', 'Request body must be a JSON object');
    }

    const type = typeof body.type === 'string' ? body.type.trim() : '';
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const config = body.config === undefined ? {} : body.config;

    if (!type) {
      throw new PublicError(400, 'validation_error', 'Provider type is required');
    }
    if (!name) {
      throw new PublicError(400, 'validation_error', 'Provider name is required');
    }
    if (!isPlainObject(config)) {
      throw new PublicError(400, 'validation_error', 'Provider config must be an object');
    }

    const ProviderClass = options.registry.getProviderClass(type);
    if (!ProviderClass) {
      throw new PublicError(400, 'validation_error', `Unknown provider type "${type}"`);
    }

    const secretKeys = getSecretKeysForRegistry(options.registry);
    assertNoRedactedOnCreate(config, secretKeys);

    let created: ConfigModelProvider;
    try {
      created = await options.registry.addProvider(type, name, config);
    } catch (err) {
      if (isPublicError(err)) throw err;
      throw new PublicError(
        400,
        'validation_error',
        err instanceof Error ? err.message : 'Invalid provider configuration',
      );
    }

    await emitAudit(
      options,
      actor,
      tenantId,
      'provider.create',
      'provider',
      created.id,
      `Created provider ${created.name}`,
      { type: created.type, name: created.name },
    );

    const item: ProviderRouteItem = {
      id: created.id,
      name: created.name,
      type: created.type,
      config: redactProviderConfig(created.config ?? {}, secretKeys),
      chatModels: created.chatModels ?? [],
      embeddingModels: created.embeddingModels ?? [],
      models: cloneModelsByKind(
        created,
        created.chatModels ?? [],
        created.embeddingModels ?? [],
      ),
      status: created.status ?? 'ok',
      ...(created.error !== undefined ? { error: created.error } : {}),
    };
    return jsonNoStore(item, 201);
  } catch (error) {
    return handleRouteError(error, options, 'create');
  }
}

/** `PATCH <basePath>/:id` — updates a configured provider, preserving `********` secrets. */
export async function handleUpdateProvider(
  request: Request,
  providerId: string,
  options: ProviderRoutesOptions,
): Promise<Response> {
  try {
    const auth = await authorizeRequest(request, options, 'update', true);
    if (auth instanceof Response) return auth;
    const { actor, tenantId } = auth;

    const id = parseProviderId(providerId);
    if (!id) {
      return apiError(404, 'not_found', 'Provider not found');
    }

    const existing = options.registry.getConfiguredProviders().find((p) => p.id === id);
    if (!existing) {
      return apiError(404, 'not_found', 'Provider not found');
    }

    const body = await readJsonWithLimit(request, { maxBytes: options.maxBodyBytes });
    if (!isPlainObject(body)) {
      throw new PublicError(400, 'validation_error', 'Request body must be a JSON object');
    }

    let nextName = existing.name;
    if (body.name !== undefined) {
      if (typeof body.name !== 'string' || body.name.trim() === '') {
        throw new PublicError(400, 'validation_error', 'Provider name must be a non-empty string');
      }
      nextName = body.name.trim();
    }

    const secretKeys = getSecretKeysForRegistry(options.registry);
    let nextConfig: Record<string, unknown> = existing.config ?? {};
    if (body.config !== undefined) {
      if (!isPlainObject(body.config)) {
        throw new PublicError(400, 'validation_error', 'Provider config must be an object');
      }
      nextConfig = resolveRedactedConfigValues(body.config, existing.config ?? {}, secretKeys);
    }

    let updated: ConfigModelProvider;
    try {
      updated = await options.registry.updateProvider(id, nextName, nextConfig);
    } catch (err) {
      if (isPublicError(err)) throw err;
      throw new PublicError(
        400,
        'validation_error',
        err instanceof Error ? err.message : 'Invalid provider configuration',
      );
    }

    await emitAudit(
      options,
      actor,
      tenantId,
      'provider.update',
      'provider',
      updated.id,
      `Updated provider ${updated.name}`,
      { type: updated.type, name: updated.name },
    );

    const item: ProviderRouteItem = {
      id: updated.id,
      name: updated.name,
      type: updated.type,
      config: redactProviderConfig(updated.config ?? {}, secretKeys),
      chatModels: updated.chatModels ?? [],
      embeddingModels: updated.embeddingModels ?? [],
      models: cloneModelsByKind(
        updated,
        updated.chatModels ?? [],
        updated.embeddingModels ?? [],
      ),
      status: updated.status ?? 'ok',
      ...(updated.error !== undefined ? { error: updated.error } : {}),
    };
    return jsonNoStore(item, 200);
  } catch (error) {
    return handleRouteError(error, options, 'update');
  }
}

/** `DELETE <basePath>/:id` — removes a configured provider. */
export async function handleRemoveProvider(
  request: Request,
  providerId: string,
  options: ProviderRoutesOptions,
): Promise<Response> {
  try {
    const auth = await authorizeRequest(request, options, 'remove', true);
    if (auth instanceof Response) return auth;
    const { actor, tenantId } = auth;

    const id = parseProviderId(providerId);
    if (!id) {
      return apiError(404, 'not_found', 'Provider not found');
    }

    const existing = options.registry.getConfiguredProviders().find((p) => p.id === id);
    if (!existing) {
      return apiError(404, 'not_found', 'Provider not found');
    }

    await options.registry.removeProvider(id);

    await emitAudit(
      options,
      actor,
      tenantId,
      'provider.delete',
      'provider',
      id,
      `Deleted provider ${existing.name}`,
      { type: existing.type, name: existing.name },
    );

    return jsonNoStore({ id, deleted: true }, 200);
  } catch (error) {
    return handleRouteError(error, options, 'remove');
  }
}

/** `POST <basePath>/:id/models` — adds a custom model of any `ModelKind` to a provider. */
export async function handleAddProviderModel(
  request: Request,
  providerId: string,
  options: ProviderRoutesOptions,
): Promise<Response> {
  try {
    const auth = await authorizeRequest(request, options, 'addModel', true);
    if (auth instanceof Response) return auth;
    const { actor, tenantId } = auth;

    const id = parseProviderId(providerId);
    if (!id) {
      return apiError(404, 'not_found', 'Provider not found');
    }

    const existing = options.registry.getConfiguredProviders().find((p) => p.id === id);
    if (!existing) {
      return apiError(404, 'not_found', 'Provider not found');
    }

    const body = await readJsonWithLimit(request, { maxBytes: options.maxBodyBytes });
    if (!isPlainObject(body)) {
      throw new PublicError(400, 'validation_error', 'Request body must be a JSON object');
    }

    const key = typeof body.key === 'string' ? body.key.trim() : '';
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const kind = body.type ?? body.kind;

    if (!key) {
      throw new PublicError(400, 'validation_error', 'Model key is required');
    }
    if (!name) {
      throw new PublicError(400, 'validation_error', 'Model name is required');
    }
    if (!isModelKind(kind)) {
      throw new PublicError(
        400,
        'validation_error',
        `Model type must be one of: ${MODEL_KINDS.join(', ')}`,
      );
    }

    await options.registry.addProviderModel(id, kind, { key, name });

    await emitAudit(
      options,
      actor,
      tenantId,
      'provider_model.create',
      'provider_model',
      `${id}:${kind}:${key}`,
      `Added ${kind} model ${key} to provider ${existing.name}`,
      { providerId: id, type: kind, key, name },
    );

    return jsonNoStore({ providerId: id, type: kind, key, name }, 201);
  } catch (error) {
    return handleRouteError(error, options, 'addModel');
  }
}

/** `DELETE <basePath>/:id/models` — removes a custom model of any `ModelKind` from a provider. */
export async function handleRemoveProviderModel(
  request: Request,
  providerId: string,
  options: ProviderRoutesOptions,
): Promise<Response> {
  try {
    const auth = await authorizeRequest(request, options, 'removeModel', true);
    if (auth instanceof Response) return auth;
    const { actor, tenantId } = auth;

    const id = parseProviderId(providerId);
    if (!id) {
      return apiError(404, 'not_found', 'Provider not found');
    }

    const existing = options.registry.getConfiguredProviders().find((p) => p.id === id);
    if (!existing) {
      return apiError(404, 'not_found', 'Provider not found');
    }

    let rawKey: unknown;
    let rawKind: unknown;
    const contentType = request.headers.get('content-type') ?? '';
    if (contentType.includes('application/json') || request.body !== null) {
      const body = await readJsonWithLimit(request, { maxBytes: options.maxBodyBytes });
      if (!isPlainObject(body)) {
        throw new PublicError(400, 'validation_error', 'Request body must be a JSON object');
      }
      rawKey = body.key;
      rawKind = body.type ?? body.kind;
    } else {
      const searchParams = new URL(request.url).searchParams;
      rawKey = searchParams.get('key');
      rawKind = searchParams.get('type') ?? searchParams.get('kind');
    }

    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!key) {
      throw new PublicError(400, 'validation_error', 'Model key is required');
    }
    if (!isModelKind(rawKind)) {
      throw new PublicError(
        400,
        'validation_error',
        `Model type must be one of: ${MODEL_KINDS.join(', ')}`,
      );
    }

    await options.registry.removeProviderModel(id, rawKind, key);

    await emitAudit(
      options,
      actor,
      tenantId,
      'provider_model.delete',
      'provider_model',
      `${id}:${rawKind}:${key}`,
      `Removed ${rawKind} model ${key} from provider ${existing.name}`,
      { providerId: id, type: rawKind, key },
    );

    return jsonNoStore({ providerId: id, type: rawKind, key, deleted: true }, 200);
  } catch (error) {
    return handleRouteError(error, options, 'removeModel');
  }
}

/** Creates bound Web-Standard handlers for provider and model management. */
export function createProviderHandlers(options: ProviderRoutesOptions): ProviderHandlers {
  return {
    list: (request) => handleListProviders(request, options),
    create: (request) => handleCreateProvider(request, options),
    update: (request, providerId) => handleUpdateProvider(request, providerId, options),
    remove: (request, providerId) => handleRemoveProvider(request, providerId, options),
    addModel: (request, providerId) => handleAddProviderModel(request, providerId, options),
    removeModel: (request, providerId) => handleRemoveProviderModel(request, providerId, options),
    async collection(request) {
      if (request.method === 'GET') return handleListProviders(request, options);
      if (request.method === 'POST') return handleCreateProvider(request, options);
      return methodNotAllowed('GET, POST');
    },
    async item(request, providerId) {
      if (request.method === 'PATCH') return handleUpdateProvider(request, providerId, options);
      if (request.method === 'DELETE') return handleRemoveProvider(request, providerId, options);
      return methodNotAllowed('PATCH, DELETE');
    },
    async models(request, providerId) {
      if (request.method === 'POST') return handleAddProviderModel(request, providerId, options);
      if (request.method === 'DELETE') return handleRemoveProviderModel(request, providerId, options);
      return methodNotAllowed('POST, DELETE');
    },
  };
}

/**
 * Single Web-Standard router matching:
 * - `GET    <basePath>`
 * - `POST   <basePath>`
 * - `PATCH  <basePath>/:id`
 * - `DELETE <basePath>/:id`
 * - `POST   <basePath>/:id/models`
 * - `DELETE <basePath>/:id/models`
 */
export function createProviderRoutes(
  options: ProviderRoutesOptions,
): (request: Request) => Promise<Response> {
  const basePath = (options.basePath ?? DEFAULT_BASE_PATH).replace(/\/+$/, '');
  const handlers = createProviderHandlers(options);

  return async function providerRouter(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
    if (pathname === basePath) {
      return handlers.collection(request);
    }
    if (!pathname.startsWith(`${basePath}/`)) {
      return apiError(404, 'not_found', 'Not found');
    }

    const suffix = pathname.slice(basePath.length + 1);
    const segments = suffix.split('/').filter(Boolean);
    if (segments.length === 1) {
      let providerId: string;
      try {
        providerId = decodeURIComponent(segments[0]!);
      } catch {
        return apiError(404, 'not_found', 'Provider not found');
      }
      return handlers.item(request, providerId);
    }

    if (segments.length === 2 && segments[1] === 'models') {
      let providerId: string;
      try {
        providerId = decodeURIComponent(segments[0]!);
      } catch {
        return apiError(404, 'not_found', 'Provider not found');
      }
      return handlers.models(request, providerId);
    }

    return apiError(404, 'not_found', 'Not found');
  };
}

export interface ProviderOpenApiOptions {
  basePath?: string;
  cookieSecuritySchemeName?: string;
  bearerSecuritySchemeName?: string;
}

/** Builds OpenAPI 3.1.0 route descriptors for the six provider management endpoints. */
export function buildProviderOpenApiRoutes(
  options: ProviderOpenApiOptions = {},
): OpenApiRoute[] {
  const basePath = (options.basePath ?? DEFAULT_BASE_PATH).replace(/\/+$/, '');
  const cookieScheme = options.cookieSecuritySchemeName?.trim() || 'cookieAuth';
  const bearerScheme = options.bearerSecuritySchemeName?.trim() || 'bearerAuth';
  const security = [{ [bearerScheme]: [] }, { [cookieScheme]: [] }];

  const errorSchema = z.object({
    error: z.string(),
    message: z.string().optional(),
    requestId: z.string().optional(),
  });
  const modelSchema = z.object({
    key: z.string(),
    name: z.string(),
  });
  const modelKindSchema = z.enum(MODEL_KINDS);
  const providerSchema = z.object({
    id: z.string(),
    name: z.string(),
    type: z.string(),
    config: z.record(z.string(), z.unknown()),
    chatModels: z.array(modelSchema),
    embeddingModels: z.array(modelSchema),
    models: z.record(z.string(), z.array(modelSchema)).optional(),
    status: z.enum(['ok', 'error']),
    error: z.string().optional(),
  });
  const providerIdParams = z.object({
    id: z.string().min(1).describe('Provider identifier'),
  });

  return [
    {
      method: 'GET',
      path: basePath,
      operationId: 'listProviders',
      summary: 'List configured model providers and provider types',
      tags: ['Providers'],
      security,
      responses: {
        200: {
          description: 'Configured providers with discovered models and provider types',
          schema: z.object({
            providers: z.array(providerSchema),
            types: z.array(
              z.object({
                key: z.string(),
                name: z.string(),
                fields: z.record(z.string(), z.unknown()),
              }),
            ),
          }),
        },
        401: { description: 'Unauthorized', schema: errorSchema },
        403: { description: 'Forbidden', schema: errorSchema },
      },
    },
    {
      method: 'POST',
      path: basePath,
      operationId: 'createProvider',
      summary: 'Create a configured model provider',
      tags: ['Providers'],
      security,
      requestBody: z.object({
        type: z.string().min(1),
        name: z.string().min(1),
        config: z.record(z.string(), z.unknown()).optional(),
      }),
      responses: {
        201: { description: 'Created provider', schema: providerSchema },
        400: { description: 'Bad Request', schema: errorSchema },
        401: { description: 'Unauthorized', schema: errorSchema },
        403: { description: 'Forbidden', schema: errorSchema },
      },
    },
    {
      method: 'PATCH',
      path: `${basePath}/{id}`,
      operationId: 'updateProvider',
      summary: 'Update a configured model provider',
      tags: ['Providers'],
      security,
      params: providerIdParams,
      requestBody: z.object({
        name: z.string().min(1).optional(),
        config: z.record(z.string(), z.unknown()).optional(),
      }),
      responses: {
        200: { description: 'Updated provider', schema: providerSchema },
        400: { description: 'Bad Request', schema: errorSchema },
        401: { description: 'Unauthorized', schema: errorSchema },
        403: { description: 'Forbidden', schema: errorSchema },
        404: { description: 'Not Found', schema: errorSchema },
      },
    },
    {
      method: 'DELETE',
      path: `${basePath}/{id}`,
      operationId: 'deleteProvider',
      summary: 'Delete a configured model provider',
      tags: ['Providers'],
      security,
      params: providerIdParams,
      responses: {
        200: {
          description: 'Deleted provider',
          schema: z.object({ id: z.string(), deleted: z.boolean() }),
        },
        401: { description: 'Unauthorized', schema: errorSchema },
        403: { description: 'Forbidden', schema: errorSchema },
        404: { description: 'Not Found', schema: errorSchema },
      },
    },
    {
      method: 'POST',
      path: `${basePath}/{id}/models`,
      operationId: 'addProviderModel',
      summary: 'Add a custom model to a provider',
      tags: ['Providers'],
      security,
      params: providerIdParams,
      requestBody: z.object({
        key: z.string().min(1),
        name: z.string().min(1),
        type: modelKindSchema,
      }),
      responses: {
        201: {
          description: 'Added model',
          schema: z.object({
            providerId: z.string(),
            type: modelKindSchema,
            key: z.string(),
            name: z.string(),
          }),
        },
        400: { description: 'Bad Request', schema: errorSchema },
        401: { description: 'Unauthorized', schema: errorSchema },
        403: { description: 'Forbidden', schema: errorSchema },
        404: { description: 'Not Found', schema: errorSchema },
      },
    },
    {
      method: 'DELETE',
      path: `${basePath}/{id}/models`,
      operationId: 'removeProviderModel',
      summary: 'Remove a custom model from a provider',
      tags: ['Providers'],
      security,
      params: providerIdParams,
      requestBody: z.object({
        key: z.string().min(1),
        type: modelKindSchema,
      }),
      responses: {
        200: {
          description: 'Removed model',
          schema: z.object({
            providerId: z.string(),
            type: modelKindSchema,
            key: z.string(),
            deleted: z.boolean(),
          }),
        },
        400: { description: 'Bad Request', schema: errorSchema },
        401: { description: 'Unauthorized', schema: errorSchema },
        403: { description: 'Forbidden', schema: errorSchema },
        404: { description: 'Not Found', schema: errorSchema },
      },
    },
  ];
}
