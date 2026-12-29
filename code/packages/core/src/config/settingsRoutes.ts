/**
 * Web-Standard HTTP handlers for a service's own settings
 * (`@agent-fabric/core/config`): `GET` and `PATCH /api/settings`.
 *
 * Reading and writing need the admin right or, with `service` set, a right
 * covering `<service>:config:write`, whether the caller comes with a session or
 * an API key. A key marked `adminOnly` can be changed only with the admin role,
 * `*` or `<service>:admin`. Secrets leave the server only as `********`. A `PATCH`
 * is checked as a whole before anything is written; if the store then fails,
 * the values already written are put back.
 */

import { z } from 'zod';
import { createActor, normalizeTenantId, type Actor } from '../auth/actor.js';
import { writeAuditLog, type AuditEntryInput, type AuditStore } from '../auth/audit.js';
import { assertCsrf, type CsrfConfig } from '../auth/csrf.js';
import { isPlainObject } from '../auth/util.js';
import { readJsonWithLimit } from '../ops/bodyLimit.js';
import { apiError } from '../ops/errors.js';
import type { OpenApiRoute } from '../ops/openapi.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import { json } from '../ops/response.js';
import { mayConfigureService, serviceRightCovers } from '../contract/rights.js';
import { getSettingEnvValue } from './env.js';
import { ConfigLockedError, REDACTED, redactDocumentLeaves, type ConfigManager } from './manager.js';
import { UnknownSettingError, type SettingType, type SettingsSchema } from './schema.js';

const DEFAULT_BASE_PATH = '/api/settings';
const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const;
const SERVICE_UNAVAILABLE = 'Settings service unavailable';

/** `environment` values are locked; `saved` ones are stored; `default` comes from the schema. */
export type SettingSource = 'environment' | 'saved' | 'default';

export interface SettingsFieldItem {
  key: string;
  type: SettingType;
  label?: string;
  secret: boolean;
  /** A change takes effect only after a restart. */
  restart: boolean;
  /** Cannot be changed here: set by the environment, or the configuration is locked. */
  locked: boolean;
  options?: string[];
  description?: string;
  /** Name of the environment variable that can set the value. */
  env?: string;
}

export interface SettingsPayload {
  fields: SettingsFieldItem[];
  /** Typed values by key; `null` when unset, secrets as `********` (`''` when unset). */
  values: Record<string, unknown>;
  sources: Record<string, SettingSource>;
}

export interface SettingsUpdatePayload extends SettingsPayload {
  /** Changed keys that need a restart. */
  restartRequired: string[];
}

export type SettingsRouteAction = 'read' | 'update';

export type SettingsAuthorize = (
  request: Request,
  action: SettingsRouteAction,
) => Promise<Actor | Response | boolean | null> | Actor | Response | boolean | null;

export interface SettingsRoutesOptions {
  /** The service's own settings; every key must also be known to `manager`. */
  schema: SettingsSchema;
  manager: ConfigManager;
  /** Authenticates the caller (session or API key); see `service` for who gets through. */
  authorize: SettingsAuthorize;
  /** Receives one `settings.update` entry per write, without values. */
  audit: AuditStore | ((input: AuditEntryInput) => Promise<unknown> | unknown);
  /** The environment `manager` was built with; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /**
   * Short lower-case service name. When given, a right covering
   * `<service>:config:write` is enough, as is the admin right; `adminOnly`
   * keys still need the admin right, for which `<service>:admin` counts.
   */
  service?: string;
  /** Defaults to `'/api/settings'`. */
  basePath?: string;
  /** CSRF config for `PATCH`; pass `false` to disable. Defaults to `{}`. */
  csrf?: CsrfConfig | false;
  /** Maximum JSON request body size in bytes; defaults to `DEFAULT_MAX_JSON_BYTES`. */
  maxBodyBytes?: number;
  now?: () => Date;
  onError?: (error: unknown, context: { step: SettingsRouteAction }) => void;
}

export type SettingsWriteOptions = Pick<
  SettingsRoutesOptions,
  'schema' | 'manager' | 'audit' | 'env' | 'now' | 'onError' | 'service'
>;

export interface SettingsHandlers {
  read(request: Request): Promise<Response>;
  update(request: Request): Promise<Response>;
  collection(request: Request): Promise<Response>;
}

/** One key to write; `value === null` removes the saved value. */
interface Change {
  key: string;
  value: unknown;
}

const invalid = (message: string): Response => apiError(400, 'validation_error', message, { headers: NO_STORE_HEADERS });

function report(options: Pick<SettingsRoutesOptions, 'onError'>, error: unknown, step: SettingsRouteAction): void {
  try {
    options.onError?.(error, { step });
  } catch {
    // A failing onError hook must not alter the response.
  }
}

