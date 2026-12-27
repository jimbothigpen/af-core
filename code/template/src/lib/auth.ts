/**
 * Local authentication, session management, and user-management wiring
 * (`@agent-fabric/core/auth`) for `af-template`.
 */

import { randomBytes } from 'node:crypto';
import { createDbAuditStore } from '@agent-fabric/core/db';
import { getEnvBool, getEnvOrFile } from '@agent-fabric/core/config';
import {
  authenticateLocalUser,
  createApiKeyRoutes,
  createAuditRoutes,
  createLocalSessionAuthenticator,
  createLocalUserSession,
  createLocalUsersRouter,
  createLogoutHandler,
  createSessionManager,
  createSqlSessionStore,
  createDbApiKeyStore,
  createOidcHandlers,
  type Actor,
  type AsyncSessionManager,
  type DbApiKeyStore,
  getLoginCapabilities,
  getSessionSecret,
  isLocalAdminEnabled,
  isLocalLoginEnabled,
  localLoginThrottleResponse,
  resolveLocalUserBySubject,
  resolveLocalUserStore,
  revokeLocalUserSession,
  sessionCookieName,
  throttleLocalLogin,
  toPublicLocalUser,
  type LocalSessionActor,
  type LocalUserRecord,
  type LocalUserStore,
  type LoginCapabilities,
  type PublicLocalUser,
} from '@agent-fabric/core/auth';
import type { SuiteUser } from '@agent-fabric/core/ui';
import { TEMPLATE_SCOPES } from './capabilities';
import { config, getDb, log, migrate } from './server';

const DEV_SESSION_SECRET_KEY = Symbol.for('af-template/dev-session-secret');

/**
 * Resolves the session signing secret:
 * - Uses `AUTH_SESSION_SECRET` (or `AUTH_SESSION_SECRET_FILE`) when set.
 * - Fails closed in production (`NODE_ENV === 'production'`).
 * - Falls back to an ephemeral per-process 256-bit secret in development/test.
 */
export function resolveSessionSecret(env: NodeJS.ProcessEnv = process.env): string {
  const configured = getSessionSecret(env);
  if (configured) return configured;
  if (env.NODE_ENV === 'production') {
    throw new Error('AUTH_SESSION_SECRET is required in production');
  }
  const bag = globalThis as Record<symbol, string | undefined>;
  bag[DEV_SESSION_SECRET_KEY] ??= randomBytes(32).toString('hex');
  return bag[DEV_SESSION_SECRET_KEY];
}

function resolveCookieSecure(env: NodeJS.ProcessEnv = process.env): boolean | undefined {
  const raw = getEnvOrFile('AUTH_COOKIE_SECURE', env);
  if (raw === undefined || raw.trim() === '') return undefined;
  return getEnvBool('AUTH_COOKIE_SECURE', true, env);
}

function resolveEffectivePublicUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.PUBLIC_URL?.trim() || config.publicUrl;
}

export async function getStoredSessionManager(env: NodeJS.ProcessEnv = process.env): Promise<AsyncSessionManager> {
  await migrate();
  return createSessionManager({
    service: config.service,
    publicUrl: resolveEffectivePublicUrl(env),
    secure: resolveCookieSecure(env),
    secret: resolveSessionSecret(env),
    store: createSqlSessionStore(await getDb()),
    env,
  });
}

let apiKeyStorePromise: Promise<DbApiKeyStore> | undefined;

export async function getApiKeyStore(tenantId?: string): Promise<DbApiKeyStore> {
  if (tenantId !== undefined) {
    await migrate();
    return createDbApiKeyStore(await getDb(), { service: config.service, tenantId });
  }
  apiKeyStorePromise ??= (async () => {
    await migrate();
    return createDbApiKeyStore(await getDb(), { service: config.service });
  })().catch((error) => {
    apiKeyStorePromise = undefined;
    throw error;
  });
  return apiKeyStorePromise;
}

export async function getTemplateOidcHandlers(env: NodeJS.ProcessEnv = process.env) {
  const publicUrl = resolveEffectivePublicUrl(env);
  const redirectUri = publicUrl
    ? `${publicUrl.replace(/\/+$/, '')}/api/auth/oidc/callback`
    : '/api/auth/oidc/callback';
  return createOidcHandlers({
    client: { env, redirectUri },
    sessions: await getStoredSessionManager(env),
    publicUrl,
    secure: resolveCookieSecure(env),
    env,
    txSecret: resolveSessionSecret(env),
    paths: { error: '/login' },
    onError: (error, context) => {
      log.warn('oidc handler error', {
        step: context.step,
        errorClass: error instanceof Error ? error.name : typeof error,
      });
    },
  });
}

