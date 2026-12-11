/**
 * Liveness and readiness handlers for `@agent-fabric/core/ops`.
 *
 * Both handlers return Web Standard `Response` objects so they can be mounted
 * from Next.js route handlers (`export const GET = createHealthHandler(...)`)
 * or any other `Request`/`Response` runtime without adaptation.
 */

export interface HealthPayload {
  status: 'ok';
  service: string;
  version: string;
  uptimeSeconds: number;
  timestamp: string;
}

export interface HealthHandlerOptions {
  service: string;
  version: string;
  /** Clock injection for deterministic timestamps. */
  now?: () => Date;
  /** Uptime source in seconds; defaults to `process.uptime()`. */
  uptimeSeconds?: () => number;
}

export interface ReadyCheck {
  /** Stable identifier reported in the response body. */
  name: string;
  /** Resolves (or returns) when the dependency is healthy; throws when not. */
  check: () => unknown | Promise<unknown>;
}

export type ReadyCheckStatus = 'ok' | 'error';

export interface ReadyCheckResult {
  status: ReadyCheckStatus;
  durationMs: number;
  /** Only present when error detail is enabled for the caller. */
  error?: string;
}

/**
 * How much failure detail `/api/ready` may reveal.
 *
 * - `redacted` (default): status and duration only — no error text. Readiness
 *   is unauthenticated, and driver errors leak hosts, users and DSNs.
 * - `full`: include `error.message` (internal-only probe).
 * - predicate: include the message only when it returns `true` for the request.
 */
export type ReadyErrorDetail = 'redacted' | 'full' | ((request?: Request) => boolean);

export interface ReadyPayload {
  status: 'ready' | 'not_ready';
  service: string;
  checks: Record<string, ReadyCheckResult>;
  timestamp: string;
}

export interface ReadyHandlerOptions {
  service: string;
  /** Named dependency checks, either an array or a name→check record. */
  checks: ReadyCheck[] | Record<string, () => unknown | Promise<unknown>>;
  /** Per-check timeout in milliseconds; a timeout counts as a failure. */
  timeoutMs?: number;
  /** Clock injection for deterministic timestamps. */
  now?: () => Date;
  /** Failure detail policy; defaults to `'redacted'`. */
  errorDetail?: ReadyErrorDetail;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function toChecks(
  checks: ReadyCheck[] | Record<string, () => unknown | Promise<unknown>>,
): ReadyCheck[] {
  if (Array.isArray(checks)) return checks;
  return Object.entries(checks).map(([name, check]) => ({ name, check }));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Readiness check timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Creates a `GET`-compatible liveness handler for `/api/health`. */
export function createHealthHandler(options: HealthHandlerOptions): () => Response {
  const { service, version } = options;
  const now = options.now ?? (() => new Date());
  const uptime = options.uptimeSeconds ?? (() => process.uptime());

  return function healthHandler(): Response {
    const payload: HealthPayload = {
      status: 'ok',
      service,
      version,
      uptimeSeconds: Math.max(0, Math.floor(uptime())),
      timestamp: now().toISOString(),
    };
    return jsonResponse(payload, 200);
  };
}

/**
 * Creates a `GET`-compatible readiness handler for `/api/ready`.
 *
 * Every check runs concurrently; the handler responds `200` only when all
 * checks succeed, otherwise `503`. A throwing or timing-out check is reported
 * as `error` rather than propagating. Error text is redacted by default (see
 * {@link ReadyErrorDetail}).
 */
export function createReadyHandler(options: ReadyHandlerOptions): (request?: Request) => Promise<Response> {
  const { service } = options;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? 5_000;
  const checks = toChecks(options.checks);
  const errorDetail = options.errorDetail ?? 'redacted';

  const includeError = (request?: Request): boolean => {
    if (errorDetail === 'full') return true;
    if (errorDetail === 'redacted') return false;
    try {
      return errorDetail(request);
    } catch {
      return false;
    }
  };

  return async function readyHandler(request?: Request): Promise<Response> {
    const withError = includeError(request);
    const results = await Promise.all(
      checks.map(async (check): Promise<[string, ReadyCheckResult]> => {
        const startedAt = Date.now();
        try {
          await withTimeout(Promise.resolve().then(() => check.check()), timeoutMs);
          return [check.name, { status: 'ok', durationMs: Date.now() - startedAt }];
        } catch (error) {
          return [
            check.name,
            {
              status: 'error',
              durationMs: Date.now() - startedAt,
              ...(withError ? { error: errorMessage(error) } : {}),
            },
          ];
        }
      }),
    );

    const checkResults: Record<string, ReadyCheckResult> = {};
    for (const [name, result] of results) checkResults[name] = result;

    const ready = results.every(([, result]) => result.status === 'ok');
    const payload: ReadyPayload = {
      status: ready ? 'ready' : 'not_ready',
      service,
      checks: checkResults,
      timestamp: now().toISOString(),
    };
    return jsonResponse(payload, ready ? 200 : 503);
  };
}