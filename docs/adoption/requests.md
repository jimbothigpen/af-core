# Adoption Guide: Request Bodies, Errors, and Limits

This guide shows how to replace per-service request body parsing, error formatting, and request rate limiting with `@agent-fabric/core`.

All symbol names, options, and defaults below match `main` of `af-core` (`@agent-fabric/core` 0.4.0).

---

## 1. Request Bodies

### Old code pattern in our services

Services previously called `await request.json()` or `await request.text()` directly without checking `Content-Type` or `Content-Length`, buffered unbounded streams into memory, or wrapped `JSON.parse` and Zod in ad-hoc `try/catch` blocks that leaked raw `SyntaxError` or `ZodError` details.

### Core call that replaces it

Use `parseJsonBody`, `readJsonWithLimit`, or `readBodyWithLimit` (and `json` for responses) from `@agent-fabric/core/ops`:

```ts
import { z } from 'zod';
import {
  DEFAULT_MAX_JSON_BYTES,
  json,
  parseJsonBody,
  readBodyWithLimit,
  readJsonWithLimit,
} from '@agent-fabric/core/ops';

const CreateItemSchema = z
  .object({
    name: z.string().min(1).max(120),
    count: z.number().int().min(1).max(100).default(1),
  })
  .strict();

export async function handleCreateItem(request: Request): Promise<Response> {
  const input = await parseJsonBody(request, CreateItemSchema, {
    maxBytes: DEFAULT_MAX_JSON_BYTES,
    timeoutMs: 30_000,
    signal: request.signal,
  });

  return json({ ok: true, item: input }, 201);
}

// A body can be read only once (a second read throws a TypeError): use exactly one of these functions per request.
export async function readOptionalJson(request: Request) {
  return readJsonWithLimit<{ ping?: boolean }>(request, { maxBytes: 64 * 1024, allowEmpty: true });
}

export async function readRawBytes(request: Request) {
  return readBodyWithLimit(request, { maxBytes: 64 * 1024 });
}
```

### Settings and options with defaults

| Symbol | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `DEFAULT_MAX_JSON_BYTES` | Constant | `1024 * 1024` (`1_048_576`) | 1 MiB default body limit |
| `readBodyWithLimit` | `maxBytes` | `DEFAULT_MAX_JSON_BYTES` | Rejects oversized `Content-Length` upfront and cancels stream chunk-by-chunk (`BodyTooLargeError`, `413 payload_too_large`) |
| `readBodyWithLimit` | `timeoutMs` | `30000` | Must be `0..2147483647`; throws `PublicError(408, 'request_timeout', 'Request body timed out')` |
| `readBodyWithLimit` | `signal` | `undefined` | Cancels stream reader on abort and rejects with `signal.reason` |
| `readJsonWithLimit` | `allowEmpty` | `false` (`undefined`) | When `true`, empty/whitespace body resolves to `undefined`; otherwise throws `InvalidJsonError` (`400 invalid_json`) |
| `parseJsonBody` | `Content-Type` | Requires `application/json` or `+json` | Rejects other media types with `PublicError(415, 'unsupported_media_type', 'Content-Type must be application/json')` |
| `parseJsonBody` | `schema` | `safeParse` (Zod-compatible) | Rejects invalid payloads with `PublicError(400, 'invalid_request', ...)` naming up to `10` sanitized field paths |

### What changes for users

- Requests without an `application/json` or `+json` `Content-Type` receive `415 unsupported_media_type`.
- Oversized payloads are rejected with `413 payload_too_large` before buffering into memory; slow uploads exceeding `timeoutMs` receive `408 request_timeout`.
- Invalid UTF-8 or malformed JSON returns `400 invalid_json`, and schema failures return `400 invalid_request` with sanitized field paths instead of raw parser or Zod internals.

### How to go back

- Pass `allowEmpty: true` to `readJsonWithLimit` on endpoints that still accept empty POST bodies.
- Raise `maxBytes` or `timeoutMs` per route for larger or slower uploads, or call `readBodyWithLimit` directly for non-JSON payloads.

---

## 2. Errors

### Old code pattern in our services

Services previously returned `Response.json({ error: ... }, { status })` with inconsistent shapes, omitted `Cache-Control: no-store` and `Retry-After`, or caught unknown exceptions and returned `err.message` in `500` responses.

### Core call that replaces it

Use `PublicError`, `publicError`, `apiError`, `isPublicError`, and `PUBLIC_ERROR_SYMBOL` from `@agent-fabric/core/ops`:

