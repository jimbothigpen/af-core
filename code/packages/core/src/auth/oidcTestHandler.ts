/**
 * Web-Standard handler that checks an OIDC issuer before it is saved
 * (`@agent-fabric/core/auth`): `POST /api/oidc-tests` with `{ "issuer": "..." }`.
 *
 * Admins only. Discovery runs through `safeFetch`, so private and metadata
 * addresses are refused, and nothing is cached or stored.
 */

import { mayConfigureService } from '../contract/rights.js';
import { safeFetch, SafeFetchError } from '../net/safeFetch.js';
import { readJsonWithLimit } from '../ops/bodyLimit.js';
import { apiError } from '../ops/errors.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import { json } from '../ops/response.js';
import { createActor, type Actor } from './actor.js';
import { assertCsrf, type CsrfConfig } from './csrf.js';
import { createOidcClient, OidcError } from './oidc.js';
import { isPlainObject } from './util.js';

const DEFAULT_PATH = '/api/oidc-tests';
const DISCOVERY_TIMEOUT_MS = 8000;
const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const;

export interface OidcTestHandlerOptions {
  /** Authenticates the caller; only the role `admin` or `*` gets through (`true` counts as admin). */
  authorize: (request: Request) => Promise<Actor | Response | boolean | null> | Actor | Response | boolean | null;
  /** Defaults to `'/api/oidc-tests'`. */
  path?: string;
  /** CSRF config; pass `false` to disable. Defaults to `{}`. */
  csrf?: CsrfConfig | false;
  /** Maximum JSON request body size in bytes; defaults to `DEFAULT_MAX_JSON_BYTES`. */
  maxBodyBytes?: number;
  onError?: (error: unknown) => void;
}

/** One function for all calls, so that `createOidcClient` can reuse its client. */
const publicFetch: typeof fetch = (input, init) =>
  safeFetch(String(input), {
    method: init?.method,
    headers: init?.headers as Record<string, string> | undefined,
    signal: init?.signal ?? undefined,
    allowPrivate: false,
    timeoutMs: DISCOVERY_TIMEOUT_MS,
  });

/** Only messages written by core are passed on; others may quote what the remote side sent. */
function failureText(error: unknown): string {
  if (!(error instanceof OidcError) && !(error instanceof SafeFetchError)) return 'OIDC discovery failed';
  return error.message.replace(/\/\/[^\s/?#]*@/g, '//');
}

function report(options: OidcTestHandlerOptions, error: unknown): void {
  try {
    options.onError?.(error);
  } catch {
    // A failing onError hook must not alter the response.
  }
}

async function discover(issuer: string, options: OidcTestHandlerOptions): Promise<Response> {
  const started = Date.now();
  try {
    const document = await createOidcClient({
      issuer,
      clientId: 'discovery-test',
      redirectUri: 'http://localhost/api/auth/oidc/callback',
      discoveryTtlMs: 0,
      fetch: publicFetch,
      roleMapping: {},
      allowedGroups: [],
    }).discover();
    return json(
      {
        ok: true,
        latencyMs: Date.now() - started,
        issuer: document.issuer,
        authorizationEndpoint: document.authorization_endpoint,
        tokenEndpoint: document.token_endpoint,
      },
      200,
      NO_STORE_HEADERS,
    );
  } catch (error) {
    report(options, error);
    return json({ ok: false, latencyMs: Date.now() - started, error: failureText(error) }, 200, NO_STORE_HEADERS);
  }
}

/** Creates the handler for `POST <path>`. */
export function createOidcTestHandler(options: OidcTestHandlerOptions): (request: Request) => Promise<Response> {
  const path = (options.path ?? DEFAULT_PATH).replace(/\/+$/, '');
  return async (request) => {
    if (new URL(request.url).pathname.replace(/\/+$/, '') !== path) {
      return apiError(404, 'not_found', 'Not found', { headers: NO_STORE_HEADERS });
    }
    if (request.method !== 'POST') {
      return apiError(405, 'method_not_allowed', 'Method not allowed', { headers: { allow: 'POST' } });
    }
    try {
      const result = await options.authorize(request);
      if (result instanceof Response) return result;
      if (result === null || result === undefined) {
        return apiError(401, 'unauthorized', 'Authentication required', { headers: NO_STORE_HEADERS });
      }
      const actor = result === true ? createActor({ subject: 'admin', roles: ['admin'] }) : result || null;
      if (actor === null || !mayConfigureService(actor)) {
        return apiError(403, 'forbidden', 'Admin right required', { headers: NO_STORE_HEADERS });
      }
      if (options.csrf !== false) assertCsrf(request, options.csrf ?? {});
      const body = await readJsonWithLimit(request, { maxBytes: options.maxBodyBytes });
      const issuer = isPlainObject(body) && typeof body.issuer === 'string' ? body.issuer.trim() : '';
      if (!issuer) return apiError(400, 'invalid_request', 'issuer is required', { headers: NO_STORE_HEADERS });
      return await discover(issuer, options);
    } catch (error) {
      report(options, error);
      if (isPublicError(error)) {
        return apiError(error.status, error.code, error.message, { retryAfter: error.retryAfter, headers: NO_STORE_HEADERS });
      }
      return apiError(503, 'service_unavailable', 'OIDC test unavailable', { headers: NO_STORE_HEADERS });
    }
  };
}
