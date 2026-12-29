/**
 * Web-Standard HTTP handlers and router for DB-backed local user management
 * (`@agent-fabric/core/auth`).
 *
 * Works with Next.js App Router (`Request` -> `Response`) or any Web-Standard
 * server. All handlers enforce `LOCAL_LOGIN_ENABLED`, tenant isolation via
 * `normalizeTenantId(actor.tenantId)`, bounded JSON parsing, CSRF validation on
 * mutations, `Cache-Control: no-store`, and `passwordHash` stripping.
 */

import type { AsyncRateLimiter, OnStoreError } from '../cache/rateLimit.js';
import { paginateList } from '../contract/http.js';
import { serviceRightCovers } from '../contract/rights.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import { BodyTooLargeError, InvalidJsonError, readJsonWithLimit } from '../ops/bodyLimit.js';
import { jsonResponse } from '../ops/response.js';
import { DEFAULT_TENANT_ID, createActor, normalizeTenantId, type Actor } from './actor.js';
import { RateLimiter } from './apiKeys.js';
import { writeAuditLog, type AuditStore } from './audit.js';
import { CsrfError, assertCsrf, type CsrfConfig } from './csrf.js';
import {
  DEFAULT_SCRYPT_PARAMS,
  LocalUserConflictError,
  LocalUserLastAdminError,
  LocalUserNotFoundError,
  LocalUserReadOnlyError,
  checkLocalSessionRevocation,
  createLocalSessionAuthenticator,
  hashPassword,
  isBreakGlassUsername,
  resolveLocalUserBySubject,
  toPublicLocalUser,
  verifyPassword,
  type LocalSessionActor,
  type LocalSessionRevocationInfo,
  type LocalUserRecord,
  type LocalUserRole,
  type LocalUserStore,
  type LocalUserUpdateInput,
  type ScryptParams,
} from './local.js';
import { clientIp, clientIpHash, isLocalLoginEnabled, localLoginThrottleHeaders } from './login.js';
import type { AsyncSessionManager, SessionManager } from './session.js';
import { isPlainObject } from './util.js';

export const DEFAULT_MIN_PASSWORD_LENGTH = 8;
export const DEFAULT_MAX_PASSWORD_LENGTH = 1024;
export const MAX_USERNAME_LENGTH = 128;
export const DEFAULT_SELF_PASSWORD_RPM = 10;
export const DEFAULT_LOCAL_USERS_ADMIN_RPM = 60;
export const DEFAULT_LOCAL_USERS_RATE_LIMIT_WINDOW_MS = 60_000;

const USERNAME_RE = /^[^\s\u0000-\u001f]{1,128}$/;