```ts
import {
  PUBLIC_ERROR_SYMBOL,
  PublicError,
  apiError,
  createLogger,
  isPublicError,
  json,
  publicError,
} from '@agent-fabric/core/ops';

const logger = createLogger('af-example');

export async function handleProtectedAction(
  request: Request,
  loadItem: (id: string) => Promise<{ id: string } | null>,
): Promise<Response> {
  const requestId = request.headers.get('x-request-id') ?? undefined;

  try {
    const id = new URL(request.url).searchParams.get('id');
    if (!id) {
      throw new PublicError(400, 'missing_id', 'Query parameter "id" is required');
    }

    const item = await loadItem(id);
    if (!item) {
      return apiError(404, 'not_found', 'Item not found', { requestId });
    }

    return json(item);
  } catch (err) {
    if (isPublicError(err) && err[PUBLIC_ERROR_SYMBOL]) {
      logger.warn('request rejected', { code: err.code, status: err.status, requestId });
    }
    return publicError(err, {
      logger,
      requestId,
      logMessage: 'Unhandled request error',
    });
  }
}
```

### Settings and options with defaults

| Symbol | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `PublicError` | `status`, `code`, `message`, `options` | `options.retryAfter: undefined` | Marked with `PUBLIC_ERROR_SYMBOL` (`Symbol.for('@agent-fabric/core/public-error')`); safe to expose to HTTP callers |
| `apiError` | `retryAfter` | `undefined` | Sets `Retry-After` header to `Math.max(1, Math.ceil(retryAfter))` when finite |
| `apiError` | `legacyFields` | `undefined` | Optional `readonly string[]` of extra top-level JSON keys populated with `message` |
| `apiError` | `requestId` | `undefined` | Included as `requestId` in JSON body when provided |
| `apiError` | `headers` | `undefined` | Extra headers; `Cache-Control: no-store` is always enforced |
| `publicError` | `logger` | `createLogger('af-core')` | Logs `{ requestId, error: redactSensitiveFields(err) }` for non-`PublicError` failures |
| `publicError` | `requestId` | `randomUUID()` on `500`s | Uses caller-provided `requestId` or generates a UUID for unexpected `500`s |
| `publicError` | `logMessage` | `'Unhandled error'` | Log message emitted for unexpected errors |
| `isPublicError` | `value` | — | Cross-entrypoint guard checking `PUBLIC_ERROR_SYMBOL === true`, integer `status` in `400..599`, and string `code` / `message` |

### What changes for users

- All error responses return `{ error, message }` (with `requestId` on `500`s) and `Cache-Control: no-store`.
- Unexpected exceptions never leak internal messages, database errors, or secrets; callers receive `500 internal_error` with a `requestId` matching the redacted server log.
- Errors with `retryAfter` automatically emit a `Retry-After` header.

### How to go back

- Pass `legacyFields: ['detail']` (or your previous key name) to `publicError` or `apiError` to keep legacy error fields populated for one release.
- Mark existing domain error classes with `[PUBLIC_ERROR_SYMBOL] = true`, `status`, `code`, and `message` if you cannot convert them to `PublicError` immediately.

---

## 3. Limits

### Old code pattern in our services

Services previously tracked request counts in per-process `Map` objects (allowing callers to bypass limits across replicas), failed open on Redis errors, or hardcoded limits without configuration settings or `Retry-After` headers.

### Core call that replaces it

Use `createRateLimiter` from `@agent-fabric/core/cache`, `clientIp` from `@agent-fabric/core/auth`, `getEnvIntStrict` from `@agent-fabric/core/config`, and `PublicError` / `publicError` from `@agent-fabric/core/ops`:

```ts
import type { Redis } from 'ioredis';
import { clientIp } from '@agent-fabric/core/auth';
import { createRateLimiter } from '@agent-fabric/core/cache';
import { getEnvIntStrict } from '@agent-fabric/core/config';
import { PublicError, json, publicError } from '@agent-fabric/core/ops';

export function createRateLimitedHandler(
  redis: Redis | null,
  env: NodeJS.ProcessEnv = process.env,
) {
  const limit = getEnvIntStrict('REQUEST_RATE_LIMIT', { fallback: 60, min: 0 }, env);
  const windowMs = getEnvIntStrict('REQUEST_RATE_WINDOW_MS', { fallback: 60_000, min: 0 }, env);

  const limiter = createRateLimiter({
    client: redis,
    keyPrefix: 'af:rl:',
    onStoreError: 'closed',
    maxKeys: 10_000,
  });

  return async function handleRequest(request: Request, tenantId: string): Promise<Response> {
    try {
      // Never read x-forwarded-for yourself: every caller can forge it and so escape the limit.
      const clientKey = `${tenantId}:${clientIp(request, { env }) ?? 'unknown'}`;
      const decision = await limiter.check(clientKey, { limit, windowMs });
      if (!decision.allowed) {
        throw new PublicError(429, 'rate_limited', 'Too many requests', {
          retryAfter: decision.info?.retryAfter ?? 1,
        });
      }

      return json({
        ok: true,
        remaining: decision.info?.remaining ?? null,
        resetAt: decision.info?.resetAt ?? null,
      });
    } catch (err) {
      return publicError(err);
    }
  };
}
```

### Settings and options with defaults

