/**
 * Web-Standard HTTP handlers and router for API key management
 * (`@agent-fabric/core/auth`).
 *
 * Enforces tenant isolation (`normalizeTenantId(actor.tenantId)`), ownership
 * (`canManageAll` vs own keys), scope-grant restrictions (nobody can grant a
 * scope they do not hold), CSRF validation on mutations, `Cache-Control: no-store`,
 * and never exposes `keyHash` (nor plaintext `key` outside `POST` create).
 */

import { readJsonWithLimit } from '../ops/bodyLimit.js';
import { PUBLIC_ERROR_SYMBOL, isPublicError } from '../ops/publicErrorMark.js';
import { jsonResponse } from '../ops/response.js';
import { normalizeTenantId, type Actor } from './actor.js';
import type { DbApiKeyStore, PublicApiKeyRecord } from './apiKeysDb.js';
import { writeAuditLog, type AuditEntryInput, type AuditStore } from './audit.js';
import { assertCsrf, type CsrfConfig } from './csrf.js';

const MS_PER_DAY = 86_400_000;

export interface ApiKeyRouteItem {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  userId: string | null;
  rateLimitRpm: number | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface ApiKeyCreateRouteItem extends ApiKeyRouteItem {
  key: string;
}

export type ApiKeyRouteAction = 'list' | 'create' | 'revoke';

export type ApiKeyRouteResponsePayload =
  | { items: ApiKeyRouteItem[] }
  | ApiKeyCreateRouteItem
  | ApiKeyRouteItem;

export type ApiKeyAuditSink =
  | AuditStore
  | ((input: AuditEntryInput) => Promise<unknown> | unknown);

export interface ApiKeyRoutesOptions {
  /** API key store (or per-tenant store factory). */
  store: DbApiKeyStore | ((tenantId: string) => DbApiKeyStore);
  /** Authenticates an incoming request to an `Actor`, or returns `null`. */
  authenticate: (request: Request) => Promise<Actor | null> | Actor | null;
  /** Optional allowlist of scopes that may be granted via these routes. */
  allowedScopes?: readonly string[];
  /** Whether the caller can list and revoke all keys of their tenant; defaults to `false`. */
  canManageAll?: boolean | ((actor: Actor) => boolean | Promise<boolean>);
  /** Optional audit store or callback for `api_key.create` and `api_key.revoke` events. */
  audit?: ApiKeyAuditSink;
  /** Base path prefix for {@link createApiKeyRoutes}; defaults to `'/api/auth/keys'`. */
  basePath?: string;
  /** CSRF config for mutating requests; pass `false` to disable. Defaults to `{}`. */
  csrf?: CsrfConfig | false;
  /** Maximum JSON request body size in bytes; defaults to `DEFAULT_MAX_JSON_BYTES`. */
  maxBodyBytes?: number;
  /** Optional response mapper for keeping service-specific fields for one release. */
  mapResponse?: (
    payload: ApiKeyRouteResponsePayload,
    context: { action: ApiKeyRouteAction; actor: Actor; tenantId: string },
  ) => unknown;
  /** Clock override for expiry calculation and audit timestamps. */
  now?: () => Date;
  /** Optional error hook called on unexpected failures. */
  onError?: (error: unknown, context: { action: ApiKeyRouteAction }) => void;
}

export interface ApiKeyHandlers {
  list(request: Request): Promise<Response>;
  create(request: Request): Promise<Response>;
  revoke(request: Request, keyId: string): Promise<Response>;
  collection(request: Request): Promise<Response>;
}

class ValidationError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status = 400;
  readonly code: string;
  constructor(message: string, code = 'validation_error') {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
  }
}

class ForbiddenError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status = 403;
  readonly code: string;
  constructor(message: string, code = 'forbidden') {
    super(message);
    this.name = 'ForbiddenError';
    this.code = code;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  return value == null ? null : toIso(value);
}

