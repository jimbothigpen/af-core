import type { DbClient } from '../db/client.js';
import { LocalSecretStore, type LocalSecretStoreOptions } from './local.js';
import {
  OpenBaoSecretStore,
  resolveOpenBaoConfig,
  type OpenBaoSecretStoreOptions,
} from './openbao.js';
import {
  SqlSecretStore,
  createSqlSecretStore,
  type SqlSecretStoreOptions,
} from './sql.js';
import { SecretStoreError, type SecretStore } from './types.js';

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
  SecretStoreProtocolError,
  OpenBaoSecretStore,
  isOpenBaoConfigured,
  resolveOpenBaoConfig,
  validateOpenBaoConfig,
  type OpenBaoConfig,
  type OpenBaoSecretStoreOptions,
} from './openbao.js';

export {
  SqlSecretStore,
  createSqlSecretStore,
  secretStoreMigrations,
  type SqlSecretStoreOptions,
} from './sql.js';

export {
  signHmacToken,
  signPayload,
  timingSafeEqualString,
  verifyHmacToken,
  verifyPayload,
  type HmacAlgorithm,
  type SecretInput,
  type SignHmacTokenOptions,
  type SignPayloadOptions,
  type VerifyPayloadFailureReason,
  type VerifyPayloadOptions,
  type VerifyPayloadResult,
} from './token.js';

export type SecretStoreBackendSelection = 'auto' | 'openbao' | 'sql' | 'memory';

export interface CreateSecretStoreOptions {
  /** Environment map used for config and local secret lookups (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /**
   * Explicit backend selection (`'auto'`, `'openbao'`, `'sql'`, or `'memory'`).
   * Can also be set via `SECRETS_BACKEND` in `env`.
   * In-memory {@link LocalSecretStore} is only selected when `'memory'` is requested explicitly.
   */
  backend?: SecretStoreBackendSelection;
  /** Explicit OpenBao options; pass `null` to disable OpenBao even when `OPENBAO_ADDR` is set. */
  openbao?: OpenBaoSecretStoreOptions | null;
  /** Database client used when selecting {@link SqlSecretStore}. */
  client?: DbClient;
  /** Encryption and tenant options passed to {@link SqlSecretStore}. */
  encryption?: SqlSecretStoreOptions;
  /** Options passed to {@link LocalSecretStore} when `backend: 'memory'` (or a custom `store`) is used. */
  local?: LocalSecretStoreOptions;
}

function resolveRequestedBackend(
  options: CreateSecretStoreOptions,
  env: NodeJS.ProcessEnv,
): SecretStoreBackendSelection {
  const raw = options.backend ?? env.SECRETS_BACKEND?.trim().toLowerCase();
  if (raw === undefined || raw === '') return 'auto';
  if (raw === 'auto' || raw === 'openbao' || raw === 'sql' || raw === 'memory') {
    return raw;
  }
  throw new SecretStoreError(
    'invalid_config',
    `Unknown secret store backend "${raw}" (expected auto, openbao, sql, or memory)`,
  );
}

/**
 * Creates a {@link SecretStore} backed by OpenBao when configured, otherwise
 * {@link SqlSecretStore} when `client` is provided. In-memory {@link LocalSecretStore}
 * is only returned when explicitly requested by name (`backend: 'memory'` or
 * `SECRETS_BACKEND=memory`), or when a custom `local.store` is provided.
 */
export function createSecretStore(options: CreateSecretStoreOptions = {}): SecretStore {
  const env = options.env ?? process.env;
  const { openbao, client, encryption, local: localOptions } = options;
  const requested = resolveRequestedBackend(options, env);

  if (requested === 'memory') {
    return new LocalSecretStore({
      env,
      ...localOptions,
    });
  }

  if (requested === 'sql') {
    if (!client) {
      throw new SecretStoreError(
        'invalid_config',
        'SQL secret store requires a DbClient (`options.client`)',
      );
    }
    return createSqlSecretStore(client, { env, ...encryption });
  }

  if (requested === 'openbao') {
    if (openbao === null) {
      throw new SecretStoreError(
        'invalid_config',
        'OpenBao secret store requested but `options.openbao` is null',
      );
    }
    if (openbao) {
      return new OpenBaoSecretStore(openbao);
    }
    const resolved = resolveOpenBaoConfig(env);
    if (resolved === null) {
      throw new SecretStoreError(
        'invalid_config',
        'OpenBao secret store requested but OPENBAO_ADDR is not configured',
      );
    }
    return new OpenBaoSecretStore(resolved);
  }

  if (openbao) {
    return new OpenBaoSecretStore(openbao);
  }
  if (openbao !== null) {
    const resolved = resolveOpenBaoConfig(env);
    if (resolved !== null) {
      return new OpenBaoSecretStore(resolved);
    }
  }
  if (client) {
    return createSqlSecretStore(client, { env, ...encryption });
  }
  if (localOptions?.store) {
    return new LocalSecretStore({
      env,
      ...localOptions,
    });
  }
  throw new SecretStoreError(
    'invalid_config',
    'No persistent secret store configured: configure OpenBao, pass a DbClient, or request backend: "memory"',
  );
}
