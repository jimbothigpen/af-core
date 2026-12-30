/**
 * Ready-made Web-Standard OIDC sign-in, callback, and sign-out handlers for
 * `@agent-fabric/core/auth`.
 *
 * Enforces PKCE (`S256`), `nonce`, and a short-lived `HttpOnly` browser-bound
 * state cookie on every authorization transaction, and sanitizes all redirect
 * targets through {@link safeReturnPath}.
 */

import { createHmac, randomBytes } from 'node:crypto';
import { getEnvOrFile } from '../config/env.js';
import type { DbClient } from '../db/client.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import { jsonResponse } from '../ops/response.js';
import { notifyRouteError, withNoStoreAndCookies, type RouteErrorContext } from './routeSupport.js';
import { CsrfError, assertCsrf, buildLoginAllowedOrigins, type CsrfConfig } from './csrf.js';
import { resolveOidcAccess, type OidcAccessSettings } from './access.js';
import { OidcError, createOidcClient, type ExchangeAndVerifyResult, type OidcClient, type OidcClientOptions, type OidcTokenAuthMethod } from './oidc.js';
import { upsertOidcUser, type OidcUserRecord, type OidcUserUpsertInput } from './oidcUsers.js';
import { resolvePublicUrl } from './publicUrl.js';
import { safeReturnPath } from './returnPath.js';
import {
  clearSessionCookie,
  getSessionSecret,
  isSecureCookie,
  type AsyncSessionManager,
  type SessionData,
  type SessionManager,
} from './session.js';
import { base64UrlDecode, base64UrlEncode, getCookie, isPlainObject, timingSafeEqualString } from './util.js';

export const DEFAULT_OIDC_TX_TTL_SECONDS = 10 * 60;
export const DEFAULT_OIDC_TX_COOKIE_SUFFIX = '_oidc_tx';

function hasEntries(rule: string | string[] | Record<string, string> | undefined): boolean {
  if (rule === undefined) return false;
  return typeof rule === 'string' ? rule.trim() !== '' : Object.keys(rule).length > 0;
}

const ALLOWED_PROVIDER_ERROR_CODES = new Set([
  // RFC 6749 §4.1.2.1
  'invalid_request',
  'unauthorized_client',
  'access_denied',
  'unsupported_response_type',
  'invalid_scope',
  'server_error',
  'temporarily_unavailable',
  // OIDC Core 1.0 §3.1.2.6
  'interaction_required',
  'login_required',
  'account_selection_required',
  'consent_required',
  'invalid_request_uri',
  'invalid_request_object',
  'request_not_supported',
  'request_uri_not_supported',
  'registration_not_supported',
]);

export type OidcHandlerStep = 'login' | 'callback' | 'logout';

export type OidcErrorContext = RouteErrorContext<OidcHandlerStep>;

export interface OidcHandlerPaths {
  /** Default redirect target after sign-in when no `returnTo` query param is given (default `'/'`). */
  afterLogin?: string;
  /** Redirect target after sign-out; when omitted, `logout` returns `204 No Content`. */
  afterLogout?: string;
  /** Optional error page path to redirect to on callback errors (e.g. `'/login'`). */
  error?: string;
  /** Optional OIDC login route path. */
  login?: string;
  /** Optional OIDC callback route path. */
  callback?: string;
  /** Optional OIDC logout route path. */
  logout?: string;
}

export type OidcOnUserResult = SessionData | void | null | false;

