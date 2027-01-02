/**
 * Session cookies for `@agent-fabric/core/auth`.
 *
 * Sessions are service-prefixed (`af_<svc>_session`), `httpOnly`, `sameSite:
 * 'lax'`, `path: '/'`, and `secure` whenever the public URL is https.
 *
 * Tokens are purpose-bound (`v2`): the payload carries a required `typ` claim
 * and is signed with a key derived from the master secret and the purpose.
 * A token minted for one purpose (e.g. an OIDC transaction) therefore cannot
 * verify as a session, even if the `typ` claim is edited, because the signing
 * key differs.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { getEnvOrFile } from '../config/env.js';
import { readCoreEnv } from '../contract/env.js';
import { assertSecrets, isPlaceholderSecret } from '../config/secret-validation.js';
import { DEFAULT_TENANT_ID, normalizeTenantId } from './actor.js';
import {
  createLocalSessionAuthenticator,
  resolveLocalUserBySubject,
  revokeLocalUserSession,
  type LocalSessionActor,
  type LocalUserStore,
} from './local.js';
import { generateSessionId, hashSessionId, type SessionStore } from './sessionStore.js';
import { base64UrlDecode, base64UrlEncode, getCookie, isPlainObject } from './util.js';
import { redactDbError } from '../db/errors.js';

export const SESSION_COOKIE_PREFIX = 'af_';
export const SESSION_COOKIE_SUFFIX = '_session';
/** Current token version (purpose-bound). */
export const SESSION_TOKEN_VERSION = 'v2';

/** Purpose of a signed token. Each purpose gets its own derived signing key. */
export type SessionTokenPurpose = 'session' | 'oidc-tx' | 'csrf';

export interface SessionCookieOptions {
  /** Service slug, e.g. `rsch` → `af_rsch_session`. */
  service?: string;
  /** Explicit cookie name override (takes precedence over `service`). */
  cookieName?: string;
  /** Public base URL used to decide the `Secure` flag. */
  publicUrl?: string;
  /** Override the secure flag explicitly (defaults to `true` unless `publicUrl` starts with `http://`). */
  secure?: boolean;
  /** Cookie path; defaults to `/`. */
  path?: string;
  /** Session lifetime in seconds; defaults to 7 days. */
  maxAgeSeconds?: number;
  sameSite?: 'lax' | 'strict' | 'none';
}

export interface SessionData {
  sub: string;
  /** Tenant scope; defaults to `'default'`. */
  tenantId?: string;
  [key: string]: unknown;
}

export interface SessionTokenPayload {
  v: typeof SESSION_TOKEN_VERSION;
  /** Purpose of this token; verified against the expected purpose. */
  typ: SessionTokenPurpose;
  sub: string;
  tenantId: string;
  iat: number;
  exp: number;
  data?: Record<string, unknown>;
}

export interface SessionSignOptions {
  secret: string;
  /** Token purpose; defaults to `'session'`. */
  purpose?: SessionTokenPurpose;
  maxAgeSeconds?: number;
  now?: () => Date;
}

export interface SessionVerifierOptions {
  secret: string;
  /** Expected token purpose; defaults to `'session'`. */
  purpose?: SessionTokenPurpose;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
}

/** Normalizes a service name into the cookie-safe slug used in `af_<svc>_session`. */
export function sessionServiceSlug(service: string): string {
  const slug = service
    .trim()
    .toLowerCase()
    .replace(/^af[-_]/, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!slug) throw new Error('Session service name must be non-empty');
  return slug;
}

/** Returns the cookie name for a service: `af_<svc>_session`. */
export function sessionCookieName(service: string): string {
  return `${SESSION_COOKIE_PREFIX}${sessionServiceSlug(service)}${SESSION_COOKIE_SUFFIX}`;
}

/** True when the cookie must carry the `Secure` attribute (default `true` unless `publicUrl` starts with `http://`). */
export function isSecureCookie(publicUrl: string | undefined): boolean {
  if (!publicUrl) return true;
  return !publicUrl.trim().toLowerCase().startsWith('http://');
}

function sign(input: string, key: string | Buffer): string {
  return base64UrlEncode(createHmac('sha256', key).update(input).digest());
}

/**
 * Derives the per-purpose signing key from the master secret.
 *
 * Domain-separated HMAC (not a raw reuse of the secret), so a signature made
 * for one purpose is invalid for every other purpose.
 */