| Symbol | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `createRateLimiter` | `client` | `undefined` (in-memory) | Uses Redis Lua scripts when a `Redis` client is provided; in-memory `Map` otherwise |
| `createRateLimiter` | `keyPrefix` | `'af:rl:'` | Prefix prepended to Redis keys unless already present |
| `createRateLimiter` | `onStoreError` | `'closed'` | In Redis mode: `'closed'` denies on Redis error, `'open'` allows, `'local'` counts per process until Redis answers again |
| `createRateLimiter` | `maxKeys` | `10_000` | In-memory mode cap; evicts expired or oldest entries when `onCapacity` is `'evict'` |
| `createRateLimiter` | `onCapacity` | `'evict'` | In-memory / `'local'` fallback capacity policy at `maxKeys`: `'evict'` evicts oldest entries; `'deny'` sweeps expired windows and denies new unseen keys with `retryAfter` without evicting live windows |
| `createRateLimiter` | `now` | `Date.now` | Clock function in epoch milliseconds |
| `createRateLimiter` | `log` | `console.warn` | Logger for Redis evaluation errors |
| `clientIp` | `TRUST_PROXY` (`trustProxy`) | `0` (proxy headers ignored, result `null`) | Behind Traefik set `TRUST_PROXY=1`; without it all callers of a tenant share the key `unknown` |
| `resolvePublicUrl` | `PUBLIC_URL`, `TRUST_PROXY` (`trustProxy`) | `undefined` (proxy/host headers ignored when `TRUST_PROXY` is `0`/unset) | Explicit `publicUrl` / `PUBLIC_URL` wins; `X-Forwarded-Host`/`Host`/`X-Forwarded-Proto` are honoured only when `TRUST_PROXY` trusts the proxy, and fail closed otherwise |
| `limiter.check` / `peek` | `limit`, `windowMs` | Required | Values `<= 0` or non-finite disable limiting (`{ allowed: true }`) |
| `limiter.check` / `peek` | `onStoreError` | Limiter default (`'closed'`) | Per-call override for Redis error handling |

### What changes for users

- Rate limits are shared across all replicas when backed by Redis, and fail closed (`429`) by default if Redis errors.
- Rejected requests receive `429 rate_limited` with `Retry-After` (in seconds) and `Cache-Control: no-store`.
- Setting `limit <= 0` or `windowMs <= 0` disables rate limiting cleanly via configuration without code changes.

### How to go back

- Pass `onStoreError: 'open'` to `createRateLimiter` (or per `check` call) if a non-critical endpoint should fail open during a Redis outage.
- Pass `onStoreError: 'local'` to keep a limit through an outage without refusing everyone: each process counts by itself, so the budget is up to `limit` per replica. The process counts in memory on every request, so earlier traffic is already included when the outage starts.
- Pass `client: null` (or omit `client`) to use the in-memory rate limiter in single-instance local environments without Redis.

---

## 4. Repeat Protection and New Secrets

`idempotent` from `@agent-fabric/core/ops` stores response bodies in clear text so it can replay them. Do not wrap routes that return a new secret (such as API-key creation, token issuance, or webhook signing-secret rotation) with `idempotent`, and exclude those routes from any shared repeat-protection middleware. Keep authentication, tenant isolation, permission checks, and rate limits on these routes; return the secret only in the original response with `Cache-Control: no-store`. That header alone does not prevent the repeat-protection store from retaining the body.

---

## 5. HTTP Contract, Error Codes, and Not-found Route (`0.4.3`)

Every `af-*` service answers the same addresses and error codes; the generated tables are in [CONTRACT.md](../CONTRACT.md).

- `httpContract` (`@agent-fabric/core/contract`): path, methods, right (`public`, `signed_in`, `admin`, `token`), statuses and answer fields of every core address (`/api/health`, `/api/ready`, `/api/auth/*`, `/api/keys`, `/api/audit`, `/api/mcp`, ...). `listContract` fixes list parameters (`limit`, `cursor`) and answer (`items`, `nextCursor`).
- `errorCodes`: the closed list of `body.error` codes with status and meaning.
- `defineErrorCodes(own)` adds a service's own codes. It throws for a code that is not small letters with underscores, that core already defines, that spells a common case another way (for example `bad_request`; use `invalid_request`), or has a status outside 400-599.
- `createNotFoundRoute()` (`core-922`) is the handler of a catch-all `/api/*` route: an unknown address answers `404 { error: 'not_found', message }` instead of the framework's HTML page, and `HEAD` gets no body.

```ts
import { createNotFoundRoute, defineErrorCodes } from '@agent-fabric/core/contract';

export const serviceErrorCodes = defineErrorCodes({
  note_locked: { status: 423, meaning: 'The note is being edited' },
});

// app/api/[...path]/route.ts
const notFound = createNotFoundRoute();
export const GET = notFound;
export const POST = notFound;
```

### How to go back

- Keep your own error bodies and 404 page only with `--skip contract` or approved `contract.exceptions` in `af-verify.json`; `af-verify` runs `--strict-contract` by default.