export interface LocalUsersRouteOptions {
  /** Local user store (typically `createDbLocalUserStore` or `createCompositeLocalUserStore`). */
  store: LocalUserStore;
  /**
   * Authenticates an incoming request to an `Actor`, or returns `null`.
   * Optional when `sessionManager` is supplied (uses `createLocalSessionAuthenticator`).
   *
   * Custom local authenticators (`authMethod: 'local'`) must forward
   * `sessionVersion` so logout revocations (in addition to role changes and
   * password resets) take immediate effect, and should also forward
   * `issuedAtMs` / `tokenIat` (as {@link createLocalSessionAuthenticator}
   * does); `issuedAtMs` / `tokenIat` (`iat`) alone covers password changes
   * (`passwordChangedAt`) only and does not enforce logout revocation.
   */
  authenticate?: (request: Request) => Promise<Actor | null> | Actor | null;
  /** Optional session manager; used via `createLocalSessionAuthenticator` when `authenticate` is omitted. */
  sessionManager?: SessionManager | AsyncSessionManager;
  /**
   * Requires local actors (`authMethod === 'local'`) from custom `authenticate`
   * to carry at least one revocation claim (`sessionVersion`, `issuedAtMs`,
   * `tokenIat`, or `iat`), rejecting claims-less local actors with `401`.
   * Note that `sessionVersion` is required for logout revocation (in addition
   * to role changes and password resets), whereas `issuedAtMs` / `tokenIat`
   * (`iat`) alone covers password changes (`passwordChangedAt`) only.
   * Defaults to `true`; set `false` only for legacy custom authenticators that
   * cannot forward session versions or timestamps.
   */
  requireRevocationClaims?: boolean;
  /** Hook invoked by the built-in session authenticator before rejecting a revoked local session. */
  onBeforeRevoke?: (info: LocalSessionRevocationInfo) => void | Promise<void>;
  /** CSRF config for mutating requests; pass `false` to disable. Defaults to `{}`. */
  csrf?: CsrfConfig | false;
  /** Optional audit store for recording user-management events. */
  auditStore?: AuditStore;
  /** Environment variables (for `LOCAL_LOGIN_ENABLED`); defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Minimum accepted password length; defaults to `8`. */
  minPasswordLength?: number;
  /** Maximum accepted password length; defaults to `1024`. */
  maxPasswordLength?: number;
  /** Maximum JSON request body size in bytes; defaults to `DEFAULT_MAX_JSON_BYTES`. */
  maxBodyBytes?: number;
  /** scrypt cost parameters used when hashing passwords; defaults to `DEFAULT_SCRYPT_PARAMS`. */
  scryptParams?: ScryptParams;
  /** Rate limiter instance for self-password-change and admin endpoints. */
  rateLimiter?: RateLimiter | AsyncRateLimiter;
  onStoreError?: OnStoreError;
  /** Max self-service password change attempts per window (default `10`; `<= 0` disables). */
  selfPasswordRpm?: number;
  /** Max admin endpoint requests per window (default `60`; `<= 0` disables). */
  adminRpm?: number;
  /** Rate-limit window in milliseconds when creating a default limiter (default `60_000`). */
  rateLimitWindowMs?: number;
  /** Trusted proxy hop count for client IP extraction; defaults to `TRUST_PROXY` env. */
  trustProxy?: number | boolean;
  /** Runtime socket peer address for rate-limit bucketing. */
  socketAddress?: string | null;
  /** Clock override for audit timestamps and rate limiting. */
  now?: () => Date;
  /**
   * Short lower-case service name. When given, an actor with `<service>:admin`
   * (or `*`) in `scopes` or `grants` counts as admin, in addition to `roles: ['admin']`.
   */
  service?: string;
}

export interface LocalUsersRouterOptions extends LocalUsersRouteOptions {
  /** Base path prefix; defaults to `'/api/auth/local-users'`. */
  basePath?: string;
}

class ValidationError extends Error {
  readonly code: string;
  constructor(message: string, code = 'validation_error') {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
  }
}

function isAdmin(actor: Actor, service?: string): boolean {
  if (Array.isArray(actor.roles) && actor.roles.includes('admin')) {
    return true;
  }
  if (!service) {
    return false;
  }
  return [...(actor.scopes ?? []), ...(actor.grants ?? [])].some((held) =>
    serviceRightCovers(service, held, `${service}:admin`),
  );
}

function isSameLocalUser(actor: Actor, target: LocalUserRecord): boolean {
  if (actor.authMethod !== 'local' || !actor.subject) return false;
  if (actor.subject === target.id) return true;
  return actor.subject === target.username;
}

function isReadOnlyRecord(user: LocalUserRecord): boolean {
  return user.readOnly === true || user.id.startsWith('env:');
}

function validatePassword(value: unknown, field: string, options: LocalUsersRouteOptions): string {
  const minLen = options.minPasswordLength ?? DEFAULT_MIN_PASSWORD_LENGTH;
  const maxLen = options.maxPasswordLength ?? DEFAULT_MAX_PASSWORD_LENGTH;
  if (typeof value !== 'string' || value.length === 0) {
    throw new ValidationError(`${field} is required`);
  }
  if (value.length < minLen) {
    throw new ValidationError(`${field} must be at least ${minLen} characters`);
  }
  if (value.length > maxLen) {
    throw new ValidationError(`${field} must be at most ${maxLen} characters`);
  }
  return value;
}

