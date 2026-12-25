import {
  CooldownTracker,
  HARD_COOLDOWN_MS,
  TRANSIENT_COOLDOWN_MS,
  getErrorStatus,
  getRetryAfterMs,
  isSaturationStatus,
  parseRetryAfter,
} from '@agent-fabric/core/ai';
import { normalizeBaseURL, parseCustomHeaders } from './providers/openai/index.js';
import type { ConfigModelProvider, FetchLike } from './types.js';

export interface RoleTarget {
  providerId?: string;
  modelKey: string;
  timeoutMs?: number;
}

export interface RoleSlotConfig {
  enabled: boolean;
  targets: RoleTarget[];
  failOpen: boolean;
}

export interface ResolvedGatewayEndpoint {
  baseURL: string;
  apiKey: string;
  headers: Record<string, string>;
  modelKey: string;
  timeoutMs: number;
}

export interface LlamaSlotLoad {
  total: number;
  busy: number;
  free: number;
}

export type EndpointResolver = (
  target: RoleTarget,
  defaultTimeoutMs: number,
) => ResolvedGatewayEndpoint | null;

export interface ModelSlotRunnerContext {
  /** Resolves the slot configuration for a named role. */
  getRoleSlot: (role: string) => RoleSlotConfig | undefined;
  /** Resolves OpenAI-compatible HTTP endpoint details for a role target. */
  resolveEndpoint: EndpointResolver;
  /** Optional HTTP fetch implementation (defaults to `globalThis.fetch`). */
  fetchImpl?: FetchLike;
  /** Optional shared circuit breaker (defaults to an instance-local `RoleCircuitBreaker`). */
  circuitBreaker?: RoleCircuitBreaker;
  /** Enables llama-server `/slots` probing for multi-GPU spreading (default `true`). */
  enableSlotProbing?: boolean;
  /** Optional logger (defaults to `console`). */
  logger?: Pick<Console, 'info' | 'warn'>;
}

export function circuitKey(role: string, target: RoleTarget): string {
  return `${role}:${target.providerId || 'default'}:${target.modelKey}`;
}

export function parseRoleTargetsEnv(raw?: string): RoleTarget[] {
  if (!raw || raw.trim() === '') return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const sep = entry.indexOf('::');
      if (sep > 0) {
        return {
          providerId: entry.slice(0, sep).trim(),
          modelKey: entry.slice(sep + 2).trim(),
        };
      }
      return { modelKey: entry };
    })
    .filter((t) => t.modelKey.length > 0);
}

export function parseRetryAfterMs(
  value?: string | null,
  now: number = Date.now(),
): number | null {
  if (!value) return null;
  const parsed = parseRetryAfter(value, now);
  if (parsed === undefined) return null;
  return Math.min(HARD_COOLDOWN_MS, Math.max(500, parsed));
}

export function createHttpStatusError(res: Response): Error & {
  status: number;
  retryAfterMs?: number;
} {
  const err = new Error(`HTTP ${res.status}`) as Error & {
    status: number;
    retryAfterMs?: number;
  };
  err.status = res.status;
  const ra = parseRetryAfterMs(res.headers.get('retry-after'));
  if (ra !== null) {
    err.retryAfterMs = ra;
  }
  return err;
}

export function extractCooldownMsFromError(err: unknown): number {
  if (typeof err === 'number' && Number.isFinite(err) && err >= 0) {
    return Math.min(HARD_COOLDOWN_MS, err);
  }
  if (err && typeof err === 'object') {
    if (getErrorStatus(err) === 400) {
      return 0;
    }
    const retryAfterMs = getRetryAfterMs(err);
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs)) {
      return Math.min(HARD_COOLDOWN_MS, Math.max(500, retryAfterMs));
    }
    if (isSaturationStatus(getErrorStatus(err))) {
      return TRANSIENT_COOLDOWN_MS;
    }
    const msg =
      typeof (err as { message?: unknown }).message === 'string'
        ? String((err as { message?: unknown }).message)
        : '';
    if (/\bHTTP 400\b/.test(msg)) {
      return 0;
    }
    if (/\b(503|429)\b/.test(msg)) {
      return TRANSIENT_COOLDOWN_MS;
    }
  }
  return HARD_COOLDOWN_MS;
}

