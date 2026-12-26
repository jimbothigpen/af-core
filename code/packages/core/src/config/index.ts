export { createDbConfigStore, type DbConfigStoreOptions } from './dbStore.js';

export {
  getEnvBool,
  getEnvInt,
  getEnvOrFile,
  requireEnvOrFile,
} from './env.js';

export {
  CONFIG_INVALIDATE_CHANNEL,
  ConfigLockedError,
  ConfigManager,
  REDACTED,
  redactSecrets,
  type ConfigManagerOptions,
  type ConfigRow,
  type ConfigStore,
  type RedisInvalidationHook,
  type SetConfigOptions,
} from './manager.js';

export {
  ENCRYPTED_PREFIX,
  EncryptionKeyError,
  MIN_ENCRYPTION_KEY_CHARS,
  decryptSecret,
  decryptSecretsInObject,
  encryptSecret,
  encryptSecretsInObject,
  getEncryptionKey,
  hasEncryptionKey,
  isEncryptedSecret,
  requireEncryptionKey,
  safeEqual,
  type EncryptionOptions,
} from './crypto.js';

export {
  MIN_SECRET_CHARS,
  SecretValidationError,
  isPlaceholderSecret,
  requireValidSecretEnv,
  validateSecret,
  type RequireValidSecretEnvOptions,
  type SecretValidationReason,
  type SecretValidationResult,
  type ValidateSecretOptions,
} from './secret-validation.js';
