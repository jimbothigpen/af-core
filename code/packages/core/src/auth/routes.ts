/**
 * Ready-made Web-Standard HTTP route handlers for sign-in, session info,
 * and login capabilities (`@agent-fabric/core/auth`).
 */

import { getEnvBool, getEnvOrFile } from '../config/env.js';
import { readJsonWithLimit } from '../ops/bodyLimit.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import { jsonResponse } from '../ops/response.js';
import { normalizeTenantId } from './actor.js';
import { checkLoginCsrfAndMediaType, type LoginCsrfGuardOptions } from './csrf.js';
import { needsFirstRunBootstrap, type FirstRunStore } from './local.js';
import {
  isLocalLoginEnabled,
  localLoginThrottleResponse,
  throttleLocalLogin,
  type LocalLoginThrottle,
  type LocalLoginThrottleOptions,
  type LocalLoginThrottler,
} from './login.js';
import type { AsyncSessionManager, SessionData, SessionManager } from './session.js';
import { isPlainObject } from './util.js';

const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const;

export type AuthRouteStep = 'login' | 'session' | 'capabilities';

export interface AuthRouteErrorContext {
  step: AuthRouteStep;
}

function defaultRouteOnError(error: unknown, context: AuthRouteErrorContext): void {
  const name = error instanceof Error ? error.name : typeof error;
  const code =
    error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : undefined;
  console.warn(`[authRoutes] step=${context.step} error=${name}${code ? ` code=${code}` : ''}`);
}

function notifyRouteError(
  onError: ((error: unknown, context: AuthRouteErrorContext) => void) | undefined,
  error: unknown,
  step: AuthRouteStep,
): void {
  try {
    (onError ?? defaultRouteOnError)(error, { step });
  } catch {
    // A failing onError hook must not alter the HTTP response.
  }
}

function routeErrorResponse(
  error: unknown,
  onError: ((error: unknown, context: AuthRouteErrorContext) => void) | undefined,
  step: AuthRouteStep,
): Response {
  notifyRouteError(onError, error, step);
  if (isPublicError(error)) {
    return jsonResponse(
      { error: error.code, message: error.message },
      error.status,
      {
        ...NO_STORE_HEADERS,
        ...(error.retryAfter !== undefined ? { 'retry-after': String(error.retryAfter) } : {}),
      },
    );
  }
  return jsonResponse(
    { error: 'service_unavailable', message: 'Authentication service unavailable' },
    503,
    NO_STORE_HEADERS,
  );
}

