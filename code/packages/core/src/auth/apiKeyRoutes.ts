/**
 * Web-Standard HTTP handlers and router for API key management
 * (`@agent-fabric/core/auth`).
 *
 * Enforces tenant isolation (`normalizeTenantId(actor.tenantId)`), ownership
 * (`canManageAll` vs own keys), scope-grant restrictions (nobody can grant a
 * scope they do not hold, unless a service-supplied `scopeRules` entry says so), CSRF validation on mutations, `Cache-Control: no-store`,
 * and never exposes `keyHash` (nor plaintext `key` outside `POST` create).
 */

import { paginateList } from '../contract/http.js';
import { serviceRightCovers } from '../contract/rights.js';
import { readJsonWithLimit } from '../ops/bodyLimit.js';
import { PublicError } from '../ops/errors.js';
import { PUBLIC_ERROR_SYMBOL } from '../ops/publicErrorMark.js';
import { jsonResponse } from '../ops/response.js';
import { normalizeTenantId, type Actor } from './actor.js';
import type { DbApiKeyStore, PublicApiKeyRecord } from './apiKeysDb.js';
import { writeAuditLog, type AuditEntryInput, type AuditStore } from './audit.js';
import { assertCsrf, type CsrfConfig } from './csrf.js';
import {
  NO_STORE_HEADERS,
  notifyRouteError,
  routeErrorResponse,
  type RouteErrorContext,
} from './routeSupport.js';
import { isPlainObject } from './util.js';

const MS_PER_DAY = 86_400_000;
const MAX_NAME_LENGTH = 200;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const MAX_QUERY_LENGTH = 200;
const MAX_SCOPE_LENGTH = 200;
const MAX_SCOPES_COUNT = 200;
const MAX_EXPIRES_DAYS = 36_500;
const MAX_RATE_LIMIT_RPM = 1_000_000;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;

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

/** A row with this prefix holds local state of a central key, not a key of this service. */
const CENTRAL_KEY_PREFIX = 'af_live_';

/** Answer of a permanent delete: the key is gone for good. */
export interface ApiKeyDeleteRouteItem {
  id: string;
  deleted: true;
}

export type ApiKeyRouteAction = 'list' | 'create' | 'revoke' | 'delete';

export type ApiKeyRouteResponsePayload =
  | { items: ApiKeyRouteItem[]; nextCursor: string | null }
  | ApiKeyCreateRouteItem
  | ApiKeyDeleteRouteItem
  | ApiKeyRouteItem;

export type ApiKeyAuditSink =
  | AuditStore
  | ((input: AuditEntryInput) => Promise<unknown> | unknown);

/** Decides who may grant a family of dynamic scopes, for example `scope:<key>`. */
export interface ApiKeyScopeRule {
  /**
   * Which scopes the rule covers. A `RegExp` must match the whole scope (the
   * `g`, `m` and `y` flags are ignored); a function must return `true`.
   */
  match: RegExp | ((scope: string) => boolean);
  /** Whether `actor` may grant `scope`; anything but `true` refuses. */
  canGrant: (scope: string, actor: Actor) => boolean | Promise<boolean>;
}