function validateUsername(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ValidationError('username must be a string');
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_USERNAME_LENGTH || !USERNAME_RE.test(trimmed)) {
    throw new ValidationError('username must be 1-128 non-whitespace characters');
  }
  return trimmed;
}

function validateOptionalText(value: unknown, field: string, maxLength = 256): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new ValidationError(`${field} must be a string or null`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new ValidationError(`${field} must be at most ${maxLength} characters`);
  }
  return trimmed === '' ? null : trimmed;
}

function validateRole(value: unknown, required = false): LocalUserRole | undefined {
  if (value === undefined) {
    if (required) throw new ValidationError('role must be "admin" or "user"');
    return undefined;
  }
  if (value !== 'admin' && value !== 'user') {
    throw new ValidationError('role must be "admin" or "user"');
  }
  return value;
}

async function readJsonObject(
  request: Request,
  options: LocalUsersRouteOptions,
): Promise<Record<string, unknown>> {
  const body = await readJsonWithLimit<unknown>(request, { maxBytes: options.maxBodyBytes });
  if (!isPlainObject(body)) {
    throw new ValidationError('Request body must be a JSON object');
  }
  return body;
}

async function emitAudit(
  options: LocalUsersRouteOptions,
  actor: Actor,
  tenantId: string,
  action: string,
  resourceId: string,
  summary: string,
  detail?: Record<string, unknown>,
): Promise<void> {
  if (!options.auditStore) return;
  await writeAuditLog(
    {
      actor: actor.subject ?? null,
      authMethod: actor.authMethod ?? null,
      resourceType: 'local_user',
      resourceId,
      action,
      summary,
      detail,
      tenantId,
    },
    { store: options.auditStore, now: options.now },
  );
}

function mapErrorResponse(error: unknown): Response {
  if (error instanceof BodyTooLargeError) {
    return jsonResponse({ error: error.code, message: error.message }, 413);
  }
  if (error instanceof InvalidJsonError) {
    return jsonResponse({ error: error.code, message: error.message }, 400);
  }
  if (error instanceof ValidationError) {
    return jsonResponse({ error: error.code, message: error.message }, 400);
  }
  if (error instanceof LocalUserConflictError || error instanceof LocalUserLastAdminError) {
    return jsonResponse({ error: error.code, message: error.message }, 409);
  }
  if (error instanceof LocalUserNotFoundError) {
    return jsonResponse({ error: error.code, message: error.message }, 404);
  }
  if (error instanceof LocalUserReadOnlyError) {
    return jsonResponse({ error: error.code, message: error.message }, 403);
  }
  if (error instanceof CsrfError) {
    return jsonResponse({ error: error.code, message: error.message }, 403);
  }
  throw error;
}

const defaultRateLimiters = new Map<number, RateLimiter>();

function resolveRouteRateLimiter(options: LocalUsersRouteOptions): RateLimiter | AsyncRateLimiter {
  if (options.rateLimiter) return options.rateLimiter;
  const windowMs = options.rateLimitWindowMs ?? DEFAULT_LOCAL_USERS_RATE_LIMIT_WINDOW_MS;
  let limiter = defaultRateLimiters.get(windowMs);
  if (!limiter) {
    limiter = new RateLimiter(windowMs);
    defaultRateLimiters.set(windowMs, limiter);
  }
  return limiter;
}

/** Clears default in-memory rate-limit state for local-user routes (for tests). */
export function resetLocalUsersRateLimit(key?: string): void {
  for (const limiter of defaultRateLimiters.values()) {
    limiter.reset(key);
  }
}

