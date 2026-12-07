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
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read ${name}_FILE at "${path}": ${reason}`, { cause: error });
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

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

/** Parses a boolean env var, falling back when unset or unrecognized. */
export function getEnvBool(name: string, fallback = false, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = getEnvOrFile(name, env);
  if (raw === undefined || raw === '') return fallback;
  const normalized = raw.trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  return fallback;
}

/** Parses an integer env var, falling back when unset or not a finite integer. */
export function getEnvInt(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = getEnvOrFile(name, env);
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Returns the value when non-empty, otherwise throws a descriptive error. */
export function requireEnvOrFile(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = getEnvOrFile(name, env);
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable ${name} (or ${name}_FILE)`);
  }
  return value;
}
