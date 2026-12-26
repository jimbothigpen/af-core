/**
 * Ready-made Web-Standard OIDC sign-in, callback, and sign-out handlers for
 * `@agent-fabric/core/auth`.
 *
 * Enforces PKCE (`S256`), `nonce`, and a short-lived `HttpOnly` browser-bound
 * state cookie on every authorization transaction, and sanitizes all redirect
 * targets through {@link safeReturnPath}.
 */

import { createHmac, randomBytes } from 'node:crypto';
import { jsonResponse } from '../ops/response.js';
import { resolveOidcAccess, type OidcAccessSettings } from './access.js';
import { OidcError, createOidcClient, type ExchangeAndVerifyResult, type OidcClient, type OidcClientOptions, type OidcTokenAuthMethod } from './oidc.js';
import { safeReturnPath } from './returnPath.js';
import { isSecureCookie, type AsyncSessionManager, type SessionData, type SessionManager } from './session.js';
import { base64UrlDecode, base64UrlEncode, getCookie, isPlainObject, timingSafeEqualString } from './util.js';

export const DEFAULT_OIDC_TX_TTL_SECONDS = 10 * 60;
export const DEFAULT_OIDC_TX_COOKIE_SUFFIX = '_oidc_tx';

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
  /** Optional hook to map or gate the verified OIDC identity before creating the session. */
  onUser?: (
    identity: ExchangeAndVerifyResult,
    request: Request,
  ) => Promise<OidcOnUserResult> | OidcOnUserResult;
  /** Cookie name for the short-lived OIDC transaction cookie; defaults to `<sessions.cookieName>_oidc_tx`. */
  txCookieName?: string;
  /** Lifetime of the short-lived OIDC transaction cookie in seconds; defaults to 600 (10 min). */
  txTtlSeconds?: number;
  /** Optional HMAC key for signing the transaction cookie (defaults to an ephemeral per-instance key). */
  txSecret?: string;
  /** Public base URL used to determine the `Secure` cookie attribute. */
  publicUrl?: string;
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
}

function isOidcClient(value: OidcClient | OidcClientOptions): value is OidcClient {
  return typeof (value as OidcClient).createAuthorizationUrl === 'function';
}

function signTx(payload: OidcTxPayload, key: Buffer): string {
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const sig = base64UrlEncode(createHmac('sha256', key).update(encoded).digest());
  return `${encoded}.${sig}`;
}

