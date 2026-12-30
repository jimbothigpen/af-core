/**
 * One `Actor` for a request that may carry an API key or a session
 * (`@agent-fabric/core/auth`).
 */

import { createScopeMatcher } from '../mcp/server.js';
import { apiError } from '../ops/errors.js';
import { createActor, type Actor } from './actor.js';
import { apiKeyAuthHeaders, authenticateApiKey, type AfKeyResolver, type AfKeysClient, type ApiKeyStore } from './apiKeys.js';

export interface AuthenticateActorOptions {
  /** Service name, e.g. `af-rsch`; used to validate `<service>_live_*` keys. */
  service: string;
  /** Local key store, or a function opening it; only called for a request with a key. */
  store?: ApiKeyStore | (() => Promise<ApiKeyStore>);
  /** `af-keys` client for `af_live_*` keys. */
  afKeys?: AfKeysClient | null;
  /** In-process `af_live_*` lookup for the key authority itself; replaces `afKeys`. */
  resolveAfKey?: AfKeyResolver;
  /** Authenticates a request that carries no API key (session cookie). */
  session: (request: Request) => Promise<Actor | null>;
}

/**
 * Returns the `Actor` behind `request`, a refusal `Response` for a key that is
 * not accepted, or `null` without a session. A request with an `Authorization`
 * or `X-API-Key` header never falls back to the session. A key holder gets the
 * role `admin` only when its scopes cover `<name>:admin`, where `<name>` is the
 * service name without the `af-` prefix.
 */
export async function authenticateActor(
  request: Request,
  options: AuthenticateActorOptions,
): Promise<Actor | Response | null> {
  if (!request.headers.has('authorization') && !request.headers.has('x-api-key')) {
    return options.session(request);
  }
  const store = typeof options.store === 'function' ? await options.store() : options.store;
  const result = await authenticateApiKey(request, {
    service: options.service,
    store,
    afKeys: options.afKeys ?? undefined,
    resolveAfKey: options.resolveAfKey,
  });
  if (!result.ok) {
    return apiError(result.status, result.code, result.message, { headers: apiKeyAuthHeaders(result) });
  }
  const name = options.service.replace(/^af-/, '');
  const isAdmin = createScopeMatcher({ service: name })(result.scopes, `${name}:admin`);
  return createActor({
    subject: result.keyId,
    tenantId: result.tenantId,
    authMethod: result.authMethod,
    roles: isAdmin ? ['admin'] : [],
    scopes: result.scopes,
  });
}