export interface ApiKeyRoutesOptions {
  /** API key store (or per-tenant store factory). */
  store: DbApiKeyStore | ((tenantId: string) => DbApiKeyStore);
  /** Authenticates an incoming request to an `Actor`, or returns `null`. */
  authenticate: (request: Request) => Promise<Actor | null> | Actor | null;
  /** Optional allowlist of scopes that may be granted via these routes. */
  allowedScopes?: readonly string[];
  /**
   * Rules for dynamic scopes. For a scope that a rule matches, `canGrant` alone
   * decides: `allowedScopes`, the caller's own scopes (including `*`) and
   * `canManageAll` are not consulted. Every matching rule must allow it. Rules
   * never apply to `*`.
   */
  scopeRules?: readonly ApiKeyScopeRule[];
  /**
   * Scopes for a create request without `scopes`; defaults to none. Entries the
   * caller may not grant are left out of the key.
   */
  defaultScopes?: readonly string[] | ((actor: Actor) => readonly string[] | Promise<readonly string[]>);
  /** Whether the caller can list and revoke all keys of their tenant; defaults to `false`. */
  canManageAll?: boolean | ((actor: Actor) => boolean | Promise<boolean>);
  /** Optional audit store or callback for `api_key.create`, `api_key.revoke` and `api_key.delete` events. */
  audit?: ApiKeyAuditSink;
  /** Base path prefix for {@link createApiKeyRoutes}; defaults to `'/api/keys'`. */
  basePath?: string;
  /** CSRF config for mutating requests; pass `false` to disable. Defaults to `{}`. */
  csrf?: CsrfConfig | false;
  /** Maximum JSON request body size in bytes; defaults to `DEFAULT_MAX_JSON_BYTES`. */
  maxBodyBytes?: number;
  /** Clock override for expiry calculation and audit timestamps. */
  now?: () => Date;
  /** Optional error hook called on unexpected failures. */
  onError?: (error: unknown, context: RouteErrorContext<ApiKeyRouteAction>) => void;
  /** Optional resolver for the `userId` stored on created keys (defaults to `null`; `createdBy` still records `actor.subject`). */
  userId?: (actor: Actor) => string | null;
  /**
   * Short lower-case service name. When given, an actor with `<service>:admin`
   * (or `*`) in `scopes` or `grants` counts as admin (`canManageAll`) and may
   * grant `<service>:*` scopes.
   */
  service?: string;
}

export interface ApiKeyHandlers {
  list(request: Request): Promise<Response>;
  create(request: Request): Promise<Response>;
  revoke(request: Request, keyId: string): Promise<Response>;
  delete(request: Request, keyId: string): Promise<Response>;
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
    userId: record.userId ?? record.createdBy ?? null,
    rateLimitRpm: record.rateLimitRpm ?? null,
    expiresAt: toIsoOrNull(record.expiresAt),
    lastUsedAt: toIsoOrNull(record.lastUsedAt),
    revokedAt: toIsoOrNull(record.revokedAt),
    createdAt: toIso(record.createdAt),
  };
}

function isOwnKey(record: PublicApiKeyRecord, subject: string | undefined): boolean {
  if (!subject) return false;
  return record.userId === subject || (record.userId === null && record.createdBy === subject);
}

function storeMatchesTenant(store: DbApiKeyStore, tenantId: string): boolean {
  if (!('tenantId' in store) || typeof store.tenantId !== 'string') return true;
  return normalizeTenantId(store.tenantId) === tenantId;
}

function resolveStore(options: ApiKeyRoutesOptions, tenantId: string): DbApiKeyStore {
  return typeof options.store === 'function' ? options.store(tenantId) : options.store;
}

function isServiceAdmin(actor: Actor, service?: string): boolean {
  if (!service) return false;
  return [...(actor.scopes ?? []), ...(actor.grants ?? [])].some((held) =>
    serviceRightCovers(service, held, `${service}:admin`),
  );
}

async function resolveCanManageAll(options: ApiKeyRoutesOptions, actor: Actor): Promise<boolean> {
  if (isServiceAdmin(actor, options.service)) {
    return true;
  }
  if (typeof options.canManageAll === 'function') {
    return Boolean(await options.canManageAll(actor));
  }
  return Boolean(options.canManageAll);
}

