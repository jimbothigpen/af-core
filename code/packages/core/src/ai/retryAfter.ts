/**
 * `Retry-After` parsing and shared-GPU cooldown tracking for `@agent-fabric/core/ai`.
 *
 * OpenAI-compatible gateways behind a shared GPU answer `429`/`503` when the
 * scheduler is saturated. Those responses usually carry a `Retry-After`
 * header. We translate it into two cooldown classes:
 *
 * - **transient** (default `5s`): the provider is briefly busy; retry soon.
 * - **hard** (`180s`): the circuit is unhealthy; stop hammering it.
 *
 * A run of {@link HARD_FAILURE_THRESHOLD} consecutive `429`/`503` failures (or a
 * `Retry-After` at/above the hard window) promotes the cooldown to `hard`.
 */

/** Default transient busy cooldown. */
export const TRANSIENT_COOLDOWN_MS = 5_000;
/** Default hard circuit cooldown. */
export const HARD_COOLDOWN_MS = 180_000;
/** Consecutive `429`/`503` failures before the circuit goes hard. */
export const HARD_FAILURE_THRESHOLD = 3;

export type CooldownKind = 'transient' | 'hard';

export interface CooldownDecision {
  kind: CooldownKind;
  status: number;
  /** Absolute epoch milliseconds at which the cooldown expires. */
  until: number;
  /** Effective cooldown in milliseconds. */
  cooldownMs: number;
  /** Parsed `Retry-After` value in milliseconds, when present and valid. */
  retryAfterMs?: number;
  /** Consecutive `429`/`503` failures observed. */
  failures: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Parses a `Retry-After` header value into milliseconds.
 *
 * Accepts both forms defined by RFC 9110: a number of seconds (may be
 * fractional) or an HTTP-date. Returns `undefined` for missing/invalid input.
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = String(value).trim();
  if (trimmed === '') return undefined;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.round(seconds * 1000);
  }

  // Anything that is not a valid HTTP-date (including negative numbers) is rejected.
  if (!/[A-Za-z]/.test(trimmed)) return undefined;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return undefined;
  return Math.max(0, parsed - now);
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (headers === null || headers === undefined) return undefined;
  if (typeof headers === 'object' && typeof (headers as { get?: unknown }).get === 'function') {
    const value = (headers as { get(name: string): string | null }).get(name);
    return value ?? undefined;
  }
  if (typeof headers === 'object') {
    const record = headers as Record<string, unknown>;
    const raw = record[name] ?? record[name.toLowerCase()] ?? record['Retry-After'] ?? record['retry-after'];
    if (Array.isArray(raw)) return raw.length > 0 ? String(raw[0]) : undefined;
    return raw === undefined || raw === null ? undefined : String(raw);
  }
  return undefined;
}

/** Extracts an HTTP status code from an OpenAI-SDK-style error object. */
export function getErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const candidate = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  const raw = candidate.status ?? candidate.statusCode ?? candidate.response?.status;
  return typeof raw === 'number' ? raw : undefined;
}

/** Extracts and parses a `Retry-After` header from an error object, if any. */
export function getRetryAfterMs(error: unknown, now: number = Date.now()): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const candidate = error as { retryAfterMs?: unknown; headers?: unknown; response?: { headers?: unknown } };
  if (typeof candidate.retryAfterMs === 'number' && Number.isFinite(candidate.retryAfterMs) && candidate.retryAfterMs >= 0) {
    return candidate.retryAfterMs;
  }
  const header = readHeader(candidate.headers, 'retry-after') ?? readHeader(candidate.response?.headers, 'retry-after');
  return parseRetryAfter(header, now);
}

/** True when `status` is a shared-GPU saturation signal. */
export function isSaturationStatus(
  status: number | undefined,
  saturationStatuses?: readonly number[] | ReadonlySet<number>,
): boolean {
  if (status === undefined) return false;
  if (saturationStatuses === undefined) return status === 429 || status === 503;
  return 'has' in saturationStatuses ? saturationStatuses.has(status) : saturationStatuses.includes(status);
}

