import { BodyTooLargeError, InvalidJsonError, readJsonWithLimit } from '@agent-fabric/core/ops';
import type { ProviderConstructor } from '../base/provider.js';
import { providers as builtInProviders } from '../providers/index.js';
import type { FetchLike, UIConfigField } from '../types.js';
import {
  type AuthResult,
  type FieldError,
  type ModelKind,
  type ModelSettingsRegistry,
  type ProviderRecord,
  type ProviderRuntime,
  type ProviderView,
  type ProvidersResponse,
  type SecretsPort,
  type TestResult,
} from './contract.js';
import { getPath, isPlainObject, leafPaths } from './paths.js';
import { DEFAULT_TEST_TIMEOUT_MS, probeProvider } from './probe.js';
import { createScrubber } from './scrub.js';
import { secretPaths } from './secrets.js';

export interface ExtraContext {
  /** In the order the service gives them; read again on every request. */
  roles: readonly string[];
  userId: string;
  tenantId: string;
  isAdmin: boolean;
  operator?: boolean;
}

export interface AuditEvent {
  action: 'provider.create' | 'provider.update' | 'provider.delete' | 'provider.test' | 'model.add' | 'model.remove';
  outcome: 'success' | 'failure';
  userId: string;
  tenantId: string;
  providerId?: string;
  providerType?: string;
  /** Config field names or a model key. Never config values. */
  detail?: Record<string, unknown>;
}

export interface ModelSettingsOptions {
  registry: ModelSettingsRegistry;
  secrets: SecretsPort;
  /** Session and CSRF checks stay in the service; a `Response` is returned as is. */
  auth: (req: Request) => AuthResult | Response | Promise<AuthResult | Response>;
  audit: (event: AuditEvent) => void | Promise<void>;
  /** Service-specific fields; `provider` is `undefined` for a provider not yet added. */
  extra?: (
    provider: ProviderRecord | undefined,
    type: string,
    ctx: ExtraContext,
  ) => UIConfigField[] | Promise<UIConfigField[]>;
  validateExtra?: (
    provider: { id?: string; name: string; type: string },
    mergedConfig: Record<string, any>,
  ) => FieldError[] | Promise<FieldError[]>;
  /** Read-only live state, added to `GET /api/providers` and never stored. */
  runtime?: (provider: ProviderRecord) => ProviderRuntime | undefined | Promise<ProviderRuntime | undefined>;
  /** Replaces the connection probe. It receives the stored provider, secrets included. */
  test?: (provider: ProviderRecord, ctx: { signal: AbortSignal }) => Promise<TestResult>;
  /** Ordered role names for `extra`'s `ctx.roles`; `auth`'s `roles` are used otherwise. */
  roles?: (req: Request) => readonly string[] | Promise<readonly string[]>;
  /** Limit of one connection test; default 15 s. */
  testTimeoutMs?: number;
  /** Outbound fetch of the built-in probe, e.g. a guarded fetch. */
  fetchImpl?: FetchLike;
  /** Provider types offered and tested; default: the built-in adapters. */
  providers?: Record<string, ProviderConstructor<any>>;
}

export interface RouteContext {
  params?: { id?: string } | Promise<{ id?: string }>;
}

export type RouteHandler = (req: Request, context?: RouteContext) => Promise<Response>;

export interface ModelSettingsHandlers {
  /** `/api/providers` */
  providers: { GET: RouteHandler; POST: RouteHandler };
  /** `/api/providers/[id]` */
  provider: { PATCH: RouteHandler; DELETE: RouteHandler };
  /** `/api/providers/[id]/models` */
  providerModels: { GET: RouteHandler; POST: RouteHandler; DELETE: RouteHandler };
  /** `/api/providers/[id]/test` */
  providerTest: { POST: RouteHandler };
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const MAX_BODY_BYTES = 64 * 1024;
const MIN_KEY_LENGTH_FOR_PREFIX = 20;
const ADDRESS_KEY = /(^|\.)(base_?url|endpoint)$/i;
const SECRET_KEY = /(api[_-]?key|secret|password|token)$/i;
const REENTER = 'enter the key again';

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly fields?: FieldError[],
  ) {
    super(message);
  }
}