function verifyTx(raw: string | undefined, key: Buffer, nowSeconds: number): OidcTxPayload | null {
  if (!raw) return null;
  const dot = raw.indexOf('.');
  if (dot <= 0) return null;
  const encoded = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expectedSig = base64UrlEncode(createHmac('sha256', key).update(encoded).digest());
  if (!timingSafeEqualString(sig, expectedSig)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(base64UrlDecode(encoded).toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (
    typeof parsed.state !== 'string' ||
    parsed.state === '' ||
    typeof parsed.nonce !== 'string' ||
    parsed.nonce === '' ||
    typeof parsed.codeVerifier !== 'string' ||
    parsed.codeVerifier === '' ||
    typeof parsed.returnPath !== 'string' ||
    typeof parsed.exp !== 'number'
  ) {
    return null;
  }
  if (parsed.exp <= nowSeconds) return null;
  return parsed as unknown as OidcTxPayload;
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

function defaultSessionData(identity: ExchangeAndVerifyResult): SessionData {
  return {
    sub: identity.subject,
    tenantId: identity.tenantId,
    ...(identity.email ? { email: identity.email } : {}),
    ...(identity.name ? { name: identity.name } : {}),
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

function redirectResponse(location: string, cookies: string[] = []): Response {
  const headers = new Headers({
    location,
    'cache-control': 'no-store',
  });
  for (const cookie of cookies) {
    headers.append('set-cookie', cookie);
  }
  return new Response(null, { status: 302, headers });
}

/**
 * Creates Web-Standard `login`, `callback`, and `logout` handlers for OIDC
 * Authorization Code + PKCE (`S256`) + `nonce` sign-in.
 */
export function createOidcHandlers(options: OidcHandlersOptions): OidcHandlers {
  const client = isOidcClient(options.client) ? options.client : createOidcClient(options.client);
  const { sessions, paths, tokenAuthMethod, onUser } = options;
  const txCookieName = options.txCookieName?.trim() || `${sessions.cookieName}${DEFAULT_OIDC_TX_COOKIE_SUFFIX}`;
  const txTtlSeconds = options.txTtlSeconds ?? DEFAULT_OIDC_TX_TTL_SECONDS;
  const txKey = options.txSecret
    ? createHmac('sha256', options.txSecret).update('af-core/oidc-tx').digest()
    : randomBytes(32);
  const secure = options.secure ?? isSecureCookie(options.publicUrl);
  const cookiePath = options.cookiePath && options.cookiePath !== '/' ? options.cookiePath : '/';
  const clock = options.now ?? (() => new Date());
  const defaultAfterLogin = safeReturnPath(paths?.afterLogin ?? '/');

  function clearTxCookie(): string {
    return serializeTxCookie(txCookieName, '', 0, { secure, path: cookiePath });
  }

  function callbackError(code: string, message: string, status: number): Response {
    const cleared = clearTxCookie();
    if (paths?.error) {
      const errorPath = safeReturnPath(paths.error);
      const separator = errorPath.includes('?') ? '&' : '?';
      return redirectResponse(`${errorPath}${separator}error=${encodeURIComponent(code)}`, [cleared]);
    }
    const res = jsonResponse({ error: code, message }, status);
    res.headers.set('cache-control', 'no-store');
    res.headers.append('set-cookie', cleared);
    return res;
  }

  return {
    async login(request: Request): Promise<Response> {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return methodNotAllowed('GET, HEAD');
      }
      const url = new URL(request.url);
      const requestedReturn =
        url.searchParams.get('returnTo') ?? url.searchParams.get('returnPath') ?? url.searchParams.get('next');
      const returnPath = requestedReturn !== null ? safeReturnPath(requestedReturn) : defaultAfterLogin;

      const auth = await client.createAuthorizationUrl();
      const nowSeconds = Math.floor(clock().getTime() / 1000);
      const txValue = signTx(
        {
          state: auth.state,
          nonce: auth.nonce,
          codeVerifier: auth.codeVerifier,
          returnPath,
          exp: nowSeconds + txTtlSeconds,
        },
        txKey,
      );
      const txCookie = serializeTxCookie(txCookieName, txValue, txTtlSeconds, { secure, path: cookiePath });
      return redirectResponse(auth.url, [txCookie]);
    },

    async callback(request: Request): Promise<Response> {
      if (request.method !== 'GET') {
        return methodNotAllowed('GET');
      }
      const url = new URL(request.url);
      const providerError = url.searchParams.get('error');
      if (providerError) {
        return callbackError(providerError, url.searchParams.get('error_description') ?? 'OIDC provider error', 400);
      }

      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      if (!code || !state) {
        return callbackError('invalid_request', 'Missing authorization code or state', 400);
      }

      const nowSeconds = Math.floor(clock().getTime() / 1000);
      const tx = verifyTx(getCookie(request, txCookieName), txKey, nowSeconds);
      if (!tx || !timingSafeEqualString(tx.state, state)) {
        return callbackError('invalid_state', 'Invalid or expired OIDC state', 400);
      }

      let identity: ExchangeAndVerifyResult;
      try {
        identity = await client.exchangeAndVerify({
          code,
          codeVerifier: tx.codeVerifier,
          nonce: tx.nonce,
          ...(tokenAuthMethod !== undefined ? { tokenAuthMethod } : {}),
        });
      } catch (err) {
        if (err instanceof OidcError) {
          const status = err.code === 'group_not_allowed' ? 403 : 401;
          return callbackError(err.code, err.message, status);
        }
        return callbackError('oidc_error', 'OIDC authentication failed', 502);
      }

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

      const { setCookie } = await sessions.create(sessionData);
      return redirectResponse(safeReturnPath(tx.returnPath), [setCookie, clearTxCookie()]);
    },

    async logout(request: Request): Promise<Response> {
      if (request.method !== 'POST') {
        return methodNotAllowed('POST');
      }
      const clearedSession = await sessions.destroy(request);
      const clearedTx = clearTxCookie();
      if (paths?.afterLogout !== undefined) {
        return redirectResponse(safeReturnPath(paths.afterLogout), [clearedSession, clearedTx]);
      }
      const headers = new Headers({ 'cache-control': 'no-store' });
      headers.append('set-cookie', clearedSession);
      headers.append('set-cookie', clearedTx);
      return new Response(null, { status: 204, headers });
    },
  };
}