let storePromise: Promise<LocalUserStore | null> | undefined;

/** Ensures migrations have run and returns the composite DB + env-admin `LocalUserStore`. */
export function getLocalUserStore(env: NodeJS.ProcessEnv = process.env): Promise<LocalUserStore | null> {
  if (env !== process.env) {
    return (async () => {
      await migrate();
      const db = await getDb();
      return resolveLocalUserStore({ client: db, env });
    })();
  }
  storePromise ??= (async () => {
    await migrate();
    const db = await getDb();
    return resolveLocalUserStore({ client: db });
  })().catch((error) => {
    storePromise = undefined;
    throw error;
  });
  return storePromise;
}

/** Resets cached store state (intended for tests). */
export function resetAuthStoreCache(): void {
  storePromise = undefined;
}

/** Authenticates a request's session cookie against live local-user and revocation state. */
export async function authenticateLocalSession(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LocalSessionActor | null> {
  const store = await getLocalUserStore(env);
  if (!store) return null;
  const authenticate = createLocalSessionAuthenticator({
    sessionManager: await getStoredSessionManager(env),
    store,
    env,
  });
  return authenticate(request);
}

/** Authenticates a request's session cookie (OIDC or live local-user). */
export async function authenticateRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Actor | null> {
  const payload = await (await getStoredSessionManager(env)).get(request);
  if (payload?.data?.authMethod === 'oidc') {
    const roles = Array.isArray(payload.data.roles)
      ? payload.data.roles.filter((r): r is string => typeof r === 'string')
      : [];
    return {
      subject: payload.sub,
      tenantId: payload.tenantId,
      roles,
      authMethod: 'oidc',
    };
  }
  return authenticateLocalSession(request, env);
}

/** Resolves the public local user record for an authenticated request, or `null`. */
export async function getAuthenticatedPublicUser(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PublicLocalUser | null> {
  const payload = await (await getStoredSessionManager(env)).get(request);
  if (payload?.data?.authMethod === 'oidc') {
    return {
      id: payload.sub,
      username: payload.sub,
      role: Array.isArray(payload.data.roles) && payload.data.roles.includes('admin') ? 'admin' : 'user',
      isActive: true,
      tenantId: payload.tenantId,
      email: typeof payload.data.email === 'string' ? payload.data.email : null,
      displayName: typeof payload.data.name === 'string' ? payload.data.name : null,
      readOnly: true,
    };
  }
  const actor = await authenticateLocalSession(request, env);
  if (!actor?.subject) return null;
  const store = await getLocalUserStore(env);
  if (!store) return null;
  const record = await resolveLocalUserBySubject(store, actor.subject, actor.tenantId, env);
  return record ? toPublicLocalUser(record) : null;
}

/**
 * Safely reads the live authenticated user from Next.js `cookies()` for SSR
 * layout/page hydration. Never throws on missing cookies, uninitialized DB, or
 * build-time rendering.
 */
export async function getCurrentPublicUser(
  cookieStore: { get(name: string): { value: string } | undefined } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PublicLocalUser | null> {
  try {
    const cookieName = sessionCookieName(config.service);
    const token = cookieStore?.get(cookieName)?.value;
    if (!token) return null;
    const req = new Request('http://localhost/', {
      headers: { cookie: `${cookieName}=${token}` },
    });
    return await getAuthenticatedPublicUser(req, env);
  } catch {
    return null;
  }
}

export async function getCurrentSessionAuthMethod(
  cookieStore: { get(name: string): { value: string } | undefined } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  try {
    const cookieName = sessionCookieName(config.service);
    const token = cookieStore?.get(cookieName)?.value;
    if (!token) return null;
    const req = new Request('http://localhost/', {
      headers: { cookie: `${cookieName}=${token}` },
    });
    const actor = await authenticateRequest(req, env);
    return actor?.authMethod ?? null;
  } catch {
    return null;
  }
}

/** Maps a {@link PublicLocalUser} (or `null`) to the `SuiteShell` user badge shape. */
export function toSuiteUser(user: Pick<LocalUserRecord, 'username' | 'displayName' | 'role'> | null): SuiteUser | null {
  if (!user) return null;
  const label = user.displayName?.trim() || user.username;
  return { label, role: user.role };
}

let oidcConfigWarned = false;

export function isTemplateOidcEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = getEnvBool('OIDC_ENABLED', config.oidc.enabled, env);
  if (!flag) return false;
  const missing: string[] = [];
  if (!getEnvOrFile('OIDC_ISSUER', env)?.trim()) missing.push('OIDC_ISSUER');
  if (!getEnvOrFile('OIDC_CLIENT_ID', env)?.trim()) missing.push('OIDC_CLIENT_ID');
  if (missing.length > 0) {
    if (!oidcConfigWarned) {
      oidcConfigWarned = true;
      log.warn('OIDC_ENABLED is true but required OIDC settings are missing; disabling OIDC', {
        missing,
      });
    }
    return false;
  }
  return true;
}

/** Returns login capability flags consistent with the routes mounted by `af-template`. */
export function getTemplateLoginCapabilities(env: NodeJS.ProcessEnv = process.env): LoginCapabilities {
  return getLoginCapabilities(isTemplateOidcEnabled(env), env);
}

/**
 * Handles `POST /api/auth/logout`, revoking the active session in the store
 * before clearing the session cookie.
 */
export async function handleLogoutRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  const publicUrl = resolveEffectivePublicUrl(env);
  const sessionManager = await getStoredSessionManager(env);
  let store: LocalUserStore | null = null;
  try {
    store = await getLocalUserStore(env);
  } catch (error) {
    log.warn('logout local user store unavailable', {
      errorClass: error instanceof Error ? error.name : typeof error,
    });
  }

  const handler = createLogoutHandler({
    service: config.service,
    publicUrl,
    secure: resolveCookieSecure(env),
    sessionManager,
    ...(store
      ? {
          revokeSession: {
            sessionManager,
            store,
            env,
            onRevokeError: (error: unknown) => {
              log.warn('logout session revocation failed', {
                errorClass: error instanceof Error ? error.name : typeof error,
              });
            },
          },
        }
      : {}),
    onError: (error) => {
      log.warn('logout error', {
        step: 'logout',
        errorClass: error instanceof Error ? error.name : typeof error,
      });
    },
  });
  return handler(request);
}

/**
 * Routes `/api/auth/local-users*` requests through `@agent-fabric/core`'s
 * `createLocalUsersRouter` wired with `authenticateRequest` (OIDC + local) and
 * cookie-first CSRF enforcement.
 */
export async function handleLocalUsersRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  const store = await getLocalUserStore(env);
  if (!store) {
    return Response.json(
      { error: 'local_users_unavailable', message: 'Local user store is not available' },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    );
  }
  const sessionManager = await getStoredSessionManager(env);
  const router = createLocalUsersRouter({
    store,
    sessionManager,
    authenticate: (req) => authenticateRequest(req, env),
    env,
    csrf: {
      publicUrl: env.PUBLIC_URL ?? config.publicUrl,
      sessionCookieName: sessionManager.cookieName,
      prefersBearer: false,
    },
  });
  return router(request);
}

