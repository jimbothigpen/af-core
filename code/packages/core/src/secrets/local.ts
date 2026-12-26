import {
  ENCRYPTED_PREFIX,
  ENCRYPTED_V2_PREFIX,
  decryptSecret,
  encryptSecret,
  getEncryptionKey,
  isEncryptedSecret,
  type EncryptionOptions,
} from '../config/crypto.js';
import { getEnvOrFile } from '../config/env.js';
import {
  SecretStoreError,
  isBaoRef,
  type SecretStore,
  type SecretStoreHealth,
} from './types.js';

/**
 * Optional persistence adapter for {@link LocalSecretStore}.
 * A standard `Map<string, string>` also works via {@link LocalSecretStoreOptions.store}.
 */
export interface LocalSecretBackingStore {
  get(key: string): string | undefined | Promise<string | undefined>;
  set(key: string, value: string): unknown;
  delete(key: string): boolean | void | Promise<boolean | void>;
  keys(): Iterable<string> | Promise<Iterable<string>>;
}

export interface LocalSecretStoreOptions {
  /** Environment map used for `NAME` / `NAME_FILE` lookups (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Optional initial key/value pairs (plaintext or `enc:v1:...` ciphertexts). */
  initial?: Record<string, string>;
  /** Optional mutable backing store (defaults to an in-memory `Map`). */
  store?: LocalSecretBackingStore;
  /** Require `APP_ENCRYPTION_KEY` instead of falling back to the dev key (defaults to `true`). */
  requireEncryptionKey?: boolean;
  /** Explicit opt-in to fall back to the dev key when `APP_ENCRYPTION_KEY` is unset (ignored in production). */
  allowInsecureDevKey?: boolean;
  /** Encrypt values stored via `set()` in the mutable store (defaults to `true`). */
  encryptAtRest?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Standalone secret store with zero external dependencies.
 *
 * Resolves secrets from the mutable backing store first, then falls back to
 * `env` / `*_FILE` via `getEnvOrFile`. Stored values are encrypted/decrypted with
 * `@agent-fabric/core/config`'s AES-256-GCM `enc:v1:` format.
 */
export class LocalSecretStore implements SecretStore {
  readonly backend = 'local' as const;

  private readonly env: NodeJS.ProcessEnv;
  private readonly store: LocalSecretBackingStore;
  private readonly encryptionOptions: EncryptionOptions;
  private readonly encryptAtRest: boolean;

  constructor(options: LocalSecretStoreOptions = {}) {
    this.env = options.env ?? process.env;
    this.store = options.store ?? new Map<string, string>();
    const allowInsecureDevKey = options.allowInsecureDevKey ?? false;
    const requireKey =
      options.requireEncryptionKey ?? !(allowInsecureDevKey && this.env.NODE_ENV !== 'production');
    this.encryptionOptions = {
      env: this.env,
      requireKey,
      allowInsecureDevKey,
    };
    this.encryptAtRest = options.encryptAtRest ?? true;

    if (options.initial) {
      const prepared = this.prepareSeedEntries(options.initial);
      for (const [key, stored] of prepared) {
        const result = this.store.set(key, stored);
        if (result instanceof Promise) {
          void result.catch(() => {});
          throw new SecretStoreError(
            'invalid_config',
            'LocalSecretStore `initial` entries cannot be seeded synchronously into an async backing store; use `await store.init(seed)`',
          );
        }
      }
    }
  }

  private prepareSeedEntries(seed: Record<string, string>): Array<[string, string]> {
    const prepared: Array<[string, string]> = [];
    for (const [key, value] of Object.entries(seed)) {
      if (key === '' || isBaoRef(key)) {
        throw new SecretStoreError('invalid_ref', 'Invalid seed key for LocalSecretStore');
      }
      let stored: string;
      try {
        stored =
          this.encryptAtRest && !isEncryptedSecret(value)
            ? encryptSecret(value, this.encryptionOptions)
            : value;
      } catch (error) {
        throw new SecretStoreError(
          'invalid_config',
          error instanceof Error ? error.message : 'Failed to encrypt initial secret value',
          { cause: error },
        );
      }
      prepared.push([key, stored]);
    }
    return prepared;
  }