async function enforceRateLimit(
  request: Request,
  options: LocalUsersRouteOptions,
  bucketPrefix: string,
  rpm: number,
  subject: string,
  tenantId: string,
  env: NodeJS.ProcessEnv,
): Promise<Response | null> {
  if (!rpm || rpm <= 0) return null;
  const windowMs = options.rateLimitWindowMs ?? DEFAULT_LOCAL_USERS_RATE_LIMIT_WINDOW_MS;
  const ip = clientIp(request, {
    trustProxy: options.trustProxy,
    env,
    socketAddress: options.socketAddress,
  });
  const ipPart = clientIpHash(ip) ?? 'noip';
  const key = `${bucketPrefix}:${tenantId}:${subject}:${ipPart}`;
  const nowMs = (options.now?.() ?? new Date()).getTime();
  const limiter = resolveRouteRateLimiter(options);
  let decision;
  try {
    decision = limiter instanceof RateLimiter
      ? limiter.check(key, rpm, nowMs)
      : await limiter.check(key, { limit: rpm, windowMs, now: nowMs });
  } catch {
    decision = { allowed: options.onStoreError === 'open' };
  }
  if (decision.allowed) return null;

  const retryAfter = Math.max(1, decision.info?.retryAfter ?? Math.ceil(windowMs / 1000));
  const headers: Record<string, string> = {
    ...localLoginThrottleHeaders({
      allowed: false,
      ip,
      key,
      limit: rpm,
      retryAfter,
      decision,
    }),
    ...(decision.info ? { 'x-ratelimit-reset': String(Math.ceil(decision.info.resetAt / 1000)) } : {}),
  };
  return new Response(
    JSON.stringify({ error: 'rate_limited', message: 'Too many requests; please try again later' }),
    {
      status: 429,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        ...headers,
      },
    },
  );
}

function resolveAuthenticator(
  options: LocalUsersRouteOptions,
): (request: Request) => Promise<Actor | null> | Actor | null {
  if (options.authenticate) return options.authenticate;
  if (options.sessionManager) {
    return createLocalSessionAuthenticator({
      sessionManager: options.sessionManager,
      store: options.store,
      env: options.env,
      onBeforeRevoke: options.onBeforeRevoke,
    });
  }
  throw new Error('LocalUsersRouteOptions requires either authenticate or sessionManager');
}

async function revalidateLocalActor(
  rawActor: Actor,
  options: LocalUsersRouteOptions,
  env: NodeJS.ProcessEnv,
): Promise<{ actor: Actor; tenantId: string } | null> {
  const tenantId = normalizeTenantId(rawActor.tenantId);
  if (rawActor.authMethod && rawActor.authMethod !== 'local') {
    return { actor: createActor({ ...rawActor, tenantId }), tenantId };
  }
  if (!rawActor.subject || rawActor.subject.trim() === '') {
    return null;
  }

  const localMeta = rawActor as LocalSessionActor;
  const iatClaim = (localMeta as { iat?: unknown }).iat;
  if (
    options.requireRevocationClaims !== false &&
    localMeta.sessionVersion === undefined &&
    localMeta.issuedAtMs === undefined &&
    localMeta.tokenIat === undefined &&
    iatClaim === undefined
  ) {
    return null;
  }

  const user = await resolveLocalUserBySubject(options.store, rawActor.subject, tenantId, env, {
    authMethod: rawActor.authMethod,
  });
  if (!user || !user.isActive) {
    return null;
  }

  const revokedReason = checkLocalSessionRevocation(user, {
    sessionVersion: localMeta.sessionVersion,
    issuedAtMs: localMeta.issuedAtMs,
    iat: localMeta.tokenIat ?? iatClaim,
  });
  if (revokedReason) {
    return null;
  }

  const resolvedTenantId = normalizeTenantId(user.tenantId ?? tenantId);
  return {
    actor: createActor({
      ...rawActor,
      subject: user.id,
      tenantId: resolvedTenantId,
      authMethod: 'local',
      roles: [user.role],
    }),
    tenantId: resolvedTenantId,
  };
}

