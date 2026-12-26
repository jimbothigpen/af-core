/**
 * `FallbackLLM` for `@agent-fabric/core/ai`.
 *
 * Tries an ordered list of {@link ChatModel} targets until one succeeds. Each
 * target carries its own circuit breaker so a saturated shared-GPU provider is
 * skipped while it cools down:
 *
 * - `429`/`503` (optionally `500`/`502`/`504`) trigger a cooldown derived from
 *   `Retry-After` (see {@link computeCooldown}).
 * - Timeouts back off from `5s`, doubling to `180s`, and reset on success.
 * - Other errors fail over immediately without a cooldown.
 * - When every target is cooling down, the call waits for the earliest
 *   cooldown to expire (bounded by `maxWaitMs`) or falls back to trying all
 *   candidates.
 */

import {
  CooldownTracker,
  HARD_COOLDOWN_MS,
  TRANSIENT_COOLDOWN_MS,
  getErrorStatus,
  getRetryAfterMs,
  isSaturationStatus,
  type CooldownDecision,
} from './retryAfter.js';
import type { ChatCompletionResult, ChatModel, ChatRequest, ChatStreamChunk } from './client.js';

export interface FallbackTarget {
  /** Stable label used in logs/audit (e.g. `primary`, `secondary`). */
  name?: string;
  model: ChatModel;
  /** Override the default saturation statuses for this target. */
  saturationStatuses?: readonly number[];
}

export interface FallbackLlmOptions {
  targets: readonly FallbackTarget[];
  fallbackLlm?: ChatModel;
  /** Statuses treated as saturation (default `[429, 503]`). */
  saturationStatuses?: readonly number[];
  /** Maximum time to wait for a cooldown to clear before giving up. */
  maxWaitMs?: number;
  /** Clock injection for deterministic tests. */
  now?: () => number;
  /** Sleep injection for deterministic tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Called whenever a target fails over. */
  onFallback?: (event: FallbackFailureEvent) => void;
}

export interface FallbackFailureEvent {
  target: string;
  attempt: number;
  status?: number;
  error: string;
  cooldown?: CooldownDecision;
}

export class AllTargetsFailedError extends Error {
  readonly attempts: FallbackFailureEvent[];

  constructor(attempts: FallbackFailureEvent[]) {
    const summary = attempts.map((a) => `${a.target}: ${a.error}`).join('; ');
    super(`All ${attempts.length} LLM target(s) failed: ${summary}`);
    this.name = 'AllTargetsFailedError';
    this.attempts = attempts;
  }
}

export class FallbackCandidateSkippedError extends Error {
  constructor() {
    super('Fallback candidate skipped');
    this.name = 'FallbackCandidateSkippedError';
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isTimeoutError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const status = getErrorStatus(error);
  if (status !== undefined) {
    return status === 408 || status === 504;
  }
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown };
  if (candidate.name === 'TimeoutError' || candidate.name === 'APIConnectionTimeoutError') return true;
  if (
    typeof candidate.code === 'string' &&
    [
      'ETIMEDOUT',
      'ESOCKETTIMEDOUT',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'UND_ERR_BODY_TIMEOUT',
    ].includes(candidate.code)
  ) {
    return true;
  }
  return typeof candidate.message === 'string' && /\b(?:timed?\s*out|timeout|ETIMEDOUT)\b/i.test(candidate.message);
}

export function extractTargetCooldownMs(error: unknown): number {
  if (typeof error === 'number' && Number.isFinite(error) && error >= 0) {
    return Math.min(HARD_COOLDOWN_MS, error);
  }
  if (error && typeof error === 'object') {
    const status = getErrorStatus(error);
    if (status === 400 || status === 404) return 0;
    const retryAfterMs = getRetryAfterMs(error);
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs)) {
      return Math.min(HARD_COOLDOWN_MS, Math.max(500, retryAfterMs));
    }
    if (isSaturationStatus(status)) return TRANSIENT_COOLDOWN_MS;
    const message =
      typeof (error as { message?: unknown }).message === 'string'
        ? String((error as { message?: unknown }).message)
        : '';
    if (/\bHTTP (?:400|404)\b/.test(message)) return 0;
    if (/\b(?:503|429)\b/.test(message)) return TRANSIENT_COOLDOWN_MS;
  }
  return HARD_COOLDOWN_MS;
}

