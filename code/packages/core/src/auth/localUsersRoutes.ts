/**
 * Web-Standard HTTP handlers and router for DB-backed local user management
 * (`@agent-fabric/core/auth`).
 *
 * Works with Next.js App Router (`Request` -> `Response`) or any Web-Standard
 * server. All handlers enforce `LOCAL_LOGIN_ENABLED`, tenant isolation via
 * `normalizeTenantId(actor.tenantId)`, bounded JSON parsing, CSRF validation on
 * mutations, `Cache-Control: no-store`, and `passwordHash` stripping.
 */

import { BodyTooLargeError, InvalidJsonError, readJsonWithLimit } from '../ops/bodyLimit.js';
import { jsonResponse } from '../ops/response.js';
import { normalizeTenantId, type Actor } from './actor.js';
import { writeAuditLog, type AuditStore } from './audit.js';
import { CsrfError, assertCsrf, type CsrfConfig } from './csrf.js';
import {
  DEFAULT_SCRYPT_PARAMS,
  LocalUserConflictError,
  LocalUserNotFoundError,
  LocalUserReadOnlyError,
  hashPassword,
  toPublicLocalUser,
  verifyPassword,
  type LocalUserRecord,
  type LocalUserRole,
  type LocalUserStore,
  type LocalUserUpdateInput,
  type ScryptParams,
} from './local.js';
import { isLocalLoginEnabled } from './login.js';

export const DEFAULT_MIN_PASSWORD_LENGTH = 8;
export const DEFAULT_MAX_PASSWORD_LENGTH = 1024;
export const MAX_USERNAME_LENGTH = 128;

const USERNAME_RE = /^[^\s\u0000-\u001f]{1,128}$/;

export interface LocalUsersRouteOptions {
  /** Local user store (typically `createDbLocalUserStore` or `createCompositeLocalUserStore`). */
  store: LocalUserStore;
  /** Authenticates an incoming request to an `Actor`, or returns `null`. */
  authenticate: (request: Request) => Promise<Actor | null> | Actor | null;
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
  /** Clock override for audit timestamps. */
  now?: () => Date;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAdmin(actor: Actor): boolean {
  return Array.isArray(actor.roles) && actor.roles.includes('admin');
}

function isSameLocalUser(actor: Actor, target: LocalUserRecord): boolean {
  if (!actor.subject) return false;
  if (actor.subject === target.id) return true;
  if ((!actor.authMethod || actor.authMethod === 'local') && actor.subject === target.username) {
    return true;
  }
  return false;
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
  if (error instanceof LocalUserConflictError) {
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

async function guardRequest(
  request: Request,
  options: LocalUsersRouteOptions,
  opts: { mutate: boolean; requireAdmin: boolean },
): Promise<{ actor: Actor; tenantId: string } | Response> {
  const env = options.env ?? process.env;
  if (!isLocalLoginEnabled(env)) {
    return jsonResponse({ error: 'Local login is disabled' }, 403);
  }
  if (opts.mutate && options.csrf !== false) {
    try {
      assertCsrf(request, options.csrf ?? {});
    } catch (error) {
      return mapErrorResponse(error);
    }
  }
  const actor = await options.authenticate(request);
  if (!actor) {
    return jsonResponse({ error: 'unauthorized' }, 401);
  }
  if (opts.requireAdmin && !isAdmin(actor)) {
    return jsonResponse({ error: 'forbidden' }, 403);
  }
  return { actor, tenantId: normalizeTenantId(actor.tenantId) };
}

/** `GET /api/auth/local-users` — lists tenant-scoped local users (admin only). */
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
  return jsonResponse({ users: users.map(toPublicLocalUser) }, 200);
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

    let updated: LocalUserRecord | null = null;
    if (options.store.updateUser) {
      updated = await options.store.updateUser(existing.id, patch, guard.tenantId);
    } else if (patch.isActive !== undefined && options.store.setActive) {
      await options.store.setActive(existing.id, patch.isActive, guard.tenantId);
      updated = (await options.store.findById?.(existing.id, guard.tenantId)) ?? null;
    } else {
      return jsonResponse({ error: 'not_supported', message: 'Store does not support updateUser' }, 501);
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
    if (actor.authMethod && actor.authMethod !== 'local') {
      return jsonResponse(
        { error: 'local_account_required', message: 'Password change is only supported for local accounts' },
        403,
      );
    }
    if (!actor.subject || actor.subject.trim() === '') {
      return jsonResponse({ error: 'unauthorized' }, 401);
    }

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

    const matches = await verifyPassword(body.currentPassword, user.passwordHash);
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
      if (request.method !== 'PATCH') return methodNotAllowed('PATCH');
      return handlers.update(request, decodeURIComponent(segments[0]!));
    }

    if (segments.length === 2 && segments[1] === 'reset-password') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      return handlers.resetPassword(request, decodeURIComponent(segments[0]!));
    }

    return jsonResponse({ error: 'not_found' }, 404);
  };
}
