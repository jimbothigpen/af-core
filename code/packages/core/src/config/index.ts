export {
  configManagerOutboundSettings,
  setOutboundSettingsProvider,
  type OutboundSettings,
  type OutboundSettingsProvider,
} from './outbound.js';

export { createDbConfigStore, type DbConfigStoreOptions } from './dbStore.js';

export {
  CORE_BOOL_ENV_VARS,
  CORE_INT_ENV_VARS,
  assertCoreEnv,
} from './coreEnv.js';

export {
  getEnvBool,
  getEnvBoolStrict,
  getEnvInt,
  getEnvIntStrict,
  getEnvOrFile,
  requireEnvOrFile,
  type EnvBoolStrictOptions,
  type EnvIntStrictOptions,
} from './env.js';

export {
  CONFIG_INVALIDATE_CHANNEL,
  ConfigConflictError,
  ConfigLockedError,
  ConfigManager,
  REDACTED,
  redactSecrets,
  type ConfigManagerOptions,
  type ConfigRow,
  type ConfigStore,
  type RedisInvalidationHook,
  type SetConfigOptions,
  type SetDocumentOptions,
} from './manager.js';

export {
  applySettingsChanges,
  buildSettingsOpenApiRoutes,
  createSettingsHandlers,
  createSettingsRoutes,
  type SettingSource,
  type SettingsAuthorize,
  type SettingsFieldItem,
  type SettingsHandlers,
  type SettingsOpenApiOptions,
  type SettingsPayload,
  type SettingsRouteAction,
  type SettingsRoutesOptions,
  type SettingsUpdatePayload,
  type SettingsWriteOptions,
} from './settingsRoutes.js';

export {
  UnknownSettingError,
  defineSettings,
  outboundSettingsDefinition,
  type SettingFieldDefinition,
  type SettingType,
  type SettingsDefinition,
  type SettingsSchema,
} from './schema.js';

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
  assertSecrets,
  isPlaceholderSecret,
  requireValidSecretEnv,
  validateSecret,
  type AssertSecretsOptions,
  type RequireValidSecretEnvOptions,
  type SecretRequirement,
  type SecretValidationReason,
  type SecretValidationResult,
  type ValidateSecretOptions,
} from './secret-validation.js';

export {
  createInfraSettingsRoutes,
  type InfraSettingsAction,
  type InfraSettingsRoutesOptions,
  type InfraStatus,
  type InfraTarget,
  type InfraTestResult,
} from './infraSettingsRoutes.js';

export type { InfraConfig, InfraSection, InfraStore, InfraStoreOptions } from './infraSettingsStore.js';

export { createDbInfraStore, type DbInfraStoreOptions } from './dbInfraStore.js';

// Read only: core never writes the file.
export {
  loadBootstrapConfig,
  resolveBootstrapPath,
  type BootstrapConfig,
  type BootstrapConfigOptions,
} from './bootstrap.js';

export {
LOCAL_STATE_TEST_ENV,
localStateWarning,
warnLocalStateInProduction,
type LocalStateUse,
} from './localState.js';