async function guardRequest(
  request: Request,
  options: LocalUsersRouteOptions,
  opts: { mutate: boolean; requireAdmin: boolean },
): Promise<{ actor: Actor; tenantId: string } | Response> {
  const env = options.env ?? process.env;
  if (!isLocalLoginEnabled(env)) {
    return jsonResponse({ error: 'local_login_disabled', message: 'Local login is disabled' }, 403);
  }
  if (opts.mutate && options.csrf !== false) {
    try {
      assertCsrf(request, options.csrf ?? {});
    } catch (error) {
      return mapErrorResponse(error);
    }
  }
  const authenticate = resolveAuthenticator(options);
  const rawActor = await authenticate(request);
  if (!rawActor) {
    return jsonResponse({ error: 'unauthorized' }, 401);
  }
  const revalidated = options.authenticate
    ? await revalidateLocalActor(rawActor, options, env)
    : { actor: rawActor, tenantId: normalizeTenantId(rawActor.tenantId) };
  if (!revalidated) {
    return jsonResponse({ error: 'unauthorized' }, 401);
  }
  const { actor, tenantId } = revalidated;
  if (opts.requireAdmin && !isAdmin(actor, options.service)) {
    return jsonResponse({ error: 'forbidden' }, 403);
  }
  if (opts.requireAdmin) {
    const limited = await enforceRateLimit(
      request,
      options,
      'admin',
      options.adminRpm ?? DEFAULT_LOCAL_USERS_ADMIN_RPM,
      actor.subject ?? 'admin',
      tenantId,
      env,
    );
    if (limited) return limited;
  }
  return { actor, tenantId };
}

/**
 * `GET /api/auth/local-users` — lists tenant-scoped local users (admin only).
 * Optional `limit` and `cursor` page the list; without `limit` it is complete.
 */
export async function handleListLocalUsers(
  request: Request,
  options: LocalUsersRouteOptions,
): Promise<Response> {
  const guard = await guardRequest(request, options, { mutate: false, requireAdmin: true });
  if (guard instanceof Response) return guard;
  if (!options.store.listUsers) {
    return jsonResponse({ error: 'not_supported', message: 'Store does not support listing users' }, 501);
  }
  const users = await options.store.listUsers(guard.tenantId);
  try {
    const page = paginateList(users.map(toPublicLocalUser), new URL(request.url).searchParams);
    return jsonResponse(page, 200);
  } catch (error) {
    if (!isPublicError(error)) throw error;
    return jsonResponse({ error: error.code, message: error.message }, error.status);
  }
}

/** `POST /api/auth/local-users` — creates a tenant-scoped local user (admin only). */
export async function handleCreateLocalUser(
  request: Request,
  options: LocalUsersRouteOptions,
): Promise<Response> {
  const guard = await guardRequest(request, options, { mutate: true, requireAdmin: true });
  if (guard instanceof Response) return guard;

  try {
    const body = await readJsonObject(request, options);
    const username = validateUsername(body.username);
    const password = validatePassword(body.password, 'password', options);
    const role = validateRole(body.role) ?? 'user';
    const email = validateOptionalText(body.email, 'email');
    const displayName = validateOptionalText(body.displayName, 'displayName');
    if (body.isActive !== undefined && typeof body.isActive !== 'boolean') {
      throw new ValidationError('isActive must be a boolean');
    }
    if (guard.tenantId === DEFAULT_TENANT_ID && isBreakGlassUsername(username, options.env ?? process.env)) {
      throw new LocalUserConflictError('Username is reserved for the break-glass local admin');
    }

    const passwordHash = await hashPassword(password, options.scryptParams ?? DEFAULT_SCRYPT_PARAMS);
    const created = await options.store.createUser({
      username,
      passwordHash,
      role,
      tenantId: guard.tenantId,
      email: email ?? null,
      displayName: displayName ?? null,
      isActive: body.isActive ?? true,
    });

    const publicUser = toPublicLocalUser(created);
    await emitAudit(
      options,
      guard.actor,
      guard.tenantId,
      'local_user.created',
      publicUser.id,
      `Created local user ${publicUser.username}`,
      { username: publicUser.username, role: publicUser.role, isActive: publicUser.isActive },
    );
    return jsonResponse({ user: publicUser }, 201);
  } catch (error) {
    return mapErrorResponse(error);
  }
}