export interface TargetCircuitBreakerOptions {
  now?: () => number;
  saturationStatuses?: readonly number[];
  hardFailures?: boolean;
}

interface CircuitState {
  until: number;
  timeoutStreak: number;
  tracker: CooldownTracker;
}

export class TargetCircuitBreaker {
  private readonly now: () => number;
  private readonly saturationStatuses: readonly number[] | undefined;
  private readonly hardFailures: boolean;
  private readonly states = new Map<string, CircuitState>();

  constructor(options: TargetCircuitBreakerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.saturationStatuses = options.saturationStatuses;
    this.hardFailures = options.hardFailures !== false;
  }

  private stateFor(key: string): CircuitState {
    let state = this.states.get(key);
    if (!state) {
      state = {
        until: 0,
        timeoutStreak: 0,
        tracker: new CooldownTracker({ now: this.now, saturationStatuses: this.saturationStatuses }),
      };
      this.states.set(key, state);
    }
    return state;
  }

  isOpen(key: string): boolean {
    const now = this.now();
    const state = this.stateFor(key);
    return now < state.until || state.tracker.isCoolingDown(now);
  }

  remainingMs(key: string): number {
    const now = this.now();
    const state = this.stateFor(key);
    return Math.max(0, state.until - now, state.tracker.remainingMs(now));
  }

  failures(key: string): number {
    const state = this.stateFor(key);
    return state.tracker.consecutiveFailures + state.timeoutStreak;
  }

  recordFailureDecision(key: string, errOrCooldownMs?: unknown): CooldownDecision | undefined {
    const now = this.now();
    const state = this.stateFor(key);
    const status =
      typeof errOrCooldownMs === 'object' && errOrCooldownMs !== null ? getErrorStatus(errOrCooldownMs) : undefined;

    if (typeof errOrCooldownMs !== 'number' && isSaturationStatus(status, this.saturationStatuses)) {
      const decision = state.tracker.recordFailure(status as number, getRetryAfterMs(errOrCooldownMs, now));
      if (decision) state.until = Math.max(state.until, decision.until);
      return decision ?? undefined;
    }

    if (isTimeoutError(errOrCooldownMs)) {
      state.timeoutStreak += 1;
      const cooldownMs = Math.min(HARD_COOLDOWN_MS, TRANSIENT_COOLDOWN_MS * 2 ** (state.timeoutStreak - 1));
      state.until = Math.max(state.until, now + cooldownMs);
      return {
        kind: cooldownMs >= HARD_COOLDOWN_MS ? 'hard' : 'transient',
        status: status ?? 408,
        until: now + cooldownMs,
        cooldownMs,
        failures: state.timeoutStreak,
      };
    }

    if (!this.hardFailures) return undefined;
    const cooldownMs = errOrCooldownMs !== undefined ? extractTargetCooldownMs(errOrCooldownMs) : HARD_COOLDOWN_MS;
    if (cooldownMs <= 0) return undefined;
    state.until = Math.max(state.until, now + cooldownMs);
    return {
      kind: cooldownMs >= HARD_COOLDOWN_MS ? 'hard' : 'transient',
      status: status ?? 0,
      until: now + cooldownMs,
      cooldownMs,
      failures: state.tracker.consecutiveFailures + 1,
    };
  }

  recordFailure(key: string, errOrCooldownMs?: unknown): number {
    return this.recordFailureDecision(key, errOrCooldownMs)?.cooldownMs ?? 0;
  }

  recordSuccess(key: string): void {
    const state = this.stateFor(key);
    state.tracker.recordSuccess();
    state.until = 0;
    state.timeoutStreak = 0;
  }