export interface OidcHandlersOptions {
  /** Configured OIDC client or client options (resolved via `createOidcClient`). */
  client: OidcClient | OidcClientOptions;
  /** Session manager used to create and destroy application sessions. */
  sessions: SessionManager | AsyncSessionManager;
  /** Redirect paths for sign-in, sign-out, and optional error pages. */
  paths?: OidcHandlerPaths;
  /** Token endpoint client authentication method (`'client_secret_basic'` or `'client_secret_post'`). */
  tokenAuthMethod?: OidcTokenAuthMethod;
  /** Optional `resolveOidcAccess` settings overrides (defaults to `client.config`). */
  access?: Omit<OidcAccessSettings, 'isFirstUser'>;
  /** Optional predicate to determine whether this sign-in is the service's first user. */
  isFirstUser?: (identity: ExchangeAndVerifyResult, request: Request) => Promise<boolean> | boolean;
  /**
   * Also end the provider session on `logout` (OIDC RP-initiated logout). The
   * browser is sent to the provider's `end_session_endpoint`; a `fetch` (or a
   * request with `Accept: application/json`) gets `200 { redirectTo }` instead,
   * which `SuiteShell` follows. Without that
   * endpoint, or when the provider is down, `logout` behaves as without this flag.
   * `paths.afterLogout` plus `publicUrl` form `post_logout_redirect_uri`.
   */
  providerLogout?: boolean;
  /** Optional hook to map or gate the verified OIDC identity before creating the session. */
  onUser?: (
    identity: ExchangeAndVerifyResult,
    request: Request,
  ) => Promise<OidcOnUserResult> | OidcOnUserResult;
  /**
   * Record each accepted sign-in in the `users` table with `upsertOidcUser`,
   * after `onUser` and before the session is made. A disabled user is refused
   * with `403 access_denied`. The session data does not change.
   */
  db?: DbClient;
  /** Replaces the `db` upsert; a result with `isActive: false` refuses the sign-in. */
  upsertUser?: (
    input: OidcUserUpsertInput,
    request: Request,
  ) => Promise<Pick<OidcUserRecord, 'isActive'> | void> | Pick<OidcUserRecord, 'isActive'> | void;
  /**
   * Extra data for the sign-in transaction, called by `login` and signed into
   * the transaction cookie. It must be JSON-serializable and small (browsers
   * limit a cookie to about 4 KB). It is signed, not encrypted: the browser can
   * read it. A restart keeps the data and does not call this again.
   */
  txData?: (request: Request) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  /**
   * How many times `callback` may restart sign-in with a new transaction when
   * the signed one is expired or its state does not match; defaults to 0.
   * A missing or tampered cookie never restarts.
   */
  maxInvalidStateRestarts?: number;
  /**
   * Called before `callback` answers `invalid_state`; a returned `Response`
   * replaces that answer (the transaction cookie is then not cleared for you).
   * `tx` is set only when the cookie signature and payload are valid.
   */
  onInvalidState?: (context: {
    reason: 'missing' | 'invalid_signature' | 'expired' | 'state_mismatch';
    tx: { returnPath: string; exp: number; data?: Record<string, unknown>; attempts?: number } | null;
    request: Request;
  }) => Promise<Response | void> | Response | void;
  /** Cookie name for the short-lived OIDC transaction cookie; defaults to `<sessions.cookieName>_oidc_tx`. */
  txCookieName?: string;
  /** Lifetime of the short-lived OIDC transaction cookie in seconds; defaults to 600 (10 min). */
  txTtlSeconds?: number;
  /** Optional HMAC key for signing the transaction cookie (defaults to `AUTH_SESSION_SECRET`). */
  txSecret?: string;
  /** Environment variables (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Error hook called for every caught error across `login`, `callback`, and `logout`. */
  onError?: (error: unknown, context: OidcErrorContext) => void;
  /** Public base URL used for the `Secure` cookie attribute and the `logout` origin check. */
  publicUrl?: string;
  /** Trusted proxy configuration for resolving `publicUrl` when `PUBLIC_URL` is unset. */
  trustProxy?: number | boolean | string;
  /**
   * Origin check on `logout`. By default the app's own origins (`publicUrl` or
   * `PUBLIC_URL`, the request URL and its host headers) are allowed; `false`
   * disables the check.
   */
  csrf?: CsrfConfig | false;
  /** Explicit `Secure` flag override for the transaction cookie. */
  secure?: boolean;
  /** Cookie path for the transaction cookie; defaults to `'/'`. */
  cookiePath?: string;
  /** Optional clock override for tests. */
  now?: () => Date;
}

export interface OidcHandlers {
  login(request: Request): Promise<Response>;
  callback(request: Request): Promise<Response>;
  logout(request: Request): Promise<Response>;
}

interface OidcTxPayload {
  state: string;
  nonce: string;
  codeVerifier: string;
  returnPath: string;
  exp: number;
  data?: Record<string, unknown>;
  attempts?: number;
}

type VerifiedTx =
  | { status: 'valid' | 'expired'; tx: OidcTxPayload }
  | { status: 'missing' | 'invalid_signature'; tx: null };

function isOidcClient(value: OidcClient | OidcClientOptions): value is OidcClient {
  return typeof (value as OidcClient).createAuthorizationUrl === 'function';
}

