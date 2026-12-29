/**
 * Shared HTTP route helpers for `@agent-fabric/core/auth`.
 *
 * Centralizes `cache-control: no-store`, cookie header attachment, `onError`
 * notification, and `isPublicError` / `503 service_unavailable` error mapping
 * across `routes.ts`, `oidcHandlers.ts`, `apiKeyRoutes.ts`, and `auditRoutes.ts`.
 */

import { isPublicError } from '../ops/publicErrorMark.js';
import { jsonResponse } from '../ops/response.js';

export const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const;

export interface RouteErrorContext<TStep extends string = string> {
  step: TStep;
}

export type RouteOnError<TStep extends string = string> = (
  error: unknown,
  context: RouteErrorContext<TStep>,
) => void;

export function defaultRouteOnError(error: unknown, context: RouteErrorContext<string>): void {
  const name = error instanceof Error ? error.name : typeof error;
  const code =
    error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : undefined;
  console.warn(`[auth] step=${context.step} error=${name}${code ? ` code=${code}` : ''}`);
}

export function notifyRouteError<TStep extends string>(
  onError: RouteOnError<TStep> | undefined,
  error: unknown,
  step: TStep,
): void {
  try {
    (onError ?? defaultRouteOnError)(error, { step });
  } catch {
    // A failing onError hook must not alter the HTTP response.
  }
}

export function routeErrorResponse<TStep extends string>(
  error: unknown,
  onError: RouteOnError<TStep> | undefined,
  step: TStep,
  defaultMessage = 'Authentication service unavailable',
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
  return jsonResponse({ error: 'service_unavailable', message: defaultMessage }, 503, NO_STORE_HEADERS);
}

export function withNoStoreAndCookies(response: Response, cookies: string[] = []): Response {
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

/** The method exports of a Next.js App Router catch-all `route.ts`. */
export type CatchAllRoute = Record<'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', (request: Request) => Promise<Response>>;

/**
 * Mounts one request router, such as `createLocalUsersRouter`, as every method
 * of a catch-all route. The router answers 404 and 405 itself. Only the request
 * is passed on: Next.js also passes a route context, which must not reach an
 * optional second parameter of `handle`.
 */
export function createCatchAllRoute(handle: (request: Request) => Promise<Response>): CatchAllRoute {
  const method = (request: Request): Promise<Response> => handle(request);
  return { GET: method, POST: method, PUT: method, PATCH: method, DELETE: method };
}