/** Tail of the queued guarded changes of each store without `updateUserKeepingAdmin`. */
const adminChangeQueues = new WeakMap<LocalUserStore, Promise<unknown>>();

/** Runs `fn` after every earlier guarded change to `store` in this process. */
function serializeAdminChange<T>(store: LocalUserStore, fn: () => Promise<T>): Promise<T> {
  const result = (adminChangeQueues.get(store) ?? Promise.resolve()).then(fn);
  adminChangeQueues.set(store, result.catch(() => {}));
  return result;
}

/** `PATCH /api/auth/local-users/:id` — updates role, metadata, or active flag (admin only). */
export async function handleUpdateLocalUser(
  request: Request,
  userId: string,
  options: LocalUsersRouteOptions,
): Promise<Response> {
  const guard = await guardRequest(request, options, { mutate: true, requireAdmin: true });
  if (guard instanceof Response) return guard;

  try {
    const targetId = userId.trim();
    if (!targetId) throw new LocalUserNotFoundError();

    const body = await readJsonObject(request, options);
    const patch: LocalUserUpdateInput = {};
    const role = validateRole(body.role);
    if (role !== undefined) patch.role = role;
    const email = validateOptionalText(body.email, 'email');
    if (email !== undefined) patch.email = email;
    const displayName = validateOptionalText(body.displayName, 'displayName');
    if (displayName !== undefined) patch.displayName = displayName;
    if (body.isActive !== undefined) {
      if (typeof body.isActive !== 'boolean') {
        throw new ValidationError('isActive must be a boolean');
      }
      patch.isActive = body.isActive;
    }

    if (
      patch.role === undefined &&
      patch.email === undefined &&
      patch.displayName === undefined &&
      patch.isActive === undefined
    ) {
      throw new ValidationError('At least one updatable field (role, email, displayName, isActive) is required');
    }

    const existing = (await options.store.findById?.(targetId, guard.tenantId)) ?? null;
    if (!existing) {
      if (targetId.startsWith('env:')) throw new LocalUserReadOnlyError();
      throw new LocalUserNotFoundError();
    }
    if (isReadOnlyRecord(existing)) {
      throw new LocalUserReadOnlyError();
    }

    if (isSameLocalUser(guard.actor, existing)) {
      if (patch.isActive === false) {
        return jsonResponse(
          { error: 'cannot_disable_self', message: 'Administrators cannot disable their own account' },
          400,
        );
      }
      if (patch.role !== undefined && patch.role !== 'admin') {
        return jsonResponse(
          { error: 'cannot_demote_self', message: 'Administrators cannot demote their own role' },
          400,
        );
      }
    }

    const hasNonActiveFields =
      patch.role !== undefined || patch.email !== undefined || patch.displayName !== undefined;
    const { store } = options;
    if (!store.updateUser) {
      if (hasNonActiveFields) return jsonResponse({ error: 'unsupported' }, 501);
      if (!store.setActive) {
        return jsonResponse({ error: 'not_supported', message: 'Store does not support updateUser' }, 501);
      }
    }

    const write = async (): Promise<LocalUserRecord | null> => {
      if (store.updateUser) return store.updateUser(existing.id, patch, guard.tenantId);
      await store.setActive!(existing.id, patch.isActive!, guard.tenantId);
      return (await store.findById?.(existing.id, guard.tenantId)) ?? null;
    };

    // Applies whoever asks: API-key and OIDC admins are not covered by the self checks above.
    const removesAdmin = patch.isActive === false || (patch.role !== undefined && patch.role !== 'admin');

    let updated: LocalUserRecord | null;
    if (!removesAdmin) {
      updated = await write();
    } else if (store.updateUserKeepingAdmin) {
      updated = await store.updateUserKeepingAdmin(existing.id, patch, guard.tenantId);
    } else if (!store.listUsers) {
      return jsonResponse({ error: 'not_supported', message: 'Store does not support listing users' }, 501);
    } else {
      updated = await serializeAdminChange(store, async () => {
        const admins = (await store.listUsers!(guard.tenantId)).filter(
          (user) => user.role === 'admin' && user.isActive,
        );
        if (admins.length === 1 && admins[0]!.id === existing.id) throw new LocalUserLastAdminError();
        return write();
      });
    }

    if (!updated) throw new LocalUserNotFoundError();

    const publicUser = toPublicLocalUser(updated);
    await emitAudit(
      options,
      guard.actor,
      guard.tenantId,
      'local_user.updated',
      publicUser.id,
      `Updated local user ${publicUser.username}`,
      {
        username: publicUser.username,
        role: publicUser.role,
        isActive: publicUser.isActive,
      },
    );
    return jsonResponse({ user: publicUser }, 200);
  } catch (error) {
    return mapErrorResponse(error);
  }
}

