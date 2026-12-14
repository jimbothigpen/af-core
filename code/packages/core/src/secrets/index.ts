import { LocalSecretStore, type LocalSecretStoreOptions } from './local.js';
import {
  OpenBaoSecretStore,
  resolveOpenBaoConfig,
  type OpenBaoSecretStoreOptions,
} from './openbao.js';
import type { SecretStore } from './types.js';

export {
  BAO_REF_PREFIX,
  SecretStoreError,
  isBaoRef,
  parseBaoRef,
  parseRelativeSecretPath,
  type BaoRef,
  type ParsedBaoRef,
  type SecretBackend,
  type SecretStore,
  type SecretStoreErrorCode,
  type SecretStoreErrorOptions,
  type SecretStoreHealth,
} from './types.js';

export {
  LocalSecretStore,
  type LocalSecretBackingStore,
  type LocalSecretStoreOptions,
} from './local.js';

export {
  DEFAULT_OPENBAO_APPROLE_MOUNT,
  DEFAULT_OPENBAO_MAX_RESPONSE_BYTES,
  DEFAULT_OPENBAO_MOUNT,
  DEFAULT_OPENBAO_TIMEOUT_MS,
  OpenBaoSecretStore,
  isOpenBaoConfigured,
  resolveOpenBaoConfig,
  validateOpenBaoConfig,
  type OpenBaoConfig,
  type OpenBaoSecretStoreOptions,
} from './openbao.js';

export interface CreateSecretStoreOptions {
  /** Environment map used for config and local secret lookups (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Explicit OpenBao options; pass `null` to force the local store even when `OPENBAO_ADDR` is set. */
  openbao?: OpenBaoSecretStoreOptions | null;
  /** Options passed to {@link LocalSecretStore} when OpenBao is not used. */
  local?: LocalSecretStoreOptions;
}

/**
 * Creates a {@link SecretStore} backed by OpenBao when `OPENBAO_ADDR` (or `options.openbao`)
 * is configured, otherwise returns a standalone {@link LocalSecretStore}.
 */
export function createSecretStore(options: CreateSecretStoreOptions = {}): SecretStore {
  const { env, openbao, local: localOptions } = options;
  if (openbao) {
    return new OpenBaoSecretStore(openbao);
  }
  if (openbao !== null) {
    const resolved = resolveOpenBaoConfig(env);
    if (resolved !== null) {
      return new OpenBaoSecretStore(resolved);
    }
  }
  return new LocalSecretStore({
    env,
    ...localOptions,
  });
}