function toApiKeyRouteItem(record: PublicApiKeyRecord): ApiKeyRouteItem {
  return {
    id: record.id,
    name: record.name,
    prefix: record.keyPrefix,
    scopes: [...record.scopes],
    userId: record.userId ?? null,
    rateLimitRpm: record.rateLimitRpm ?? null,
    expiresAt: toIsoOrNull(record.expiresAt),
    lastUsedAt: toIsoOrNull(record.lastUsedAt),
    revokedAt: toIsoOrNull(record.revokedAt),
    createdAt: toIso(record.createdAt),
  };
}

function resolveStore(options: ApiKeyRoutesOptions, tenantId: string): DbApiKeyStore {
  return typeof options.store === 'function' ? options.store(tenantId) : options.store;
}

async function resolveCanManageAll(options: ApiKeyRoutesOptions, actor: Actor): Promise<boolean> {
  if (typeof options.canManageAll === 'function') {
    return Boolean(await options.canManageAll(actor));
  }
  return Boolean(options.canManageAll);
}

async function emitAudit(
  options: ApiKeyRoutesOptions,
  actor: Actor,
  tenantId: string,
  action: 'api_key.create' | 'api_key.revoke',
  record: PublicApiKeyRecord,
  summary: string,
): Promise<void> {
  if (!options.audit) return;
  const entry: AuditEntryInput = {
    actor: actor.subject ?? null,
    authMethod: actor.authMethod ?? null,
    resourceType: 'api_key',
    resourceId: record.id,
    action,
    summary,
    detail: {
      name: record.name,
      prefix: record.keyPrefix,
      scopes: record.scopes,
    },
    tenantId,
  };
  if (typeof options.audit === 'function') {
    await options.audit(entry);
  } else {
    await writeAuditLog(entry, { store: options.audit, now: options.now });
  }
}

function mapErrorResponse(
  error: unknown,
  options?: Pick<ApiKeyRoutesOptions, 'onError'>,
  action: ApiKeyRouteAction = 'list',
): Response {
  if (isPublicError(error)) {
    return jsonResponse({ error: error.code, message: error.message }, error.status, {
      'cache-control': 'no-store',
    });
  }
  try {
    if (options?.onError) {
      options.onError(error, { action });
    } else {
      const name = error instanceof Error ? error.name : typeof error;
      const code =
        error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : undefined;
      console.warn(`[apiKeyRoutes] action=${action} error=${name}${code ? ` code=${code}` : ''}`);
    }
  } catch {
    // A failing onError hook must not alter the HTTP response.
  }
  return jsonResponse({ error: 'service_unavailable', message: 'API key service unavailable' }, 503, {
    'cache-control': 'no-store',
  });
}

function validateScopesInput(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new ValidationError('scopes must be an array of strings');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new ValidationError('scopes must contain non-empty strings');
    }
    const trimmed = item.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function assertScopesPermitted(
  requestedScopes: string[],
  actor: Actor,
  manageAll: boolean,
  allowedScopes: readonly string[] | undefined,
): void {
  if (allowedScopes !== undefined) {
    const allowedSet = new Set(allowedScopes);
    for (const scope of requestedScopes) {
      if (!allowedSet.has(scope)) {
        throw new ForbiddenError(`Scope "${scope}" is not allowed`);
      }
    }
  }

  const hasExplicitActorScopes = actor.scopes !== undefined || actor.grants !== undefined;
  if (hasExplicitActorScopes) {
    const actorScopes = new Set([...(actor.scopes ?? []), ...(actor.grants ?? [])]);
    if (actorScopes.has('*')) return;
    for (const scope of requestedScopes) {
      if (!actorScopes.has(scope)) {
        throw new ForbiddenError(`Cannot grant scope "${scope}" you do not hold`);
      }
    }
    return;
  }

  // Session-authenticated actors without explicit `scopes`/`grants` may only
  // grant scopes when `canManageAll` permits them.
  if (!manageAll && requestedScopes.length > 0) {
    throw new ForbiddenError('Cannot grant a scope you do not hold');
  }
}