/** `POST /api/auth/local-users/:id/reset-password` — admin password reset. */
export async function handleResetLocalUserPassword(
  request: Request,
  userId: string,
  options: LocalUsersRouteOptions,
): Promise<Response> {
  const guard = await guardRequest(request, options, { mutate: true, requireAdmin: true });
  if (guard instanceof Response) return guard;

  try {
    const targetId = userId.trim();
    if (!targetId) throw new LocalUserNotFoundError();

    const body = await readJsonObject(request, options);
    const rawPassword = body.newPassword !== undefined ? body.newPassword : body.password;
    const newPassword = validatePassword(rawPassword, 'newPassword', options);

    const existing = (await options.store.findById?.(targetId, guard.tenantId)) ?? null;
    if (!existing) {
      if (targetId.startsWith('env:')) throw new LocalUserReadOnlyError();
      throw new LocalUserNotFoundError();
    }
    if (isReadOnlyRecord(existing)) {
      throw new LocalUserReadOnlyError();
    }
    if (!options.store.setPassword) {
      return jsonResponse({ error: 'not_supported', message: 'Store does not support setPassword' }, 501);
    }

    const newHash = await hashPassword(newPassword, options.scryptParams ?? DEFAULT_SCRYPT_PARAMS);
    await options.store.setPassword(existing.id, newHash, guard.tenantId);

    const publicUser = toPublicLocalUser(existing);
    await emitAudit(
      options,
      guard.actor,
      guard.tenantId,
      'local_user.password_reset',
      publicUser.id,
      `Reset password for local user ${publicUser.username}`,
      { username: publicUser.username },
    );
    return jsonResponse({ ok: true, user: publicUser }, 200);
  } catch (error) {
    return mapErrorResponse(error);
  }
}

/** `POST /api/auth/local-users/password` — authenticated user changes their own password. */
export async function handleSelfPasswordChange(
  request: Request,
  options: LocalUsersRouteOptions,
): Promise<Response> {
  const guard = await guardRequest(request, options, { mutate: true, requireAdmin: false });
  if (guard instanceof Response) return guard;

  try {
    const { actor, tenantId } = guard;
    if (actor.authMethod !== 'local') {
      return jsonResponse(
        { error: 'local_account_required', message: 'Password change is only supported for local accounts' },
        403,
      );
    }
    if (!actor.subject || actor.subject.trim() === '') {
      return jsonResponse({ error: 'unauthorized' }, 401);
    }
    const limited = await enforceRateLimit(
      request,
      options,
      'pwchg',
      options.selfPasswordRpm ?? DEFAULT_SELF_PASSWORD_RPM,
      actor.subject,
      tenantId,
      options.env ?? process.env,
    );
    if (limited) return limited;

    const body = await readJsonObject(request, options);
    if (typeof body.currentPassword !== 'string' || body.currentPassword.length === 0) {
      throw new ValidationError('currentPassword is required');
    }
    const newPassword = validatePassword(body.newPassword, 'newPassword', options);

    let user = (await options.store.findById?.(actor.subject, tenantId)) ?? null;
    if (!user) {
      user = await options.store.findByUsername(actor.subject, tenantId);
    }
    if (!user) {
      return jsonResponse(
        { error: 'local_account_not_found', message: 'No mutable local account found for caller' },
        403,
      );
    }
    if (isReadOnlyRecord(user)) {
      throw new LocalUserReadOnlyError();
    }
    if (!user.isActive) {
      return jsonResponse({ error: 'account_disabled', message: 'Account is disabled' }, 403);
    }

    const matches = await verifyPassword(body.currentPassword, user.passwordHash, {
      dummyParams: options.scryptParams,
    });
    if (!matches) {
      return jsonResponse({ error: 'invalid_password', message: 'Current password is incorrect' }, 401);
    }
    if (!options.store.setPassword) {
      return jsonResponse({ error: 'not_supported', message: 'Store does not support setPassword' }, 501);
    }

    const newHash = await hashPassword(newPassword, options.scryptParams ?? DEFAULT_SCRYPT_PARAMS);
    await options.store.setPassword(user.id, newHash, tenantId);

    await emitAudit(
      options,
      actor,
      tenantId,
      'local_user.password_changed',
      user.id,
      `Local user ${user.username} changed password`,
      { username: user.username },
    );
    return jsonResponse({ ok: true }, 200);
  } catch (error) {
    return mapErrorResponse(error);
  }
}