function withNoStoreAndCookies(response: Response, cookies: string[] = []): Response {
  const headers = new Headers(response.headers);
  headers.set('cache-control', 'no-store');
  for (const cookie of cookies) {
    headers.append('set-cookie', cookie);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function methodNotAllowed(allow: string): Response {
  return jsonResponse({ error: 'method_not_allowed' }, 405, { allow });
}

/** Normalized user summary returned by login and session-info routes. */
export interface SessionInfoUser {
  id: string;
  label: string;
  role: string;
  authMethod: string;
  tenantId: string;
}

/** Default JSON body returned by `createSessionInfoHandler` and `createLocalLoginHandler`. */
export interface SessionInfoResponse {
  authenticated: boolean;
  user: SessionInfoUser | null;
}

/** Input shape accepted when normalizing an authenticated user or actor. */
export interface AuthUserLike {
  id?: string;
  subject?: string;
  label?: string;
  displayName?: string | null;
  username?: string;
  name?: string;
  email?: string | null;
  role?: string;
  roles?: string[];
  authMethod?: string;
  tenantId?: string | null;
  sessionVersion?: number;
}

function toSessionInfoUser(user: AuthUserLike, fallbackAuthMethod = 'session'): SessionInfoUser {
  const id = user.id ?? user.subject ?? '';
  const label =
    user.label?.trim() ||
    user.displayName?.trim() ||
    user.username?.trim() ||
    user.name?.trim() ||
    user.email?.trim() ||
    id;
  const role =
    user.role?.trim() ||
    (Array.isArray(user.roles) && user.roles.length > 0 ? user.roles[0]! : 'user');
  const authMethod = user.authMethod?.trim() || fallbackAuthMethod;
  const tenantId = normalizeTenantId(user.tenantId);
  return { id, label, role, authMethod, tenantId };
}

/** Credentials passed to `createLocalLoginHandler`'s `verify` callback. */
export interface LocalLoginCredentials {
  username: string;
  password: string;
  tenantId?: string;
  request: Request;
}

/** Context passed to `createLocalLoginHandler`'s `onSignedIn` hook. */
export interface LocalLoginSignedInContext<TUser extends AuthUserLike = AuthUserLike> {
  user: TUser;
  request: Request;
  session: { token: string; setCookie: string };
}

export type LocalLoginThrottleOption =
  | LocalLoginThrottler
  | LocalLoginThrottleOptions
  | ((request: Request, username: string) => Promise<LocalLoginThrottle | Response | null> | LocalLoginThrottle | Response | null);

/** Options for {@link createLocalLoginHandler}. */
export interface LocalLoginHandlerOptions<TUser extends AuthUserLike = AuthUserLike> {
  /** Session manager used to issue the session cookie on successful sign-in. */
  sessions: SessionManager | AsyncSessionManager;
  /** Verifies submitted credentials and returns the authenticated user or `null`. */
  verify: (credentials: LocalLoginCredentials) => Promise<TUser | null | undefined> | TUser | null | undefined;
  /** Rate-limit throttler, options, or custom guard; defaults to `throttleLocalLogin`. */
  throttle?: LocalLoginThrottleOption;
  /** Optional hook invoked after the session is created and before sending the response. */
  onSignedIn?: (context: LocalLoginSignedInContext<TUser>) => Promise<void> | void;
  /** Optional response mapper to preserve legacy service fields during migration. */
  mapResponse?: (
    payload: SessionInfoResponse,
    context: LocalLoginSignedInContext<TUser>,
  ) => Promise<unknown> | unknown;
  /** Environment variables (for `LOCAL_LOGIN_ENABLED` and `PUBLIC_URL`); defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Browser CSRF and media-type guard options (core-303). */
  csrf?: LoginCsrfGuardOptions;
  /** Public base URL forwarded to the core-303 login guard. */
  publicUrl?: string | null;
  /** Additional allowed origins forwarded to the core-303 login guard. */
  allowedOrigins?: string[];
  /** Maximum JSON request body size in bytes. */
  maxBodyBytes?: number;
  /** Trusted proxy configuration for default throttling. */
  trustProxy?: number | boolean | string;
  /** Runtime socket peer address for default throttling. */
  socketAddress?: string | null;
  /** Clock override for session `issuedAtMs`. */
  now?: () => Date;
  /** Optional error hook called on unexpected failures. */
  onError?: (error: unknown, context: AuthRouteErrorContext) => void;
}

async function runLoginThrottle<TUser extends AuthUserLike>(
  request: Request,
  username: string,
  options: LocalLoginHandlerOptions<TUser>,
  env: NodeJS.ProcessEnv,
): Promise<Response | null> {
  const { throttle } = options;
  if (throttle && typeof throttle === 'object' && 'guard' in throttle && typeof throttle.guard === 'function') {
    return throttle.guard(request, username);
  }
  if (typeof throttle === 'function') {
    const result = await throttle(request, username);
    if (result instanceof Response) return result;
    if (result && typeof result === 'object' && 'allowed' in result) {
      return localLoginThrottleResponse(result);
    }
    return null;
  }
  const throttleOpts = isPlainObject(throttle) ? throttle : {};
  return localLoginThrottleResponse(
    throttleLocalLogin(request, {
      env,
      trustProxy: options.trustProxy,
      socketAddress: options.socketAddress,
      ...throttleOpts,
      username,
    }),
  );
}

/**
 * Creates a Web-Standard `POST` handler for local username/password sign-in.
 *
 * Enforces `LOCAL_LOGIN_ENABLED`, core-303 browser CSRF and `Content-Type`
 * checks, bounded JSON parsing, throttling (`429` with `Retry-After`),
 * uniform `401` replies for invalid credentials, and session cookie issuance.
 */
export function createLocalLoginHandler<TUser extends AuthUserLike = AuthUserLike>(
  options: LocalLoginHandlerOptions<TUser>,
): (request: Request) => Promise<Response> {
  const clock = options.now ?? (() => new Date());

  return async function localLoginHandler(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return methodNotAllowed('POST');
    }

    const env = options.env ?? process.env;
    if (!isLocalLoginEnabled(env)) {
      return jsonResponse(
        { error: 'local_login_disabled', message: 'Local login is disabled' },
        403,
      );
    }

    const guardFailure = checkLoginCsrfAndMediaType(request, {
      publicUrl: options.publicUrl ?? env.PUBLIC_URL,
      allowedOrigins: options.allowedOrigins,
      ...options.csrf,
    });
    if (guardFailure) return guardFailure;

    let body: Record<string, unknown>;
    try {
      const parsed = await readJsonWithLimit<unknown>(request, { maxBytes: options.maxBodyBytes });
      if (!isPlainObject(parsed)) {
        return jsonResponse(
          { error: 'invalid_json', message: 'Request body must be a JSON object' },
          400,
        );
      }
      body = parsed;
    } catch (error) {
      if (isPublicError(error)) {
        return jsonResponse({ error: error.code, message: error.message }, error.status);
      }
      throw error;
    }

    const username = typeof body.username === 'string' ? body.username : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const tenantId =
      typeof body.tenantId === 'string' && body.tenantId.trim() !== '' ? body.tenantId.trim() : undefined;

    let throttled: Response | null;
    try {
      throttled = await runLoginThrottle(request, username, options, env);
    } catch (error) {
      return routeErrorResponse(error, options.onError, 'login');
    }
    if (throttled) return throttled;

    let createdCookie: string | undefined;
    try {
      const user = password
        ? await options.verify({ username, password, tenantId, request })
        : null;
      if (!user) {
        return jsonResponse(
          { error: 'invalid_credentials', message: 'Invalid username or password' },
          401,
          NO_STORE_HEADERS,
        );
      }

      const sessionUser = toSessionInfoUser(user, 'local');
      if (!sessionUser.id || sessionUser.id.trim() === '') {
        throw new Error('Authenticated user is missing id');
      }

      const roles =
        Array.isArray(user.roles) && user.roles.length > 0
          ? user.roles.filter((r): r is string => typeof r === 'string' && r.trim() !== '')
          : [];
      const displayName =
        user.label?.trim() || user.displayName?.trim() || user.name?.trim() || user.username?.trim();
      const email = user.email?.trim();

      const sessionData: SessionData = {
        sub: sessionUser.id,
        tenantId: sessionUser.tenantId,
        authMethod: 'local',
        roles: roles.length > 0 ? roles : [sessionUser.role],
        ...(displayName ? { name: displayName } : {}),
        ...(email ? { email } : {}),
        ...(user.sessionVersion !== undefined ? { sessionVersion: user.sessionVersion } : {}),
        issuedAtMs: clock().getTime(),
      };
      const session = await options.sessions.create(sessionData);
      createdCookie = session.setCookie;

      const context: LocalLoginSignedInContext<TUser> = { user, request, session };
      if (options.onSignedIn) {
        await options.onSignedIn(context);
      }

      const defaultPayload: SessionInfoResponse = {
        authenticated: true,
        user: sessionUser,
      };
      const responseBody = options.mapResponse
        ? await options.mapResponse(defaultPayload, context)
        : defaultPayload;
      if (responseBody instanceof Response) {
        return withNoStoreAndCookies(responseBody, [session.setCookie]);
      }

      return jsonResponse(responseBody, 200, { ...NO_STORE_HEADERS, 'set-cookie': session.setCookie });
    } catch (error) {
      if (createdCookie) {
        const cookiePair = createdCookie.split(';')[0] ?? '';
        try {
          await options.sessions.destroy(
            new Request(request.url, { headers: cookiePair ? { cookie: cookiePair } : {} }),
          );
        } catch {
          // Best-effort cleanup of the newly created session before returning the error.
        }
      }
      return routeErrorResponse(error, options.onError, 'login');
    }
  };
}

/** Options for {@link createSessionInfoHandler}. */
export interface SessionInfoHandlerOptions<TUser extends AuthUserLike = AuthUserLike> {
  /** Authenticates the request and returns the signed-in user/actor, or `null` if unauthenticated. */
  authenticate: (request: Request) => Promise<TUser | null | undefined> | TUser | null | undefined;
  /** Optional response mapper to preserve legacy service fields during migration. */
  mapResponse?: (
    payload: SessionInfoResponse,
    context: { rawUser: TUser | null; request: Request },
  ) => Promise<unknown> | unknown;
  /** Optional error hook called on unexpected failures. */
  onError?: (error: unknown, context: AuthRouteErrorContext) => void;
}

/**
 * Creates a Web-Standard `GET` handler returning `{ authenticated, user }`.
 *
 * Always responds with `200` (even when unauthenticated, returning
 * `{ authenticated: false, user: null }`) and `Cache-Control: no-store`.
 */
export function createSessionInfoHandler<TUser extends AuthUserLike = AuthUserLike>(
  options: SessionInfoHandlerOptions<TUser>,
): (request: Request) => Promise<Response> {
  return async function sessionInfoHandler(request: Request): Promise<Response> {
    if (request.method !== 'GET') {
      return methodNotAllowed('GET');
    }

    try {
      const rawUser = (await options.authenticate(request)) ?? null;
      const defaultPayload: SessionInfoResponse = rawUser
        ? { authenticated: true, user: toSessionInfoUser(rawUser) }
        : { authenticated: false, user: null };

      const responseBody = options.mapResponse
        ? await options.mapResponse(defaultPayload, { rawUser, request })
        : defaultPayload;
      if (responseBody instanceof Response) {
        return withNoStoreAndCookies(responseBody);
      }

      return jsonResponse(responseBody, 200, NO_STORE_HEADERS);
    } catch (error) {
      return routeErrorResponse(error, options.onError, 'session');
    }
  };
}

/** Capabilities payload returned by {@link createLoginCapabilitiesHandler}. */
export interface RouteLoginCapabilities {
  local: boolean;
  oidc: boolean;
  bootstrap: boolean;
}

/** Options for {@link createLoginCapabilitiesHandler}. */
export interface LoginCapabilitiesHandlerOptions {
  /** Environment variables used to evaluate `local`, `oidc`, and `LOCAL_ADMIN_*`; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Optional user store used to determine whether first-run `bootstrap` is needed. */
  store?: Pick<FirstRunStore, 'countUsers'> | null;
  /** Optional explicit override for `local`. */
  local?: boolean | ((env: NodeJS.ProcessEnv) => Promise<boolean> | boolean);
  /** Optional explicit override for `oidc`. */
  oidc?: boolean | ((env: NodeJS.ProcessEnv) => Promise<boolean> | boolean);
  /** Optional explicit override for `bootstrap`. */
  bootstrap?: boolean | ((env: NodeJS.ProcessEnv) => Promise<boolean> | boolean);
  /** Optional response mapper to preserve legacy service fields during migration. */
  mapResponse?: (
    capabilities: RouteLoginCapabilities,
    context: { request: Request },
  ) => Promise<unknown> | unknown;
  /** Optional error hook called on unexpected failures. */
  onError?: (error: unknown, context: AuthRouteErrorContext) => void;
}

function isOidcCapabilityEnabled(env: NodeJS.ProcessEnv): boolean {
  if (!getEnvBool('OIDC_ENABLED', true, env)) return false;
  const issuer = getEnvOrFile('OIDC_ISSUER', env)?.trim();
  const clientId = getEnvOrFile('OIDC_CLIENT_ID', env)?.trim();
  return Boolean(issuer && clientId);
}

/**
 * Creates a Web-Standard `GET` handler returning `{ local, oidc, bootstrap }`.
 *
 * OIDC counts as enabled when `OIDC_ISSUER` and `OIDC_CLIENT_ID` are set and
 * `OIDC_ENABLED` is not `false` (public clients without `OIDC_CLIENT_SECRET`
 * are allowed).
 */
export function createLoginCapabilitiesHandler(
  options: LoginCapabilitiesHandlerOptions = {},
): (request: Request) => Promise<Response> {
  return async function loginCapabilitiesHandler(request: Request): Promise<Response> {
    if (request.method !== 'GET') {
      return methodNotAllowed('GET');
    }

    try {
      const env = options.env ?? process.env;
      const { local: localOverride } = options;
      const local =
        localOverride !== undefined
          ? typeof localOverride === 'function'
            ? Boolean(await localOverride(env))
            : Boolean(localOverride)
          : isLocalLoginEnabled(env);

      const oidc =
        options.oidc !== undefined
          ? typeof options.oidc === 'function'
            ? Boolean(await options.oidc(env))
            : Boolean(options.oidc)
          : isOidcCapabilityEnabled(env);

      const bootstrap =
        options.bootstrap !== undefined
          ? typeof options.bootstrap === 'function'
            ? Boolean(await options.bootstrap(env))
            : Boolean(options.bootstrap)
          : options.store
            ? await needsFirstRunBootstrap(options.store, env)
            : false;

      const capabilities: RouteLoginCapabilities = { local, oidc, bootstrap };
      const responseBody = options.mapResponse
        ? await options.mapResponse(capabilities, { request })
        : capabilities;
      if (responseBody instanceof Response) {
        return withNoStoreAndCookies(responseBody);
      }

      return jsonResponse(responseBody, 200, NO_STORE_HEADERS);
    } catch (error) {
      return routeErrorResponse(error, options.onError, 'capabilities');
    }
  };
}