export interface ComputeCooldownInput {
  status: number;
  /** Parsed `Retry-After` in milliseconds. */
  retryAfterMs?: number;
  /** Consecutive `429`/`503` failures including this one. */
  failures?: number;
  /** Clock injection. */
  now?: number;
  /** Statuses treated as saturation (default `[429, 503]`). */
  saturationStatuses?: readonly number[] | ReadonlySet<number>;
}

/**
 * Computes the cooldown for a saturation response.
 *
 * Returns `null` for non-saturation statuses. A `Retry-After` below the
 * transient floor is raised to `5s`, and one at/above the hard window (or a
 * failure streak) promotes the decision to `hard` (`180s`).
 */
export function computeCooldown(input: ComputeCooldownInput): CooldownDecision | null {
  if (!isSaturationStatus(input.status, input.saturationStatuses)) return null;
  const now = input.now ?? Date.now();
  const failures = Math.max(1, input.failures ?? 1);
  const retryAfterMs = input.retryAfterMs;

  const hard = failures >= HARD_FAILURE_THRESHOLD || (retryAfterMs !== undefined && retryAfterMs >= HARD_COOLDOWN_MS);
  const cooldownMs = hard
    ? Math.max(HARD_COOLDOWN_MS, retryAfterMs ?? 0)
    : clamp(retryAfterMs ?? TRANSIENT_COOLDOWN_MS, TRANSIENT_COOLDOWN_MS, HARD_COOLDOWN_MS);

  return {
    kind: hard ? 'hard' : 'transient',
    status: input.status,
    until: now + cooldownMs,
    cooldownMs,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    failures,
  };
}

export interface CooldownTrackerOptions {
  now?: () => number;
  /** Statuses treated as saturation (default `[429, 503]`). */
  saturationStatuses?: readonly number[] | ReadonlySet<number>;
}

/**
 * Tracks consecutive saturation failures for a single provider/target.
 *
 * `recordSuccess()` clears the streak, so a healthy response immediately
 * closes the circuit.
 */
export class CooldownTracker {
  private readonly now: () => number;
  private readonly saturationStatuses: ReadonlySet<number>;
  private failures = 0;
  private until = 0;
  private last: CooldownDecision | undefined;

  constructor(options: CooldownTrackerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.saturationStatuses = new Set(options.saturationStatuses ?? [429, 503]);
  }

  /**
   * Records a saturation failure and returns the resulting decision.
   *
   * `retryAfter` may be a raw header string or an already-parsed millisecond
   * value.
   */
  recordFailure(status: number, retryAfter?: string | number): CooldownDecision | null {
    if (!isSaturationStatus(status, this.saturationStatuses)) return null;
    this.failures += 1;
    const retryAfterMs =
      typeof retryAfter === 'number' ? retryAfter : parseRetryAfter(retryAfter ?? undefined, this.now());
    const decision = computeCooldown({
      status,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      failures: this.failures,
      now: this.now(),
      saturationStatuses: this.saturationStatuses,
    });
    if (decision) {
      this.until = decision.until;
      this.last = decision;
    }
    return decision;
  }

  /** Clears the failure streak and any active cooldown. */
  recordSuccess(): void {
    this.failures = 0;
    this.until = 0;
    this.last = undefined;
  }

  /** True while the target is cooling down. */
  isCoolingDown(now: number = this.now()): boolean {
    return now < this.until;
  }

  /** Remaining cooldown in milliseconds (`0` when open). */
  remainingMs(now: number = this.now()): number {
    return Math.max(0, this.until - now);
  }

  /** The most recent cooldown decision, if any. */
  current(): CooldownDecision | undefined {
    return this.last;
  }

  /** Consecutive saturation failures observed since the last success. */
  get consecutiveFailures(): number {
    return this.failures;
  }

  /** Fully resets the tracker. */
  reset(): void {
    this.recordSuccess();
  }
}