function errorResponse(options: SettingsRoutesOptions, error: unknown, step: SettingsRouteAction): Response {
  report(options, error, step);
  if (isPublicError(error)) {
    return apiError(error.status, error.code, error.message, { retryAfter: error.retryAfter, headers: NO_STORE_HEADERS });
  }
  return apiError(503, 'service_unavailable', SERVICE_UNAVAILABLE, { headers: NO_STORE_HEADERS });
}

async function authorizeAdmin(
  request: Request,
  options: SettingsRoutesOptions,
  action: SettingsRouteAction,
): Promise<Actor | Response> {
  const result = await options.authorize(request, action);
  if (result instanceof Response) return result;
  if (result === null || result === undefined) {
    return apiError(401, 'unauthorized', 'Authentication required', { headers: NO_STORE_HEADERS });
  }
  const actor = result === true ? createActor({ subject: 'admin', roles: ['admin'] }) : result || null;
  return actor !== null && mayConfigureService(actor, options.service)
    ? actor
    : apiError(403, 'forbidden', 'Admin right required', { headers: NO_STORE_HEADERS });
}

function sourceOf(options: Pick<SettingsWriteOptions, 'manager' | 'schema' | 'env'>, key: string): SettingSource {
  if (options.manager.getRaw(key) !== undefined) return 'saved';
  const field = options.schema.get(key);
  return field && getSettingEnvValue(field, options.env ?? process.env) !== undefined ? 'environment' : 'default';
}

const isSecretKey = (options: Pick<SettingsWriteOptions, 'schema' | 'manager'>, key: string): boolean =>
  options.schema.isSecret(key) || options.manager.isSecret(key);

/** The value as it may leave the server. */
function publicValue(options: Pick<SettingsWriteOptions, 'schema' | 'manager'>, key: string): unknown {
  const secret = isSecretKey(options, key);
  let text: string | undefined;
  try {
    text = options.manager.get(key);
  } catch (error) {
    if (secret) return REDACTED;
    throw error;
  }
  if (secret) return text ? REDACTED : '';
  if (text === undefined) return null;

  const type = options.schema.get(key)!.type;
  const paths = new Set(options.schema.getSecretPaths(key));
  if (type === 'boolean') return ['1', 'true', 'yes', 'on'].includes(text.trim().toLowerCase());
  if (type === 'int' || type === 'number') {
    return text.trim() !== '' && Number.isFinite(Number(text)) ? Number(text) : text;
  }
  if (type === 'json' || type === 'document') {
    try {
      return redactDocumentLeaves(JSON.parse(text) as unknown, paths);
    } catch {
      // Unreadable text may still hold a secret.
      if (paths.size > 0) return REDACTED;
    }
  }
  return redactDocumentLeaves(text);
}

function snapshot(options: SettingsWriteOptions): SettingsPayload {
  const fields: SettingsFieldItem[] = [];
  const values: Record<string, unknown> = {};
  const sources: Record<string, SettingSource> = {};
  for (const key of options.schema.keys) {
    const field = options.schema.get(key)!;
    const source = sourceOf(options, key);
    sources[key] = source;
    values[key] = publicValue(options, key);
    fields.push({
      key,
      type: field.type,
      ...(field.label ? { label: field.label } : {}),
      secret: options.schema.isSecret(key),
      restart: field.restart === true,
      locked: options.manager.isLocked || source === 'environment',
      ...(field.options ? { options: [...field.options] } : {}),
      ...(field.description ? { description: field.description } : {}),
      ...(field.env ? { env: field.env } : {}),
    });
  }
  return { fields, values, sources };
}

function fitsType(value: unknown, type: SettingType, choices: readonly string[] | undefined): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'int':
      return Number.isSafeInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'choice':
      return typeof value === 'string' && choices?.includes(value) === true;
    case 'document':
      return isPlainObject(value);
    default:
      return true;
  }
}

/** Whether the actor may change `adminOnly` keys. */
function mayChangeAdminOnly(actor: Actor, service: string | undefined): boolean {
  if (actor.roles?.includes('admin') === true) return true;
  return [...(actor.scopes ?? []), ...(actor.grants ?? [])].some(
    (held) => held === '*' || (service !== undefined && serviceRightCovers(service, held, `${service}:admin`)),
  );
}