async function emitAudit(
  options: ApiKeyRoutesOptions,
  actor: Actor,
  tenantId: string,
  action: 'api_key.create' | 'api_key.revoke' | 'api_key.delete',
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

function validateScopesInput(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new ValidationError('scopes must be an array of strings');
  }
  if (raw.length > MAX_SCOPES_COUNT) {
    throw new ValidationError(`scopes must contain at most ${MAX_SCOPES_COUNT} entries`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new ValidationError('scopes must contain non-empty strings');
    }
    const trimmed = item.trim();
    if (trimmed.length > MAX_SCOPE_LENGTH || CONTROL_CHARS_RE.test(trimmed)) {
      throw new ValidationError(`each scope must be at most ${MAX_SCOPE_LENGTH} characters without control characters`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function ruleMatches({ match }: ApiKeyScopeRule, scope: string): boolean {
  if (typeof match === 'function') return match(scope) === true;
  const whole = new RegExp(`^(?:${match.source})$`, match.flags.replace(/[gmy]/g, ''));
  return whole.test(scope);
}

function matchingScopeRules(scope: string, options: ApiKeyRoutesOptions): ApiKeyScopeRule[] {
  if (scope === '*') return [];
  return (options.scopeRules ?? []).filter((rule) => ruleMatches(rule, scope));
}

async function assertScopesPermitted(
  requestedScopes: string[],
  actor: Actor,
  manageAll: boolean,
  options: ApiKeyRoutesOptions,
): Promise<void> {
  const { allowedScopes, service } = options;
  const staticScopes: string[] = [];
  for (const scope of requestedScopes) {
    const rules = matchingScopeRules(scope, options);
    if (rules.length === 0) {
      staticScopes.push(scope);
      continue;
    }
    for (const rule of rules) {
      if ((await rule.canGrant(scope, actor)) !== true) {
        throw new ForbiddenError(`Cannot grant scope "${scope}"`);
      }
    }
  }

  if (allowedScopes !== undefined) {
    const allowedSet = new Set(allowedScopes);
    for (const scope of staticScopes) {
      if (!allowedSet.has(scope)) {
        throw new ForbiddenError(`Scope "${scope}" is not allowed`);
      }
    }
  }

  const hasExplicitActorScopes = actor.scopes !== undefined || actor.grants !== undefined;
  if (hasExplicitActorScopes) {
    const actorScopes = [...(actor.scopes ?? []), ...(actor.grants ?? [])];
    const actorScopeSet = new Set(actorScopes);
    if (actorScopeSet.has('*')) return;
    for (const scope of staticScopes) {
      const covered =
        actorScopeSet.has(scope) ||
        (Boolean(service) && actorScopes.some((held) => serviceRightCovers(service!, held, scope)));
      if (!covered) {
        throw new ForbiddenError(`Cannot grant scope "${scope}" you do not hold`);
      }
    }
    return;
  }

  // Session-authenticated actors without explicit `scopes`/`grants` may only
  // grant scopes when `canManageAll` permits them.
  if (!manageAll && staticScopes.length > 0) {
    throw new ForbiddenError('Cannot grant a scope you do not hold');
  }
}

/** The configured default scopes, reduced to those the caller may grant. */
async function resolveDefaultScopes(
  actor: Actor,
  manageAll: boolean,
  options: ApiKeyRoutesOptions,
): Promise<string[]> {
  const configured =
    typeof options.defaultScopes === 'function'
      ? await options.defaultScopes(actor)
      : options.defaultScopes;
  let scopes: string[];
  try {
    scopes = validateScopesInput(configured);
  } catch (error) {
    // A server misconfiguration, not a bad request.
    throw new Error('Invalid defaultScopes', { cause: error });
  }
  const granted: string[] = [];
  for (const scope of scopes) {
    try {
      await assertScopesPermitted([scope], actor, manageAll, options);
      granted.push(scope);
    } catch (error) {
      if (!(error instanceof ForbiddenError)) throw error;
    }
  }
  return granted;
}

const ALLOWED_CREATE_FIELDS = new Set([
  'name',
  'scopes',
  'expiresInDays',
  'expiresAt',
  'rateLimitRpm',
]);

function assertNoUnknownCreateFields(body: Record<string, unknown>): void {
  for (const key of Object.keys(body)) {
    if (!ALLOWED_CREATE_FIELDS.has(key)) {
      throw new ValidationError(`Unknown field: ${key}`);
    }
  }
}

function parseOptionalExpires(
  expiresInDays: unknown,
  expiresAt: unknown,
  nowMs: number,
): Date | null {
  const hasDays = expiresInDays !== undefined && expiresInDays !== null;
  const hasAt = expiresAt !== undefined && expiresAt !== null;
  if (hasDays && hasAt) {
    throw new ValidationError('Specify either expiresInDays or expiresAt, not both');
  }
  if (hasDays) {
    if (typeof expiresInDays !== 'number' || !Number.isFinite(expiresInDays) || expiresInDays <= 0 || expiresInDays > MAX_EXPIRES_DAYS) {
      throw new ValidationError(`expiresInDays must be a positive number up to ${MAX_EXPIRES_DAYS}`);
    }
    return new Date(nowMs + expiresInDays * MS_PER_DAY);
  }
  if (hasAt) {
    if (typeof expiresAt !== 'string' || expiresAt.trim() === '') {
      throw new ValidationError('expiresAt must be an ISO-8601 timestamp string');
    }
    const ts = Date.parse(expiresAt);
    if (!Number.isFinite(ts) || ts <= nowMs || ts > nowMs + MAX_EXPIRES_DAYS * MS_PER_DAY) {
      throw new ValidationError(`expiresAt must be a future ISO time at most ${MAX_EXPIRES_DAYS} days ahead`);
    }
    return new Date(ts);
  }
  return null;
}

function parseOptionalRateLimitRpm(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0 || raw > MAX_RATE_LIMIT_RPM) {
    throw new ValidationError(`rateLimitRpm must be a positive integer up to ${MAX_RATE_LIMIT_RPM}`);
  }
  return raw;
}

async function authenticateRequest(
  request: Request,
  options: ApiKeyRoutesOptions,
  mutate: boolean,
): Promise<{ actor: Actor; tenantId: string } | Response> {
  if (mutate && options.csrf !== false) {
    assertCsrf(request, options.csrf ?? {});
  }
  const actor = await options.authenticate(request);
  if (!actor) {
    return jsonResponse({ error: 'unauthorized', message: 'Authentication required' }, 401, NO_STORE_HEADERS);
  }
  return { actor, tenantId: normalizeTenantId(actor.tenantId) };
}

async function formatResponse(
  _options: ApiKeyRoutesOptions,
  payload: ApiKeyRouteResponsePayload,
  _context: { action: ApiKeyRouteAction; actor: Actor; tenantId: string },
  status: number,
): Promise<Response> {
  return jsonResponse(payload, status, NO_STORE_HEADERS);
}

/** `limit` for `paginateList`: the default when absent, capped at the maximum. Bad values pass through to be refused there. */
function boundedListParams(searchParams: URLSearchParams): URLSearchParams {
  const bounded = new URLSearchParams(searchParams);
  const raw = bounded.get('limit')?.trim();
  if (!raw) bounded.set('limit', String(DEFAULT_LIST_LIMIT));
  else if (/^\d+$/.test(raw) && Number(raw) > MAX_LIST_LIMIT) bounded.set('limit', String(MAX_LIST_LIMIT));
  return bounded;
}

/**
 * The keys a list query selects. The key the `cursor` points at stays in even
 * when it no longer matches (revoked or expired since the previous page), so
 * that paging can continue after it; it is never part of the returned page.
 */
function selectListRecords(
  records: readonly PublicApiKeyRecord[],
  searchParams: URLSearchParams,
  now: Date,
): PublicApiKeyRecord[] {
  const query = (searchParams.get('q') ?? '').trim();
  if (query.length > MAX_QUERY_LENGTH) {
    throw new PublicError(400, 'invalid_request', `q must be at most ${MAX_QUERY_LENGTH} characters`);
  }
  const needle = query.toLowerCase();
  const includeInactive = searchParams.get('include') === 'inactive';
  const cursor = searchParams.get('cursor')?.trim();
  const after = cursor ? Buffer.from(cursor, 'base64url').toString('utf8') : undefined;

  return records.filter(
    (record) =>
      record.id === after ||
      ((includeInactive ||
        (!record.revokedAt && (!record.expiresAt || record.expiresAt.getTime() > now.getTime()))) &&
        (record.name.toLowerCase().includes(needle) || record.keyPrefix.toLowerCase().includes(needle))),
  );
}

/**
 * `GET <basePath>` — lists API keys visible to the caller in their tenant.
 * Revoked and expired keys are left out unless `include=inactive`; `q` searches
 * name and prefix (case-insensitive). `limit` (default 50, at most 200) and
 * `cursor` page the matches.
 */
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
      return await formatResponse(options, { items: [], nextCursor: null }, { action: 'list', actor, tenantId }, 200);
    }

    const store = resolveStore(options, tenantId);
    if (!storeMatchesTenant(store, tenantId)) {
      return await formatResponse(options, { items: [], nextCursor: null }, { action: 'list', actor, tenantId }, 200);
    }

    const records = await store.list();
    const visible = records
      .filter((record) => normalizeTenantId(record.tenantId) === tenantId)
      .filter((record) => manageAll || isOwnKey(record, actor.subject));

    const { searchParams } = new URL(request.url);
    const now = options.now?.() ?? new Date();
    const items = selectListRecords(visible, searchParams, now).map(toApiKeyRouteItem);
    const page = paginateList(items, boundedListParams(searchParams));
    const response = await formatResponse(options, page, { action: 'list', actor, tenantId }, 200);
    response.headers.set('x-api-key-permanent-delete', String(typeof store.delete === 'function'));
    return response;
  } catch (error) {
    return routeErrorResponse(error, options.onError, 'list', 'API key service unavailable');
  }
}

