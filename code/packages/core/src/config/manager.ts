import { isPlainObject } from '../auth/util.js';
import { PUBLIC_ERROR_SYMBOL } from '../ops/publicErrorMark.js';
import { getEnvBool, getEnvOrFile, getSettingEnvValue } from './env.js';
import {
  ENCRYPTED_PREFIX,
  ENCRYPTED_V2_PREFIX,
  decryptSecret,
  decryptSecretsInObject,
  encryptSecret,
  isEncryptedSecret,
  type EncryptionOptions,
} from './crypto.js';
import type { SettingsSchema } from './schema.js';
import { redactDbError } from '../db/errors.js';

/**
 * Runtime configuration manager.
 *
 * Hydrates `app_config` rows from the database, keeps an in-process cache,
 * encrypts values flagged as secret, redacts secrets for UI/API responses, and
 * (optionally) broadcasts `config:invalidate` over Redis so sibling replicas
 * reload their caches. When `INFRA_CONFIG_LOCKED` is truthy, runtime mutation is
 * rejected because configuration is owned by the deployment.
 */

export const REDACTED = '********';
export const CONFIG_INVALIDATE_CHANNEL = 'config:invalidate';
/** Keys core's built-in agents store themselves; a service does not declare them. */
const CORE_OWNED_KEY = /^agent\.(?:builtin\.[A-Za-z0-9][A-Za-z0-9._-]*|decisions\.retentionDays)$/;
const RELOAD_RETRY_BASE_MS = 1000;
const RELOAD_RETRY_MAX_MS = 60_000;

export interface ConfigRow {
  key: string;
  value: string;
  isSecret?: boolean;
  updatedAt?: Date | string | null;
}

/** Minimal persistence contract; adapters for pg/SQLite live with the caller. */
export interface ConfigStore {
  loadAll(): Promise<ConfigRow[]>;
  upsert(row: ConfigRow): Promise<void>;
  remove(key: string): Promise<void>;
  /**
   * Atomically writes `row` only if the current stored value equals
   * `expectedStoredValue` (or if the row does not exist when `null`).
   */
  compareAndSet?(row: ConfigRow, expectedStoredValue: string | null): Promise<boolean>;
}

/** Pub/sub invalidation hook (e.g. from `createConfigInvalidation(redis, subscriber)`). */
export interface RedisInvalidationHook {
  publish(channel: string, message: string): Promise<unknown> | unknown;
  subscribe(channel: string, handler: (message: string) => void): Promise<unknown> | unknown;
}

export interface ConfigManagerOptions {
  store?: ConfigStore;
  redis?: RedisInvalidationHook;
  env?: NodeJS.ProcessEnv;
  encryption?: EncryptionOptions;
  schema?: SettingsSchema;
  invalidationChannel?: string;
}

export interface SetConfigOptions {
  secret?: boolean;
  /** Must be `true` to clear `isSecret` on an existing secret row. */
  declassify?: boolean;
}

export interface SetDocumentOptions {
  /** Encrypt all string leaves inside the document. */
  secret?: boolean;
  /** Dot-separated paths (e.g. `['apiKey', 'auth.token']`) inside the document to encrypt individually. */
  secretPaths?: Iterable<string>;
  /** Must be `true` to clear `isSecret` on an existing secret row. */
  declassify?: boolean;
}

export class ConfigLockedError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status = 409 as const;
  readonly code = 'config_locked' as const;
  constructor() {
    super('Configuration is locked by INFRA_CONFIG_LOCKED; runtime changes are not permitted');
    this.name = 'ConfigLockedError';
  }
}

export class ConfigConflictError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status = 409 as const;
  readonly code = 'config_conflict' as const;
  readonly key: string;
  constructor(key: string) {
    super(`Configuration key "${key}" has changed since it was read`);
    this.name = 'ConfigConflictError';
    this.key = key;
  }
}

function findMatchingArrayItem(
  existingArr: unknown[] | undefined,
  item: Record<string, unknown>,
): unknown {
  if (!existingArr) return undefined;
  for (const keyName of ['id', 'key', 'name'] as const) {
    const marker = item[keyName];
    if (marker !== undefined && marker !== null && marker !== '') {
      return existingArr.find(
        (candidate) => isPlainObject(candidate) && candidate[keyName] === marker,
      );
    }
  }
  return undefined;
}