/** Checks the whole body; returns the changes, or the refusal. */
function parseChanges(
  options: SettingsWriteOptions,
  actor: Actor,
  body: Record<string, unknown>,
): Change[] | Response {
  const changes: Change[] = [];
  for (const [key, value] of Object.entries(body)) {
    if (!options.schema.has(key)) throw new UnknownSettingError(key);
    // The mask sent back keeps the secret.
    if (value === REDACTED && isSecretKey(options, key)) continue;
    if (options.schema.get(key)!.adminOnly && !mayChangeAdminOnly(actor, options.service)) {
      return apiError(403, 'forbidden', `Admin right required to change setting "${key}"`, { headers: NO_STORE_HEADERS });
    }
    if (options.manager.isLocked) throw new ConfigLockedError();
    if (sourceOf(options, key) === 'environment') {
      return apiError(409, 'config_locked', `Setting "${key}" is set by the environment`, { headers: NO_STORE_HEADERS });
    }
    const type = options.schema.get(key)!.type;
    if (value !== null && !fitsType(value, type, options.schema.getOptions(key))) {
      return invalid(`Invalid value for setting "${key}" of type "${type}"`);
    }
    changes.push({ key, value });
  }
  return changes;
}

async function write({ manager, schema }: SettingsWriteOptions, { key, value }: Change): Promise<void> {
  if (value === null) return manager.delete(key);
  const type = schema.get(key)!.type;
  if (type === 'document' || (type === 'json' && schema.getSecretPaths(key).length > 0 && isPlainObject(value))) {
    return manager.setDocument(key, value as Record<string, unknown>);
  }
  await manager.set(key, type === 'string' || type === 'choice' ? (value as string) : JSON.stringify(value));
}

/** Remembers the saved state of `key` and returns how to bring it back. */
function remember(options: SettingsWriteOptions, key: string): () => Promise<void> {
  const { manager } = options;
  if (manager.getRaw(key) === undefined) return () => manager.delete(key);
  const secret = manager.isSecret(key);
  let value: string;
  try {
    value = manager.get(key)!;
  } catch (error) {
    // An unreadable old secret cannot be written again.
    return () => Promise.reject(error);
  }
  return () => manager.set(key, value, { secret, declassify: true });
}

/** Writes every change, or none: a failure puts the earlier values back. */
async function writeAll(options: SettingsWriteOptions, changes: readonly Change[]): Promise<void> {
  const undo: Array<() => Promise<void>> = [];
  try {
    for (const change of changes) {
      undo.push(remember(options, change.key));
      await write(options, change);
    }
  } catch (error) {
    for (const restore of undo.reverse()) {
      try {
        await restore();
      } catch (restoreError) {
        report(options, restoreError, 'update');
      }
    }
    throw error;
  }
}

/** One update at a time per manager, so that putting values back cannot undo another caller. */
const queues = new WeakMap<ConfigManager, Promise<unknown>>();

function inTurn<T>(manager: ConfigManager, task: () => Promise<T>): Promise<T> {
  const result = (queues.get(manager) ?? Promise.resolve()).then(task);
  queues.set(manager, result.catch(() => undefined));
  return result;
}

async function recordAudit(options: SettingsWriteOptions, actor: Actor, changes: readonly Change[]): Promise<void> {
  const keys = changes.filter((change) => change.value !== null).map((change) => change.key);
  const reset = changes.filter((change) => change.value === null).map((change) => change.key);
  const entry: AuditEntryInput = {
    actor: actor.subject ?? null,
    authMethod: actor.authMethod ?? null,
    resourceType: 'settings',
    resourceId: 'settings',
    action: 'settings.update',
    summary: `Changed settings: ${[...keys, ...reset].join(', ')}`,
    detail: { keys, reset },
    tenantId: normalizeTenantId(actor.tenantId),
  };
  if (typeof options.audit === 'function') await options.audit(entry);
  else await writeAuditLog(entry, { store: options.audit, now: options.now });
}

async function read(request: Request, options: SettingsRoutesOptions): Promise<Response> {
  try {
    const actor = await authorizeAdmin(request, options, 'read');
    if (actor instanceof Response) return actor;
    await options.manager.load();
    return json(snapshot(options), 200, NO_STORE_HEADERS);
  } catch (error) {
    return errorResponse(options, error, 'read');
  }
}

/**
 * Applies a settings patch object through the shared validation, atomic write,
 * and audit path used by `PATCH /api/settings`.
 */