  reset(): void {
    this.states.clear();
  }
}

export function filterAvailableTargets<T>(targets: readonly T[], isOpen: (target: T) => boolean): T[] {
  const healthy = targets.filter((target) => !isOpen(target));
  return healthy.length > 0 ? healthy : [...targets];
}

export type FallbackCandidateFailureHandler<T> = (
  candidate: T,
  error: unknown,
  attempt: number,
) => FallbackFailureEvent | void;

export async function runFallbackCandidates<T, R>(
  candidates: readonly T[],
  execute: (candidate: T) => Promise<R>,
  onFailure: FallbackCandidateFailureHandler<T>,
  signal?: AbortSignal,
): Promise<R> {
  const failures: FallbackFailureEvent[] = [];
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    try {
      return await execute(candidate);
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (error instanceof FallbackCandidateSkippedError) continue;
      const event = onFailure(candidate, error, failures.length + 1);
      failures.push(
        event ?? {
          target:
            typeof candidate === 'string'
              ? candidate
              : ((candidate as { name?: string } | null)?.name ?? String(candidate)),
          attempt: failures.length + 1,
          error: errorMessage(error),
        },
      );
      if (signal?.aborted) throw signal.reason ?? error;
    }
  }
  throw new AllTargetsFailedError(failures);
}

interface TargetState {
  target: FallbackTarget;
  breaker: TargetCircuitBreaker;
}

const TARGET_KEY = 'target';

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
};

/**
 * An ordered, cooldown-aware set of chat models.
 *
 * `complete` returns the first successful result; `stream` streams from the
 * first target that does not fail before emitting its first chunk.
 */
export class FallbackLLM implements ChatModel {
  readonly model: string;
  private readonly states: TargetState[];
  private readonly maxWaitMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onFallback: ((event: FallbackFailureEvent) => void) | undefined;
  private readonly defaultSaturation: readonly number[];

  constructor(options: FallbackLlmOptions) {
    this.defaultSaturation = options.saturationStatuses ?? [429, 503];
    const expanded: FallbackTarget[] = [...options.targets];
    if (options.fallbackLlm !== undefined) {
      if (options.fallbackLlm instanceof FallbackLLM) {
        for (const state of options.fallbackLlm.states) {
          expanded.push({
            ...state.target,
            saturationStatuses: state.target.saturationStatuses ?? options.fallbackLlm.defaultSaturation,
          });
        }
      } else {
        expanded.push({ name: options.fallbackLlm.model, model: options.fallbackLlm });
      }
    }
    if (expanded.length === 0) throw new Error('FallbackLLM requires at least one target');
    this.states = expanded.map((target) => ({
      target,
      breaker: new TargetCircuitBreaker({
        now: options.now,
        saturationStatuses: target.saturationStatuses ?? this.defaultSaturation,
        hardFailures: false,
      }),
    }));
    this.model = this.states.map((state) => state.target.model.model).join(' | ');
    this.maxWaitMs = options.maxWaitMs ?? 0;
    this.sleep = options.sleep ?? defaultSleep;
    this.onFallback = options.onFallback;
  }

  /** The ordered target labels. */
  get targetNames(): string[] {
    return this.states.map((state) => this.labelFor(state));
  }

  /** True when every target is currently cooling down. */
  allCoolingDown(): boolean {
    return this.states.every((state) => state.breaker.isOpen(TARGET_KEY));
  }

  /** Snapshot of each target's cooldown state (useful for health checks). */
  status(): Array<{ target: string; coolingDown: boolean; remainingMs: number; failures: number }> {
    return this.states.map((state) => ({
      target: this.labelFor(state),
      coolingDown: state.breaker.isOpen(TARGET_KEY),
      remainingMs: state.breaker.remainingMs(TARGET_KEY),
      failures: state.breaker.failures(TARGET_KEY),
    }));
  }