export function deriveSessionKey(secret: string, purpose: SessionTokenPurpose): Buffer {
  return createHmac('sha256', secret).update(`af-core/session-key/${purpose}`).digest();
}

/** Signs a purpose-bound (`v2`) token: `v2.<payload>.<signature>`. */
export function signSessionToken(payload: SessionData, options: SessionSignOptions): string {
  if (!options.secret) throw new Error('AUTH_SESSION_SECRET is required to sign sessions');
  const purpose = options.purpose ?? 'session';
  const nowSeconds = Math.floor((options.now?.() ?? new Date()).getTime() / 1000);
  const { sub, tenantId, ...rest } = payload;
  const body: SessionTokenPayload = {
    v: SESSION_TOKEN_VERSION,
    typ: purpose,
    sub,
    tenantId: normalizeTenantId(tenantId ?? DEFAULT_TENANT_ID),
    iat: nowSeconds,
    exp: nowSeconds + (options.maxAgeSeconds ?? 7 * 24 * 60 * 60),
    data: rest,
  };
  const encoded = base64UrlEncode(JSON.stringify(body));
  const signingInput = `${SESSION_TOKEN_VERSION}.${encoded}`;
  return `${signingInput}.${sign(signingInput, deriveSessionKey(options.secret, purpose))}`;
}

