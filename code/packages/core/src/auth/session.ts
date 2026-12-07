/**
 * Session cookies for `@agent-fabric/core/auth`.
 *
 * Sessions are service-prefixed (`af_<svc>_session`), `httpOnly`, `sameSite:
 * 'lax'`, `path: '/'`, and `secure` whenever the public URL is https. The
 * cookie payload is a compact HMAC-SHA256-signed token so a tampered or
 * truncated cookie is rejected without a database round-trip.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { getEnvOrFile } from '../config/env.js';
import { DEFAULT_TENANT_ID, normalizeTenantId } from './actor.js';
import { base64UrlDecode, base64UrlEncode, getCookie, isPlainObject } from './util.js';

export const SESSION_COOKIE_PREFIX = 'af_';
export const SESSION_COOKIE_SUFFIX = '_session';
export const SESSION_TOKEN_VERSION = 'v1';

export interface SessionCookieOptions {
  /** Service slug, e.g. `rsch` → `af_rsch_session`. */
  service: string;
  /** Public base URL used to decide the `Secure` flag. */
  publicUrl?: string;
  /** Override the secure flag explicitly (defaults to https detection). */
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
  sub: string;
  tenantId: string;
  iat: number;
  exp: number;
  data?: Record<string, unknown>;
}

export interface SessionVerifierOptions {
  secret: string;
  now?: () => Date;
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

/** True when the cookie must carry the `Secure` attribute. */
export function isSecureCookie(publicUrl: string | undefined): boolean {
  if (!publicUrl) return false;
  return publicUrl.trim().toLowerCase().startsWith('https://');
}

function sign(input: string, secret: string): string {
  return base64UrlEncode(createHmac('sha256', secret).update(input).digest());
}

/** Signs a session payload into `v1.<payload>.<signature>`. */
export function signSessionToken(
  payload: SessionData,
  options: { secret: string; maxAgeSeconds?: number; now?: () => Date },
): string {
  if (!options.secret) throw new Error('AUTH_SESSION_SECRET is required to sign sessions');
  const nowSeconds = Math.floor((options.now?.() ?? new Date()).getTime() / 1000);
  const { sub, tenantId, ...rest } = payload;
  const body: SessionTokenPayload = {
    v: SESSION_TOKEN_VERSION,
    sub,
    tenantId: normalizeTenantId(tenantId ?? DEFAULT_TENANT_ID),
    iat: nowSeconds,
    exp: nowSeconds + (options.maxAgeSeconds ?? 7 * 24 * 60 * 60),
    data: rest,
  };
  const encoded = base64UrlEncode(JSON.stringify(body));
  const signingInput = `${SESSION_TOKEN_VERSION}.${encoded}`;
  return `${signingInput}.${sign(signingInput, options.secret)}`;
}

/** Verifies a session token, returning its payload or `null` when invalid/expired. */
export function verifySessionToken(token: string | undefined, options: SessionVerifierOptions): SessionTokenPayload | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [version, encoded, signature] = parts as [string, string, string];
  if (version !== SESSION_TOKEN_VERSION) return null;
  const expected = sign(`${version}.${encoded}`, options.secret);
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(base64UrlDecode(encoded).toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.v !== SESSION_TOKEN_VERSION || typeof parsed.sub !== 'string') return null;
  if (typeof parsed.exp !== 'number' || typeof parsed.iat !== 'number') return null;
  const nowSeconds = Math.floor((options.now?.() ?? new Date()).getTime() / 1000);
  if (parsed.exp <= nowSeconds) return null;
  const payload = parsed as unknown as SessionTokenPayload;
  payload.tenantId = normalizeTenantId(payload.tenantId ?? DEFAULT_TENANT_ID);
  return payload;
}

/** Serializes a session cookie header value with the required attributes. */
export function serializeSessionCookie(
  service: string,
  token: string,
  options: Omit<SessionCookieOptions, 'service'> = {},
): string {
  const attributes = [
    `${sessionCookieName(service)}=${token}`,
    'Path=/',
    'HttpOnly',
    `SameSite=${capitalize(options.sameSite ?? 'lax')}`,
  ];
  if (options.path && options.path !== '/') {
    attributes[1] = `Path=${options.path}`;
  }
  if (options.secure ?? isSecureCookie(options.publicUrl)) attributes.push('Secure');
  if (options.maxAgeSeconds !== undefined) attributes.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`);
  return attributes.join('; ');
}

/** Serializes the cookie header that clears the session. */
export function clearSessionCookie(service: string, options: Omit<SessionCookieOptions, 'service'> = {}): string {
  const attributes = [`${sessionCookieName(service)}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (options.secure ?? isSecureCookie(options.publicUrl)) attributes.push('Secure');
  return attributes.join('; ');
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export interface SessionOptions extends SessionCookieOptions {
  secret: string;
  now?: () => Date;
}

export interface SessionManager {
  readonly cookieName: string;
  /** Reads and verifies the session from a request's cookie header. */
  get(req: Request): SessionTokenPayload | null;
  /** Returns the `Set-Cookie` header value for a new session. */
  create(data: SessionData): { token: string; setCookie: string };
  /** Returns the `Set-Cookie` header value that clears the session. */
  destroy(): string;
}

/** Creates a session manager bound to a service and signing secret. */
export function createSessionManager(options: SessionOptions): SessionManager {
  const cookieName = sessionCookieName(options.service);
  const maxAgeSeconds = options.maxAgeSeconds ?? 7 * 24 * 60 * 60;

  return {
    cookieName,
    get(req) {
      const token = getCookie(req, cookieName);
      return verifySessionToken(token, { secret: options.secret, now: options.now });
    },
    create(data) {
      const token = signSessionToken(data, { secret: options.secret, maxAgeSeconds, now: options.now });
      return {
        token,
        setCookie: serializeSessionCookie(options.service, token, {
          publicUrl: options.publicUrl,
          secure: options.secure,
          path: options.path,
          maxAgeSeconds,
          sameSite: options.sameSite,
        }),
      };
    },
    destroy() {
      return clearSessionCookie(options.service, {
        publicUrl: options.publicUrl,
        secure: options.secure,
        path: options.path,
      });
    },
  };
}

/** Resolves `AUTH_SESSION_SECRET` for the current environment. */
export function getSessionSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const secret = getEnvOrFile('AUTH_SESSION_SECRET', env);
  return secret && secret !== '' ? secret : undefined;
}

export interface LogoutHandlerOptions {
  service: string;
  publicUrl?: string;
  secure?: boolean;
  path?: string;
}

/**
 * Creates a POST-only logout handler (`GET`/`DELETE` return `405`). On success
 * it clears the service session cookie and returns `204`.
 */
export function createLogoutHandler(options: LogoutHandlerOptions): (request: Request) => Response {
  return function logoutHandler(request: Request): Response {
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
        status: 405,
        headers: { 'content-type': 'application/json; charset=utf-8', allow: 'POST' },
      });
    }
    return new Response(null, {
      status: 204,
      headers: {
        'set-cookie': clearSessionCookie(options.service, {
          publicUrl: options.publicUrl,
          secure: options.secure,
          path: options.path,
        }),
      },
    });
  };
}