function signTx(payload: OidcTxPayload, key: Buffer): string {
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const sig = base64UrlEncode(createHmac('sha256', key).update(encoded).digest());
  return `${encoded}.${sig}`;
}

function verifyTx(raw: string | undefined, key: Buffer, nowSeconds: number): VerifiedTx {
  if (!raw) return { status: 'missing', tx: null };
  const rejected: VerifiedTx = { status: 'invalid_signature', tx: null };
  const dot = raw.indexOf('.');
  if (dot <= 0) return rejected;
  const encoded = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expectedSig = base64UrlEncode(createHmac('sha256', key).update(encoded).digest());
  if (!timingSafeEqualString(sig, expectedSig)) return rejected;

  let parsed: unknown;
  try {
    parsed = JSON.parse(base64UrlDecode(encoded).toString('utf8'));
  } catch {
    return rejected;
  }
  if (!isPlainObject(parsed)) return rejected;
  if (
    typeof parsed.state !== 'string' ||
    parsed.state === '' ||
    typeof parsed.nonce !== 'string' ||
    parsed.nonce === '' ||
    typeof parsed.codeVerifier !== 'string' ||
    parsed.codeVerifier === '' ||
    typeof parsed.returnPath !== 'string' ||
    typeof parsed.exp !== 'number' ||
    (parsed.data !== undefined && !isPlainObject(parsed.data)) ||
    (parsed.attempts !== undefined && typeof parsed.attempts !== 'number')
  ) {
    return rejected;
  }
  const tx = parsed as unknown as OidcTxPayload;
  return { status: tx.exp <= nowSeconds ? 'expired' : 'valid', tx };
}

