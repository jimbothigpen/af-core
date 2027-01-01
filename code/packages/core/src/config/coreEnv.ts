import { warnLocalStateTestSwitch } from './localState.js';
import { getEnvBool, getEnvInt } from './env.js';

export function getOpenAiTimeoutMs(env: NodeJS.ProcessEnv = process.env, fallback = 60_000): number {
  const timeoutMs = getEnvInt('OPENAI_TIMEOUT_MS', fallback, env);
  if (timeoutMs < 1) {
    throw new Error('Invalid integer for OPENAI_TIMEOUT_MS: expected at least 1');
  }
  return timeoutMs;
}

/** Every boolean environment variable read by `@agent-fabric/core`. */
export const CORE_BOOL_ENV_VARS = [
  'AF_TEST_ALLOW_LOCAL_STATE',
  'AUTH_OPEN_DEV_ALLOW_REMOTE',
  'HA_MODE',
  'INFRA_CONFIG_LOCKED',
  'LOCAL_ADMIN_ENABLED',
  'LOCAL_LOGIN_ENABLED',
  'MCP_ENABLED',
  'OIDC_ENABLED',
  'OPENBAO_ALLOW_INSECURE_HTTP',
  'OTEL_ENABLED',
  'OUTBOUND_ALLOW_PRIVATE',
  'REDIS_ENABLE_CLIENT_KEY_PREFIX',
  'REDIS_TLS',
  'S3_ENABLED',
  'S3_FORCE_PATH_STYLE',
  'SCRAPER_ALLOW_INTERNAL_URLS',
  'UI_ENABLED',
] as const;

/** Every integer environment variable read by `@agent-fabric/core`. */
export const CORE_INT_ENV_VARS = [
  'DB_CONNECT_TIMEOUT_MS',
  'DB_IDLE_TIMEOUT_MS',
  'DB_POOL_MAX',
  'DB_STATEMENT_TIMEOUT_MS',
  'LOCAL_LOGIN_GLOBAL_RPM',
  'LOCAL_LOGIN_RPM',
  'LOCAL_LOGIN_WINDOW_MS',
  'MCP_MAX_OUTPUT_CHARS',
  'OPENAI_TIMEOUT_MS',
  'REDIS_DB',
  'REPLICAS',
] as const;

/**
 * Validates every boolean and integer environment variable known to `@agent-fabric/core`.
 * Collects all invalid settings and throws a single `Error` naming every wrong one.
 */
export function assertCoreEnv(env: NodeJS.ProcessEnv = process.env): void {
  const errors: string[] = [];

  const checkAll = (names: readonly string[], reader: (name: string) => unknown): void => {
    for (const name of names) {
      try {
        reader(name);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
  };

  checkAll(CORE_BOOL_ENV_VARS, (name) => getEnvBool(name, false, env));
  checkAll(CORE_INT_ENV_VARS, (name) =>
    name === 'OPENAI_TIMEOUT_MS' ? getOpenAiTimeoutMs(env) : getEnvInt(name, 0, env),
  );

  if (errors.length > 0) {
    throw new Error(`Invalid core environment settings: ${errors.join('; ')}`);
  }
  warnLocalStateTestSwitch(env);
}