/** `POST <basePath>` — creates a new API key in the caller's tenant. */
export async function handleCreateApiKey(
  request: Request,
  options: ApiKeyRoutesOptions,
): Promise<Response> {
  let storeRef: DbApiKeyStore | undefined;
  let createdKeyId: string | undefined;
  try {
    const auth = await authenticateRequest(request, options, true);
    if (auth instanceof Response) return auth;
    const { actor, tenantId } = auth;

    const rawBody = await readJsonWithLimit<unknown>(request, { maxBytes: options.maxBodyBytes });
    if (!isPlainObject(rawBody)) {
      throw new ValidationError('Request body must be a JSON object');
    }
    assertNoUnknownCreateFields(rawBody);

    if (typeof rawBody.name !== 'string') {
      throw new ValidationError('name is required');
    }
    const name = rawBody.name.trim();
    if (name.length === 0 || name.length > MAX_NAME_LENGTH || CONTROL_CHARS_RE.test(rawBody.name)) {
      throw new ValidationError(`name must be 1..${MAX_NAME_LENGTH} characters without control characters`);
    }
    const requestedScopes = validateScopesInput(rawBody.scopes);
    const nowDate = options.now ? options.now() : new Date();
    const expiresAt = parseOptionalExpires(rawBody.expiresInDays, rawBody.expiresAt, nowDate.getTime());
    const rateLimitRpm = parseOptionalRateLimitRpm(rawBody.rateLimitRpm);

    const manageAll = await resolveCanManageAll(options, actor);
    let scopes = requestedScopes;
    if (rawBody.scopes === undefined) {
      scopes = await resolveDefaultScopes(actor, manageAll, options);
    } else {
      await assertScopesPermitted(scopes, actor, manageAll, options);
    }

    const store = resolveStore(options, tenantId);
    if (!storeMatchesTenant(store, tenantId)) {
      throw new ForbiddenError('API key store tenant mismatch');
    }
    storeRef = store;

    const resolvedUserId = options.userId ? options.userId(actor) : null;
    const created = await store.create({
      name,
      userId: resolvedUserId,
      scopes,
      rateLimitRpm,
      expiresAt,
      createdBy: actor.subject ?? null,
    });
    createdKeyId = created.record.id;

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
    return await formatResponse(options, payload, { action: 'create', actor, tenantId }, 201);
  } catch (error) {
    if (storeRef && createdKeyId) {
      try {
        await storeRef.revoke(createdKeyId, options.now ? options.now() : new Date());
      } catch {
        // Best-effort rollback if audit failed after key creation.
      }
    }
    return routeErrorResponse(error, options.onError, 'create', 'API key service unavailable');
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
      return jsonResponse({ error: 'not_found', message: 'API key not found' }, 404, NO_STORE_HEADERS);
    }

    const manageAll = await resolveCanManageAll(options, actor);
    const store = resolveStore(options, tenantId);
    if (!storeMatchesTenant(store, tenantId)) {
      return jsonResponse({ error: 'not_found', message: 'API key not found' }, 404, NO_STORE_HEADERS);
    }

    const existing = (await store.list()).find(
      (record) => record.id === trimmedId && normalizeTenantId(record.tenantId) === tenantId,
    );
    if (!existing || existing.revokedAt !== null) {
      return jsonResponse({ error: 'not_found', message: 'API key not found' }, 404, NO_STORE_HEADERS);
    }
    if (!manageAll && !isOwnKey(existing, actor.subject)) {
      return jsonResponse({ error: 'not_found', message: 'API key not found' }, 404, NO_STORE_HEADERS);
    }

    const revokedAt = options.now ? options.now() : new Date();
    const revoked = await store.revoke(trimmedId, revokedAt);
    if (!revoked) {
      return jsonResponse({ error: 'not_found', message: 'API key not found' }, 404, NO_STORE_HEADERS);
    }

    try {
      await emitAudit(
        options,
        actor,
        tenantId,
        'api_key.revoke',
        revoked,
        `Revoked API key ${revoked.name}`,
      );
    } catch (auditErr) {
      notifyRouteError(options.onError, auditErr, 'revoke');
    }

    return await formatResponse(options, toApiKeyRouteItem(revoked), { action: 'revoke', actor, tenantId }, 200);
  } catch (error) {
    return routeErrorResponse(error, options.onError, 'revoke', 'API key service unavailable');
  }
}

