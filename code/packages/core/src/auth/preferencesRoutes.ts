/**
 * Web-Standard handlers for the preferences of the signed-in user
 * (`@agent-fabric/core/auth`): `GET` and `PATCH /api/user/preferences`.
 *
 * No address names a user, so nobody reaches another user's preferences.
 */

import { z } from 'zod';
import { readJsonWithLimit } from '../ops/bodyLimit.js';
import { apiError } from '../ops/errors.js';
import type { OpenApiRoute } from '../ops/openapi.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import { jsonResponse } from '../ops/response.js';
import { normalizeTenantId } from './actor.js';
import { writeAuditLog, type AuditEntryInput, type AuditStore } from './audit.js';
import { assertCsrf, type CsrfConfig } from './csrf.js';
import type { PreferencesOwner, PreferencesStore } from './preferencesStore.js';
import { NO_STORE_HEADERS } from './routeSupport.js';
import { isPlainObject } from './util.js';

const PATH = '/api/user/preferences';
/** At most this many bytes of JSON are kept per user. */
const MAX_PREFERENCES_BYTES = 16 * 1024;
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

/** The keys every service knows. */
const CORE_SHAPE = {
  theme: z.enum(['light', 'dark', 'system']),
  density: z.enum(['comfortable', 'compact']),
  /** A language tag such as `en` or `de-CH`. */
  language: z.string().max(35).regex(/^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/, 'must be a language tag'),
  voice: z.strictObject({ name: z.string().min(1).max(100).optional(), readAloud: z.boolean().optional() }),
  /** Text for the agents. */
  instructions: z.string().max(4000),
  measurementUnits: z.enum(['metric', 'imperial']),
};

export interface Preferences {
  theme?: 'light' | 'dark' | 'system';
  density?: 'comfortable' | 'compact';
  language?: string;
  voice?: { name?: string; readAloud?: boolean };
  instructions?: string;
  measurementUnits?: 'metric' | 'imperial';
  /** Keys of the service. */
  [key: string]: unknown;
}

export type PreferencesRouteAction = 'read' | 'write';

export interface PreferencesUser {
  /** The user the preferences belong to; for an API key, the owner of the key. */
  subject?: string;
  tenantId?: string | null;
  authMethod?: string;
}

export interface PreferencesRoutesOptions {
  /** `createDbPreferencesStore(db)`. */
  store: PreferencesStore;
  /**
   * Authenticates the caller (session or API key) and checks the right for the
   * action: `null` answers 401, a `Response` is passed on (for example 403).
   */
  authorize: (request: Request, action: PreferencesRouteAction) => Promise<PreferencesUser | Response | null> | PreferencesUser | Response | null;
  /** Receives one entry per write, with the names of the changed keys only. */
  audit: AuditStore | ((input: AuditEntryInput) => Promise<unknown> | unknown);
  /** The keys of the service, added to the core ones. Use `z.strictObject` for nested objects. */
  schema?: z.ZodObject;
  /** Defaults to `'/api/user/preferences'`. */
  basePath?: string;
  /** CSRF config for writes; pass `false` to disable. Defaults to `{}`. */
  csrf?: CsrfConfig | false;
  /** Maximum JSON request body size in bytes; defaults to 64 KiB. */
  maxBodyBytes?: number;
  now?: () => Date;
  onError?: (error: unknown, context: { step: PreferencesRouteAction }) => void;
}

export interface PreferencesHandlers {
  get(request: Request): Promise<Response>;
  update(request: Request): Promise<Response>;
  collection(request: Request): Promise<Response>;
}

type Shape = Record<string, z.ZodType>;

function shapeOf(schema: z.ZodObject | undefined): Shape {
  const own = (schema?.shape ?? {}) as Shape;
  const taken = Object.keys(own).filter((key) => Object.hasOwn(CORE_SHAPE, key));
  if (taken.length > 0) throw new Error(`Preference keys of core cannot be redefined: ${taken.join(', ')}`);
  return { ...CORE_SHAPE, ...own };
}

const refuse = (status: number, code: string, message: string, headers: Record<string, string> = {}): Response =>
  apiError(status, code, message, { headers: { ...NO_STORE_HEADERS, ...headers } });

/** A refusal thrown out of the change of the stored preferences. */
class Refusal extends Error {
  constructor(readonly response: Response) {
    super('refused');
  }
}
const invalid = (message: string): Refusal => new Refusal(refuse(400, 'validation_error', message));

/** JSON merge patch (RFC 7386): objects merge, `null` removes. */
function merge(current: unknown, patch: unknown): unknown {
  if (!isPlainObject(patch)) return patch;
  const result = new Map(Object.entries(isPlainObject(current) ? current : {}));
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) result.delete(key);
    else result.set(key, merge(result.get(key), value));
  }
  return Object.fromEntries(result);
}

/** The stored keys that are known and hold a valid value. */
function visible(stored: Record<string, unknown>, shape: Shape): Preferences {
  return Object.fromEntries(
    Object.entries(shape).flatMap(([key, schema]) => {
      if (!Object.hasOwn(stored, key)) return [];
      const parsed = schema.safeParse(stored[key]);
      return parsed.success ? [[key, parsed.data]] : [];
    }),
  );
}

function apply(current: Record<string, unknown>, patch: Record<string, unknown>, shape: Shape): Record<string, unknown> {
  const next = new Map(Object.entries(current));
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      next.delete(key);
      continue;
    }
    const parsed = shape[key]!.safeParse(merge(next.get(key), value));
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw invalid(`${[key, ...issue.path].join('.')}: ${issue.message}`);
    }
    next.set(key, parsed.data);
  }
  const result = Object.fromEntries(next);
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_PREFERENCES_BYTES) {
    throw new Refusal(refuse(413, 'payload_too_large', `Preferences are limited to ${MAX_PREFERENCES_BYTES} bytes`));
  }
  return result;
}