  async init(seed?: Record<string, string>): Promise<void> {
    if (!seed) return;
    const prepared = this.prepareSeedEntries(seed);
    if (prepared.length === 0) return;

    const written: Array<{ key: string; previous: string | undefined }> = [];
    try {
      for (const [key, stored] of prepared) {
        const existing = await this.store.get(key);
        if (existing !== undefined) continue;
        written.push({ key, previous: existing });
        await this.store.set(key, stored);
      }
    } catch (error) {
      for (const entry of written.reverse()) {
        try {
          if (entry.previous === undefined) {
            await this.store.delete(entry.key);
          } else {
            await this.store.set(entry.key, entry.previous);
          }
        } catch {
          // Best-effort rollback on backing store failure.
        }
      }
      throw error;
    }
  }

  private decryptValue(raw: string): string {
    if (!raw.startsWith(ENCRYPTED_PREFIX) && !raw.startsWith(ENCRYPTED_V2_PREFIX)) return raw;
    try {
      return decryptSecret(raw, this.encryptionOptions);
    } catch (error) {
      throw new SecretStoreError('invalid_config', 'Failed to decrypt encrypted secret value', {
        cause: error,
      });
    }
  }

  async get(key: string): Promise<string | null> {
    if (key === '') {
      throw new SecretStoreError('invalid_ref', 'Secret key must not be empty');
    }
    if (isBaoRef(key)) {
      throw new SecretStoreError(
        'invalid_config',
        'Cannot read OpenBao secret reference without an OpenBao backend configured',
      );
    }

    const fromStore = await this.store.get(key);
    if (fromStore !== undefined) {
      return this.decryptValue(fromStore);
    }

    let fromEnv: string | undefined;
    try {
      fromEnv = getEnvOrFile(key, this.env);
    } catch (error) {
      throw new SecretStoreError(
        'invalid_config',
        error instanceof Error ? error.message : 'Failed to read secret from environment or file',
        { cause: error },
      );
    }

    if (fromEnv === undefined) return null;
    return this.decryptValue(fromEnv);
  }

  async getJson(path: string): Promise<Record<string, unknown> | null> {
    const raw = await this.get(path);
    if (raw === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new SecretStoreError('request_failed', 'Secret value is not valid JSON', {
        cause: error,
      });
    }
    if (!isPlainRecord(parsed)) {
      throw new SecretStoreError('request_failed', 'Secret JSON value must be an object');
    }
    return parsed;
  }

  async set(key: string, value: string): Promise<void> {
    if (key === '') {
      throw new SecretStoreError('invalid_ref', 'Secret key must not be empty');
    }
    if (isBaoRef(key)) {
      throw new SecretStoreError(
        'invalid_config',
        'Cannot write OpenBao secret reference without an OpenBao backend configured',
      );
    }

    let stored: string;
    try {
      stored = this.encryptAtRest ? encryptSecret(value, this.encryptionOptions) : value;
    } catch (error) {
      throw new SecretStoreError(
        'invalid_config',
        error instanceof Error ? error.message : 'Failed to encrypt secret value',
        { cause: error },
      );
    }
    await this.store.set(key, stored);
  }

  async delete(key: string): Promise<void> {
    if (key === '') {
      throw new SecretStoreError('invalid_ref', 'Secret key must not be empty');
    }
    if (isBaoRef(key)) {
      throw new SecretStoreError(
        'invalid_config',
        'Cannot delete OpenBao secret reference without an OpenBao backend configured',
      );
    }
    await this.store.delete(key);
  }

  async list(prefix?: string): Promise<string[]> {
    const allKeys = Array.from(await this.store.keys());
    const filtered = prefix ? allKeys.filter((key) => key.startsWith(prefix)) : allKeys;
    return filtered.sort();
  }

  async resolveRef(value: string): Promise<string> {
    if (isBaoRef(value)) {
      throw new SecretStoreError(
        'invalid_config',
        'Cannot resolve OpenBao secret reference: OpenBao backend is not configured',
      );
    }
    if (value.startsWith(ENCRYPTED_PREFIX) || value.startsWith(ENCRYPTED_V2_PREFIX)) {
      return this.decryptValue(value);
    }
    return value;
  }

  async healthCheck(): Promise<SecretStoreHealth> {
    const started = Date.now();
    try {
      getEncryptionKey(this.encryptionOptions);
      return {
        ok: true,
        backend: this.backend,
        latencyMs: Date.now() - started,
      };
    } catch (error) {
      return {
        ok: false,
        backend: this.backend,
        latencyMs: Date.now() - started,
        detail: error instanceof Error ? error.message : 'Encryption key configuration error',
      };
    }
  }
}
