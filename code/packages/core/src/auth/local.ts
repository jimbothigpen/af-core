/**
 * Local admin authentication for `@agent-fabric/core/auth`.
 *
 * Passwords are hashed with `scrypt` and compared in constant time. The admin
 * account can be bootstrapped from the environment
 * (`LOCAL_ADMIN_USERNAME` + `LOCAL_ADMIN_PASSWORD_HASH`) or, on a fresh
 * standalone install, through the first-run helper below.
 */

import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { getEnvOrFile } from '../config/env.js';

/** scrypt cost parameters. `N` must be a power of two. */
export interface ScryptParams {
  N: number;
  r: number;
  p: number;
  keylen: number;
}

export const DEFAULT_SCRYPT_PARAMS: ScryptParams = {
  N: 16_384,
  r: 8,
  p: 1,
  keylen: 64,
};

export const PASSWORD_HASH_PREFIX = 'scrypt';
const SALT_BYTES = 16;
const HASH_PATTERN = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+)$/;

export interface LocalAdminCredentials {
  username: string;
  passwordHash: string;
}

/** Hashes a plaintext password into `scrypt$N$r$p$salt$hash`. */
export async function hashPassword(
  password: string,
  params: ScryptParams = DEFAULT_SCRYPT_PARAMS,
  salt: Buffer = randomBytes(SALT_BYTES),
): Promise<string> {
  if (password.length === 0) throw new Error('Password must not be empty');
  const derived = await scryptWithParams(password, salt, params);
  return [
    PASSWORD_HASH_PREFIX,
    params.N,
    params.r,
    params.p,
    salt.toString('base64'),
    derived.toString('base64'),
  ].join('$');
}

async function scryptWithParams(password: string, salt: Buffer, params: ScryptParams): Promise<Buffer> {
  const derived = await new Promise<Buffer>((resolve, reject) => {
    scryptCallback(password, salt, params.keylen, { N: params.N, r: params.r, p: params.p }, (error, key) => {
      if (error) reject(error);
      else resolve(key as Buffer);
    });
  });
  return derived;
}

/** Parses a stored hash, returning `null` for malformed values. */
export function parsePasswordHash(stored: string): { params: ScryptParams; salt: Buffer; hash: Buffer } | null {
  const match = HASH_PATTERN.exec(stored);
  if (!match) return null;
  const [, n, r, p, saltB64, hashB64] = match as unknown as [string, string, string, string, string, string];
  const params: ScryptParams = {
    N: Number.parseInt(n, 10),
    r: Number.parseInt(r, 10),
    p: Number.parseInt(p, 10),
    keylen: Buffer.from(hashB64, 'base64').length,
  };
  if (!Number.isFinite(params.N) || !Number.isFinite(params.r) || !Number.isFinite(params.p)) return null;
  if (params.N <= 0 || params.r <= 0 || params.p <= 0 || params.keylen <= 0) return null;
  return { params, salt: Buffer.from(saltB64, 'base64'), hash: Buffer.from(hashB64, 'base64') };
}

/**
 * Verifies a password against a stored `scrypt$…` hash in constant time.
 * Malformed hashes return `false` rather than throwing.
 */
export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  if (!stored) return false;
  const parsed = parsePasswordHash(stored);
  if (!parsed) return false;
  let derived: Buffer;
  try {
    derived = await scryptWithParams(password, parsed.salt, parsed.params);
  } catch {
    return false;
  }
  if (derived.length !== parsed.hash.length) return false;
  return timingSafeEqual(derived, parsed.hash);
}

/** Reads `LOCAL_ADMIN_USERNAME` + `LOCAL_ADMIN_PASSWORD_HASH` from the env. */
export function getEnvLocalAdmin(env: NodeJS.ProcessEnv = process.env): LocalAdminCredentials | null {
  const username = getEnvOrFile('LOCAL_ADMIN_USERNAME', env)?.trim();
  const passwordHash = getEnvOrFile('LOCAL_ADMIN_PASSWORD_HASH', env)?.trim();
  if (!username || !passwordHash) return null;
  return { username, passwordHash };
}

/** True when an env-bootstrapped local admin is configured. */
export function hasEnvLocalAdmin(env: NodeJS.ProcessEnv = process.env): boolean {
  return getEnvLocalAdmin(env) !== null;
}

export interface FirstRunStore {
  /** Number of existing users; used to detect a fresh install. */
  countUsers(): Promise<number> | number;
  /** Persists the bootstrapped admin. */
  createUser(input: { username: string; passwordHash: string; role: 'admin' }): Promise<void> | void;
}

export interface FirstRunBootstrapOptions {
  store: FirstRunStore;
  username: string;
  password: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * First-run bootstrap helper.
 *
 * Returns the env-configured admin when present (without touching the store).
 * Otherwise, when the store is still empty, hashes the supplied password and
 * creates the admin. When users already exist and no env admin is configured,
 * returns `null` so the caller can fall back to normal login.
 */
export async function bootstrapFirstRunAdmin(
  options: FirstRunBootstrapOptions,
): Promise<LocalAdminCredentials | null> {
  const env = options.env ?? process.env;
  const envAdmin = getEnvLocalAdmin(env);
  if (envAdmin) return envAdmin;

  const existing = await options.store.countUsers();
  if (existing > 0) return null;

  const passwordHash = await hashPassword(options.password);
  await options.store.createUser({ username: options.username, passwordHash, role: 'admin' });
  return { username: options.username, passwordHash };
}

/** True when the deployment still needs a first-run admin bootstrap. */
export async function needsFirstRunBootstrap(
  store: Pick<FirstRunStore, 'countUsers'>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (hasEnvLocalAdmin(env)) return false;
  return (await store.countUsers()) === 0;
}