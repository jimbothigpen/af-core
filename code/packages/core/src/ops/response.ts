/** Creates a non-cached JSON `Response` for `@agent-fabric/core/ops` handlers. */
export function json(
  body: unknown,
  statusOrInit: number | ResponseInit = 200,
  headers?: HeadersInit,
): Response {
  const init: ResponseInit =
    typeof statusOrInit === 'number' ? { status: statusOrInit } : { ...statusOrInit };
  const mergedHeaders = new Headers(init.headers);
  if (headers) {
    new Headers(headers).forEach((value, key) => {
      mergedHeaders.set(key, value);
    });
  }
  if (!mergedHeaders.has('content-type')) {
    mergedHeaders.set('content-type', 'application/json; charset=utf-8');
  }
  if (!mergedHeaders.has('cache-control')) {
    mergedHeaders.set('cache-control', 'no-store');
  }
  return new Response(JSON.stringify(body), {
    ...init,
    status: init.status ?? 200,
    headers: mergedHeaders,
  });
}

/** Internal alias of {@link json} kept for existing callers. */
export const jsonResponse = json;
