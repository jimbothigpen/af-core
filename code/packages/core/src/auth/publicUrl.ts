/**
 * Canonical public URL resolution for `@agent-fabric/core/auth`.
 *
 * Precedence:
 * 1. Explicit `options.publicUrl` or `PUBLIC_URL` (validated http/https URL, trailing slashes stripped).
 * 2. When `PUBLIC_URL` is unset and `request` is provided, `X-Forwarded-Host` / `Host` +
 *    `X-Forwarded-Proto` are honoured ONLY when `TRUST_PROXY` trusts the proxy hop/peer.
 *    Untrusted proxy headers are ignored (fail closed).
 * 3. Optional `options.fallback` (validated http/https URL), otherwise `undefined`.
 */

import { getEnvOrFile } from '../config/env.js';
import {
  isTrustedProxyRequest,
  readHeaderValue,
  resolveTrustProxy,
  type HeaderSource,
} from './trustProxy.js';

export type PublicUrlRequestInput = HeaderSource & { url?: string };

export interface ResolvePublicUrlOptions {
  /** Explicit public URL override (takes precedence over `PUBLIC_URL` env and request headers). */
  publicUrl?: string | null;
  /** Incoming request (or `{ url?, headers }`) used when `PUBLIC_URL` is unset. */
  request?: PublicUrlRequestInput | null;
  /**
   * Trusted proxy configuration (`TRUST_PROXY` hop count, IP/CIDR list, or boolean).
   * Defaults to `TRUST_PROXY` from `env` (`0` / untrusted when unset).
   */
  trustProxy?: number | boolean | string;
  /** Runtime socket peer address, used when `TRUST_PROXY` is an IP/CIDR list. */
  socketAddress?: string | null;
  /** Environment variables (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Fallback URL when `PUBLIC_URL` is unset and no trusted request URL is available. */
  fallback?: string | null;
}

const INVALID_HOST_CHARS = /[\s/\\?#@\u0000-\u001f\u007f]/;

function normalizeHttpBaseUrl(raw: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid ${label}: must be an http or https URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${label}: protocol must be http or https`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${label}: must not contain credentials`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`Invalid ${label}: must not contain query or fragment`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

function firstHeaderToken(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const first = raw.split(',')[0]?.trim();
  return first || undefined;
}

function requestProtocol(request: PublicUrlRequestInput): 'http' | 'https' {
  if (typeof request.url === 'string' && request.url.trim() !== '') {
    try {
      const parsed = new URL(request.url);
      if (parsed.protocol === 'http:') return 'http';
      if (parsed.protocol === 'https:') return 'https';
    } catch {
      /* ignore malformed request.url */
    }
  }
  return 'https';
}

function resolveFromTrustedHeaders(request: PublicUrlRequestInput): string | undefined {
  const rawProto = firstHeaderToken(readHeaderValue(request, 'x-forwarded-proto'))?.toLowerCase();
  let proto: 'http' | 'https';
  if (rawProto !== undefined) {
    if (rawProto !== 'http' && rawProto !== 'https') {
      return undefined;
    }
    proto = rawProto;
  } else {
    proto = requestProtocol(request);
  }

  const rawHost =
    firstHeaderToken(readHeaderValue(request, 'x-forwarded-host')) ??
    firstHeaderToken(readHeaderValue(request, 'host'));
  if (!rawHost || INVALID_HOST_CHARS.test(rawHost)) {
    return undefined;
  }

  try {
    const parsed = new URL(`${proto}://${rawHost}`);
    if (
      parsed.protocol !== `${proto}:` ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.hostname === '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/**
 * Resolves the canonical public base URL (without trailing slash) for a service.
 *
 * - Always prefers `options.publicUrl` or `PUBLIC_URL` when set (throws if malformed).
 * - Validates `TRUST_PROXY` (throws if malformed).
 * - Honours `X-Forwarded-Host` / `Host` and `X-Forwarded-Proto` only when `TRUST_PROXY`
 *   trusts the proxy; otherwise fails closed and ignores forwarded/host headers.
 */
export function resolvePublicUrl(options: ResolvePublicUrlOptions = {}): string | undefined {
  const env = options.env ?? process.env;
  const explicit = options.publicUrl?.trim() || undefined;
  const configured = explicit ?? (getEnvOrFile('PUBLIC_URL', env)?.trim() || undefined);
  if (configured) {
    return normalizeHttpBaseUrl(configured, explicit ? 'publicUrl' : 'PUBLIC_URL');
  }

  const trustProxy = resolveTrustProxy(options.trustProxy, env);

  if (options.request && isTrustedProxyRequest(trustProxy, options.socketAddress)) {
    const resolved = resolveFromTrustedHeaders(options.request);
    if (resolved) return resolved;
  }

  const fallback = options.fallback?.trim() || undefined;
  return fallback ? normalizeHttpBaseUrl(fallback, 'fallback publicUrl') : undefined;
}