function parseOptionalExpiresAt(raw: unknown, nowMs: number): Date | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new ValidationError('expiresInDays must be a positive number');
  }
  return new Date(nowMs + raw * MS_PER_DAY);
}

function parseOptionalRateLimitRpm(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
    throw new ValidationError('rateLimitRpm must be a positive integer');
  }
  return raw;
}

async function authenticateRequest(
  request: Request,
  options: ApiKeyRoutesOptions,
  mutate: boolean,
): Promise<{ actor: Actor; tenantId: string } | Response> {
  if (mutate && options.csrf !== false) {
    try {
      assertCsrf(request, options.csrf ?? {});
    } catch (error) {
      return mapErrorResponse(error);
    }
  }
  const actor = await options.authenticate(request);
  if (!actor) {
    return jsonResponse({ error: 'unauthorized', message: 'Authentication required' }, 401);
  }
  return { actor, tenantId: normalizeTenantId(actor.tenantId) };
}

function formatResponse(
  options: ApiKeyRoutesOptions,
  payload: ApiKeyRouteResponsePayload,
  context: { action: ApiKeyRouteAction; actor: Actor; tenantId: string },
  status: number,
): Response {
  const body = options.mapResponse ? options.mapResponse(payload, context) : payload;
  return jsonResponse(body, status);
}

/** `GET <basePath>` — lists API keys visible to the caller in their tenant. */
export async function handleListApiKeys(
  request: Request,
  options: ApiKeyRoutesOptions,
): Promise<Response> {
  try {
    const auth = await authenticateRequest(request, options, false);
    if (auth instanceof Response) return auth;
    const { actor, tenantId } = auth;

    const manageAll = await resolveCanManageAll(options, actor);
    if (!manageAll && (!actor.subject || actor.subject.trim() === '')) {
      return formatResponse(options, { items: [] }, { action: 'list', actor, tenantId }, 200);
    }

    const store = resolveStore(options, tenantId);
    const records = await store.list(manageAll ? {} : { userId: actor.subject });
    const items = records
      .filter((record) => normalizeTenantId(record.tenantId) === tenantId)
      .filter((record) => manageAll || record.userId === actor.subject)
      .map(toApiKeyRouteItem);

    return formatResponse(options, { items }, { action: 'list', actor, tenantId }, 200);
  } catch (error) {
    return mapErrorResponse(error, options, 'list');
  }
}

/** `POST <basePath>` — creates a new API key in the caller's tenant. */
export async function handleCreateApiKey(
  request: Request,
  options: ApiKeyRoutesOptions,
): Promise<Response> {
  try {
    const auth = await authenticateRequest(request, options, true);
    if (auth instanceof Response) return auth;
    const { actor, tenantId } = auth;

    const rawBody = await readJsonWithLimit<unknown>(request, { maxBytes: options.maxBodyBytes });
    if (!isPlainObject(rawBody)) {
      throw new ValidationError('Request body must be a JSON object');
    }

    if (typeof rawBody.name !== 'string' || rawBody.name.trim() === '') {
      throw new ValidationError('name is required');
    }
    const name = rawBody.name.trim();
    const scopes = validateScopesInput(rawBody.scopes);
    const nowDate = options.now ? options.now() : new Date();
    const expiresAt = parseOptionalExpiresAt(rawBody.expiresInDays, nowDate.getTime());
    const rateLimitRpm = parseOptionalRateLimitRpm(rawBody.rateLimitRpm);

    const manageAll = await resolveCanManageAll(options, actor);
    assertScopesPermitted(scopes, actor, manageAll, options.allowedScopes);

    const store = resolveStore(options, tenantId);
    const created = await store.create({
      name,
      userId: actor.subject ?? null,
      scopes,
      rateLimitRpm,
      expiresAt,
      createdBy: actor.subject ?? null,
    });

    await emitAudit(
      options,
      actor,
      tenantId,
      'api_key.create',
      created.record,
      `Created API key ${created.record.name}`,
    );

    const payload: ApiKeyCreateRouteItem = {
      ...toApiKeyRouteItem(created.record),
      key: created.key,
    };
    return formatResponse(options, payload, { action: 'create', actor, tenantId }, 201);
  } catch (error) {
    return mapErrorResponse(error, options, 'create');
  }
}