/**
 * Per-target circuit breaker backed by `@agent-fabric/core/ai`'s `CooldownTracker`:
 * - Hard failures (timeout, connection refused, 500/404/401): 180s cooldown
 * - Transient saturation (429/503): honors `Retry-After` (clamped), else 5s -> 180s
 */
export class RoleCircuitBreaker {
  private readonly now: () => number;
  private readonly circuitOpenUntil = new Map<string, number>();
  private readonly trackers = new Map<string, CooldownTracker>();

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  private trackerFor(key: string): CooldownTracker {
    let tracker = this.trackers.get(key);
    if (!tracker) {
      tracker = new CooldownTracker({ now: this.now });
      this.trackers.set(key, tracker);
    }
    return tracker;
  }

  isOpen(key: string): boolean {
    const until = this.circuitOpenUntil.get(key);
    if (until !== undefined) {
      if (this.now() < until) {
        return true;
      }
      this.circuitOpenUntil.delete(key);
    }
    return this.trackerFor(key).isCoolingDown(this.now());
  }

  recordFailure(key: string, errOrCooldownMs?: unknown): number {
    const status =
      typeof errOrCooldownMs === 'object' && errOrCooldownMs !== null
        ? getErrorStatus(errOrCooldownMs)
        : undefined;

    if (typeof errOrCooldownMs !== 'number' && isSaturationStatus(status)) {
      const retryAfterMs = getRetryAfterMs(errOrCooldownMs, this.now());
      const decision = this.trackerFor(key).recordFailure(
        status as number,
        retryAfterMs,
      );
      const cooldownMs = decision?.cooldownMs ?? TRANSIENT_COOLDOWN_MS;
      this.circuitOpenUntil.set(key, this.now() + cooldownMs);
      return cooldownMs;
    }

    const cooldownMs =
      errOrCooldownMs !== undefined
        ? extractCooldownMsFromError(errOrCooldownMs)
        : HARD_COOLDOWN_MS;
    if (cooldownMs <= 0) {
      return 0;
    }
    this.circuitOpenUntil.set(key, this.now() + cooldownMs);
    return cooldownMs;
  }

  recordSuccess(key: string): void {
    this.trackerFor(key).recordSuccess();
    this.circuitOpenUntil.delete(key);
  }

  reset(): void {
    this.circuitOpenUntil.clear();
    this.trackers.clear();
  }
}

export interface GatewayEndpointResolverOptions {
  getConfiguredProviders: () => ConfigModelProvider[];
  env?: Record<string, string | undefined>;
}

/**
 * Builds an {@link EndpointResolver} from configured providers and OpenAI env vars
 * (`OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_CUSTOM_HEADERS`).
 */
