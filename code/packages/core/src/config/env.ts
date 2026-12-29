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

/** Returns the value of `<name>_FILE` if set, otherwise `process.env[name]`. */
export function getEnvOrFile(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const filePath = env[`${name}_FILE`];
  if (filePath !== undefined && filePath !== '') {
    return readSecretFile(filePath, name);
  }
  const inline = env[name];
  if (inline === undefined) return undefined;
  return inline.replace(TRAILING_NEWLINES, '');
}

/**
 * The environment value of a setting: `env`, then each of `envAliases`. An empty boolean
 * counts as unset when there is an alias to fall back to.
 */
export function getSettingEnvValue(
  field: { type: string; env?: string; envAliases?: readonly string[] },
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const names = [...(field.env ? [field.env] : []), ...(field.envAliases ?? [])];
  for (const name of names) {
    const value = getEnvOrFile(name, env);
    if (value === undefined || (field.envAliases && field.type === 'boolean' && value.trim() === '')) continue;
    return value;
  }
  return undefined;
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
