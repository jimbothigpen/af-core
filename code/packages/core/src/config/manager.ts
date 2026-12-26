import { PUBLIC_ERROR_SYMBOL } from '../ops/publicErrorMark.js';
import { getEnvBool } from './env.js';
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
}

/** Structural subset of an ioredis/node-redis client. */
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getAtPath(obj: Record<string, unknown> | undefined, path: string): unknown {
  if (!obj) return undefined;
  const parts = path.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    if (!isPlainObject(current)) return undefined;
    current = current[part];
  }
  return current;
}

function encryptDocumentLeaves(
  value: unknown,
  existingDoc: Record<string, unknown> | undefined,
  secretPaths: ReadonlySet<string>,
  encryptAll: boolean,
  encryption: EncryptionOptions,
  path = '',
): unknown {
  if (typeof value === 'string') {
    const isSecretField = encryptAll || (path !== '' && secretPaths.has(path));
    if (!isSecretField) return value;
    if (value === REDACTED) {
      const prior = path ? getAtPath(existingDoc, path) : undefined;
      if (typeof prior === 'string') {
        return prior !== '' && !isEncryptedSecret(prior) ? encryptSecret(prior, encryption) : prior;
      }
      return undefined;
    }
    return value !== '' && !isEncryptedSecret(value) ? encryptSecret(value, encryption) : value;
  }

  if (Array.isArray(value)) {
    return value.map((item) =>
      encryptDocumentLeaves(item, existingDoc, secretPaths, encryptAll, encryption, path),
    );
  }

  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, item] of Object.entries(value)) {
      const childPath = path ? `${path}.${k}` : k;
      const encrypted = encryptDocumentLeaves(item, existingDoc, secretPaths, encryptAll, encryption, childPath);
      if (encrypted !== undefined) {
        out[k] = encrypted;
      }
    }
    return out;
  }

  return value;
}

function redactEncryptedLeaves(value: unknown): unknown {
  if (typeof value === 'string') {
    return isEncryptedSecret(value) ? REDACTED : value;
  }
  if (Array.isArray(value)) {
    return value.map(redactEncryptedLeaves);
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, item] of Object.entries(value)) {
      out[k] = redactEncryptedLeaves(item);
    }
    return out;
  }
  return value;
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
  private reloadPromise: Promise<void> | null = null;
  private reloadPending = false;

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
      if (envName && this.env[envName] !== undefined) {
        const parsed = JSON.parse(this.env[envName]!) as unknown;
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
      isSecret: row.isSecret === true,
      updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
    }));
  }

  /** Sets a value, preserving secret state unless explicitly changed. */
  async set(key: string, value: string, options: SetConfigOptions = {}): Promise<void> {
    this.assertUnlocked();
    this.assertKnownKey(key);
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
    const stored = isSecret && !isEncryptedSecret(resolvedValue)
      ? encryptSecret(resolvedValue, this.encryption)
      : resolvedValue;
    const row: ConfigRow = { key, value: stored, isSecret, updatedAt: new Date() };
    // Only publish the new value once it is durable: a failed write must not
    // leave the in-process cache ahead of the store.
    if (this.store) await this.store.upsert(row);
    this.cache.set(key, row);
    await this.publishInvalidation();
    this.emit();
  }

  /**
   * Sets `key` only if its current authoritative value matches `expectedBefore`;
   * otherwise throws {@link ConfigConflictError} (HTTP 409).
   */
  async setIfUnchanged(
    key: string,
    expectedBefore: string | undefined,
    nextValue: string,
    options: SetConfigOptions = {},
  ): Promise<void> {
    this.assertUnlocked();
    this.assertKnownKey(key);
    const existing = this.store
      ? (await this.store.loadAll()).find((r) => r.key === key)
      : this.cache.get(key);
    const current = existing ? this.decryptRow(existing) : undefined;
    if (current !== expectedBefore) {
      throw new ConfigConflictError(key);
    }
    await this.set(key, nextValue, options);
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
    const wasSecret = existing?.isSecret === true;

    if (wasSecret && options.secret === false && options.declassify !== true) {
      throw new Error(`Cannot clear secret flag on "${key}" without { declassify: true }`);
    }

    let existingDoc: Record<string, unknown> | undefined;
    if (existing) {
      try {
        const parsed = JSON.parse(this.decryptRow(existing)) as unknown;
        if (isPlainObject(parsed)) {
          existingDoc = decryptSecretsInObject(parsed, this.encryption);
        }
      } catch {
        existingDoc = undefined;
      }
    }

    const secretPaths = new Set<string>(options.secretPaths ?? this.schema?.getSecretPaths(key) ?? []);
    const encryptAll = options.secret === true || (this.schema?.isSecret(key) === true && secretPaths.size === 0);
    const encryptedDoc = encryptDocumentLeaves(doc, existingDoc, secretPaths, encryptAll, this.encryption);

    const row: ConfigRow = {
      key,
      value: JSON.stringify(encryptedDoc),
      isSecret: false,
      updatedAt: new Date(),
    };

    if (this.store) await this.store.upsert(row);
    this.cache.set(key, row);
    await this.publishInvalidation();
    this.emit();
  }

  async delete(key: string): Promise<void> {
    this.assertUnlocked();
    this.assertKnownKey(key);
    if (this.store) await this.store.remove(key);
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
    if (this.reloadPromise) {
      this.reloadPending = true;
      return this.reloadPromise;
    }
    return this.performLoad();
  }

  /** Subscribes to Redis invalidation so replica caches stay coherent. */
  async subscribe(): Promise<void> {
    if (!this.redis) return;
    await this.redis.subscribe(this.invalidationChannel, () => {
      void this.invalidate().catch(() => {
        // Keep existing cached values if a background reload fails transiently.
      });
    });
  }

  private performLoad(): Promise<void> {
    const run = (async () => {
      do {
        this.reloadPending = false;
        const rows = await this.store!.loadAll();
        this.cache.clear();
        for (const row of rows) {
          if (!this.schema || this.schema.has(row.key)) {
            this.cache.set(row.key, row);
          }
        }
        this.loaded = true;
        this.emit();
      } while (this.reloadPending);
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
    } else if (!this.loaded) {
      await this.ensureLoaded();
    }
  }

  private getSchemaFallbackString(key: string): string | undefined {
    if (!this.schema) return undefined;
    const envName = this.schema.getEnvName(key);
    if (envName && this.env[envName] !== undefined) {
      return this.env[envName];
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
    if (this.schema) this.schema.assertKnownKey(key);
  }

  private decryptRow(row: ConfigRow): string {
    return row.isSecret ? decryptSecret(row.value, this.encryption) : row.value;
  }

  private toPublicValue(row: ConfigRow): string {
    if (row.isSecret) return REDACTED;
    if (row.value.includes(ENCRYPTED_PREFIX) || row.value.includes(ENCRYPTED_V2_PREFIX)) {
      try {
        const parsed = JSON.parse(row.value) as unknown;
        return JSON.stringify(redactEncryptedLeaves(parsed));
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
