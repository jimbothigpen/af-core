import { isLocalStateTestSwitchSet } from '../config/localState.js';
import { oidcRoleMappingProblem } from '../auth/roleMappingCheck.js';
import { errorMessage } from './error-message.js';
import { jsonResponse } from './response.js';
import { CORE_VERSION, resolveVersion } from './version.js';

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
  build: string;
  commit: string;
  coreVersion: string;
  uptimeSeconds: number;
  timestamp: string;
}

export interface HealthHandlerOptions {
  service: string;
  version?: string;
  build?: string;
  commit?: string;
  /** Clock injection for deterministic timestamps. */
  now?: () => Date;
  /** Uptime source in seconds; defaults to `process.uptime()`. */
  uptimeSeconds?: () => number;
}

export interface ReadyCheck {
  /** Stable identifier reported in the response body. */
  name: string;
  /** Resolves (or returns) when the dependency is healthy; throws when not. */
  check: (signal: AbortSignal) => unknown | Promise<unknown>;
  /** Whether a failure marks the service `not_ready` (503). Defaults to `true`. */
  critical?: boolean;
}

export type ReadyCheckStatus = 'ok' | 'error';

export type ReadyStatus = 'ready' | 'degraded' | 'not_ready';

export interface ReadyCheckResult {
  status: ReadyCheckStatus;
  critical: boolean;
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
  status: ReadyStatus;
  service: string;
  checks: Record<string, ReadyCheckResult>;
  timestamp: string;
  /** Present while `AF_TEST_ALLOW_LOCAL_STATE` (tests only) is set. */
  testLocalStateAllowed?: true;
}

export interface ReadyHandlerOptions {
  service: string;
  /** Named dependency checks, either an array or a name→check record. */
  checks: ReadyCheck[] | Record<string, (signal: AbortSignal) => unknown | Promise<unknown>>;
  /** Per-check timeout in milliseconds; a timeout counts as a failure. */
  timeoutMs?: number;
  /** Clock injection for deterministic timestamps. */
  now?: () => Date;
  /** Failure detail policy; defaults to `'redacted'`. */
  errorDetail?: ReadyErrorDetail;
  /** Environment the OIDC settings and the local-state test switch are read from; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Group-to-role mapping of a service that passes its own to sign-in instead of `OIDC_ROLE_MAPPING`. */
  oidcRoleMapping?: Record<string, string> | string;
}

function toChecks(
  checks: ReadyCheck[] | Record<string, (signal: AbortSignal) => unknown | Promise<unknown>>,
): ReadyCheck[] {
  if (Array.isArray(checks)) return checks;
  return Object.entries(checks).map(([name, check]) => ({ name, check }));
}

async function runCheckWithTimeout(
  check: ReadyCheck,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<void> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const checkPromise = Promise.resolve().then(() => check.check(controller.signal));
  checkPromise.catch(() => {});

  if (timeoutMs <= 0) {
    try {
      await checkPromise;
    } finally {
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      checkPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeoutError = new Error(`Readiness check timed out after ${timeoutMs}ms`);
          controller.abort(timeoutError);
          reject(timeoutError);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

/** Creates a `GET`-compatible liveness handler for `/api/health`. */
export function createHealthHandler(options: HealthHandlerOptions): () => Response {
  const { service } = options;
  const resolved =
    options.version === undefined || options.build === undefined || options.commit === undefined
      ? resolveVersion()
      : undefined;
  const version = options.version ?? resolved!.version;
  const build = options.build ?? resolved!.build;
  const commit = options.commit ?? resolved!.commit;
  const now = options.now ?? (() => new Date());
  const uptime = options.uptimeSeconds ?? (() => process.uptime());

  return function healthHandler(): Response {
    const payload: HealthPayload = {
      status: 'ok',
      service,
      version,
      build,
      commit,
      coreVersion: CORE_VERSION,
      uptimeSeconds: Math.max(0, Math.floor(uptime())),
      timestamp: now().toISOString(),
    };
    return jsonResponse(payload, 200);
  };
}

/**
 * Creates a `GET`-compatible readiness handler for `/api/ready`.
 *
 * Every check runs concurrently with an `AbortSignal`; the handler responds
 * `200` with `status: 'ready'` when all checks succeed, `200` with
 * `status: 'degraded'` when only optional (`critical: false`) checks fail, and
 * `503` with `status: 'not_ready'` when any critical check fails. A throwing or
 * timing-out check is reported as `error` rather than propagating. Error text
 * is redacted by default (see {@link ReadyErrorDetail}).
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
    // Added only while OIDC has no role mapping; never critical, so the service stays in rotation.
    const problem = oidcRoleMappingProblem(options.env ?? process.env, options.oidcRoleMapping);
    const all: ReadyCheck[] = problem === undefined
      ? checks
      : [...checks, { name: 'oidc_role_mapping', critical: false, check: () => { throw new Error(problem); } }];
    const results = await Promise.all(
      all.map(async (check): Promise<[string, ReadyCheckResult]> => {
        const critical = check.critical !== false;
        const startedAt = Date.now();
        try {
          await runCheckWithTimeout(check, timeoutMs, request?.signal);
          return [check.name, { status: 'ok', critical, durationMs: Date.now() - startedAt }];
        } catch (error) {
          return [
            check.name,
            {
              status: 'error',
              critical,
              durationMs: Date.now() - startedAt,
              ...(withError ? { error: errorMessage(error) } : {}),
            },
          ];
        }
      }),
    );

    const checkResults: Record<string, ReadyCheckResult> = {};
    for (const [name, result] of results) checkResults[name] = result;

    const hasCriticalFailure = results.some(
      ([, result]) => result.status === 'error' && result.critical,
    );
    const hasOptionalFailure = results.some(
      ([, result]) => result.status === 'error' && !result.critical,
    );
    const status: ReadyStatus = hasCriticalFailure
      ? 'not_ready'
      : hasOptionalFailure
        ? 'degraded'
        : 'ready';
    const payload: ReadyPayload = {
      status,
      service,
      checks: checkResults,
      timestamp: now().toISOString(),
      ...(isLocalStateTestSwitchSet(options.env ?? process.env) ? { testLocalStateAllowed: true as const } : {}),
    };
    return jsonResponse(payload, hasCriticalFailure ? 503 : 200);
  };
}