/**
 * Role catalogue and saved-slot resolution for `@agent-fabric/core/ai`.
 *
 * Services declare a catalogue of model roles (`key`, `name`, `category`,
 * `description`, `defaultFailOpen`, `placeholder`). Each role resolves to a
 * {@link RoleSlot} with ordered targets (`provider::model, model`), where a
 * saved slot from the settings manager overrides `AF_<SERVICE>_ROLE_<ROLE>` in
 * the environment, and {@link resolveRole} feeds the ordered targets into
 * {@link createFallbackLLM} (with optional fail-open to the service's default
 * model).
 */

import { getEnvOrFile } from '../config/env.js';
import type { ChatModel } from './client.js';
import { createFallbackLLM, type FallbackLlmOptions, type FallbackTarget } from './fallback.js';
import { parseRoleTargets, roleEnvVar, serviceEnvPrefix } from './roles.js';

const ROLE_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;

export interface RoleSlotTarget {
  providerId?: string;
  modelKey: string;
  timeoutMs?: number;
}

export interface RoleSlot {
  enabled: boolean;
  targets: RoleSlotTarget[];
  failOpen: boolean;
  error?: string;
}

export interface RoleCatalogueEntry<Key extends string = string> {
  key: Key;
  name: string;
  category: string;
  description: string;
  defaultFailOpen?: boolean;
  placeholder?: string;
}

/** Where a slot's value comes from. */
export type RoleSlotSource = 'saved' | 'environment' | 'default';

/** Minimal persistence contract compatible with `ConfigManager`. */
export interface RoleSettingsStore {
  get(key: string): string | undefined;
  set?(key: string, value: string): Promise<void> | void;
  delete?(key: string): Promise<void> | void;
}

export interface ResolveRoleOptions<Key extends string = string> {
  createModel?: (target: RoleSlotTarget, role: Key) => ChatModel | undefined;
  defaultModel?: ChatModel | (() => ChatModel | undefined);
  fallbackOptions?: Omit<FallbackLlmOptions, 'targets' | 'fallbackLlm'>;
}

export interface DefineRoleCatalogueOptions<Key extends string = string> {
  env?: NodeJS.ProcessEnv;
  settings?: RoleSettingsStore;
  settingKey?: (role: Key) => string;
  createModel?: (target: RoleSlotTarget, role: Key) => ChatModel | undefined;
  defaultModel?: ChatModel | (() => ChatModel | undefined);
  fallbackOptions?: Omit<FallbackLlmOptions, 'targets' | 'fallbackLlm'>;
}

export interface RoleCatalogue<Key extends string = string> {
  readonly service: string;
  readonly definitions: readonly RoleCatalogueEntry<Key>[];
  envVar(key: Key): string;
  settingKey(key: Key): string;
  getDefinition(key: Key): RoleCatalogueEntry<Key>;
  getSlot(key: Key): RoleSlot;
  getAllSlots(): Record<Key, RoleSlot>;
  /** Source of the value {@link getSlot} returns for `key`. */
  getSlotSource(key: Key): RoleSlotSource;
  saveSlot(key: Key, slot: Partial<RoleSlot>): Promise<void>;
  clearSlot(key: Key): Promise<void>;
  invalidate(key?: Key): void;
  resolveRole(key: Key, resolveOptions?: ResolveRoleOptions<Key>): ChatModel | undefined;
}

function normalizeTarget(target: RoleSlotTarget): RoleSlotTarget | undefined {
  const modelKey = typeof target.modelKey === 'string' ? target.modelKey.trim() : '';
  if (!modelKey) return undefined;
  const providerId = typeof target.providerId === 'string' ? target.providerId.trim() : '';
  const out: RoleSlotTarget = providerId ? { providerId, modelKey } : { modelKey };
  if (typeof target.timeoutMs === 'number' && Number.isFinite(target.timeoutMs) && target.timeoutMs > 0) {
    out.timeoutMs = target.timeoutMs;
  }
  return out;
}

function normalizeTargets(targets: readonly RoleSlotTarget[]): RoleSlotTarget[] {
  const normalized: RoleSlotTarget[] = [];
  for (const target of targets) {
    const item = normalizeTarget(target);
    if (item) normalized.push(item);
  }
  return normalized;
}