/** `DELETE <basePath>/:id` — revokes an API key owned by the caller (or any tenant key if `canManageAll`). */
export async function handleRevokeApiKey(
  request: Request,
  keyId: string,
  options: ApiKeyRoutesOptions,
): Promise<Response> {
  try {
    const auth = await authenticateRequest(request, options, true);
    if (auth instanceof Response) return auth;
    const { actor, tenantId } = auth;

    const trimmedId = keyId.trim();
    if (!trimmedId) {
      return jsonResponse({ error: 'not_found', message: 'API key not found' }, 404);
    }

    const manageAll = await resolveCanManageAll(options, actor);
    const store = resolveStore(options, tenantId);
    const existing = (await store.list()).find(
      (record) => record.id === trimmedId && normalizeTenantId(record.tenantId) === tenantId,
    );
    if (!existing || existing.revokedAt !== null) {
      return jsonResponse({ error: 'not_found', message: 'API key not found' }, 404);
    }
    if (!manageAll && existing.userId !== actor.subject) {
      return jsonResponse({ error: 'not_found', message: 'API key not found' }, 404);
    }

    const revokedAt = options.now ? options.now() : new Date();
    const revoked = await store.revoke(trimmedId, revokedAt);
    if (!revoked) {
      return jsonResponse({ error: 'not_found', message: 'API key not found' }, 404);
    }

    await emitAudit(
      options,
      actor,
      tenantId,
      'api_key.revoke',
      revoked,
      `Revoked API key ${revoked.name}`,
    );

    return formatResponse(options, toApiKeyRouteItem(revoked), { action: 'revoke', actor, tenantId }, 200);
  } catch (error) {
    return mapErrorResponse(error, options, 'revoke');
  }
}

function methodNotAllowed(allow: string): Response {
  return jsonResponse({ error: 'method_not_allowed', message: 'Method not allowed' }, 405, {
    allow,
  });
}

/** Creates bound Web-Standard handlers for API key management. */
export function createApiKeyHandlers(options: ApiKeyRoutesOptions): ApiKeyHandlers {
  return {
    list: (request) => handleListApiKeys(request, options),
    create: (request) => handleCreateApiKey(request, options),
    revoke: (request, keyId) => handleRevokeApiKey(request, keyId, options),
    async collection(request) {
      if (request.method === 'GET') return handleListApiKeys(request, options);
      if (request.method === 'POST') return handleCreateApiKey(request, options);
      return methodNotAllowed('GET, POST');
    },
  };
}

/**
 * Single Web-Standard router matching:
 * - `GET    <basePath>`
 * - `POST   <basePath>`
 * - `DELETE <basePath>/:id`
 */
export function createApiKeyRoutes(
  options: ApiKeyRoutesOptions,
): (request: Request) => Promise<Response> {
  const basePath = (options.basePath ?? '/api/auth/keys').replace(/\/+$/, '');
  const handlers = createApiKeyHandlers(options);

  return async function apiKeyRouter(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
    if (pathname === basePath) {
      return handlers.collection(request);
    }
    if (!pathname.startsWith(`${basePath}/`)) {
      return jsonResponse({ error: 'not_found', message: 'Not found' }, 404);
    }

    const suffix = pathname.slice(basePath.length + 1);
    const segments = suffix.split('/').filter(Boolean);
    if (segments.length === 1) {
      if (request.method !== 'DELETE') return methodNotAllowed('DELETE');
      return handlers.revoke(request, decodeURIComponent(segments[0]!));
    }

    return jsonResponse({ error: 'not_found', message: 'Not found' }, 404);
  };
}