export function createGatewayEndpointResolver(
  options: GatewayEndpointResolverOptions,
): EndpointResolver {
  return (target: RoleTarget, defaultTimeoutMs = 15000) => {
    const configured = options.getConfiguredProviders();
    const hasProviderId = Boolean(target.providerId);

    let match: ConfigModelProvider | undefined;
    if (hasProviderId) {
      match = configured.find((p) => p.id === target.providerId);
      if (!match) {
        throw new Error(`unknown provider ${target.providerId}`);
      }
    } else {
      match =
        configured.find((p) => p.type === 'openai') ??
        configured.find((p) => Boolean(p.config?.baseURL));
    }

    const env: Record<string, string | undefined> = hasProviderId
      ? {}
      : options.env ?? (typeof process !== 'undefined' ? process.env : {});

    const baseURL = normalizeBaseURL(
      match?.config?.baseURL || env.OPENAI_BASE_URL || '',
    );

    if (!baseURL) return null;

    const apiKey =
      match?.config?.apiKey || env.OPENAI_API_KEY || 'not-needed';

    const customHeaders = parseCustomHeaders(
      match?.config?.customHeaders || env.OPENAI_CUSTOM_HEADERS,
    );

    const headers: Record<string, string> = {
      ...(customHeaders || {}),
    };
    if (apiKey && apiKey !== 'not-needed') {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    return {
      baseURL,
      apiKey,
      headers,
      modelKey: target.modelKey,
      timeoutMs: target.timeoutMs || defaultTimeoutMs,
    };
  };
}

const NO_SLOTS_CACHE_MS = 10 * 60_000;

export class ModelSlotRunner {
  readonly circuitBreaker: RoleCircuitBreaker;
  readonly fetchFn: FetchLike;
  private readonly enableSlotProbing: boolean;
  private readonly logger: Pick<Console, 'info' | 'warn'>;
  private readonly noSlotsOriginUntil = new Map<string, number>();

  constructor(private readonly context: ModelSlotRunnerContext) {
    this.circuitBreaker = context.circuitBreaker ?? new RoleCircuitBreaker();
    this.fetchFn = context.fetchImpl ?? globalThis.fetch;
    this.enableSlotProbing = context.enableSlotProbing !== false;
    this.logger = context.logger ?? console;
  }

  getRoleSlot(role: string): RoleSlotConfig | undefined {
    return this.context.getRoleSlot(role);
  }

  resolveEndpoint(
    target: RoleTarget,
    defaultTimeoutMs: number,
  ): ResolvedGatewayEndpoint | null {
    return this.context.resolveEndpoint(target, defaultTimeoutMs);
  }

  async probeLlamaSlotLoad(
    baseURL: string,
    modelKey: string,
    headers?: Record<string, string>,
  ): Promise<LlamaSlotLoad | null> {
    if (!this.enableSlotProbing) return null;

    const origin = baseURL.replace(/\/v1\/?$/i, '').replace(/\/+$/, '');
    if (!origin) return null;

    const skipUntil = this.noSlotsOriginUntil.get(origin);
    if (skipUntil && Date.now() < skipUntil) {
      return null;
    }

    try {
      const url = `${origin}/slots?model=${encodeURIComponent(modelKey)}`;
      const res = await this.fetchFn(url, {
        method: 'GET',
        headers: headers || {},
        signal: AbortSignal.timeout(250),
      });

      if (
        res.status === 404 ||
        res.status === 401 ||
        res.status === 403 ||
        res.status === 405
      ) {
        this.noSlotsOriginUntil.set(origin, Date.now() + NO_SLOTS_CACHE_MS);
        return null;
      }
      if (!res.ok) {
        return null;
      }

      const slots = await res.json();
      if (!Array.isArray(slots) || slots.length === 0) {
        this.noSlotsOriginUntil.set(origin, Date.now() + NO_SLOTS_CACHE_MS);
        return null;
      }

      const busy = slots.filter(
        (s: any) => s && s.is_processing === true,
      ).length;
      const total = slots.length;
      return { total, busy, free: Math.max(0, total - busy) };
    } catch {
      return null;
    }
  }

  async prioritizeByLlamaSlotAvailability<T>(
    candidates: T[],
    getProbeInfo: (
      candidate: T,
    ) => { baseURL: string; modelKey: string; headers?: Record<string, string> } | null,
  ): Promise<T[]> {
    if (!this.enableSlotProbing || candidates.length <= 1) return candidates;

    const first = candidates[0]!;
    const firstInfo = getProbeInfo(first);
    if (!firstInfo) return candidates;

    const firstLoad = await this.probeLlamaSlotLoad(
      firstInfo.baseURL,
      firstInfo.modelKey,
      firstInfo.headers,
    );
    if (!firstLoad || firstLoad.busy === 0) {
      return candidates;
    }

    type Probed = {
      candidate: T;
      idx: number;
      load: LlamaSlotLoad;
      baseURL: string;
    };
    const probed: Probed[] = [
      {
        candidate: first,
        idx: 0,
        load: firstLoad,
        baseURL: firstInfo.baseURL,
      },
    ];
    const tailNonLlama: T[] = [];

    for (let i = 1; i < candidates.length; i++) {
      const cand = candidates[i]!;
      const info = getProbeInfo(cand);
      if (!info) {
        tailNonLlama.push(cand);
        continue;
      }
      const load = await this.probeLlamaSlotLoad(
        info.baseURL,
        info.modelKey,
        info.headers,
      );
      if (!load) {
        tailNonLlama.push(cand);
        continue;
      }
      probed.push({
        candidate: cand,
        idx: i,
        load,
        baseURL: info.baseURL,
      });
      if (load.busy === 0) {
        for (let j = i + 1; j < candidates.length; j++) {
          tailNonLlama.push(candidates[j]!);
        }
        break;
      }
    }

    const withFree = probed
      .filter((p) => p.load.free > 0)
      .sort((a, b) => a.load.busy - b.load.busy || a.idx - b.idx);
    const saturated = probed
      .filter((p) => p.load.free === 0)
      .sort((a, b) => a.idx - b.idx);

    if (withFree.length > 0 && withFree[0]!.idx !== 0) {
      this.logger.info(
        `[slot-router] Spreading ${firstInfo.modelKey}: ${firstInfo.baseURL} busy=${firstLoad.busy}/${firstLoad.total} → ${withFree[0]!.baseURL} busy=${withFree[0]!.load.busy}/${withFree[0]!.load.total}`,
      );
    } else if (
      withFree.length === 0 &&
      saturated.length > 0 &&
      tailNonLlama.length > 0
    ) {
      this.logger.info(
        `[slot-router] All direct llama-server slots saturated for ${firstInfo.modelKey}; overflowing to fallback`,
      );
    }

    return [
      ...withFree.map((p) => p.candidate),
      ...tailNonLlama,
      ...saturated.map((p) => p.candidate),
    ];
  }

  async orderedCandidates(
    role: string,
    targets: RoleTarget[],
    defaultTimeoutMs: number,
  ): Promise<RoleTarget[]> {
    const healthy = targets.filter(
      (t) => !this.circuitBreaker.isOpen(circuitKey(role, t)),
    );
    return this.prioritizeByLlamaSlotAvailability(
      healthy.length > 0 ? healthy : targets,
      (t) => {
        try {
          return this.resolveEndpoint(t, defaultTimeoutMs);
        } catch {
          return null;
        }
      },
    );
  }

  async runEntries<T>(
    entries: Array<{ role: string; target: RoleTarget }>,
    defaultTimeoutMs: number,
    executor: (ctx: {
      role: string;
      target: RoleTarget;
      endpoint: ResolvedGatewayEndpoint;
      fetchFn: FetchLike;
    }) => Promise<T>,
    onError?: (entry: { role: string; target: RoleTarget }, err: unknown) => void,
  ): Promise<T | null> {
    for (const entry of entries) {
      const cKey = circuitKey(entry.role, entry.target);

      try {
        const endpoint = this.resolveEndpoint(entry.target, defaultTimeoutMs);
        if (!endpoint) continue;

        const result = await executor({
          role: entry.role,
          target: entry.target,
          endpoint,
          fetchFn: this.fetchFn,
        });
        this.circuitBreaker.recordSuccess(cKey);
        return result;
      } catch (err) {
        this.circuitBreaker.recordFailure(cKey, err);
        if (onError) {
          onError(entry, err);
        } else {
          this.logger.warn(
            `Role "${entry.role}" target "${entry.target.modelKey}" failed (fail-open):`,
            err instanceof Error ? err.message : err,
          );
        }
      }
    }

    return null;
  }
}

export function resolveSlotRunner(
  runnerOrContext: ModelSlotRunner | ModelSlotRunnerContext,
): ModelSlotRunner {
  return runnerOrContext instanceof ModelSlotRunner
    ? runnerOrContext
    : new ModelSlotRunner(runnerOrContext);
}
