import { readFileSync } from 'node:fs';

/**
 * Environment helpers implementing the normalized `af-*` env contract.
 *
 * Every value may be supplied either inline (`NAME=value`) or via a mounted
 * secret file (`NAME_FILE=/run/secrets/name`). The file always wins, which is
 * what allows container entrypoints to hydrate secrets without leaking them
 * into the process environment of child processes.
 */

const TRAILING_NEWLINES = /[\r\n]+$/;

function readSecretFile(path: string, name: string): string {
  try {
    return readFileSync(path, 'utf8').replace(TRAILING_NEWLINES, '');
  } catch {
    throw new Error(`Failed to read ${name}_FILE`);
  }
}

/**
 * Older names that are still read, by core's name. When both are set, core's name
 * wins. Each old name that is found set gives one log line per process.
 */
export const ENV_OLD_NAMES: Readonly<Record<string, readonly string[]>> = {
  AUTH_SESSION_MAX_AGE_SECONDS: ['AUTH_SESSION_TTL_SECONDS'],
  BUILD_VERSION: ['APP_VERSION', 'NEXT_PUBLIC_VERSION'],
  DB_HOST: ['DATABASE_HOST'],
  DB_NAME: ['DATABASE_NAME'],
  DB_PASSWORD: ['DATABASE_PASSWORD'],
  DB_POOL_MAX: ['DATABASE_POOL_MAX'],
  DB_PORT: ['DATABASE_PORT'],
  DB_SSL: ['DATABASE_SSL_MODE'],
  DB_USER: ['DATABASE_USER'],
  GIT_COMMIT: ['COMMIT_SHA', 'GIT_SHA', 'APP_REVISION'],
  OIDC_ISSUER: ['OIDC_ISSUER_URL'],
  PUBLIC_URL: ['NEXTAUTH_URL'],
  REDIS_SENTINELS: ['REDIS_SENTINEL_HOSTS', 'REDIS_SENTINEL_NODES'],
};

/** Old address parts give way to a whole address and to SQLite, instead of conflicting with them. */
const ADDRESS_PARTS = new Set(['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD']);

// On globalThis because every entry point of the package is bundled with its own copy of this module.
const WARNED = Symbol.for('@agent-fabric/core:env-old-names');

function warnedNames(): Set<string> {
  const store = globalThis as { [WARNED]?: Set<string> };
  return (store[WARNED] ??= new Set());
}

/** Lets the log lines about old names appear again; meant for tests. */
export function resetOldNameWarnings(): void {
  warnedNames().clear();
}

function warnOnce(oldName: string, message: string): void {
  if (warnedNames().has(oldName)) return;
  warnedNames().add(oldName);
  console.warn(`[env] ${message}`);
}

function isSet(name: string, env: NodeJS.ProcessEnv): boolean {
  return Boolean(env[`${name}_FILE`]) || Boolean(env[name]?.trim());
}

function readNamed(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const filePath = env[`${name}_FILE`];
  if (filePath !== undefined && filePath !== '') {
    return readSecretFile(filePath, name);
  }
  const inline = env[name];
  if (inline === undefined) return undefined;
  return inline.replace(TRAILING_NEWLINES, '');
}

/**
 * The name to read for a setting: `name`, or the first of `olds` that is set
 * when `name` is not. Writes the log line about each old name that is set.
 */
export function settingName(name: string, olds: readonly string[], env: NodeJS.ProcessEnv): string {
  const found = olds.filter((old) => isSet(old, env));
  if (found.length === 0) return name;

  let reason: string | undefined;
  if (isSet(name, env)) {
    reason = `${name} is set`;
  } else if (ADDRESS_PARTS.has(name)) {
    if (isSet('DATABASE_URL', env)) reason = 'DATABASE_URL is set';
    else if (readNamed('DB_BACKEND', env)?.trim().toLowerCase() === 'sqlite') reason = 'DB_BACKEND is sqlite';
  }

  const used = reason === undefined ? found[0] : undefined;
  for (const old of found) {
    if (old === used) warnOnce(old, `${old} is an old name; use ${name}`);
    else warnOnce(old, `${old} is ignored because ${reason ?? `${used} is set`}`);
  }
  return used ?? name;
}

/**
 * Returns the value of `<name>_FILE` if set, otherwise `process.env[name]`.
 * When core's name is unset, its old names ({@link ENV_OLD_NAMES}) are read the same way.
 */
export function getEnvOrFile(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const olds = Object.hasOwn(ENV_OLD_NAMES, name) ? ENV_OLD_NAMES[name]! : [];
  return readNamed(settingName(name, olds, env), env);
}

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

/** Parses a boolean env var. Unset or empty gives the fallback; anything unreadable throws, naming the setting. */
export function getEnvBool(name: string, fallback = false, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = getEnvOrFile(name, env);
  if (raw === undefined || raw.trim() === '') return fallback;
  const normalized = raw.trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  throw new Error(`Invalid boolean for ${name}: expected 1/0, true/false, yes/no or on/off`);
}

/** Parses a whole-number env var. Unset or empty gives the fallback; anything unreadable throws, naming the setting. */
export function getEnvInt(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = getEnvOrFile(name, env);
  if (raw === undefined || raw.trim() === '') return fallback;
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (!/^[+-]?\d+$/.test(trimmed) || !Number.isFinite(parsed)) {
    throw new Error(`Invalid integer for ${name}: expected a whole number`);
  }
  return parsed;
}

export interface EnvIntStrictOptions {
  fallback: number;
  min?: number;
  max?: number;
}

export interface EnvBoolStrictOptions {
  fallback: boolean;
}

const DIGITS_ONLY = /^\d+$/;

/**
 * Parses an integer env var strictly: digits only, a safe integer and inside
 * the bounds. Unset returns the fallback; anything else throws naming the setting.
 */
export function getEnvIntStrict(
  name: string,
  options: EnvIntStrictOptions,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = getEnvOrFile(name, env);
  if (raw === undefined) return options.fallback;
  const trimmed = raw.trim();
  if (!DIGITS_ONLY.test(trimmed)) {
    throw new Error(`Invalid integer for ${name}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Invalid integer for ${name}: not a safe integer`);
  }
  if (options.min !== undefined && parsed < options.min) {
    throw new Error(`Invalid integer for ${name}: below minimum ${options.min}`);
  }
  if (options.max !== undefined && parsed > options.max) {
    throw new Error(`Invalid integer for ${name}: above maximum ${options.max}`);
  }
  return parsed;
}

/**
 * Parses a boolean env var strictly from 1/0, true/false, yes/no or on/off.
 * Unset returns the fallback; anything else throws naming the setting.
 */
export function getEnvBoolStrict(
  name: string,
  options: EnvBoolStrictOptions,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = getEnvOrFile(name, env);
  if (raw === undefined) return options.fallback;
  const normalized = raw.trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  throw new Error(`Invalid boolean for ${name}`);
}

/** Returns the value when non-empty, otherwise throws a descriptive error. */
export function requireEnvOrFile(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = getEnvOrFile(name, env);
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable ${name} (or ${name}_FILE)`);
  }
  return value;
}