function encryptDocumentLeaves(
  value: unknown,
  existingValue: unknown,
  secretPaths: ReadonlySet<string>,
  encryptAll: boolean,
  encryption: EncryptionOptions,
  path = '',
  resolveOnly = false,
): unknown {
  if (typeof value === 'string') {
    const isSecretField = encryptAll || (path !== '' && secretPaths.has(path));
    if (!isSecretField) return value;
    if (value === REDACTED) {
      if (typeof existingValue === 'string' && existingValue !== '') {
        if (resolveOnly) return existingValue;
        return !isEncryptedSecret(existingValue)
          ? encryptSecret(existingValue, encryption)
          : existingValue;
      }
      throw new Error(
        `Cannot preserve redacted secret for "${path || 'document'}" without an existing value`,
      );
    }
    if (resolveOnly) return value;
    return value !== '' && !isEncryptedSecret(value) ? encryptSecret(value, encryption) : value;
  }

  if (Array.isArray(value)) {
    const existingArr = Array.isArray(existingValue) ? existingValue : undefined;
    return value.map((item) => {
      const priorItem = isPlainObject(item)
        ? findMatchingArrayItem(existingArr, item)
        : undefined;
      return encryptDocumentLeaves(
        item,
        priorItem,
        secretPaths,
        encryptAll,
        encryption,
        path,
        resolveOnly,
      );
    });
  }

  if (isPlainObject(value)) {
    const existingObj = isPlainObject(existingValue) ? existingValue : undefined;
    const out: Record<string, unknown> = {};
    for (const [k, item] of Object.entries(value)) {
      const childPath = path ? `${path}.${k}` : k;
      const encrypted = encryptDocumentLeaves(
        item,
        existingObj?.[k],
        secretPaths,
        encryptAll,
        encryption,
        childPath,
        resolveOnly,
      );
      if (encrypted !== undefined) {
        out[k] = encrypted;
      }
    }
    return out;
  }

  return value;
}

export function redactDocumentLeaves(
  value: unknown,
  secretPaths: ReadonlySet<string> = new Set(),
  path = '',
): unknown {
  if (typeof value === 'string') {
    if (value === '') return '';
    if ((path !== '' && secretPaths.has(path)) || isEncryptedSecret(value)) {
      return REDACTED;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDocumentLeaves(item, secretPaths, path));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, item] of Object.entries(value)) {
      const childPath = path ? `${path}.${k}` : k;
      out[k] = redactDocumentLeaves(item, secretPaths, childPath);
    }
    return out;
  }
  return value;
}

function validateValueForSchemaType(
  key: string,
  value: string,
  type: string,
  options?: readonly string[],
): void {
  const trimmed = value.trim();
  switch (type) {
    case 'string':
      return;
    case 'int':
      if (!/^-?\d+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
        throw new Error(`Invalid value for setting "${key}" of type "int"`);
      }
      return;
    case 'number':
      if (trimmed === '' || !Number.isFinite(Number(trimmed))) {
        throw new Error(`Invalid value for setting "${key}" of type "number"`);
      }
      return;
    case 'boolean':
      if (!['1', '0', 'true', 'false', 'yes', 'no', 'on', 'off'].includes(trimmed.toLowerCase())) {
        throw new Error(`Invalid value for setting "${key}" of type "boolean"`);
      }
      return;
    case 'json':
      try {
        JSON.parse(value);
      } catch {
        throw new Error(`Invalid value for setting "${key}" of type "json"`);
      }
      return;
    case 'choice':
      if (!options?.includes(value)) {
        throw new Error(`Invalid value for setting "${key}" of type "choice"`);
      }
      return;
    default:
      return;
  }
}

export class ConfigManager {
  private readonly store: ConfigStore | undefined;
  private readonly redis: RedisInvalidationHook | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly encryption: EncryptionOptions;
  private readonly schema: SettingsSchema | undefined;
  private readonly invalidationChannel: string;
  private readonly cache = new Map<string, ConfigRow>();
  private readonly listeners = new Set<() => void>();
  private loaded = false;
  private reloadOwed = false;
  private reloadPromise: Promise<void> | null = null;
  private reloadPending = false;
  private writeVersion = 0;
  private subscribed = false;
  private subscribeGeneration = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryAttempt = 0;
  private activeBackgroundReload: Promise<void> | null = null;
  private unsubscribeRedis: (() => void) | undefined;