export async function handleApiKeysRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  let db;
  try {
    await migrate();
    db = await getDb();
  } catch (error) {
    log.warn('api keys service unavailable', {
      errorClass: error instanceof Error ? error.name : typeof error,
    });
    return Response.json(
      { error: 'service_unavailable', message: 'API key service unavailable' },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    );
  }

  const handler = createApiKeyRoutes({
    store: (tenantId) => createDbApiKeyStore(db, { service: config.service, tenantId }),
    authenticate: (req) => authenticateRequest(req, env),
    userId: () => null,
    canManageAll: (actor) => actor.roles?.includes('admin') ?? false,
    allowedScopes: TEMPLATE_SCOPES.map((s) => (typeof s === 'string' ? s : s.name)),
    audit: createDbAuditStore(db),
    csrf: {
      publicUrl: env.PUBLIC_URL ?? config.publicUrl,
      sessionCookieName: sessionCookieName(config.service),
      prefersBearer: false,
    },
    onError: (error, context) => {
      log.warn('api keys route error', {
        step: context.step,
        errorClass: error instanceof Error ? error.name : typeof error,
      });
    },
  });
  return handler(request);
}

export async function handleAuditRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  let db;
  try {
    await migrate();
    db = await getDb();
  } catch (error) {
    log.warn('audit service unavailable', {
      errorClass: error instanceof Error ? error.name : typeof error,
    });
    return Response.json(
      { error: 'service_unavailable', message: 'Audit service unavailable' },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    );
  }

  const handler = createAuditRoutes({
    client: db,
    authenticate: (req) => authenticateRequest(req, env),
    onError: (error, context) => {
      log.warn('audit route error', {
        step: context.step,
        errorClass: error instanceof Error ? error.name : typeof error,
      });
    },
  });
  return handler(request);
}

export {
  authenticateLocalUser,
  createLocalUserSession,
  createLogoutHandler,
  getLoginCapabilities,
  isLocalAdminEnabled,
  isLocalLoginEnabled,
  localLoginThrottleResponse,
  revokeLocalUserSession,
  sessionCookieName,
  throttleLocalLogin,
  toPublicLocalUser,
};