export interface LocalUsersHandlers {
  list(request: Request): Promise<Response>;
  create(request: Request): Promise<Response>;
  collection(request: Request): Promise<Response>;
  update(request: Request, userId: string): Promise<Response>;
  resetPassword(request: Request, userId: string): Promise<Response>;
  changeOwnPassword(request: Request): Promise<Response>;
}

/** Creates bound Next.js / Web-Standard handlers for local user management. */
export function createLocalUsersHandlers(options: LocalUsersRouteOptions): LocalUsersHandlers {
  return {
    list: (request) => handleListLocalUsers(request, options),
    create: (request) => handleCreateLocalUser(request, options),
    async collection(request) {
      if (request.method === 'GET') return handleListLocalUsers(request, options);
      if (request.method === 'POST') return handleCreateLocalUser(request, options);
      return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
        status: 405,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          allow: 'GET, POST',
        },
      });
    },
    update: (request, userId) => handleUpdateLocalUser(request, userId, options),
    resetPassword: (request, userId) => handleResetLocalUserPassword(request, userId, options),
    changeOwnPassword: (request) => handleSelfPasswordChange(request, options),
  };
}

function methodNotAllowed(allow: string): Response {
  return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
    status: 405,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      allow,
    },
  });
}

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Single Web-Standard router matching:
 * - `GET  <basePath>`
 * - `POST <basePath>`
 * - `POST <basePath>/password`
 * - `PATCH <basePath>/:id`
 * - `POST <basePath>/:id/reset-password`
 */
export function createLocalUsersRouter(options: LocalUsersRouterOptions): (request: Request) => Promise<Response> {
  const basePath = (options.basePath ?? '/api/auth/local-users').replace(/\/+$/, '');
  const handlers = createLocalUsersHandlers(options);

  return async function localUsersRouter(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
    if (pathname === basePath) {
      return handlers.collection(request);
    }
    if (!pathname.startsWith(`${basePath}/`)) {
      return jsonResponse({ error: 'not_found' }, 404);
    }

    const suffix = pathname.slice(basePath.length + 1);
    const segments = suffix.split('/').filter(Boolean);

    if (segments.length === 1 && segments[0] === 'password') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      return handlers.changeOwnPassword(request);
    }

    if (segments.length === 1) {
      const userId = decodeSegment(segments[0]!);
      if (userId === null) {
        return jsonResponse({ error: 'not_found' }, 404);
      }
      if (request.method !== 'PATCH') return methodNotAllowed('PATCH');
      return handlers.update(request, userId);
    }

    if (segments.length === 2 && segments[1] === 'reset-password') {
      const userId = decodeSegment(segments[0]!);
      if (userId === null) {
        return jsonResponse({ error: 'not_found' }, 404);
      }
      if (request.method !== 'POST') return methodNotAllowed('POST');
      return handlers.resetPassword(request, userId);
    }

    return jsonResponse({ error: 'not_found' }, 404);
  };
}