  async complete(request: ChatRequest): Promise<ChatCompletionResult> {
    const failures: FallbackFailureEvent[] = [];
    let waited = 0;

    for (;;) {
      request.signal?.throwIfAborted();
      const available = this.states.filter((state) => !state.breaker.isOpen(TARGET_KEY));
      let selected = available;
      if (available.length === 0) {
        const waitMs = this.earliestRemaining();
        if (this.maxWaitMs > 0 && waitMs > 0 && waited + waitMs <= this.maxWaitMs) {
          await this.sleep(waitMs, request.signal);
          request.signal?.throwIfAborted();
          waited += waitMs;
          continue;
        }
        selected = this.states;
      }

      let cooledThisPass = false;
      try {
        return await runFallbackCandidates(
          selected,
          async (state) => {
            const result = await state.target.model.complete(request);
            state.breaker.recordSuccess(TARGET_KEY);
            return { ...result, servedBy: this.servedByFor(state, result.model) };
          },
          (state, error) => {
            const event = this.recordFailure(state, error, failures.length + 1);
            failures.push(event);
            if (event.cooldown) cooledThisPass = true;
            return event;
          },
          request.signal,
        );
      } catch (error) {
        if (!(error instanceof AllTargetsFailedError)) throw error;
        request.signal?.throwIfAborted();
        const waitMs = this.earliestRemaining();
        if (cooledThisPass && waitMs > 0 && this.maxWaitMs > 0 && waited + waitMs <= this.maxWaitMs) {
          await this.sleep(waitMs, request.signal);
          request.signal?.throwIfAborted();
          waited += waitMs;
          continue;
        }
        throw new AllTargetsFailedError(failures);
      }
    }
  }

  async *stream(request: ChatRequest): AsyncIterable<ChatStreamChunk> {
    const failures: FallbackFailureEvent[] = [];
    request.signal?.throwIfAborted();
    const selected = filterAvailableTargets(this.states, (state) => state.breaker.isOpen(TARGET_KEY));
    for (const state of selected) {
      request.signal?.throwIfAborted();
      let emittedAny = false;
      try {
        const stream = state.target.model.stream;
        if (!stream) throw new Error(`Target ${this.labelFor(state)} does not support streaming`);
        for await (const chunk of stream.call(state.target.model, request)) {
          emittedAny = true;
          yield chunk;
        }
        request.signal?.throwIfAborted();
        state.breaker.recordSuccess(TARGET_KEY);
        yield { servedBy: this.servedByFor(state) };
        return;
      } catch (error) {
        if (request.signal?.aborted) throw request.signal.reason ?? error;
        failures.push(this.recordFailure(state, error, failures.length + 1));
        if (request.signal?.aborted) throw request.signal.reason ?? error;
        if (emittedAny) throw error;
      }
    }
    request.signal?.throwIfAborted();
    throw new AllTargetsFailedError(failures);
  }

  private labelFor(state: TargetState): string {
    return state.target.name ?? state.target.model.model;
  }

  private servedByFor(state: TargetState, model?: string): { target: string; model?: string } {
    return {
      target: this.labelFor(state),
      model: model ?? state.target.model.model,
    };
  }

  private recordFailure(state: TargetState, error: unknown, attempt: number): FallbackFailureEvent {
    const status = getErrorStatus(error);
    const cooldown = state.breaker.recordFailureDecision(TARGET_KEY, error);
    const event: FallbackFailureEvent = {
      target: this.labelFor(state),
      attempt,
      ...(status !== undefined ? { status } : {}),
      error: errorMessage(error),
      ...(cooldown ? { cooldown } : {}),
    };
    this.onFallback?.(event);
    return event;
  }

  private earliestRemaining(): number {
    let min = Number.POSITIVE_INFINITY;
    for (const state of this.states) {
      min = Math.min(min, state.breaker.remainingMs(TARGET_KEY));
    }
    return Number.isFinite(min) ? min : 0;
  }
}

/** Convenience constructor for {@link FallbackLLM}. */
export function createFallbackLLM(options: FallbackLlmOptions): FallbackLLM {
  return new FallbackLLM(options);
}