export async function applySettingsChanges(
  options: SettingsWriteOptions,
  actor: Actor,
  body: Record<string, unknown>,
  beforeWrite?: () => Promise<Response | undefined> | Response | undefined,
): Promise<Response> {
  return inTurn(options.manager, async () => {
    await options.manager.load();
    if (beforeWrite) {
      const blocked = await beforeWrite();
      if (blocked) return blocked;
    }
    const changes = parseChanges(options, actor, body);
    if (changes instanceof Response) return changes;
    try {
      await writeAll(options, changes);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Cannot preserve redacted secret')) {
        return invalid(error.message);
      }
      throw error;
    }
    if (changes.length > 0) {
      try {
        await recordAudit(options, actor, changes);
      } catch (error) {
        // The values are saved; a failed answer would claim otherwise.
        report(options, error, 'update');
      }
    }
    const restartRequired = changes.map(({ key }) => key).filter((key) => options.schema.get(key)!.restart === true);
    return json({ ...snapshot(options), restartRequired }, 200, NO_STORE_HEADERS);
  });
}

async function update(request: Request, options: SettingsRoutesOptions): Promise<Response> {
  try {
    const actor = await authorizeAdmin(request, options, 'update');
    if (actor instanceof Response) return actor;
    if (options.csrf !== false) assertCsrf(request, options.csrf ?? {});
    const body = await readJsonWithLimit(request, { maxBytes: options.maxBodyBytes });
    if (!isPlainObject(body)) return invalid('Request body must be a JSON object');

    return await applySettingsChanges(options, actor, body);
  } catch (error) {
    return errorResponse(options, error, 'update');
  }
}

/** Creates bound Web-Standard handlers for `GET` and `PATCH` of the settings. */
export function createSettingsHandlers(options: SettingsRoutesOptions): SettingsHandlers {
  return {
    read: (request) => read(request, options),
    update: (request) => update(request, options),
    async collection(request) {
      if (request.method === 'GET') return read(request, options);
      if (request.method === 'PATCH') return update(request, options);
      return apiError(405, 'method_not_allowed', 'Method not allowed', { headers: { allow: 'GET, PATCH' } });
    },
  };
}

/** Single Web-Standard router for `GET` and `PATCH <basePath>`. */
export function createSettingsRoutes(options: SettingsRoutesOptions): (request: Request) => Promise<Response> {
  const basePath = (options.basePath ?? DEFAULT_BASE_PATH).replace(/\/+$/, '');
  const handlers = createSettingsHandlers(options);
  return async (request) => {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '');
    if (pathname !== basePath) return apiError(404, 'not_found', 'Not found', { headers: NO_STORE_HEADERS });
    return handlers.collection(request);
  };
}

export interface SettingsOpenApiOptions {
  basePath?: string;
  cookieSecuritySchemeName?: string;
  bearerSecuritySchemeName?: string;
}

/** OpenAPI descriptions of the addresses served by {@link createSettingsRoutes}. */
export function buildSettingsOpenApiRoutes(options: SettingsOpenApiOptions = {}): OpenApiRoute[] {
  const path = (options.basePath ?? DEFAULT_BASE_PATH).replace(/\/+$/, '');
  const security = [
    { [options.bearerSecuritySchemeName?.trim() || 'bearerAuth']: [] },
    { [options.cookieSecuritySchemeName?.trim() || 'cookieAuth']: [] },
  ];
  const errorSchema = z.object({ error: z.string(), message: z.string().optional(), requestId: z.string().optional() });
  const state = z.object({
    fields: z.array(
      z.object({
        key: z.string(),
        type: z.enum(['string', 'boolean', 'number', 'int', 'json', 'document', 'choice']),
        secret: z.boolean(),
        restart: z.boolean(),
        locked: z.boolean(),
        options: z.array(z.string()).optional(),
        description: z.string().optional(),
        env: z.string().optional(),
      }),
    ),
    values: z.record(z.string(), z.unknown()),
    sources: z.record(z.string(), z.enum(['environment', 'saved', 'default'])),
  });
  const refusals = (...codes: Array<[number, string]>) =>
    Object.fromEntries(codes.map(([status, description]) => [status, { description, schema: errorSchema }]));
  const common: Array<[number, string]> = [[401, 'Unauthorized'], [403, 'Forbidden'], [503, 'Service Unavailable']];
  return [
    {
      method: 'GET',
      path,
      operationId: 'getSettings',
      summary: 'Read the settings of the service (admins only; secrets are masked)',
      tags: ['Settings'],
      security,
      responses: { 200: { description: 'Fields, values and their origin', schema: state }, ...refusals(...common) },
    },
    {
      method: 'PATCH',
      path,
      operationId: 'updateSettings',
      summary: 'Save the sent settings, all or none; null removes a saved value, ******** keeps a secret',
      tags: ['Settings'],
      security,
      requestBody: z.record(z.string(), z.unknown()),
      responses: {
        200: { description: 'The settings after the change', schema: state.extend({ restartRequired: z.array(z.string()) }) },
        ...refusals(...common, [400, 'Bad Request'], [409, 'Conflict'], [413, 'Payload Too Large']),
      },
    },
  ];
}
