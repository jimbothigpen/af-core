/**
 * Local authentication, session management, and user-management wiring
 * (`@agent-fabric/core/auth`) for `af-template`.
 */

import { randomBytes } from 'node:crypto';
import { createDbAuditStore } from '@agent-fabric/core/db';
import { getEnvBool, getEnvOrFile } from '@agent-fabric/core/config';
import { errorCodes } from '@agent-fabric/core/contract';
import { createScopeMatcher } from '@agent-fabric/core/mcp';
import { apiError } from '@agent-fabric/core/ops';
import {
  authenticateLocalUser,
  createApiKeyRoutes,
  createAuditRoutes,
  apiKeyAuthHeaders,
  authenticateApiKey,
  createDbPreferencesStore,
  createPreferencesRoutes,
  type PreferencesRouteAction,
  type PreferencesUser,
  createLocalSessionAuthenticator,
  createLocalUserSession,
  createLocalUsersRouter,
  createLogoutHandler,
  createSessionManager,
  createSqlSessionStore,
  createDbApiKeyStore,
  createOidcHandlers,
  createOidcRoutes,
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
  resolvePublicUrl,
  revokeLocalUserSession,
  sessionCookieName,
  throttleLocalLogin,
  toPublicLocalUser,
  type LocalSessionActor,
  type LocalUserStore,
  type LoginCapabilities,
  type PublicLocalUser,
} from '@agent-fabric/core/auth';
import { authorizeActor } from './admin';
import { TEMPLATE_SCOPES } from './capabilities';
import { readTemplateEnv } from './config';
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
  return readTemplateEnv(env).AF_TEMPLATE_AUTH_COOKIE_SECURE;
}

function resolveEffectivePublicUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return resolvePublicUrl({ env, fallback: config.publicUrl });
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
  if (!publicUrl) throw new Error('PUBLIC_URL is required for OIDC redirects');
  return createOidcHandlers({
    client: { env, redirectUri: `${publicUrl.replace(/\/+$/, '')}/api/auth/oidc/callback` },
    sessions: await getStoredSessionManager(env),
    db: await getDb(),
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

/** OIDC routes mounted under `/api/auth/oidc/*`. */
export const templateOidcRoutes = createOidcRoutes(() => getTemplateOidcHandlers(), {
  enabled: () => isTemplateOidcEnabled(),
  errorUrl: () => {
    const publicUrl = resolveEffectivePublicUrl();
    return publicUrl ? `${publicUrl.replace(/\/+$/, '')}/login` : undefined;
  },
  onError: (error, context) => {
    log.warn('oidc route error', {
      step: context.step,
      errorClass: error instanceof Error ? error.name : typeof error,
    });
  },
});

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
      username: typeof payload.data.email === 'string' ? payload.data.email : '',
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
 * For a request with an API key: the key holder when it covers `template:admin`,
 * else the refusal. `undefined` for a request without a key (browser session).
 */
async function authorizeAdminKey(request: Request, env: NodeJS.ProcessEnv): Promise<Actor | Response | undefined> {
  if (!request.headers.has('authorization') && !request.headers.has('x-api-key')) return undefined;
  const actor = await authorizeActor(request, env);
  if (!actor || actor instanceof Response) return actor ?? undefined;
  if (actor.roles?.includes('admin')) return actor;
  return apiError(errorCodes.forbidden.status, 'forbidden', 'The key lacks the right template:admin');
}

/**
 * Routes `/api/auth/local-users*` requests through `@agent-fabric/core`'s
 * `createLocalUsersRouter` wired with `authenticateRequest` (OIDC + local) and
 * cookie-first CSRF enforcement. An API key needs `template:admin`.
 */
export async function handleLocalUsersRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  const store = await getLocalUserStore(env);
  if (!store) {
    return apiError(errorCodes.service_unavailable.status, 'service_unavailable', 'Local user store is not available');
  }
  const keyActor = await authorizeAdminKey(request, env);
  if (keyActor instanceof Response) return keyActor;
  const sessionManager = await getStoredSessionManager(env);
  const router = createLocalUsersRouter({
    store,
    sessionManager,
    service: config.service.replace(/^af-/, ''),
    authenticate: (req) => keyActor ?? authenticateRequest(req, env),
    auditStore: createDbAuditStore(await getDb()),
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
    return apiError(errorCodes.service_unavailable.status, 'service_unavailable', 'API key service unavailable');
  }

  const keyActor = await authorizeAdminKey(request, env);
  if (keyActor instanceof Response) return keyActor;

  const handler = createApiKeyRoutes({
    store: (tenantId) => createDbApiKeyStore(db, { service: config.service, tenantId }),
    service: config.service.replace(/^af-/, ''),
    authenticate: (req) => keyActor ?? authenticateRequest(req, env),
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

const coversRight = createScopeMatcher({ service: 'template' });

/**
 * Whose preferences the request may reach: the signed-in user, or the owner of
 * an API key that holds `template:preferences:read` or `:write`.
 */
async function authorizePreferences(
  request: Request,
  action: PreferencesRouteAction,
  env: NodeJS.ProcessEnv,
): Promise<PreferencesUser | Response | null> {
  if (!request.headers.has('authorization') && !request.headers.has('x-api-key')) {
    return authenticateRequest(request, env);
  }
  const store = await getApiKeyStore();
  const result = await authenticateApiKey(request, { service: config.service, store });
  if (!result.ok) {
    return apiError(result.status, result.code, result.message, { headers: apiKeyAuthHeaders(result) });
  }
  const right = `template:preferences:${action}`;
  if (!coversRight(result.scopes, right)) {
    return apiError(errorCodes.forbidden.status, 'forbidden', `The key lacks the right ${right}`);
  }
  // Keys made on this service record their maker, not a `userId`.
  const owner = result.subject ?? (await store.list()).find((key) => key.id === result.keyId)?.createdBy;
  return { subject: owner ?? undefined, tenantId: result.tenantId, authMethod: result.authMethod };
}

export async function handlePreferencesRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  let db;
  try {
    await migrate();
    db = await getDb();
  } catch (error) {
    log.warn('preferences service unavailable', {
      errorClass: error instanceof Error ? error.name : typeof error,
    });
    return apiError(errorCodes.service_unavailable.status, 'service_unavailable', 'Preferences unavailable');
  }

  const handler = createPreferencesRoutes({
    store: createDbPreferencesStore(db),
    authorize: (req, action) => authorizePreferences(req, action, env),
    audit: createDbAuditStore(db),
    csrf: {
      publicUrl: env.PUBLIC_URL ?? config.publicUrl,
      sessionCookieName: sessionCookieName(config.service),
      prefersBearer: false,
    },
    onError: (error, context) => {
      log.warn('preferences route error', {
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
    return apiError(errorCodes.service_unavailable.status, 'service_unavailable', 'Audit service unavailable');
  }

  const keyActor = await authorizeAdminKey(request, env);
  if (keyActor instanceof Response) return keyActor;

  const handler = createAuditRoutes({
    client: db,
    service: config.service.replace(/^af-/, ''),
    authenticate: (req) => keyActor ?? authenticateRequest(req, env),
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
