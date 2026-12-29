/**
 * Route-level wiring for {@link createOidcHandlers}, so a service's OIDC route
 * files stay one-line adapters.
 */

import { jsonResponse } from '../ops/response.js';
import type { OidcErrorContext, OidcHandlerStep, OidcHandlers } from './oidcHandlers.js';
import { notifyRouteError } from './routeSupport.js';

export interface OidcRoutesOptions {
  /** When it returns `false`, every route answers `403 oidc_disabled`. */
  enabled?: () => boolean | Promise<boolean>;
  /**
   * Sign-in page that `login` and `callback` redirect to with
   * `?error=service_unavailable` when the handlers cannot be built or throw.
   * Without it they answer `503` JSON.
   */
  errorUrl?: string | (() => string | undefined);
  /** Error hook for those failures. */
  onError?: (error: unknown, context: OidcErrorContext) => void;
}

function failure(error: string, message: string, status: number): Response {
  const res = jsonResponse({ error, message }, status);
  res.headers.set('cache-control', 'no-store');
  return res;
}

/**
 * Creates `login`, `callback`, and `logout` routes over handlers that are built
 * per request (for example because the session manager needs a database).
 * `logout` stays available when OIDC is disabled, so existing sessions can end.
 */
export function createOidcRoutes(
  handlers: () => OidcHandlers | Promise<OidcHandlers>,
  options: OidcRoutesOptions = {},
): OidcHandlers {
  async function run(step: OidcHandlerStep, request: Request): Promise<Response> {
    try {
      if (step !== 'logout' && options.enabled && !(await options.enabled())) {
        return failure('oidc_disabled', 'OIDC is disabled', 403);
      }
      return await (await handlers())[step](request);
    } catch (error) {
      notifyRouteError(options.onError, error, step);
      const errorUrl = typeof options.errorUrl === 'function' ? options.errorUrl() : options.errorUrl;
      if (step === 'logout' || !errorUrl) {
        return failure('service_unavailable', 'Authentication service unavailable', 503);
      }
      const separator = errorUrl.includes('?') ? '&' : '?';
      return new Response(null, {
        status: 302,
        headers: { location: `${errorUrl}${separator}error=service_unavailable`, 'cache-control': 'no-store' },
      });
    }
  }
  return {
    login: (request) => run('login', request),
    callback: (request) => run('callback', request),
    logout: (request) => run('logout', request),
  };
}