const invalid = (fields: FieldError[]): HttpError => new HttpError(400, 'Invalid provider configuration', fields);

/** Keys that look secret are treated as secrets even when no field declares them. */
function withImplicitSecrets(fields: UIConfigField[], ...configs: Record<string, any>[]): UIConfigField[] {
  const byKey = new Map(fields.map((field) => [field.key, field]));
  const found = ['apiKey', ...configs.flatMap((config) => leafPaths(config))];
  for (const key of found) {
    if (SECRET_KEY.test(key) && byKey.get(key)?.type !== 'password') {
      byKey.set(key, { type: 'password', name: key, key, required: false, description: key, scope: 'server' });
    }
  }
  return [...byKey.values()];
}

function secretValues(config: Record<string, any>, fields: readonly UIConfigField[]): unknown[] {
  return secretPaths(fields).map((path) => getPath(config, path));
}

function origin(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') return '';
  try {
    const url = new URL(value.trim());
    return `${url.protocol}//${url.host}`;
  } catch {
    return value.trim();
  }
}

/** True when any address the config points at moves to another scheme, host or port. */
function addressChanged(
  stored: Record<string, any>,
  merged: Record<string, any>,
  fields: readonly UIConfigField[],
): boolean {
  const declared = fields.find((field) => field.key === 'baseURL');
  const fallback = declared && 'default' in declared ? declared.default : undefined;
  const paths = new Set(['baseURL', ...[stored, merged].flatMap((c) => leafPaths(c)).filter((p) => ADDRESS_KEY.test(p))]);
  // A nested address that is unset falls back to the provider's own.
  const effective = (config: Record<string, any>, path: string) =>
    origin(getPath(config, path) || config.baseURL || fallback);
  return [...paths].some((path) => effective(stored, path) !== effective(merged, path));
}