/** Parses `'provider::model, model'` into ordered {@link RoleSlotTarget} entries. */
export function parseTargets(raw?: string): RoleSlotTarget[] {
  return parseRoleTargets(raw);
}

/** Formats ordered {@link RoleSlotTarget} entries back into `'provider::model, model'`. */
export function formatTargets(targets: readonly RoleSlotTarget[]): string {
  return normalizeTargets(targets)
    .map((target) => {
      if (target.providerId?.includes(',') || target.modelKey.includes(',')) {
        throw new Error('Role target providerId and modelKey cannot contain commas');
      }
      if (target.providerId) return `${target.providerId}::${target.modelKey}`;
      return target.modelKey.includes('::') ? `::${target.modelKey}` : target.modelKey;
    })
    .join(', ');
}

function invalidSavedSlot(defaultFailOpen: boolean, settingKey: string): RoleSlot {
  console.warn(`Invalid saved role setting for "${settingKey}"; role disabled`);
  return {
    enabled: false,
    targets: [],
    failOpen: defaultFailOpen,
    error: `Saved role setting for "${settingKey}" could not be read; role is disabled.`,
  };
}

function parseSavedSlot(raw: unknown, defaultFailOpen: boolean, settingKey: string): RoleSlot {
  if (typeof raw !== 'string') {
    return invalidSavedSlot(defaultFailOpen, settingKey);
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as Partial<RoleSlot> | null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const saved: unknown = parsed.targets;
        const entries: unknown[] = Array.isArray(saved) ? saved : [];
        const targets = normalizeTargets(
          entries.filter((entry) => entry !== null) as RoleSlotTarget[],
        );
        const slot: RoleSlot = {
          enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
          targets,
          failOpen: typeof parsed.failOpen === 'boolean' ? parsed.failOpen : defaultFailOpen,
        };
        // No `targets` and an empty list mean "no model"; anything else without a usable entry is damaged.
        const unreadable =
          saved !== undefined && targets.length === 0 && !(Array.isArray(saved) && saved.length === 0);
        if (unreadable) {
          console.warn(`Invalid targets in saved role setting "${settingKey}"; no target used`);
          slot.error = `Targets of saved role setting "${settingKey}" could not be read.`;
          // A list holding null has always disabled the role.
          if (entries.includes(null)) slot.enabled = false;
        }
        return slot;
      }
    } catch {
      // Fall through to invalidSavedSlot below.
    }
    return invalidSavedSlot(defaultFailOpen, settingKey);
  }
  try {
    JSON.parse(trimmed);
    // Valid JSON primitives (numbers, booleans, null, quoted strings) are not valid role settings.
    return invalidSavedSlot(defaultFailOpen, settingKey);
  } catch {
    // Not JSON — treat as plain old bare target text ('provider::model, model').
  }
  const targets = parseTargets(trimmed);
  if (targets.length === 0) {
    return invalidSavedSlot(defaultFailOpen, settingKey);
  }
  return {
    enabled: true,
    targets,
    failOpen: defaultFailOpen,
  };
}

function raceWithAbortAndTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  onTimeout: () => Error,
): Promise<T> {
  if (callerSignal?.aborted) {
    return Promise.reject(callerSignal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(callerSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(onTimeout());
    }, timeoutMs);
    callerSignal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

function withTargetTimeout(model: ChatModel, timeoutMs?: number): ChatModel {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return model;
  return {
    model: model.model,
    async complete(req) {
      const effectiveMs = req.timeoutMs ?? timeoutMs;
      const timeoutSig = AbortSignal.timeout(effectiveMs);
      const signal = req.signal ? AbortSignal.any([req.signal, timeoutSig]) : timeoutSig;
      return raceWithAbortAndTimeout(
        model.complete({ ...req, timeoutMs: effectiveMs, signal }),
        effectiveMs,
        req.signal,
        () => new DOMException(`Target timed out after ${effectiveMs}ms`, 'TimeoutError'),
      );
    },
    ...(model.stream
      ? {
          async *stream(req) {
            const effectiveMs = req.timeoutMs ?? timeoutMs;
            const controller = new AbortController();
            const signal = req.signal
              ? AbortSignal.any([req.signal, controller.signal])
              : controller.signal;
            const { timeoutMs: _omittedTimeout, ...restReq } = req;
            const iterable = model.stream!({ ...restReq, signal });
            const iterator = iterable[Symbol.asyncIterator]();
            try {
              for (;;) {
                req.signal?.throwIfAborted();
                const step = await raceWithAbortAndTimeout(
                  iterator.next(),
                  effectiveMs,
                  req.signal,
                  () => {
                    const err = new DOMException(`Target timed out after ${effectiveMs}ms`, 'TimeoutError');
                    controller.abort(err);
                    return err;
                  },
                );
                if (step.done) break;
                yield step.value;
              }
            } finally {
              if (!controller.signal.aborted) controller.abort();
              void Promise.resolve(iterator.return?.()).catch(() => {});
            }
          },
        }
      : {}),
  };
}

function resolveDefaultModel(
  defaultModel: ChatModel | (() => ChatModel | undefined) | undefined,
): ChatModel | undefined {
  return typeof defaultModel === 'function' ? defaultModel() : defaultModel;
}

/**
 * Declares a service's role catalogue with saved-setting overrides,
 * `AF_<SERVICE>_ROLE_<ROLE>` env fallback, and `FallbackLLM` resolution.
 */
export function defineRoleCatalogue<Key extends string>(
  service: string,
  definitions: readonly RoleCatalogueEntry<Key>[],
  options: DefineRoleCatalogueOptions<Key> = {},
): RoleCatalogue<Key> {
  if (!service || service.trim() === '') throw new Error('service name is required');
  serviceEnvPrefix(service);
  if (definitions.length === 0) {
    throw new Error(`Service ${JSON.stringify(service)} must declare at least one role`);
  }

  const env = options.env ?? process.env;
  const customSettingKey = options.settingKey;
  const getSettingKey = customSettingKey ?? ((role: Key) => `ai.roles.${role}`);

  const byKey = new Map<Key, RoleCatalogueEntry<Key>>();
  const clonedDefinitions: RoleCatalogueEntry<Key>[] = [];
  for (const entry of definitions) {
    if (!ROLE_KEY_PATTERN.test(entry.key)) {
      throw new Error(`Invalid role key ${JSON.stringify(entry.key)}`);
    }
    if (byKey.has(entry.key)) {
      throw new Error(`Duplicate role ${JSON.stringify(entry.key)} for service ${JSON.stringify(service)}`);
    }
    const copy: RoleCatalogueEntry<Key> = { ...entry };
    byKey.set(entry.key, copy);
    clonedDefinitions.push(copy);
  }

  const requireEntry = (key: Key): RoleCatalogueEntry<Key> => {
    const entry = byKey.get(key);
    if (!entry) {
      throw new Error(`Unknown role ${JSON.stringify(key)} for service ${JSON.stringify(service)}`);
    }
    return entry;
  };

  const readSavedRaw = (key: Key): string | undefined => {
    if (!options.settings) return undefined;
    const saved: unknown = options.settings.get(getSettingKey(key));
    // An empty text means "not set": a settings schema may use it as its default.
    if (typeof saved === 'string' && saved.trim() === '') return undefined;
    return saved as string | undefined;
  };

  const resolvedCache = new Map<Key, { signature: string; model: ChatModel | undefined }>();

  return {
    service,
    definitions: Object.freeze(clonedDefinitions),
    envVar: (key: Key) => {
      requireEntry(key);
      return roleEnvVar(service, key);
    },
    settingKey: (key: Key) => {
      requireEntry(key);
      return getSettingKey(key);
    },
    getDefinition: (key: Key) => requireEntry(key),
    getSlot(key: Key): RoleSlot {
      const entry = requireEntry(key);
      const defaultFailOpen = Boolean(entry.defaultFailOpen);

      const savedRaw = readSavedRaw(key);
      if (savedRaw !== undefined) {
        return parseSavedSlot(savedRaw, defaultFailOpen, getSettingKey(key));
      }

      const envRaw = getEnvOrFile(roleEnvVar(service, key), env);
      if (envRaw !== undefined && envRaw.trim() !== '') {
        return {
          enabled: true,
          targets: parseTargets(envRaw),
          failOpen: defaultFailOpen,
        };
      }

      return {
        enabled: true,
        targets: [],
        failOpen: defaultFailOpen,
      };
    },
    getAllSlots(): Record<Key, RoleSlot> {
      const out = {} as Record<Key, RoleSlot>;
      for (const entry of clonedDefinitions) {
        out[entry.key] = this.getSlot(entry.key);
      }
      return out;
    },
    getSlotSource(key: Key): RoleSlotSource {
      requireEntry(key);
      if (readSavedRaw(key) !== undefined) return 'saved';
      return getEnvOrFile(roleEnvVar(service, key), env)?.trim() ? 'environment' : 'default';
    },
    async saveSlot(key: Key, slot: Partial<RoleSlot>): Promise<void> {
      const entry = requireEntry(key);
      if (!options.settings?.set) {
        throw new Error('Cannot save role slot: settings store does not implement set()');
      }
      const current = this.getSlot(key);
      const next: RoleSlot = {
        enabled: typeof slot.enabled === 'boolean' ? slot.enabled : current.enabled,
        targets: slot.targets !== undefined ? normalizeTargets(slot.targets) : current.targets,
        failOpen: typeof slot.failOpen === 'boolean' ? slot.failOpen : (current.failOpen ?? Boolean(entry.defaultFailOpen)),
      };
      resolvedCache.delete(key);
      await options.settings.set(getSettingKey(key), JSON.stringify(next));
    },
    async clearSlot(key: Key): Promise<void> {
      requireEntry(key);
      if (!options.settings?.delete) {
        throw new Error('Cannot clear role slot: settings store does not implement delete()');
      }
      resolvedCache.delete(key);
      await options.settings.delete(getSettingKey(key));
    },
    invalidate(key?: Key): void {
      if (key !== undefined) {
        requireEntry(key);
        resolvedCache.delete(key);
      } else {
        resolvedCache.clear();
      }
    },
    resolveRole(key: Key, resolveOptions?: ResolveRoleOptions<Key>): ChatModel | undefined {
      const slot = this.getSlot(key);
      const useCache = resolveOptions === undefined;
      const signature = JSON.stringify(slot);
      if (useCache) {
        const cached = resolvedCache.get(key);
        if (cached && cached.signature === signature) return cached.model;
      }

      let hadSkipped = false;
      const build = (): ChatModel | undefined => {
        if (!slot.enabled) return undefined;

        const defaultModel = resolveDefaultModel(resolveOptions?.defaultModel ?? options.defaultModel);
        if (slot.targets.length === 0) {
          return slot.failOpen ? defaultModel : undefined;
        }

        const createModel = resolveOptions?.createModel ?? options.createModel;
        if (!createModel) {
          throw new Error(`Cannot resolve role ${JSON.stringify(key)} for service ${JSON.stringify(service)} without createModel`);
        }

        const fallbackTargets: FallbackTarget[] = [];
        let lastCreateError: unknown;
        for (const target of slot.targets) {
          try {
            const model = createModel(target, key);
            if (model) {
              fallbackTargets.push({
                name: target.providerId ? `${target.providerId}::${target.modelKey}` : target.modelKey,
                model: withTargetTimeout(model, target.timeoutMs),
              });
            } else {
              hadSkipped = true;
            }
          } catch (err) {
            hadSkipped = true;
            lastCreateError = err;
            console.warn(
              `Skipping target for role ${JSON.stringify(key)}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        if (fallbackTargets.length === 0) {
          if (slot.failOpen) return defaultModel;
          if (lastCreateError !== undefined) {
            throw new Error(
              `No targets could be created for role ${JSON.stringify(key)}: ${
                lastCreateError instanceof Error ? lastCreateError.message : String(lastCreateError)
              }`,
            );
          }
          return undefined;
        }

        return createFallbackLLM({
          ...options.fallbackOptions,
          ...resolveOptions?.fallbackOptions,
          targets: fallbackTargets,
          fallbackLlm: slot.failOpen ? defaultModel : undefined,
        });
      };

      const built = build();
      if (useCache && !hadSkipped && built !== undefined) {
        resolvedCache.set(key, { signature, model: built });
      }
      return built;
    },
  };
}
