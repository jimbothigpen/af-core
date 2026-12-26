import { PUBLIC_ERROR_SYMBOL } from '../ops/publicErrorMark.js';
import { getEnvBool } from './env.js';
import { decryptSecret, encryptSecret, isEncryptedSecret, type EncryptionOptions } from './crypto.js';

/**
 * Runtime configuration manager.
 *
 * Hydrates `app_config` rows from the database, keeps an in-process cache,
 * encrypts values flagged as secret, redacts secrets for UI/API responses, and
 * (optionally) broadcasts `config:invalidate` over Redis so sibling replicas
 * drop their caches. When `INFRA_CONFIG_LOCKED` is truthy, runtime mutation is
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
}

export interface SetConfigOptions {
  secret?: boolean;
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

export class ConfigManager {
  private readonly store: ConfigStore | undefined;
  private readonly redis: RedisInvalidationHook | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly encryption: EncryptionOptions;
  private readonly cache = new Map<string, ConfigRow>();
  private readonly listeners = new Set<() => void>();
  private loaded = false;

  constructor(options: ConfigManagerOptions = {}) {
    this.store = options.store;
    this.redis = options.redis;
    this.env = options.env ?? process.env;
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
    const rows = await this.store.loadAll();
    this.cache.clear();
    for (const row of rows) this.cache.set(row.key, row);
    this.loaded = true;
    this.emit();
  }

  async ensureLoaded(): Promise<void> {
    if (!this.loaded) await this.load();
  }

  /** Raw stored value (still encrypted when the row is a secret). */
  getRaw(key: string): string | undefined {
    return this.cache.get(key)?.value;
  }

  /** Decrypted value for server-side use. */
  get(key: string): string | undefined {
    const row = this.cache.get(key);
    if (!row) return undefined;
    return this.decryptRow(row);
  }

  getBool(key: string, fallback = false): boolean {
    const value = this.get(key);
    if (value === undefined) return fallback;
    return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
  }

  getInt(key: string, fallback: number): number {
    const value = this.get(key);
    if (value === undefined) return fallback;
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  isSecret(key: string): boolean {
    return this.cache.get(key)?.isSecret === true;
  }

  /** Secret-redacted snapshot safe to return from HTTP handlers. */
  toPublicObject(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, row] of this.cache) {
      out[key] = row.isSecret ? REDACTED : this.decryptRow(row);
    }
    return out;
  }

  /** Redacted snapshot including metadata for admin UIs. */
  toPublicEntries(): Array<{ key: string; value: string; isSecret: boolean; updatedAt: string | null }> {
    return [...this.cache.values()].map((row) => ({
      key: row.key,
      value: row.isSecret ? REDACTED : this.decryptRow(row),
      isSecret: row.isSecret === true,
      updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
    }));
  }

  /** Sets a value, preserving secret state unless explicitly changed. */
  async set(key: string, value: string, options: SetConfigOptions = {}): Promise<void> {
    this.assertUnlocked();
    // Read the authoritative row from the store when backed by one so that
    // empty/invalidated caches or concurrent secret promotions are respected.
    const existing = this.store
      ? (await this.store.loadAll()).find((r) => r.key === key)
      : this.cache.get(key);
    const wasSecret = existing?.isSecret === true;

    if (wasSecret && options.secret === false && options.declassify !== true) {
      throw new Error(`Cannot clear secret flag on "${key}" without { declassify: true }`);
    }

    const isSecret = options.secret ?? wasSecret;

    if (value === REDACTED && (!existing || isSecret === wasSecret)) {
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

  async delete(key: string): Promise<void> {
    this.assertUnlocked();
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

  /** Publishes `config:invalidate` and clears the local cache. */
  async invalidate(): Promise<void> {
    this.cache.clear();
    this.loaded = false;
    this.emit();
  }

  /** Subscribes to Redis invalidation so replica caches stay coherent. */
  async subscribe(): Promise<void> {
    if (!this.redis) return;
    await this.redis.subscribe(CONFIG_INVALIDATE_CHANNEL, () => {
      void this.invalidate();
    });
  }

  private assertUnlocked(): void {
    if (this.isLocked) throw new ConfigLockedError();
  }

  private decryptRow(row: ConfigRow): string {
    return row.isSecret ? decryptSecret(row.value, this.encryption) : row.value;
  }

  private async publishInvalidation(): Promise<void> {
    if (!this.redis) return;
    await this.redis.publish(CONFIG_INVALIDATE_CHANNEL, JSON.stringify({ ts: Date.now() }));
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
