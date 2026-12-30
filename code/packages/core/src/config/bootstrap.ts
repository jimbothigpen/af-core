import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * Bootstrap configuration object stored on disk before database-backed settings
 * are available.
 */
export type BootstrapConfig = Record<string, unknown>;

/** Options for resolving, loading, and saving the bootstrap config file. */
export interface BootstrapConfigOptions {
  /** Explicit path to the bootstrap config file. Overrides env and default resolution. */
  path?: string;
  /** Environment variables used for path resolution (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_DIR_NAME = 'agent-fabric';
const DEFAULT_FILE_NAME = 'bootstrap.json';
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

function isPlainObject(value: unknown): value is BootstrapConfig {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Resolves the filesystem path to the bootstrap config JSON file.
 *
 * Resolution order:
 * 1. `options.path` (when non-empty)
 * 2. `env.AF_BOOTSTRAP_PATH`
 * 3. `env.XDG_CONFIG_HOME/agent-fabric/bootstrap.json`
 * 4. `(env.HOME || os.homedir())/.config/agent-fabric/bootstrap.json`
 */
export function resolveBootstrapPath(options?: BootstrapConfigOptions): string {
  if (options?.path !== undefined && options.path.trim() !== '') {
    return resolve(options.path.trim());
  }

  const env = options?.env ?? process.env;
  const envPath = env.AF_BOOTSTRAP_PATH?.trim();
  if (envPath) {
    return resolve(envPath);
  }

  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome) {
    return join(resolve(xdgConfigHome), DEFAULT_DIR_NAME, DEFAULT_FILE_NAME);
  }

  const home = env.HOME?.trim() || homedir();
  return join(resolve(home), '.config', DEFAULT_DIR_NAME, DEFAULT_FILE_NAME);
}

/**
 * Loads the bootstrap config JSON file.
 *
 * Returns `{}` when the file does not exist. Throws a clear `Error` when the
 * file contains invalid JSON or a non-object JSON root.
 */
export function loadBootstrapConfig(options?: BootstrapConfigOptions): BootstrapConfig {
  const filePath = resolveBootstrapPath(options);

  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (isEnoent(error)) {
      return {};
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid bootstrap config JSON at ${filePath}: ${message}`, {
      cause: error,
    });
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid bootstrap config at ${filePath}: expected a JSON object`);
  }

  return parsed;
}

/**
 * Saves the bootstrap config JSON file atomically with `0o600` file permissions.
 * A newly created parent directory is given `0o700`; an existing one keeps its mode.
 */
export function saveBootstrapConfig(
  config: BootstrapConfig,
  options?: BootstrapConfigOptions,
): void {
  if (!isPlainObject(config)) {
    throw new TypeError('Bootstrap config must be a plain JSON object');
  }

  const filePath = resolveBootstrapPath(options);
  const dir = dirname(filePath);
  const dirExisted = existsSync(dir);

  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  if (!dirExisted) {
    chmodSync(dir, DIR_MODE);
  }

  const tmpPath = join(
    dir,
    `.${basename(filePath)}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`,
  );
  const serialized = `${JSON.stringify(config, null, 2)}\n`;

  try {
    writeFileSync(tmpPath, serialized, {
      encoding: 'utf8',
      mode: FILE_MODE,
      flag: 'wx',
    });
    chmodSync(tmpPath, FILE_MODE);
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of the temporary file.
    }
    throw error;
  }
}