function report(options: PreferencesRoutesOptions, error: unknown, step: PreferencesRouteAction): void {
  try {
    options.onError?.(error, { step });
  } catch {
    // A failing onError hook must not alter the response.
  }
}

async function record(options: PreferencesRoutesOptions, owner: PreferencesOwner, keys: string[]): Promise<void> {
  const entry: AuditEntryInput = {
    actor: owner.subject,
    authMethod: owner.authMethod ?? null,
    resourceType: 'preferences',
    resourceId: owner.subject,
    action: 'preferences.update',
    summary: 'Changed own preferences',
    // Key names only: the values are the user's own.
    detail: { fields: keys },
    tenantId: owner.tenantId,
  };
  try {
    if (typeof options.audit === 'function') await options.audit(entry);
    else await writeAuditLog(entry, { store: options.audit, now: options.now });
  } catch (error) {
    // The change is saved; a failed answer would claim otherwise.
    report(options, error, 'write');
  }
}

async function handle(
  request: Request,
  options: PreferencesRoutesOptions,
  step: PreferencesRouteAction,
  run: (owner: PreferencesOwner) => Promise<Preferences>,
): Promise<Response> {
  try {
    const user = await options.authorize(request, step);
    if (user instanceof Response) return user;
    if (!user) return refuse(401, 'unauthorized', 'Authentication required');
    if (step === 'write' && options.csrf !== false) assertCsrf(request, options.csrf ?? {});
    if (!user.subject?.trim()) return refuse(403, 'forbidden', 'Preferences belong to a user');
    const owner = { tenantId: normalizeTenantId(user.tenantId), subject: user.subject, authMethod: user.authMethod };
    return jsonResponse({ preferences: await run(owner) }, 200, NO_STORE_HEADERS);
  } catch (error) {
    if (error instanceof Refusal) return error.response;
    report(options, error, step);
    if (isPublicError(error)) return refuse(error.status, error.code, error.message);
    return refuse(503, 'service_unavailable', 'Preferences unavailable');
  }
}

/** Creates bound handlers for `GET` and `PATCH` of the preferences. */
export function createPreferencesHandlers(options: PreferencesRoutesOptions): PreferencesHandlers {
  const shape = shapeOf(options.schema);
  const get = (request: Request): Promise<Response> =>
    handle(request, options, 'read', async (owner) => visible(await options.store.get(owner), shape));
  const update = (request: Request): Promise<Response> =>
    handle(request, options, 'write', async (owner) => {
      const patch = await readJsonWithLimit<unknown>(request, {
        maxBytes: options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
      });
      if (!isPlainObject(patch)) throw invalid('Request body must be a JSON object');
      const keys = Object.keys(patch);
      if (keys.length === 0) throw invalid('No preference to change');
      const unknown = keys.find((key) => !Object.hasOwn(shape, key));
      if (unknown !== undefined) throw invalid(`Unknown preference: ${unknown.slice(0, 100)}`);
      const stored = await options.store.update(owner, (current) => apply(current, patch, shape));
      await record(options, owner, keys);
      return visible(stored, shape);
    });
  return {
    get,
    update,
    async collection(request) {
      if (request.method === 'GET') return get(request);
      if (request.method === 'PATCH') return update(request);
      return refuse(405, 'method_not_allowed', 'Method not allowed', { allow: 'GET, PATCH' });
    },
  };
}

/** Router for `GET`, `PATCH <basePath>`. */
export function createPreferencesRoutes(options: PreferencesRoutesOptions): (request: Request) => Promise<Response> {
  const basePath = (options.basePath ?? PATH).replace(/\/+$/, '');
  const handlers = createPreferencesHandlers(options);
  return async function preferencesRouter(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '');
    return pathname === basePath ? handlers.collection(request) : refuse(404, 'not_found', 'Not found');
  };
}

/** OpenAPI descriptions of the addresses of {@link createPreferencesRoutes}. */
export function buildPreferencesOpenApiRoutes(
  options: { basePath?: string; schema?: z.ZodObject; security?: Array<Record<string, string[]>> } = {},
): OpenApiRoute[] {
  const path = (options.basePath ?? PATH).replace(/\/+$/, '');
  const shape = shapeOf(options.schema);
  const item = z.object(Object.fromEntries(Object.entries(shape).map(([key, value]) => [key, value.optional()])));
  const patch = z.strictObject(
    Object.fromEntries(Object.entries(shape).map(([key, value]) => [key, value.nullable().optional()])),
  );
  const errorSchema = z.object({ error: z.string(), message: z.string().optional() });
  const refusals = (...codes: Array<[number, string]>) =>
    Object.fromEntries(
      [[401, 'Unauthorized'], [403, 'Forbidden'], [503, 'Service Unavailable'], ...codes].map(([status, description]) => [
        status as number,
        { description: description as string, schema: errorSchema },
      ]),
    );
  const common = {
    path,
    tags: ['Preferences'],
    security: options.security ?? [{ cookieAuth: [] }, { bearerAuth: [] }],
  };
  const ok = { description: 'The preferences', schema: z.object({ preferences: item }) };
  return [
    {
      ...common,
      method: 'GET',
      operationId: 'getPreferences',
      summary: 'The preferences of the signed-in user',
      responses: { 200: ok, ...refusals() },
    },
    {
      ...common,
      method: 'PATCH',
      operationId: 'updatePreferences',
      summary: 'Change own preferences; objects merge, null removes, unknown keys are refused, 16 KB in all',
      requestBody: patch,
      responses: { 200: ok, ...refusals([400, 'Bad Request'], [413, 'Payload Too Large']) },
    },
  ];
}
