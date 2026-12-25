/**
 * `FallbackLLM` for `@agent-fabric/core/ai`.
 *
 * Tries an ordered list of {@link ChatModel} targets until one succeeds. Each
 * target carries its own {@link CooldownTracker} so a saturated shared-GPU
 * provider is skipped while it cools down:
 *
 * - `429`/`503` (optionally `500`/`502`/`504`) trigger a cooldown derived from
 *   `Retry-After` (see {@link computeCooldown}).
 * - Other errors fail over immediately without a cooldown.
 * - When every target is cooling down, the call waits for the earliest
 *   cooldown to expire (bounded by `maxWaitMs`) and retries.
 */

import {
  CooldownTracker,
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
  /** Statuses treated as saturation (default `[429, 503]`). */
  saturationStatuses?: readonly number[];
  /** Maximum time to wait for a cooldown to clear before giving up. */
  maxWaitMs?: number;
  /** Clock injection for deterministic tests. */
  now?: () => number;
  /** Sleep injection for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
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

interface TargetState {
  target: FallbackTarget;
  tracker: CooldownTracker;
  saturation: ReadonlySet<number>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onFallback: ((event: FallbackFailureEvent) => void) | undefined;
  private readonly defaultSaturation: readonly number[];

  constructor(options: FallbackLlmOptions) {
    if (options.targets.length === 0) throw new Error('FallbackLLM requires at least one target');
    this.defaultSaturation = options.saturationStatuses ?? [429, 503];
    this.states = options.targets.map((target) => {
      const saturation = new Set(target.saturationStatuses ?? this.defaultSaturation);
      return {
        target,
        tracker: new CooldownTracker({ now: options.now, saturationStatuses: saturation }),
        saturation,
      };
    });
    this.model = this.states.map((state) => state.target.model.model).join(' | ');
    this.maxWaitMs = options.maxWaitMs ?? 0;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.onFallback = options.onFallback;
  }

  /** The ordered target labels. */
  get targetNames(): string[] {
    return this.states.map((state) => state.target.name ?? state.target.model.model);
  }

  /** True when every target is currently cooling down. */
  allCoolingDown(): boolean {
    return this.states.every((state) => state.tracker.isCoolingDown(this.now()));
  }

  /** Snapshot of each target's cooldown state (useful for health checks). */
  status(): Array<{ target: string; coolingDown: boolean; remainingMs: number; failures: number }> {
    const now = this.now();
    return this.states.map((state) => ({
      target: state.target.name ?? state.target.model.model,
      coolingDown: state.tracker.isCoolingDown(now),
      remainingMs: state.tracker.remainingMs(now),
      failures: state.tracker.consecutiveFailures,
    }));
  }

  async complete(request: ChatRequest): Promise<ChatCompletionResult> {
    const failures: FallbackFailureEvent[] = [];
    let waited = 0;

    for (;;) {
      request.signal?.throwIfAborted();
      const available = this.states.filter((state) => !state.tracker.isCoolingDown(this.now()));

      if (available.length === 0) {
        const waitMs = this.earliestRemaining();
        if (this.maxWaitMs > 0 && waited + waitMs <= this.maxWaitMs) {
          await this.sleep(waitMs);
          waited += waitMs;
          continue;
        }
        throw new AllTargetsFailedError(failures);
      }

      let cooledThisPass = false;
      for (const state of available) {
        request.signal?.throwIfAborted();
        try {
          const result = await state.target.model.complete(request);
          state.tracker.recordSuccess();
          return result;
        } catch (error) {
          const event = this.recordFailure(state, error, failures.length + 1);
          failures.push(event);
          if (event.cooldown) cooledThisPass = true;
        }
      }

      request.signal?.throwIfAborted();
      // Retry only if waiting on a cooldown can plausibly help.
      const waitMs = this.earliestRemaining();
      if (cooledThisPass && waitMs > 0 && this.maxWaitMs > 0 && waited + waitMs <= this.maxWaitMs) {
        await this.sleep(waitMs);
        waited += waitMs;
        continue;
      }
      throw new AllTargetsFailedError(failures);
    }
  }

  async *stream(request: ChatRequest): AsyncIterable<ChatStreamChunk> {
    const failures: FallbackFailureEvent[] = [];
    for (const state of this.states) {
      request.signal?.throwIfAborted();
      if (state.tracker.isCoolingDown(this.now())) continue;
      let emitted = false;
      try {
        for await (const chunk of state.target.model.stream!(request)) {
          emitted = true;
          yield chunk;
        }
        state.tracker.recordSuccess();
        return;
      } catch (error) {
        failures.push(this.recordFailure(state, error, failures.length + 1));
        // Only fail over if nothing was emitted yet; otherwise surface the error.
        if (emitted) throw error;
      }
    }
    request.signal?.throwIfAborted();
    if (failures.length === 0) {
      throw new AllTargetsFailedError([]);
    }
    throw new AllTargetsFailedError(failures);
  }

  private recordFailure(state: TargetState, error: unknown, attempt: number): FallbackFailureEvent {
    const status = getErrorStatus(error);
    const retryAfterMs = getRetryAfterMs(error, this.now());
    const saturation = isSaturationStatus(status, state.saturation);

    let cooldown: CooldownDecision | undefined;
    if (saturation && status !== undefined) {
      cooldown =
        state.tracker.recordFailure(status, retryAfterMs) ??
        undefined;
    }

    const event: FallbackFailureEvent = {
      target: state.target.name ?? state.target.model.model,
      attempt,
      ...(status !== undefined ? { status } : {}),
      error: errorMessage(error),
      ...(cooldown ? { cooldown } : {}),
    };
    this.onFallback?.(event);
    return event;
  }

  private earliestRemaining(): number {
    const now = this.now();
    let min = Number.POSITIVE_INFINITY;
    for (const state of this.states) {
      min = Math.min(min, state.tracker.remainingMs(now));
    }
    return Number.isFinite(min) ? min : 0;
  }
}

/** Convenience constructor for {@link FallbackLLM}. */
export function createFallbackLLM(options: FallbackLlmOptions): FallbackLLM {
  return new FallbackLLM(options);
}
