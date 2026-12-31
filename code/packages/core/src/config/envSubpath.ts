/**
 * The `@agent-fabric/core/config/env` entry: the env readers of
 * `@agent-fabric/core/config` with Node built-ins as their only imports.
 */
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