function signatureMatches(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function parsePayload(encoded: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(base64UrlDecode(encoded).toString('utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Verifies a token for the expected purpose, returning its payload or `null`.
 *
 * `v2` tokens must carry the matching `typ` claim and a signature under the
 * purpose-derived key.
 */
export function verifySessionToken(
  token: string | undefined,
  options: SessionVerifierOptions,
): SessionTokenPayload | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [version, encoded, signature] = parts as [string, string, string];
  if (version !== SESSION_TOKEN_VERSION) return null;
  const purpose = options.purpose ?? 'session';
  const now = options.now ?? (() => new Date());
  const nowSeconds = Math.floor(now().getTime() / 1000);

  if (!signatureMatches(signature, sign(`${version}.${encoded}`, deriveSessionKey(options.secret, purpose)))) {
    return null;
  }
  const parsed = parsePayload(encoded);
  if (!parsed) return null;
  if (parsed.v !== SESSION_TOKEN_VERSION || parsed.typ !== purpose) return null;
  if (typeof parsed.sub !== 'string' || parsed.sub === '') return null;
  if (typeof parsed.exp !== 'number' || typeof parsed.iat !== 'number') return null;
  if (parsed.exp <= nowSeconds) return null;
  const payload = parsed as unknown as SessionTokenPayload;
  payload.tenantId = normalizeTenantId(payload.tenantId ?? DEFAULT_TENANT_ID);
  return payload;
}

function sessionCookieAttributes(
  service: string | undefined,
  value: string,
  options: Omit<SessionCookieOptions, 'service'> = {},
): string[] {
  const name = options.cookieName?.trim() || (service ? sessionCookieName(service) : '');
  if (!name) throw new Error('Session service or cookieName must be provided');
  const path = options.path && options.path !== '/' ? options.path : '/';
  const attributes = [
    `${name}=${value}`,
    `Path=${path}`,
    'HttpOnly',
    `SameSite=${capitalize(options.sameSite ?? 'lax')}`,
  ];
  if (options.secure ?? isSecureCookie(options.publicUrl)) attributes.push('Secure');
  return attributes;
}

/** Serializes a session cookie header value with the required attributes. */
export function serializeSessionCookie(
  service: string | undefined,
  token: string,
  options: Omit<SessionCookieOptions, 'service'> = {},
): string {
  const attributes = sessionCookieAttributes(service, token, options);
  if (options.maxAgeSeconds !== undefined) attributes.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`);
  return attributes.join('; ');
}

/** Serializes the cookie header that clears the session. */
export function clearSessionCookie(service: string | undefined, options: Omit<SessionCookieOptions, 'service'> = {}): string {
  const attributes = sessionCookieAttributes(service, '', options);
  attributes.push('Max-Age=0');
  return attributes.join('; ');
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export interface SessionOptions extends SessionCookieOptions {
  /** Single signing secret (legacy). Prefer `secrets: [current, previous?]`. */
  secret?: string;
  /** Signing secrets `[current, previous?]`; `previous` is accepted for verification during rotation. */
  secrets?: readonly [string, string?] | [string, string?];
  /** Optional server-side session store. When set, cookies hold a random id and the store holds its hash. */
  store?: SessionStore;
  /** Optional idle timeout in seconds (enforced when `store` is configured). */
  idleTimeoutSeconds?: number;
  /**
   * Minimum interval in milliseconds between `store.touch` writes on `get()`.
   * Defaults to `60000` (1 minute), and is never more than half of the idle timeout. Set to `0` to write on every `get()`.
   */
  touchIntervalMs?: number;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
}

export interface StatefulSessionOptions extends SessionOptions {
  store: SessionStore;
}

export interface SessionManager {
  readonly cookieName: string;
  /** Reads and verifies the session from a request's cookie header. */
  get(req: Request): SessionTokenPayload | null;
  /** Returns the `Set-Cookie` header value for a new session. */
  create(data: SessionData): { token: string; setCookie: string };
  /** Returns the `Set-Cookie` header value that clears the session. */
  destroy(req?: Request): string;
}

export interface AsyncSessionManager {
  readonly cookieName: string;
  /** Reads and verifies the session from the store, enforcing idle timeout and touching activity. */
  get(req: Request): Promise<SessionTokenPayload | null>;
  /** Persists a new session in the store and returns the opaque id and `Set-Cookie` header. */
  create(data: SessionData): Promise<{ token: string; setCookie: string }>;
  /** Revokes the request's session in the store (if present) and returns the clearing `Set-Cookie` header. */
  destroy(req?: Request): Promise<string>;
  /** Revokes all sessions for a subject in the store. */
  revokeSubject(sub: string, tenantId?: string): Promise<number>;
}

function sessionMaxAgeFromEnv(env: NodeJS.ProcessEnv): number {
  const seconds = readCoreEnv('AUTH_SESSION_MAX_AGE_SECONDS', env);
  if (seconds < 1) throw new Error('Invalid integer for AUTH_SESSION_MAX_AGE_SECONDS: below minimum 1');
  return seconds;
}

/** Creates a session manager bound to a service (or `cookieName`), signing secrets, and optional store. */
export function createSessionManager(options: StatefulSessionOptions): AsyncSessionManager;
export function createSessionManager(options: SessionOptions): SessionManager;
export function createSessionManager(options: SessionOptions): SessionManager | AsyncSessionManager {
  const cookieName = options.cookieName?.trim() || (options.service ? sessionCookieName(options.service) : '');
  if (!cookieName) throw new Error('Session service or cookieName must be provided');

  const currentSecret = options.secrets ? options.secrets[0] : options.secret;
  const previousSecret = options.secrets ? options.secrets[1] : undefined;

  assertSecrets(
    [
      { name: 'AUTH_SESSION_SECRET', value: currentSecret },
      ...(previousSecret !== undefined
        ? [{ name: 'AUTH_SESSION_SECRET_PREVIOUS', value: previousSecret }]
        : []),
    ],
    { env: options.env },
  );

  const maxAgeSeconds = options.maxAgeSeconds ?? sessionMaxAgeFromEnv(options.env ?? process.env);
  const clock = options.now ?? (() => new Date());
  const cookieOpts: Omit<SessionCookieOptions, 'service'> = {
    cookieName,
    publicUrl: options.publicUrl,
    secure: options.secure,
    path: options.path,
    sameSite: options.sameSite,
  };

  if (options.store) {
    const store = options.store;
    const idleMs =
      options.idleTimeoutSeconds !== undefined && options.idleTimeoutSeconds > 0
        ? options.idleTimeoutSeconds * 1000
        : undefined;
    // At most half the idle time, so that a short idle timeout does not end a session in use.
    const touchIntervalMs = Math.min(options.touchIntervalMs ?? 60_000, idleMs === undefined ? Infinity : idleMs / 2);

    return {
      cookieName,
      async get(req) {
        const id = getCookie(req, cookieName);
        if (!id) return null;
        const idHash = hashSessionId(id);
        const now = clock();
        const record = await store.get(idHash);
        if (!record) return null;
        if (idleMs !== undefined && record.lastAccessedAt.getTime() + idleMs <= now.getTime()) {
          await store.revoke(idHash);
          return null;
        }
        const shouldTouch = now.getTime() - record.lastAccessedAt.getTime() >= touchIntervalMs;
        const active = shouldTouch ? await store.touch(idHash, now) : record;
        if (!active) return null;
        return {
          v: SESSION_TOKEN_VERSION,
          typ: 'session',
          sub: active.sub,
          tenantId: active.tenantId,
          iat: Math.floor(active.createdAt.getTime() / 1000),
          exp: Math.floor(active.expiresAt.getTime() / 1000),
          data: active.data,
        };
      },
      async create(data) {
        const now = clock();
        const id = generateSessionId();
        const idHash = hashSessionId(id);
        const { sub, tenantId, ...rest } = data;
        const expiresAt = new Date(now.getTime() + Math.max(0, Math.floor(maxAgeSeconds)) * 1000);
        await store.create({
          idHash,
          sub,
          ...(tenantId !== undefined ? { tenantId: normalizeTenantId(tenantId) } : {}),
          data: rest,
          expiresAt,
          now,
        });
        return {
          token: id,
          setCookie: serializeSessionCookie(options.service, id, {
            ...cookieOpts,
            maxAgeSeconds,
          }),
        };
      },
      async destroy(req) {
        if (req) {
          const id = getCookie(req, cookieName);
          if (id) await store.revoke(hashSessionId(id));
        }
        return clearSessionCookie(options.service, cookieOpts);
      },
      async revokeSubject(sub, tenantId) {
        return store.revokeSubject(sub, tenantId);
      },
    };
  }

  return {
    cookieName,
    get(req) {
      const token = getCookie(req, cookieName);
      const verifyOpts = {
        purpose: 'session' as const,
        now: options.now,
        env: options.env,
      };
      const primary = verifySessionToken(token, { ...verifyOpts, secret: currentSecret ?? '' });
      if (primary) return primary;
      if (previousSecret) {
        return verifySessionToken(token, { ...verifyOpts, secret: previousSecret });
      }
      return null;
    },
    create(data) {
      const token = signSessionToken(data, {
        secret: currentSecret ?? '',
        purpose: 'session',
        maxAgeSeconds,
        now: options.now,
      });
      return {
        token,
        setCookie: serializeSessionCookie(options.service, token, {
          ...cookieOpts,
          maxAgeSeconds,
        }),
      };
    },
    destroy() {
      return clearSessionCookie(options.service, cookieOpts);
    },
  };
}

/** Resolves `AUTH_SESSION_SECRET` for the current environment. */
export function getSessionSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const secret = getEnvOrFile('AUTH_SESSION_SECRET', env);
  return secret && secret !== '' ? secret : undefined;
}

const DEFAULT_DEV_SECRET_KEY = 'af/core/dev-session-secret';

/**
 * Throws in production when `AUTH_SESSION_SECRET` is missing, blank, or a
 * placeholder. Does nothing outside production.
 */
export function assertProductionAuthSecrets(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return;
  const secret = getSessionSecret(env);
  if (!secret?.trim()) {
    throw new Error('AUTH_SESSION_SECRET is required in production');
  }
  if (isPlaceholderSecret(secret)) {
    throw new Error('AUTH_SESSION_SECRET is set to a placeholder or development value; use a unique secret');
  }
}

export interface ResolveSessionSecretOptions {
  /** Environment to read; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** `Symbol.for` name under which the ephemeral dev/test secret is cached on `globalThis`. */
  devKey?: string;
}

/**
 * Returns the session signing secret. Production fails closed (see
 * `assertProductionAuthSecrets`). Elsewhere an unset secret is replaced by a
 * random one, cached on `globalThis` for the life of the process.
 */
export function resolveSessionSecret(options: ResolveSessionSecretOptions = {}): string {
  const env = options.env ?? process.env;
  assertProductionAuthSecrets(env);
  const configured = getSessionSecret(env);
  if (configured !== undefined) return configured;
  const cache = globalThis as Record<symbol, string | undefined>;
  const slot = Symbol.for(options.devKey ?? DEFAULT_DEV_SECRET_KEY);
  return (cache[slot] ??= randomBytes(32).toString('hex'));
}

export interface LogoutSessionRevocationOptions {
  /** Session manager used to verify and extract the caller's session cookie. */
  sessionManager: SessionManager | AsyncSessionManager;
  /** Local user store whose DB `sessionVersion` is incremented on logout. */
  store: LocalUserStore;
  /** Environment variables forwarded when resolving local users; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Optional error hook invoked if server-side revocation throws; defaults to logging via `console.error`. */
  onRevokeError?: (err: unknown) => void;
}

export interface LogoutHandlerOptions {
  service?: string;
  cookieName?: string;
  publicUrl?: string;
  secure?: boolean;
  path?: string;
  /** Optional hook invoked on POST logout before returning `204`. */
  onLogout?: (request: Request) => Promise<void> | void;
  /** Optional error hook invoked if the session store fails during logout. */
  onError?: (error: unknown) => void;
  /** JSON error code for store revocation failures; defaults to `'service_unavailable'`. */
  storeRevocationErrorCode?: string;
  /**
   * Optional session manager whose `destroy(request)` is invoked on POST logout
   * (revoking store-backed sessions for both local and OIDC sign-ins).
   */
  sessionManager?: SessionManager | AsyncSessionManager;
  /** Optional session store to revoke directly by cookie id hash on POST logout. */
  sessionStore?: SessionStore;
  /**
   * Optional server-side local session revocation wiring. When supplied, a
   * verified `authMethod: 'local'` session cookie bumps the DB user's
   * `sessionVersion` on POST logout so copied cookies fail immediately.
   */
  revokeSession?: LogoutSessionRevocationOptions;
}

export interface LogoutHandlerSyncOptions
  extends Omit<LogoutHandlerOptions, 'onLogout' | 'revokeSession' | 'sessionManager' | 'sessionStore'> {
  onLogout?: undefined;
  revokeSession?: undefined;
  sessionManager?: undefined;
  sessionStore?: undefined;
}

/**
 * Creates a POST-only logout handler (`GET`/`DELETE` return `405`).
 *
 * Without `onLogout` or `revokeSession`, logout is purely stateless cookie
 * clearing (`204` + `Set-Cookie: ...; Max-Age=0`) and returns `Response`
 * synchronously. When `revokeSession` and/or `onLogout` is configured, the
 * returned handler is async (`Promise<Response>`): on `POST`, `revokeSession`
 * verifies the session cookie via {@link createLocalSessionAuthenticator}
 * against live store state and, for active non-readonly `authMethod: 'local'`
 * DB users, atomically bumps `sessionVersion` in `store` before clearing the
 * cookie so previously copied cookies are immediately rejected by
 * {@link createLocalSessionAuthenticator} and `localUsersRoutes` (while already
 * revoked or inactive cookies do not revoke a newer active session).
 */
export function createLogoutHandler(options: LogoutHandlerSyncOptions): (request: Request) => Response;
export function createLogoutHandler(options: LogoutHandlerOptions): (request: Request) => Promise<Response>;
export function createLogoutHandler(
  options: LogoutHandlerOptions,
): (request: Request) => Response | Promise<Response> {
  const methodNotAllowedResponse = (): Response =>
    new Response(JSON.stringify({ error: 'method_not_allowed' }), {
      status: 405,
      headers: { 'content-type': 'application/json; charset=utf-8', allow: 'POST' },
    });

  const cookieName =
    options.cookieName?.trim() ||
    options.sessionManager?.cookieName ||
    (options.service ? sessionCookieName(options.service) : '');

  const buildClearCookieHeader = (): string =>
    clearSessionCookie(options.service, {
      cookieName: cookieName || undefined,
      publicUrl: options.publicUrl,
      secure: options.secure,
      path: options.path,
    });

  const clearCookieResponse = (setCookieHeader?: string): Response =>
    new Response(null, {
      status: 204,
      headers: {
        'set-cookie': setCookieHeader ?? buildClearCookieHeader(),
      },
    });

  if (!options.onLogout && !options.revokeSession && !options.sessionManager && !options.sessionStore) {
    return function logoutHandler(request: Request): Response {
      if (request.method !== 'POST') return methodNotAllowedResponse();
      return clearCookieResponse();
    };
  }

  return async function asyncLogoutHandler(request: Request): Promise<Response> {
    if (request.method !== 'POST') return methodNotAllowedResponse();

    // A failed revocation must not keep the other session of this request alive: go on and report it at the end.
    let revocationFailed = false;
    if (options.revokeSession) {
      const { sessionManager, store, env, onRevokeError } = options.revokeSession;
      try {
        const authenticate = createLocalSessionAuthenticator({ sessionManager, store, env });
        const actor = await authenticate(request);
        if (actor?.subject && !actor.subject.startsWith('env:')) {
          const user = await resolveLocalUserBySubject(store, actor.subject, actor.tenantId, env, {
            authMethod: actor.authMethod,
          });
          if (user && !user.readOnly && !user.id.startsWith('env:')) {
            await revokeLocalUserSession(store, user.id, normalizeTenantId(user.tenantId ?? actor.tenantId));
          }
        }
      } catch (err) {
        if (onRevokeError) {
          onRevokeError(err);
        } else {
          console.error('logout session revocation failed', redactDbError(err));
        }
        revocationFailed = true;
      }
    }

    let destroyedCookie: string | undefined;
    try {
      if (options.sessionStore && cookieName) {
        const id = getCookie(request, cookieName);
        if (id) {
          await options.sessionStore.revoke(hashSessionId(id));
        }
      }

      if (options.sessionManager) {
        destroyedCookie = await options.sessionManager.destroy(request);
      }
    } catch (error) {
      options.onError?.(error);
      return new Response(
        JSON.stringify({
          error: options.storeRevocationErrorCode ?? 'service_unavailable',
          message: 'Session store unavailable',
        }),
        {
          status: 503,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'set-cookie': buildClearCookieHeader(),
          },
        },
      );
    }

    if (options.onLogout) {
      await options.onLogout(request);
    }

    if (revocationFailed) {
      return new Response(
        JSON.stringify({ error: 'session_revocation_failed', message: 'Session revocation failed' }),
        {
          status: 503,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'set-cookie': destroyedCookie ?? buildClearCookieHeader(),
          },
        },
      );
    }

    return clearCookieResponse(destroyedCookie);
  };
}
/** User returned by {@link readSession} when no `mapUser` is given. */
export interface DefaultSessionUser {
  id: string;
  /** `username`, else `name`, of the session data. */
  username?: string;
  role?: string;
  tenantId: string;
  authMethod?: string;
}

export interface ReadSessionOptions<T = DefaultSessionUser> {
  /** Cookie that must be present before the session manager is asked. */
  cookieName: string;
  sessionManager: SessionManager | AsyncSessionManager;
  /** When set, `local` sessions with a `sessionVersion` are checked against the live user record. */
  localUserStore?: LocalUserStore;
  /** Builds the result, or returns `null` to reject the user; `actor` is the verified local user, or `null` when no local check ran. */
  mapUser?: (payload: SessionTokenPayload, actor: LocalSessionActor | null) => T | null | Promise<T | null>;
}

/**
 * Returns the signed-in user of a request, or `null`.
 *
 * A `local` session with a `sessionVersion` is refused when `localUserStore` no longer accepts it.
 * `oidc` sessions and sessions without a `sessionVersion` are not checked against the store.
 */
export async function readSession<T = DefaultSessionUser>(
  request: Request,
  options: ReadSessionOptions<T>,
): Promise<T | null> {
  if (!getCookie(request, options.cookieName)) return null;
  const payload = await options.sessionManager.get(request);
  if (!payload) return null;

  const data = payload.data ?? {};
  const authMethod = typeof data.authMethod === 'string' ? data.authMethod : undefined;
  let actor: LocalSessionActor | null = null;
  if (authMethod === 'local' && data.sessionVersion !== undefined && options.localUserStore) {
    actor = await createLocalSessionAuthenticator({
      sessionManager: options.sessionManager,
      store: options.localUserStore,
    })(request);
    if (!actor) return null;
  }
  if (options.mapUser) return options.mapUser(payload, actor);

  const username = [data.username, data.name].find((value): value is string => typeof value === 'string');
  // A verified actor has the live role; a local session token carries `roles`, others may carry `role`.
  const tokenRole: unknown = data.role ?? (Array.isArray(data.roles) ? data.roles[0] : undefined);
  const role = actor?.roles?.[0] ?? (typeof tokenRole === 'string' ? tokenRole : undefined);
  const user: DefaultSessionUser = {
    id: payload.sub,
    username,
    role,
    tenantId: actor?.tenantId ?? payload.tenantId,
    authMethod,
  };
  return user as T;
}