export function createModelSettingsHandlers(options: ModelSettingsOptions): ModelSettingsHandlers {
  const { registry, secrets } = options;
  const types = options.providers ?? builtInProviders;
  const testTimeoutMs = options.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
  const typeOf = (type: string) => (Object.hasOwn(types, type) ? types[type] : undefined);

  async function context(req: Request, auth: AuthResult): Promise<ExtraContext> {
    return {
      roles: [...((await options.roles?.(req)) ?? auth.roles ?? [])],
      userId: auth.userId,
      tenantId: auth.tenantId,
      isAdmin: auth.isAdmin,
      operator: auth.operator,
    };
  }

  /** The fields of the type, with the service's own added or overriding. */
  async function declaredFields(provider: ProviderRecord | undefined, type: string, ctx: ExtraContext) {
    const safe = provider && {
      ...provider,
      config: secrets.redact(
        provider.config,
        withImplicitSecrets(typeOf(provider.type)?.getProviderConfigFields() ?? [], provider.config),
      ),
    };
    const fields = new Map<string, UIConfigField>();
    for (const field of typeOf(type)?.getProviderConfigFields() ?? []) fields.set(field.key, field);
    for (const field of (await options.extra?.(safe, type, ctx)) ?? []) fields.set(field.key, field);
    return [...fields.values()];
  }

  const publicFields = (fields: UIConfigField[]): UIConfigField[] =>
    fields.map((field) => {
      if (field.type !== 'password') return field;
      const { default: _default, ...rest } = field;
      return rest;
    });

  async function view(record: ProviderRecord, ctx: ExtraContext, canWrite: boolean): Promise<ProviderView> {
    const declared = await declaredFields(record, record.type, ctx);
    const fields = withImplicitSecrets(declared, record.config);
    const scrub = createScrubber(secretValues(record.config, fields));
    const out: ProviderView = {
      id: record.id,
      name: record.name,
      type: record.type,
      chatModels: record.chatModels ?? [],
      embeddingModels: record.embeddingModels ?? [],
    };
    if (canWrite) {
      out.config = secrets.redact(record.config, fields);
      out.fields = publicFields(declared);
    }
    const key = record.config.apiKey;
    try {
      const runtime = await options.runtime?.({ ...record, config: secrets.redact(record.config, fields) });
      if (runtime) out.runtime = { sessions: runtime.sessions, maxSessions: runtime.maxSessions };
    } catch (err) {
      console.error('Model settings: runtime() failed', scrub.text(String(err)));
    }
    const safe = scrub.deep(out);
    if (canWrite && typeof key === 'string' && key.length >= MIN_KEY_LENGTH_FOR_PREFIX) {
      safe.key_prefix = key.slice(-4);
    }
    return safe;
  }

  const canWrite = (auth: AuthResult): boolean => (typeof auth.operator === 'boolean' ? auth.operator : auth.isAdmin);

  function route(
    write: boolean,
    handle: (req: Request, auth: AuthResult, routeContext?: RouteContext) => Promise<Response>,
  ): RouteHandler {
    return async (req, routeContext) => {
      try {
        const auth = await options.auth(req);
        if (auth instanceof Response) return auth;
        if (!auth.ok) return jsonResponse({ error: 'Unauthorized' }, 401);
        if (write && !canWrite(auth)) return jsonResponse({ error: 'Forbidden' }, 403);
        return await handle(req, auth, routeContext);
      } catch (err) {
        if (err instanceof HttpError) {
          return jsonResponse({ error: err.message, ...(err.fields && { fields: err.fields }) }, err.status);
        }
        if (err instanceof BodyTooLargeError || err instanceof InvalidJsonError) {
          return jsonResponse({ error: err.message }, err.status);
        }
        // The message may quote stored secrets, so only the class is logged.
        console.error('Model settings request failed:', err instanceof Error ? err.name : typeof err);
        return jsonResponse({ error: 'Request failed' }, 500);
      }
    };
  }

  async function body(req: Request): Promise<Record<string, any>> {
    const parsed = await readJsonWithLimit(req, { maxBytes: MAX_BODY_BYTES });
    if (!isPlainObject(parsed)) throw new HttpError(400, 'Request body must be a JSON object');
    return parsed;
  }

  async function find(req: Request, routeContext?: RouteContext): Promise<ProviderRecord> {
    let id = (await routeContext?.params)?.id;
    if (!id) {
      const parts = new URL(req.url).pathname.split('/').filter(Boolean);
      const at = parts.lastIndexOf('providers');
      id = at >= 0 && parts[at + 1] ? decodeURIComponent(parts[at + 1]!) : undefined;
    }
    const record = (await registry.getActiveProviders()).find((p) => p.id === id);
    if (!record) throw new HttpError(404, 'Provider not found');
    return record;
  }

  /** Runs a store change and audits its outcome, whichever it is. */
  async function audited<T>(
    auth: AuthResult,
    event: Omit<AuditEvent, 'outcome' | 'userId' | 'tenantId'>,
    change: () => T | Promise<T>,
  ): Promise<T> {
    try {
      const result = await change();
      await record(auth, event, 'success');
      return result;
    } catch (err) {
      await record(auth, event, 'failure');
      throw err;
    }
  }

  async function record(
    auth: AuthResult,
    event: Omit<AuditEvent, 'outcome' | 'userId' | 'tenantId'>,
    outcome: AuditEvent['outcome'],
  ): Promise<void> {
    try {
      await options.audit({ ...event, outcome, userId: auth.userId, tenantId: auth.tenantId });
    } catch {
      console.error(`Model settings: audit sink failed for ${event.action}`);
    }
  }

  /** Merge, then every check on the merged result. */
  async function prepare(
    auth: AuthResult,
    target: { id?: string; name: string; type: string },
    stored: Record<string, any>,
    incoming: Record<string, any>,
    declared: UIConfigField[],
  ): Promise<{ config: Record<string, any>; fields: UIConfigField[] }> {
    const fields = withImplicitSecrets(declared, stored, incoming);
    const config = secrets.merge(stored, incoming, fields);
    const scrub = createScrubber([...secretValues(stored, fields), ...secretValues(config, fields)]);

    if (auth.operator !== true && Boolean(config.allowHttp) !== Boolean(stored.allowHttp)) {
      throw invalid([{ field: 'allowHttp', message: 'only an operator may change this' }]);
    }

    // A stored secret is bound to the address it was entered for.
    if (target.id && addressChanged(stored, config, fields)) {
      const carried = secretPaths(fields).filter((path) => {
        const kept = getPath(stored, path);
        return Boolean(kept) && kept !== 'not-needed' && getPath(config, path) === kept && getPath(incoming, path) !== kept;
      });
      if (carried.length) throw invalid(carried.map((field) => ({ field, message: REENTER })));
    }

    const Provider = typeOf(target.type);
    if (Provider) {
      try {
        Provider.parseAndValidate(config);
      } catch (err) {
        throw new HttpError(400, scrub.text(err instanceof Error ? err.message : 'Invalid configuration'));
      }
    }

    const errors = (await options.validateExtra?.(target, config)) ?? [];
    if (errors.length) {
      throw invalid(errors.map((e) => ({ field: e.field, message: scrub.text(e.message) })));
    }
    return { config, fields };
  }

  function configOf(input: Record<string, any>): Record<string, any> {
    if (input.config === undefined) return {};
    if (!isPlainObject(input.config)) throw new HttpError(400, 'config must be an object');
    return input.config;
  }

  function nameOf(value: unknown): string {
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name) throw invalid([{ field: 'name', message: 'a name is required' }]);
    return name;
  }

  function kindOf(value: unknown): ModelKind {
    if (value !== 'chat' && value !== 'embedding') throw new HttpError(400, 'type must be "chat" or "embedding"');
    return value;
  }

  const list = route(false, async (req, auth) => {
    const ctx = await context(req, auth);
    const writer = canWrite(auth);
    const records = await registry.getActiveProviders();
    const response: ProvidersResponse = {
      providers: await Promise.all(records.map((p) => view(p, ctx, writer))),
      providerTypes: writer
        ? await Promise.all(
            Object.entries(types).map(async ([key, Provider]) => ({
              key,
              name: Provider.getProviderMetadata().name,
              fields: publicFields(await declaredFields(undefined, key, ctx)),
            })),
          )
        : [],
      canWrite: writer,
    };
    return jsonResponse(response);
  });

  const create = route(true, async (req, auth) => {
    const input = await body(req);
    const type = typeof input.type === 'string' ? input.type : '';
    const ctx = await context(req, auth);
    const declared = await declaredFields(undefined, type, ctx);
    if (!typeOf(type) && declared.length === 0) throw invalid([{ field: 'type', message: 'unknown provider type' }]);
    const name = nameOf(input.name);
    const { config } = await prepare(auth, { name, type }, {}, configOf(input), declared);
    const added = await audited(
      auth,
      { action: 'provider.create', providerType: type, detail: { fields: Object.keys(config) } },
      () => registry.addProvider(type, name, config),
    );
    const stored = { chatModels: [], embeddingModels: [], ...(added as object), type, name, config } as unknown as ProviderRecord;
    return jsonResponse({ provider: await view(stored, ctx, true) }, 201);
  });

  const update = route(true, async (req, auth, routeContext) => {
    const existing = await find(req, routeContext);
    const input = await body(req);
    const ctx = await context(req, auth);
    const name = input.name === undefined ? existing.name : nameOf(input.name);
    const { config } = await prepare(
      auth,
      { id: existing.id, name, type: existing.type },
      existing.config,
      configOf(input),
      await declaredFields(existing, existing.type, ctx),
    );
    await audited(
      auth,
      {
        action: 'provider.update',
        providerId: existing.id,
        providerType: existing.type,
        detail: { fields: Object.keys(configOf(input)) },
      },
      () => registry.updateProvider(existing.id, name, config),
    );
    return jsonResponse({ provider: await view({ ...existing, name, config }, ctx, true) });
  });

  const remove = route(true, async (req, auth, routeContext) => {
    const existing = await find(req, routeContext);
    await audited(auth, { action: 'provider.delete', providerId: existing.id, providerType: existing.type }, () =>
      registry.removeProvider(existing.id),
    );
    return jsonResponse({ ok: true });
  });

  const listModels = route(false, async (req, auth, routeContext) => {
    const existing = await find(req, routeContext);
    const { chatModels, embeddingModels } = await view(existing, await context(req, auth), canWrite(auth));
    return jsonResponse({ chatModels, embeddingModels });
  });

  const addModel = route(true, async (req, auth, routeContext) => {
    const existing = await find(req, routeContext);
    const input = await body(req);
    const kind = kindOf(input.type);
    const key = typeof input.key === 'string' ? input.key.trim() : '';
    if (!key) throw invalid([{ field: 'key', message: 'a model key is required' }]);
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : key;
    await audited(
      auth,
      { action: 'model.add', providerId: existing.id, providerType: existing.type, detail: { type: kind, key } },
      () => registry.addProviderModel(existing.id, kind, { key, name }),
    );
    return jsonResponse({ model: { key, name } }, 201);
  });

  const removeModel = route(true, async (req, auth, routeContext) => {
    const existing = await find(req, routeContext);
    const input = await body(req);
    const kind = kindOf(input.type);
    const key = typeof input.key === 'string' ? input.key : '';
    if (!key) throw invalid([{ field: 'key', message: 'a model key is required' }]);
    await audited(
      auth,
      { action: 'model.remove', providerId: existing.id, providerType: existing.type, detail: { type: kind, key } },
      () => registry.removeProviderModel(existing.id, kind, key),
    );
    return jsonResponse({ ok: true });
  });

  // The request body is never read: the test runs on the stored configuration only.
  const test = route(true, async (req, auth, routeContext) => {
    const existing = await find(req, routeContext);
    const ctx = await context(req, auth);
    const fields = withImplicitSecrets(await declaredFields(existing, existing.type, ctx), existing.config);
    const scrub = createScrubber(secretValues(existing.config, fields));
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Connection test timed out after ${testTimeoutMs / 1000} s`));
        controller.abort();
      }, testTimeoutMs);
    });

    let result: TestResult;
    try {
      const record = structuredClone(existing);
      result = await Promise.race([
        options.test
          ? options.test(record, { signal: controller.signal })
          : probeProvider(record, {
              providers: types,
              fetchImpl: options.fetchImpl,
              timeoutMs: testTimeoutMs,
              signal: controller.signal,
            }),
        deadline,
      ]);
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
    }

    const answer: TestResult = { ok: result.ok === true };
    if (typeof result.modelsCount === 'number') answer.modelsCount = result.modelsCount;
    if (result.sample) answer.sample = scrub.text(String(result.sample)).slice(0, 200);
    if (result.reasoningOnly) answer.reasoningOnly = true;
    if (result.error) answer.error = scrub.text(String(result.error)).slice(0, 500);
    await record(
      auth,
      { action: 'provider.test', providerId: existing.id, providerType: existing.type },
      answer.ok ? 'success' : 'failure',
    );
    return jsonResponse(answer);
  });

  return {
    providers: { GET: list, POST: create },
    provider: { PATCH: update, DELETE: remove },
    providerModels: { GET: listModels, POST: addModel, DELETE: removeModel },
    providerTest: { POST: test },
  };
}