  constructor(options: ConfigManagerOptions = {}) {
    this.store = options.store;
    this.redis = options.redis;
    this.env = options.env ?? process.env;
    this.schema = options.schema;
    this.invalidationChannel = options.invalidationChannel ?? CONFIG_INVALIDATE_CHANNEL;
    this.encryption = {
      ...options.encryption,
      env: options.encryption?.env ?? this.env,
    };
  }

  /** True when the deployment has locked runtime configuration. */
  get isLocked(): boolean {
    return getEnvBool('INFRA_CONFIG_LOCKED', false, this.env);
  }

  /** Loads all rows from the store into the cache. No-op without a store. */
  async load(): Promise<void> {
    if (!this.store) {
      this.loaded = true;
      return;
    }
    if (this.reloadPromise) {
      return this.reloadPromise;
    }
    return this.performLoad();
  }

  async ensureLoaded(): Promise<void> {
    if (!this.loaded) await this.load();
  }

  /** Raw stored value (still encrypted when the row is a secret). */
  getRaw(key: string): string | undefined {
    this.assertKnownKey(key);
    return this.cache.get(key)?.value;
  }

  /** Decrypted value for server-side use. */
  get(key: string): string | undefined {
    this.assertKnownKey(key);
    const row = this.cache.get(key);
    if (row) return this.decryptRow(row);
    return this.getSchemaFallbackString(key);
  }

  /** Waits for any in-flight reload (or initial load) and returns the fresh value. */
  async getFresh(key: string): Promise<string | undefined> {
    this.assertKnownKey(key);
    await this.waitForReloadOrLoad();
    return this.get(key);
  }

  getBool(key: string, fallback = false): boolean {
    this.assertKnownKey(key);
    const value = this.get(key);
    if (value === undefined) return fallback;
    return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
  }

  getInt(key: string, fallback: number): number {
    this.assertKnownKey(key);
    const value = this.get(key);
    if (value === undefined) return fallback;
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  /** Reads a nested JSON document, decrypting any encrypted secret leaves inside. */
  getDocument<T extends Record<string, unknown> = Record<string, unknown>>(key: string): T | undefined {
    this.assertKnownKey(key);
    const row = this.cache.get(key);
    if (!row) {
      if (!this.schema) return undefined;
      const envName = this.schema.getEnvName(key);
      const envVal = envName ? getEnvOrFile(envName, this.env) : undefined;
      if (envName && envVal !== undefined) {
        const parsed = JSON.parse(envVal) as unknown;
        if (!isPlainObject(parsed)) {
          throw new Error(`Setting "${key}" from env "${envName}" is not a JSON object document`);
        }
        return decryptSecretsInObject(parsed, this.encryption) as T;
      }
      const def = this.schema.getDefault(key);
      if (isPlainObject(def)) {
        return structuredClone(def) as T;
      }
      return undefined;
    }

    const raw = this.decryptRow(row);
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainObject(parsed)) {
      throw new Error(`Setting "${key}" is not a JSON object document`);
    }
    return decryptSecretsInObject(parsed, this.encryption) as T;
  }

  /** Waits for any in-flight reload (or initial load) and returns the fresh document. */
  async getFreshDocument<T extends Record<string, unknown> = Record<string, unknown>>(
    key: string,
  ): Promise<T | undefined> {
    this.assertKnownKey(key);
    await this.waitForReloadOrLoad();
    return this.getDocument<T>(key);
  }

  isSecret(key: string): boolean {
    this.assertKnownKey(key);
    return this.cache.get(key)?.isSecret === true || this.schema?.isSecret(key) === true;
  }