function serializeTxCookie(
  name: string,
  value: string,
  maxAgeSeconds: number,
  options: { secure: boolean; path: string },
): string {
  const attrs = [
    `${name}=${value}`,
    `Path=${options.path}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (options.secure) attrs.push('Secure');
  return attrs.join('; ');
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

/** Fills a missing session name from the identity: `name`, else `preferred_username`, else `email`. */
function withSessionName(data: SessionData, identity: ExchangeAndVerifyResult): SessionData {
  if (!isBlank(data.name)) return data;
  const name = [identity.name, identity.preferredUsername, identity.email].find((value) => !isBlank(value));
  return name === undefined ? data : { ...data, name };
}

function defaultSessionData(identity: ExchangeAndVerifyResult): SessionData {
  return {
    sub: identity.subject,
    tenantId: identity.tenantId,
    ...(identity.email ? { email: identity.email } : {}),
    roles: identity.roles,
    groups: identity.groups,
    authMethod: 'oidc',
  };
}

function methodNotAllowed(allow: string): Response {
  return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
    status: 405,
    headers: { 'content-type': 'application/json; charset=utf-8', allow, 'cache-control': 'no-store' },
  });
}

function redirectResponse(location: string, cookies: string[] = [], status = 302): Response {
  return withNoStoreAndCookies(new Response(null, { status, headers: { location } }), cookies);
}

function resolveTxKey(txSecret: string | undefined, env: NodeJS.ProcessEnv): Buffer {
  const raw = txSecret?.trim() || getSessionSecret(env);
  if (raw) {
    return createHmac('sha256', raw).update('af-core/oidc-tx').digest();
  }
  if (env.NODE_ENV === 'production') {
    throw new Error('OIDC transaction cookie requires txSecret or AUTH_SESSION_SECRET in production');
  }
  console.warn(
    '[oidcHandlers] txSecret and AUTH_SESSION_SECRET are unset; using an ephemeral random transaction cookie key',
  );
  return randomBytes(32);
}

/**
 * `assertCsrf` for sign-out, which also checks `Referer` when `Origin` is absent
 * and refuses a request with cookies that carries no provenance header at all.
 * `Origin: null` passes with `Sec-Fetch-Site: same-origin`: browsers send that
 * pair for a form post from a page with `Referrer-Policy: no-referrer`.
 */
function assertLogoutCsrf(request: Request, config: CsrfConfig): void {
  if (request.headers.get('origin') === 'null' && request.headers.get('sec-fetch-site') === 'same-origin') return;
  const allowedOrigins = buildLoginAllowedOrigins(request, config.publicUrl, config.allowedOrigins);
  // No cookie name: a cross-site POST carries no SameSite=Lax cookie, yet its response could still clear it.
  assertCsrf(request, { ...config, sessionCookieName: undefined, allowedOrigins });
  if (request.headers.has('origin') || request.headers.has('sec-fetch-site')) return;
  const referer = request.headers.get('referer');
  if (referer === null) {
    if (!request.headers.has('cookie')) return;
  } else if (URL.canParse(referer) && allowedOrigins.includes(new URL(referer).origin)) {
    return;
  }
  throw new CsrfError('csrf_rejected', 'Cross-site request rejected');
}

/**
 * Creates Web-Standard `login`, `callback`, and `logout` handlers for OIDC
 * Authorization Code + PKCE (`S256`) + `nonce` sign-in.
 */
export function createOidcHandlers(options: OidcHandlersOptions): OidcHandlers {
  const env = options.env ?? process.env;
  const client = isOidcClient(options.client) ? options.client : createOidcClient(options.client);
  const { sessions, paths, tokenAuthMethod, onUser, onError, db } = options;
  const upsertUser =
    options.upsertUser ?? (db ? (input: OidcUserUpsertInput) => upsertOidcUser(db, input) : undefined);
  const txCookieName = options.txCookieName?.trim() || `${sessions.cookieName}${DEFAULT_OIDC_TX_COOKIE_SUFFIX}`;
  const txTtlSeconds = options.txTtlSeconds ?? DEFAULT_OIDC_TX_TTL_SECONDS;
  const txKey = resolveTxKey(options.txSecret, env);
  const maxRestarts = options.maxInvalidStateRestarts ?? 0;
  const resolvedPublicUrl = resolvePublicUrl({
    publicUrl: options.publicUrl,
    env,
    trustProxy: options.trustProxy,
  });
  const secure = options.secure ?? isSecureCookie(resolvedPublicUrl);
  const cookiePath = options.cookiePath && options.cookiePath !== '/' ? options.cookiePath : '/';
  const clock = options.now ?? (() => new Date());
  const defaultAfterLogin = safeReturnPath(paths?.afterLogin ?? '/');

  function clearTxCookie(): string {
    return serializeTxCookie(txCookieName, '', 0, { secure, path: cookiePath });
  }

  function errorLocation(code: string, base?: string): string {
    const errorPath = safeReturnPath(paths?.error);
    const separator = errorPath.includes('?') ? '&' : '?';
    return `${base?.replace(/\/+$/, '') ?? ''}${errorPath}${separator}error=${encodeURIComponent(code)}`;
  }

  async function providerLogoutUrl(): Promise<string | null> {
    try {
      const base = options.publicUrl?.replace(/\/+$/, '');
      const target = await client.buildLogoutUrl(
        base && paths?.afterLogout !== undefined
          ? { postLogoutRedirectUri: `${base}${safeReturnPath(paths.afterLogout)}` }
          : {},
      );
      if (!target) return null;
      const url = new URL(target);
      url.searchParams.set('client_id', client.config.clientId);
      return url.toString();
    } catch (err) {
      notifyRouteError(onError, err, 'logout');
      return null;
    }
  }

  function callbackError(code: string, message: string, status: number, retryAfter?: number): Response {
    const cleared = clearTxCookie();
    if (paths?.error) return redirectResponse(errorLocation(code), [cleared]);
    const res = jsonResponse({ error: code, message }, status);
    res.headers.set('cache-control', 'no-store');
    if (retryAfter !== undefined) res.headers.set('retry-after', String(retryAfter));
    res.headers.append('set-cookie', cleared);
    return res;
  }

  /** Starts a new authorization transaction and redirects to the provider. */
  async function startTransaction(
    carried: Pick<OidcTxPayload, 'returnPath' | 'data' | 'attempts'>,
  ): Promise<Response> {
    const auth = await client.createAuthorizationUrl();
    const nowSeconds = Math.floor(clock().getTime() / 1000);
    const txValue = signTx(
      {
        state: auth.state,
        nonce: auth.nonce,
        codeVerifier: auth.codeVerifier,
        exp: nowSeconds + txTtlSeconds,
        ...carried,
      },
      txKey,
    );
    const txCookie = serializeTxCookie(txCookieName, txValue, txTtlSeconds, { secure, path: cookiePath });
    return redirectResponse(auth.url, [txCookie]);
  }

  /** Restarts sign-in while allowed, else lets `onInvalidState` answer before the default error. */
  async function invalidState(
    reason: 'missing' | 'invalid_signature' | 'expired' | 'state_mismatch',
    tx: OidcTxPayload | null,
    request: Request,
  ): Promise<Response> {
    if (tx && (tx.attempts ?? 0) < maxRestarts) {
      try {
        return await startTransaction({
          returnPath: tx.returnPath,
          data: tx.data,
          attempts: (tx.attempts ?? 0) + 1,
        });
      } catch (err) {
        notifyRouteError(onError, err, 'callback');
        return callbackError('oidc_provider_error', 'OIDC provider unavailable', 502);
      }
    }
    if (options.onInvalidState) {
      try {
        const response = await options.onInvalidState({
          reason,
          tx: tx && {
            returnPath: tx.returnPath,
            exp: tx.exp,
            ...(tx.data !== undefined ? { data: tx.data } : {}),
            ...(tx.attempts !== undefined ? { attempts: tx.attempts } : {}),
          },
          request,
        });
        if (response) return response;
      } catch (err) {
        notifyRouteError(onError, err, 'callback');
      }
    }
    return callbackError('invalid_state', 'Invalid or expired OIDC state', 400);
  }

  return {
    async login(request: Request): Promise<Response> {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return methodNotAllowed('GET, HEAD');
      }
      try {
        const url = new URL(request.url);
        const requestedReturn =
          url.searchParams.get('return_to') ??
          url.searchParams.get('returnTo') ??
          url.searchParams.get('returnPath') ??
          url.searchParams.get('next');
        const returnPath = requestedReturn !== null ? safeReturnPath(requestedReturn) : defaultAfterLogin;

        const data = await options.txData?.(request);
        return await startTransaction({ returnPath, data, ...(maxRestarts > 0 ? { attempts: 0 } : {}) });
      } catch (err) {
        notifyRouteError(onError, err, 'login');
        if (paths?.error) return redirectResponse(errorLocation('provider_unavailable', options.publicUrl));
        const res = jsonResponse({ error: 'provider_unavailable', message: 'OIDC provider unavailable' }, 502);
        res.headers.set('cache-control', 'no-store');
        return res;
      }
    },

    async callback(request: Request): Promise<Response> {
      if (request.method !== 'GET') {
        return methodNotAllowed('GET');
      }
      const url = new URL(request.url);
      const state = url.searchParams.get('state');
      const nowSeconds = Math.floor(clock().getTime() / 1000);
      const verified = verifyTx(getCookie(request, txCookieName), txKey, nowSeconds);
      if (verified.status !== 'valid') {
        return invalidState(verified.status, verified.tx, request);
      }
      const { tx } = verified;
      if (!state || !timingSafeEqualString(tx.state, state)) {
        return invalidState('state_mismatch', tx, request);
      }

      const providerError = url.searchParams.get('error');
      if (providerError) {
        const safeCode = ALLOWED_PROVIDER_ERROR_CODES.has(providerError) ? providerError : 'provider_error';
        return callbackError(safeCode, 'OIDC provider returned an error', 400);
      }

      const code = url.searchParams.get('code');
      if (!code) {
        return callbackError('invalid_request', 'Missing authorization code', 400);
      }

      let identity: ExchangeAndVerifyResult;
      try {
        identity = await client.exchangeAndVerify({
          code,
          codeVerifier: tx.codeVerifier,
          nonce: tx.nonce,
          ...(tokenAuthMethod !== undefined ? { tokenAuthMethod } : {}),
          ...(hasEntries(options.access?.roleMapping) || hasEntries(options.access?.allowedGroups)
            ? { requireGroups: true }
            : {}),
          ...(options.access?.groupsClaim !== undefined ? { groupsClaim: options.access.groupsClaim } : {}),
        });
      } catch (err) {
        notifyRouteError(onError, err, 'callback');
        if (isPublicError(err)) {
          return callbackError(err.code, err.message, err.status, err.retryAfter);
        }
        if (err instanceof OidcError) {
          if ((err.providerStatus ?? 0) >= 500) {
            return callbackError('oidc_provider_error', 'OIDC provider unavailable', 502);
          }
          const status = err.code === 'group_not_allowed' ? 403 : 401;
          const message = err.code === 'http_error' ? 'OIDC provider request failed' : err.message;
          return callbackError(err.code, message, status);
        }
        return callbackError('oidc_provider_error', 'OIDC provider unavailable', 502);
      }

      try {
        const access = resolveOidcAccess(identity.claims, {
          groupsClaim: client.config.groupsClaim,
          allowedGroups: client.config.allowedGroups,
          roleMapping: client.config.roleMapping,
          defaultRole: client.config.defaultRole ?? null,
          ...(options.access ?? {}),
          isFirstUser: options.isFirstUser ? await options.isFirstUser(identity, request) : false,
        });
        if (!access.allowed || !access.role) {
          return callbackError(access.reason, 'User sign-in rejected', 403);
        }
        const resolvedIdentity: ExchangeAndVerifyResult = {
          ...identity,
          roles: [access.role],
        };

        let sessionData: SessionData;
        if (onUser) {
          const userResult = await onUser(resolvedIdentity, request);
          if (userResult === null || userResult === false) {
            return callbackError('access_denied', 'User sign-in rejected', 403);
          }
          sessionData = userResult ?? defaultSessionData(resolvedIdentity);
        } else {
          sessionData = defaultSessionData(resolvedIdentity);
        }

        if (upsertUser) {
          const user = await upsertUser(
            {
              issuer: resolvedIdentity.claims.iss!,
              subject: resolvedIdentity.subject,
              email: resolvedIdentity.email,
              displayName: resolvedIdentity.name ?? resolvedIdentity.preferredUsername,
              groups: resolvedIdentity.groups,
              tenantId: resolvedIdentity.tenantId,
              role: access.role,
            },
            request,
          );
          if (user && !user.isActive) {
            return callbackError('access_denied', 'User sign-in rejected', 403);
          }
        }

        const { setCookie } = await sessions.create(withSessionName(sessionData, resolvedIdentity));
        return redirectResponse(safeReturnPath(tx.returnPath), [setCookie, clearTxCookie()]);
      } catch (err) {
        notifyRouteError(onError, err, 'callback');
        if (isPublicError(err)) {
          return callbackError(err.code, err.message, err.status);
        }
        return callbackError('service_unavailable', 'Authentication service unavailable', 503);
      }
    },

    async logout(request: Request): Promise<Response> {
      if (request.method !== 'POST') {
        return methodNotAllowed('POST');
      }
      if (options.csrf !== false) {
        try {
          const publicUrl = options.csrf?.publicUrl ?? options.publicUrl ?? getEnvOrFile('PUBLIC_URL', env);
          assertLogoutCsrf(request, { ...options.csrf, publicUrl });
        } catch (err) {
          if (!(err instanceof CsrfError)) throw err;
          const res = jsonResponse({ error: err.code, message: err.message }, err.status);
          res.headers.set('cache-control', 'no-store');
          return res;
        }
      }
      const clearedTx = clearTxCookie();
      let clearedSession: string;
      try {
        clearedSession = await sessions.destroy(request);
      } catch (err) {
        notifyRouteError(onError, err, 'logout');
        const fallbackSessionClear = clearSessionCookie(undefined, {
          cookieName: sessions.cookieName,
          publicUrl: options.publicUrl,
          secure,
          path: cookiePath,
        });
        const res = jsonResponse({ error: 'service_unavailable', message: 'Authentication service unavailable' }, 503);
        res.headers.set('cache-control', 'no-store');
        res.headers.append('set-cookie', fallbackSessionClear);
        res.headers.append('set-cookie', clearedTx);
        return res;
      }
      const providerUrl = options.providerLogout ? await providerLogoutUrl() : null;
      if (providerUrl) {
        // A `fetch` cannot follow a redirect to another origin, so only a navigation gets one.
        const mode = request.headers.get('sec-fetch-mode');
        const scripted =
          (mode !== null && mode !== 'navigate') || request.headers.get('accept')?.includes('application/json');
        if (!scripted) {
          return redirectResponse(providerUrl, [clearedSession, clearedTx], 303);
        }
        return withNoStoreAndCookies(jsonResponse({ redirectTo: providerUrl }, 200), [clearedSession, clearedTx]);
      }
      if (paths?.afterLogout !== undefined) {
        return redirectResponse(safeReturnPath(paths.afterLogout), [clearedSession, clearedTx], 303);
      }
      const headers = new Headers({ 'cache-control': 'no-store' });
      headers.append('set-cookie', clearedSession);
      headers.append('set-cookie', clearedTx);
      return new Response(null, { status: 204, headers });
    },
  };
}
