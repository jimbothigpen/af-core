import { describe, expect, it } from 'vitest';
import {
  CooldownTracker,
  HARD_COOLDOWN_MS,
  HARD_FAILURE_THRESHOLD,
  TRANSIENT_COOLDOWN_MS,
  computeCooldown,
  getErrorStatus,
  getRetryAfterMs,
  isSaturationStatus,
} from '../../src/ai/retryAfter.js';

describe('parseRetryAfter (via getRetryAfterMs)', () => {
  it('parses integer seconds', () => {
    const error = { status: 429, headers: { 'retry-after': '7' } };
    expect(getRetryAfterMs(error, 1_000)).toBe(7_000);
  });

  it('parses fractional seconds', () => {
    const error = { status: 503, headers: { 'retry-after': '1.5' } };
    expect(getRetryAfterMs(error, 0)).toBe(1_500);
  });

  it('parses HTTP dates', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    const error = { status: 429, headers: { 'retry-after': 'Thu, 01 Jan 2026 00:00:10 GMT' } };
    expect(getRetryAfterMs(error, now)).toBe(10_000);
  });

  it('returns undefined for missing, empty or malformed values', () => {
    expect(getRetryAfterMs({ status: 429 }, 0)).toBeUndefined();
    expect(getRetryAfterMs({ status: 429, headers: { 'retry-after': '' } }, 0)).toBeUndefined();
    expect(getRetryAfterMs({ status: 429, headers: { 'retry-after': 'later' } }, 0)).toBeUndefined();
    expect(getRetryAfterMs({ status: 429, headers: { 'retry-after': '-3' } }, 0)).toBeUndefined();
  });

  it('reads Headers instances and error.response.headers', () => {
    expect(getRetryAfterMs({ status: 429, headers: new Headers({ 'retry-after': '3' }) }, 0)).toBe(3_000);
    expect(
      getRetryAfterMs({ status: 429, response: { status: 429, headers: { 'retry-after': '4' } } }, 0),
    ).toBe(4_000);
  });

  it('extracts status from the common SDK shapes', () => {
    expect(getErrorStatus({ status: 429 })).toBe(429);
    expect(getErrorStatus({ statusCode: 503 })).toBe(503);
    expect(getErrorStatus({ response: { status: 500 } })).toBe(500);
    expect(getErrorStatus(new Error('boom'))).toBeUndefined();
    expect(getErrorStatus('nope')).toBeUndefined();
  });

  it('identifies saturation statuses', () => {
    expect(isSaturationStatus(429)).toBe(true);
    expect(isSaturationStatus(503)).toBe(true);
    expect(isSaturationStatus(500)).toBe(false);
    expect(isSaturationStatus(undefined)).toBe(false);
  });

  it('respects custom saturationStatuses in isSaturationStatus', () => {
    expect(isSaturationStatus(502, [502])).toBe(true);
    expect(isSaturationStatus(429, [502])).toBe(false);
    expect(isSaturationStatus(429, [])).toBe(false);
  });
});

describe('computeCooldown', () => {
  it('returns null for non-saturation statuses', () => {
    expect(computeCooldown({ status: 400 })).toBeNull();
    expect(computeCooldown({ status: 500 })).toBeNull();
  });

  it('uses a 5s transient default cooldown for 429/503', () => {
    expect(computeCooldown({ status: 429, now: 0 })).toMatchObject({
      kind: 'transient',
      cooldownMs: TRANSIENT_COOLDOWN_MS,
      until: TRANSIENT_COOLDOWN_MS,
    });
    expect(computeCooldown({ status: 503, now: 0 })?.cooldownMs).toBe(TRANSIENT_COOLDOWN_MS);
  });

  it('honours Retry-After but never below the transient floor', () => {
    expect(computeCooldown({ status: 429, retryAfterMs: 2_000, now: 0 })?.cooldownMs).toBe(TRANSIENT_COOLDOWN_MS);
    expect(computeCooldown({ status: 429, retryAfterMs: 10_000, now: 0 })?.cooldownMs).toBe(10_000);
  });

  it('promotes to a 180s hard cooldown on a failure streak', () => {
    const decision = computeCooldown({ status: 503, failures: HARD_FAILURE_THRESHOLD, now: 0 });
    expect(decision).toMatchObject({ kind: 'hard', cooldownMs: HARD_COOLDOWN_MS });
  });

  it('promotes to hard when Retry-After is at least the hard window', () => {
    const decision = computeCooldown({ status: 429, retryAfterMs: HARD_COOLDOWN_MS, now: 0 });
    expect(decision).toMatchObject({ kind: 'hard', cooldownMs: HARD_COOLDOWN_MS });
  });

  it('respects custom saturationStatuses', () => {
    expect(computeCooldown({ status: 502, saturationStatuses: [502], now: 0 })).toMatchObject({
      kind: 'transient',
      status: 502,
      cooldownMs: TRANSIENT_COOLDOWN_MS,
    });
    expect(computeCooldown({ status: 429, saturationStatuses: [502], now: 0 })).toBeNull();
  });
});

describe('CooldownTracker', () => {
  it('starts open and tracks remaining time', () => {
    const tracker = new CooldownTracker({ now: () => 1_000 });
    expect(tracker.isCoolingDown()).toBe(false);
    expect(tracker.remainingMs()).toBe(0);
  });

  it('records failures, escalates and reports remaining time', () => {
    let now = 0;
    const tracker = new CooldownTracker({ now: () => now });
    const first = tracker.recordFailure(429, '3');
    expect(first).toMatchObject({ kind: 'transient', cooldownMs: TRANSIENT_COOLDOWN_MS });
    expect(tracker.isCoolingDown()).toBe(true);
    expect(tracker.remainingMs()).toBe(TRANSIENT_COOLDOWN_MS);

    now = TRANSIENT_COOLDOWN_MS;
    expect(tracker.isCoolingDown()).toBe(false);

    tracker.recordFailure(503);
    const third = tracker.recordFailure(503);
    expect(third).toMatchObject({ kind: 'hard', cooldownMs: HARD_COOLDOWN_MS });
    expect(tracker.consecutiveFailures).toBe(3);
  });

  it('ignores non-saturation failures', () => {
    const tracker = new CooldownTracker({ now: () => 0 });
    expect(tracker.recordFailure(400)).toBeNull();
    expect(tracker.isCoolingDown()).toBe(false);
  });

  it('recordSuccess resets the streak and cooldown', () => {
    const tracker = new CooldownTracker({ now: () => 0 });
    tracker.recordFailure(429);
    tracker.recordFailure(429);
    tracker.recordSuccess();
    expect(tracker.consecutiveFailures).toBe(0);
    expect(tracker.isCoolingDown()).toBe(false);
    expect(tracker.current()).toBeUndefined();
  });

  it('accepts a numeric retry-after value', () => {
    const tracker = new CooldownTracker({ now: () => 0 });
    const decision = tracker.recordFailure(429, 12_000);
    expect(decision?.cooldownMs).toBe(12_000);
  });

  it('uses custom saturationStatuses exclusively', () => {
    const tracker = new CooldownTracker({ now: () => 0, saturationStatuses: [502] });
    expect(tracker.recordFailure(429)).toBeNull();
    expect(tracker.isCoolingDown()).toBe(false);
    expect(tracker.consecutiveFailures).toBe(0);

    const decision = tracker.recordFailure(502);
    expect(decision).toMatchObject({ kind: 'transient', status: 502, cooldownMs: TRANSIENT_COOLDOWN_MS });
    expect(tracker.isCoolingDown()).toBe(true);
    expect(tracker.consecutiveFailures).toBe(1);
  });
});