  /** Secret-redacted snapshot safe to return from HTTP handlers. */
  toPublicObject(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, row] of this.cache) {
      out[key] = this.toPublicValue(row);
    }
    return out;
  }

  /** Redacted snapshot including metadata for admin UIs. */
  toPublicEntries(): Array<{ key: string; value: string; isSecret: boolean; updatedAt: string | null }> {
    return [...this.cache.values()].map((row) => ({
      key: row.key,
      value: this.toPublicValue(row),
      isSecret: row.isSecret === true || this.schema?.isSecret(row.key) === true,
      updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
    }));
  }

  /** Sets a value, preserving secret state unless explicitly changed. */
  async set(key: string, value: string, options: SetConfigOptions = {}): Promise<void> {
    this.assertUnlocked();
    this.assertKnownKey(key);

    const fieldDef = this.schema?.get(key);
    if (fieldDef?.type === 'document') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        throw new Error(`Setting "${key}" is a document setting; use setDocument()`);
      }
      if (!isPlainObject(parsed)) {
        throw new Error(`Setting "${key}" is a document setting; use setDocument()`);
      }
      return this.setDocument(key, parsed, options);
    }

    // Read the authoritative row from the store when backed by one so that
    // empty/invalidated caches or concurrent secret promotions are respected.
    const existing = this.store
      ? (await this.store.loadAll()).find((r) => r.key === key)
      : this.cache.get(key);
    const schemaSecret = this.schema?.isSecret(key) === true;
    const wasSecret = existing?.isSecret === true || schemaSecret;

    if (wasSecret && options.secret === false && options.declassify !== true) {
      throw new Error(`Cannot clear secret flag on "${key}" without { declassify: true }`);
    }

    const isSecret = options.secret ?? wasSecret;

    if (value === REDACTED && (!existing || isSecret === (existing.isSecret === true))) {
      return;
    }

    // When REDACTED is passed alongside a secret-state change, preserve the
    // existing value instead of storing the redaction sentinel.
    const resolvedValue = value === REDACTED ? this.decryptRow(existing!) : value;
    if (fieldDef) {
      validateValueForSchemaType(key, resolvedValue, fieldDef.type, fieldDef.options);
    }
    const stored = isSecret && !isEncryptedSecret(resolvedValue)
      ? encryptSecret(resolvedValue, this.encryption)
      : resolvedValue;
    const row: ConfigRow = { key, value: stored, isSecret, updatedAt: new Date() };
    // Only publish the new value once it is durable: a failed write must not
    // leave the in-process cache ahead of the store.
    this.writeVersion += 1;
    if (this.store) await this.store.upsert(row);
    this.writeVersion += 1;
    this.cache.set(key, row);
    await this.publishInvalidation();
    this.emit();
  }

  /**
   * Sets `key` atomically only if its current authoritative value (or non-secret
   * `updatedAt` mark for secret rows) matches `expectedBefore`; otherwise throws
   * {@link ConfigConflictError} (HTTP 409).
   */
  async setIfUnchanged(
    key: string,
    expectedBefore: string | undefined,
    nextValue: string,
    options: SetConfigOptions = {},
  ): Promise<void> {
    this.assertUnlocked();
    this.assertKnownKey(key);
    if (!this.store?.compareAndSet) {
      throw new Error('ConfigStore does not support atomic compareAndSet for setIfUnchanged');
    }

    const fieldDef = this.schema?.get(key);
    if (fieldDef?.type === 'document') {
      throw new Error(`Setting "${key}" is a document setting; use setDocument()`);
    }

    const existing = (await this.store.loadAll()).find((r) => r.key === key);
    const schemaSecret = this.schema?.isSecret(key) === true;
    const wasSecret = existing?.isSecret === true || schemaSecret;

    if (wasSecret && options.secret === false && options.declassify !== true) {
      throw new Error(`Cannot clear secret flag on "${key}" without { declassify: true }`);
    }

    if (wasSecret) {
      const currentMark = existing
        ? (existing.updatedAt ? new Date(existing.updatedAt).toISOString() : '')
        : undefined;
      if (currentMark !== expectedBefore) {
        throw new ConfigConflictError(key);
      }
    } else {
      const current = existing ? this.decryptRow(existing) : undefined;
      if (current !== expectedBefore) {
        throw new ConfigConflictError(key);
      }
    }

    const isSecret = options.secret ?? wasSecret;
    if (nextValue === REDACTED && (!existing || isSecret === (existing.isSecret === true))) {
      return;
    }

    const resolvedValue = nextValue === REDACTED ? this.decryptRow(existing!) : nextValue;
    if (fieldDef) {
      validateValueForSchemaType(key, resolvedValue, fieldDef.type, fieldDef.options);
    }
    const stored =
      isSecret && !isEncryptedSecret(resolvedValue)
        ? encryptSecret(resolvedValue, this.encryption)
        : resolvedValue;
    const row: ConfigRow = { key, value: stored, isSecret, updatedAt: new Date() };

    this.writeVersion += 1;
    const applied = await this.store.compareAndSet(row, existing ? existing.value : null);
    this.writeVersion += 1;
    if (!applied) {
      throw new ConfigConflictError(key);
    }
    this.cache.set(key, row);
    await this.publishInvalidation();
    this.emit();
  }

  /**
   * Stores a nested JSON document as a single row for `key`, encrypting any
   * secret fields inside individually.
   */
  async setDocument(
    key: string,
    doc: Record<string, unknown>,
    options: SetDocumentOptions = {},
  ): Promise<void> {
    this.assertUnlocked();
    this.assertKnownKey(key);
    if (!isPlainObject(doc)) {
      throw new Error(`Setting "${key}" document must be a plain object`);
    }

    const existing = this.store
      ? (await this.store.loadAll()).find((r) => r.key === key)
      : this.cache.get(key);
    const schemaSecret = this.schema?.isSecret(key) === true;
    const wasSecret = existing?.isSecret === true || schemaSecret;

    if (wasSecret && options.secret === false && options.declassify !== true) {
      throw new Error(`Cannot clear secret flag on "${key}" without { declassify: true }`);
    }

    let existingDoc: Record<string, unknown> | undefined;
    if (existing) {
      const parsed = JSON.parse(this.decryptRow(existing)) as unknown;
      if (isPlainObject(parsed)) {
        existingDoc = decryptSecretsInObject(parsed, this.encryption);
      }
    }

    const secretPaths = new Set<string>(options.secretPaths ?? this.schema?.getSecretPaths(key) ?? []);
    const rowIsSecret =
      options.declassify === true && options.secret === false
        ? false
        : (options.secret ?? (existing?.isSecret === true || (schemaSecret && secretPaths.size === 0)));
    const encryptedDoc = encryptDocumentLeaves(
      doc,
      existingDoc,
      secretPaths,
      rowIsSecret || (schemaSecret && secretPaths.size === 0),
      this.encryption,
      '',
      rowIsSecret,
    );
    const serialized = JSON.stringify(encryptedDoc);
    const storedValue = rowIsSecret ? encryptSecret(serialized, this.encryption) : serialized;

    const row: ConfigRow = {
      key,
      value: storedValue,
      isSecret: rowIsSecret,
      updatedAt: new Date(),
    };

    this.writeVersion += 1;
    if (this.store) await this.store.upsert(row);
    this.writeVersion += 1;
    this.cache.set(key, row);
    await this.publishInvalidation();
    this.emit();
  }

  async delete(key: string): Promise<void> {
    this.assertUnlocked();
    this.assertKnownKey(key);
    this.writeVersion += 1;
    if (this.store) await this.store.remove(key);
    this.writeVersion += 1;
    this.cache.delete(key);
    await this.publishInvalidation();
    this.emit();
  }

  /** Registers a callback fired whenever the local cache changes. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Reloads from the backing store while keeping old cached values readable
   * until the reload finishes. Without a store, clears the in-memory cache.
   */
  async invalidate(): Promise<void> {
    if (!this.store) {
      this.cache.clear();
      this.loaded = false;
      this.emit();
      return;
    }
    this.reloadOwed = true;
    if (this.reloadPromise) {
      this.reloadPending = true;
      return this.reloadPromise;
    }
    return this.performLoad();
  }

  /** Subscribes to Redis invalidation so replica caches stay coherent. */
  async subscribe(): Promise<void> {
    if (!this.redis || this.subscribed) return;
    const generation = ++this.subscribeGeneration;
    this.subscribed = true;
    try {
      const unsub = await this.redis.subscribe(this.invalidationChannel, () => {
        this.triggerBackgroundReload(generation);
      });
      if (!this.subscribed || this.subscribeGeneration !== generation) {
        if (typeof unsub === 'function') (unsub as () => void)();
        return;
      }
      if (typeof unsub === 'function') {
        this.unsubscribeRedis = unsub as () => void;
      }
    } catch (err) {
      if (this.subscribeGeneration === generation) {
        this.subscribed = false;
      }
      throw err;
    }
  }

  /** Unsubscribes from Redis invalidation if currently subscribed. */
  unsubscribe(): void {
    this.subscribed = false;
    this.subscribeGeneration += 1;
    this.clearRetryTimer();
    this.retryAttempt = 0;
    this.unsubscribeRedis?.();
    this.unsubscribeRedis = undefined;
  }

  private triggerBackgroundReload(generation: number, isRetry = false): void {
    if (!this.subscribed || this.subscribeGeneration !== generation) return;
    if (!isRetry) {
      // A newer invalidation replaces any pending retry timer and resets backoff.
      this.clearRetryTimer();
      this.retryAttempt = 0;
    }
    const reload = this.invalidate();
    if (this.activeBackgroundReload === reload) return;
    this.activeBackgroundReload = reload;
    void reload.then(
      () => {
        if (this.activeBackgroundReload === reload) {
          this.activeBackgroundReload = null;
        }
      },
      (err) => {
        if (this.activeBackgroundReload === reload) {
          this.activeBackgroundReload = null;
        }
        console.warn('ConfigManager background reload failed; scheduling retry', redactDbError(err));
        if (!this.subscribed || this.subscribeGeneration !== generation) return;
        this.scheduleRetry(generation);
      },
    );
  }

  private scheduleRetry(generation: number): void {
    this.clearRetryTimer();
    const delayMs = Math.min(RELOAD_RETRY_BASE_MS * 2 ** this.retryAttempt, RELOAD_RETRY_MAX_MS);
    this.retryAttempt += 1;
    const timer = setTimeout(() => {
      if (this.retryTimer === timer) {
        this.retryTimer = undefined;
      }
      this.triggerBackgroundReload(generation, true);
    }, delayMs);
    timer.unref?.();
    this.retryTimer = timer;
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private performLoad(): Promise<void> {
    const run = (async () => {
      do {
        const startVersion = this.writeVersion;
        this.reloadPending = false;
        const rows = await this.store!.loadAll();
        if (this.writeVersion !== startVersion) {
          this.reloadPending = true;
          continue;
        }
        this.cache.clear();
        for (const row of rows) {
          if (!this.schema || this.schema.has(row.key) || CORE_OWNED_KEY.test(row.key)) {
            this.cache.set(row.key, row);
          }
        }
        this.loaded = true;
        this.emit();
      } while (this.reloadPending);
      this.reloadOwed = false;
      this.clearRetryTimer();
      this.retryAttempt = 0;
    })();
    const tracked = run.finally(() => {
      if (this.reloadPromise === tracked) {
        this.reloadPromise = null;
      }
    });
    this.reloadPromise = tracked;
    return tracked;
  }

  private async waitForReloadOrLoad(): Promise<void> {
    if (this.reloadPromise) {
      await this.reloadPromise;
    } else if (!this.loaded || this.reloadOwed) {
      await this.load();
    }
  }

  private getSchemaFallbackString(key: string): string | undefined {
    if (!this.schema) return undefined;
    const field = this.schema.get(key);
    const envVal = field ? getSettingEnvValue(field, this.env) : undefined;
    if (envVal !== undefined) {
      return envVal;
    }
    const def = this.schema.getDefault(key);
    if (def === undefined) return undefined;
    if (typeof def === 'string') return def;
    if (typeof def === 'object') return JSON.stringify(def);
    return String(def);
  }

  private assertUnlocked(): void {
    if (this.isLocked) throw new ConfigLockedError();
  }

  private assertKnownKey(key: string): void {
    if (this.schema && !CORE_OWNED_KEY.test(key)) this.schema.assertKnownKey(key);
  }

  private decryptRow(row: ConfigRow): string {
    return row.isSecret ? decryptSecret(row.value, this.encryption) : row.value;
  }

  private toPublicValue(row: ConfigRow): string {
    if (row.isSecret || this.schema?.isSecret(row.key)) {
      if (row.value === '') return '';
      try {
        return this.decryptRow(row) === '' ? '' : REDACTED;
      } catch {
        return REDACTED;
      }
    }
    const secretPaths = new Set<string>(this.schema?.getSecretPaths(row.key) ?? []);
    if (
      secretPaths.size > 0 ||
      row.value.includes(ENCRYPTED_PREFIX) ||
      row.value.includes(ENCRYPTED_V2_PREFIX)
    ) {
      try {
        const parsed = JSON.parse(row.value) as unknown;
        return JSON.stringify(redactDocumentLeaves(parsed, secretPaths));
      } catch {
        return REDACTED;
      }
    }
    return row.value;
  }

  private async publishInvalidation(): Promise<void> {
    if (!this.redis) return;
    await this.redis.publish(this.invalidationChannel, JSON.stringify({ ts: Date.now() }));
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

/** Replaces secret leaves in a plain object with `********`. */
export function redactSecrets<T extends Record<string, unknown>>(input: T, secretKeys: Iterable<string>): T {
  const secrets = new Set(secretKeys);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) out[key] = secrets.has(key) ? REDACTED : value;
  return out as T;
}