/**
 * `DELETE <basePath>/:id?permanent=true` — removes an already revoked key for
 * good (or any tenant key if `canManageAll`). An active key answers 409, and so
 * does a row with an `af_live_` prefix, because it blocks a central key; a store without a `delete` function answers 404.
 */
export async function handleDeleteApiKey(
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
      return jsonResponse({ error: 'not_found', message: 'API key not found' }, 404, NO_STORE_HEADERS);
    }

    const manageAll = await resolveCanManageAll(options, actor);
    const store = resolveStore(options, tenantId);
    if (typeof store.delete !== 'function' || !storeMatchesTenant(store, tenantId)) {
      return jsonResponse({ error: 'not_found', message: 'API key not found' }, 404, NO_STORE_HEADERS);
    }

    const existing = (await store.list()).find(
      (record) => record.id === trimmedId && normalizeTenantId(record.tenantId) === tenantId,
    );
    if (!existing || (!manageAll && !isOwnKey(existing, actor.subject))) {
      return jsonResponse({ error: 'not_found', message: 'API key not found' }, 404, NO_STORE_HEADERS);
    }
    if (existing.revokedAt === null) {
      return jsonResponse(
        { error: 'conflict', message: 'Only a revoked API key can be deleted' },
        409,
        NO_STORE_HEADERS,
      );
    }
    if (existing.keyPrefix.startsWith(CENTRAL_KEY_PREFIX)) {
      return jsonResponse(
        { error: 'conflict', message: 'This entry blocks a central key and cannot be deleted' },
        409,
        NO_STORE_HEADERS,
      );
    }

    const deleted = await store.delete(trimmedId);
    if (!deleted) {
      return jsonResponse({ error: 'not_found', message: 'API key not found' }, 404, NO_STORE_HEADERS);
    }

    try {
      await emitAudit(
        options,
        actor,
        tenantId,
        'api_key.delete',
        existing,
        `Deleted API key ${existing.name}`,
      );
    } catch (auditErr) {
      notifyRouteError(options.onError, auditErr, 'delete');
    }

    const payload: ApiKeyDeleteRouteItem = { id: existing.id, deleted: true };
    return await formatResponse(options, payload, { action: 'delete', actor, tenantId }, 200);
  } catch (error) {
    return routeErrorResponse(error, options.onError, 'delete', 'API key service unavailable');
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
    delete: (request, keyId) => handleDeleteApiKey(request, keyId, options),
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
 * - `DELETE <basePath>/:id` (revoke)
 * - `DELETE <basePath>/:id?permanent=true` (delete a revoked key)
 */
export function createApiKeyRoutes(
  options: ApiKeyRoutesOptions,
): (request: Request) => Promise<Response> {
  const basePath = (options.basePath ?? '/api/keys').replace(/\/+$/, '');
  const handlers = createApiKeyHandlers(options);

  return async function apiKeyRouter(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (pathname === basePath) {
      return handlers.collection(request);
    }
    if (!pathname.startsWith(`${basePath}/`)) {
      return jsonResponse({ error: 'not_found', message: 'Not found' }, 404, NO_STORE_HEADERS);
    }

    const suffix = pathname.slice(basePath.length + 1);
    const segments = suffix.split('/').filter(Boolean);
    if (segments.length === 1) {
      if (request.method !== 'DELETE') return methodNotAllowed('DELETE');
      let keyId: string;
      try {
        keyId = decodeURIComponent(segments[0]!);
      } catch {
        return jsonResponse({ error: 'not_found', message: 'API key not found' }, 404, NO_STORE_HEADERS);
      }
      if (url.searchParams.get('permanent') === 'true') {
        return handlers.delete(request, keyId);
      }
      return handlers.revoke(request, keyId);
    }

    return jsonResponse({ error: 'not_found', message: 'Not found' }, 404, NO_STORE_HEADERS);
  };
}
