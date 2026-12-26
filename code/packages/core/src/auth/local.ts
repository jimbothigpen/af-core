/**
 * Local admin authentication for `@agent-fabric/core/auth`.
 *
 * Passwords are hashed with `scrypt` and compared in constant time. The admin
 * account can be bootstrapped from the environment
 * (`LOCAL_ADMIN_USERNAME` + `LOCAL_ADMIN_PASSWORD_HASH`) or, on a fresh
 * standalone install, through the first-run helper below.
 */

import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { PUBLIC_ERROR_SYMBOL } from '../ops/publicErrorMark.js';
import { getEnvBool, getEnvOrFile } from '../config/env.js';
import { DEFAULT_TENANT_ID, createActor, normalizeTenantId, type Actor } from './actor.js';
import { isLocalLoginEnabled } from './login.js';
import type { AsyncSessionManager, SessionManager, SessionTokenPayload } from './session.js';

/** scrypt cost parameters. `N` must be a power of two. */
export interface ScryptParams {
  N: number;
  r: number;
  p: number;
  keylen: number;
  /**
   * Memory ceiling in bytes for `crypto.scrypt`. Defaults to `128 * N * r * 2`
   * (twice the 128·N·r derivation cost), which is required for `N >= 2^17`:
   * Node's default ceiling (32 MiB) makes `N = 2^17, r = 8` throw.
   */
  maxmem?: number;
}

/** Default memory ceiling derived from the cost parameters. */
export function scryptMaxmem(params: Pick<ScryptParams, 'N' | 'r' | 'maxmem'>): number {
  if (params.maxmem !== undefined) return params.maxmem;
  return 128 * params.N * params.r * 2;
}

/**
 * scrypt parameters for **new** password hashes.
 *
 * `N = 2^17` (131072) with `r = 8` needs ~128 MiB and roughly 0.3–1 s per hash
 * on modern hardware — a deliberate offline-cracking cost. Stored hashes use the
 * self-describing `scrypt$N$r$p$salt$hash` format and carry their own
 * parameters, so verification uses the hash's embedded parameters and
 * `authenticateLocalUser` transparently rehashes below-default hashes on login
 * (when `store.setPassword` is provided).
 */
export const DEFAULT_SCRYPT_PARAMS: ScryptParams = {
  N: 131_072,
  r: 8,
  p: 1,
  keylen: 64,
};

/**
 * Lower-cost scrypt parameters (`N = 16384`, `r = 8`, `p = 1`); retained for
 * legacy-hash verification tests and migration. Stored `scrypt$N$r$p$salt$hash`
 * strings carry their own parameters, so `verifyPassword` does not depend on
 * this constant at runtime.
 */
export const LEGACY_SCRYPT_PARAMS: ScryptParams = {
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
    scryptCallback(
      password,
      salt,
      params.keylen,
      { N: params.N, r: params.r, p: params.p, maxmem: scryptMaxmem(params) },
      (error, key) => {
        if (error) reject(error);
        else resolve(key as Buffer);
      },
    );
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

/** True when `encodedHash` uses weaker scrypt parameters than `targetParams`. */
export function needsPasswordRehash(
  encodedHash: string,
  targetParams: ScryptParams = DEFAULT_SCRYPT_PARAMS,
): boolean {
  const parsed = parsePasswordHash(encodedHash);
  if (!parsed) return false;
  const { params } = parsed;
  return (
    params.N < targetParams.N ||
    params.r < targetParams.r ||
    params.p < targetParams.p ||
    params.keylen < targetParams.keylen
  );
}

export type LegacyPasswordVerifier = (
  password: string,
  stored: string,
) => Promise<boolean> | boolean;

export interface VerifyPasswordOptions {
  /**
   * Optional ordered list of legacy password verifiers tried when `stored`
   * does not match the current `scrypt$N$r$p$salt$hash` format.
   */
  legacy?: readonly LegacyPasswordVerifier[];
}

function scryptDefault(password: string, salt: string | Buffer, keylen: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scryptCallback(password, salt, keylen, (error, key) => {
      if (error) reject(error);
      else resolve(key as Buffer);
    });
  });
}

/** Legacy `af-task` password verifier (`<salt base64>:<hash base64>`). */
export async function taskSaltHash(password: string, encoded: string): Promise<boolean> {
  const [saltValue, hashValue, ...extra] = encoded.split(':');
  if (!saltValue || !hashValue || extra.length) return false;
  const expected = Buffer.from(hashValue, 'base64');
  const salt = Buffer.from(saltValue, 'base64');
  if (expected.length === 0 || salt.length === 0) return false;
  const actual = await scryptDefault(password, salt, expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Legacy `af-msgs` password verifier (`scrypt$<salt>$<hash base64url>`). */
export async function msgsScrypt(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split('$');
  if (parts.length !== 3) return false;
  const [algorithm, salt, expected] = parts as [string, string, string];
  if (algorithm !== 'scrypt' || !salt || !expected) return false;
  const target = Buffer.from(expected, 'base64url');
  if (target.length === 0) return false;
  const hash = await scryptDefault(password, salt, 64);
  return target.length === hash.length && timingSafeEqual(target, hash);
}

/**
 * Verifies a password against a stored `scrypt$…` hash in constant time,
 * optionally falling back to `options.legacy` verifiers for older formats.
 * Malformed hashes return `false` rather than throwing.
 */
export async function verifyPassword(
  password: string,
  stored: string | null | undefined,
  options?: VerifyPasswordOptions,
): Promise<boolean> {
  if (!stored) return false;
  const parsed = parsePasswordHash(stored);
  if (parsed) {
    let derived: Buffer;
    try {
      derived = await scryptWithParams(password, parsed.salt, parsed.params);
    } catch {
      return false;
    }
    if (derived.length !== parsed.hash.length) return false;
    return timingSafeEqual(derived, parsed.hash);
  }
  if (options?.legacy) {
    for (const verifyLegacy of options.legacy) {
      try {
        if (await verifyLegacy(password, stored)) {
          return true;
        }
      } catch {
        // Malformed hashes for one legacy verifier must not block subsequent verifiers.
      }
    }
  }
  return false;
}

/** Runtime `LOCAL_ADMIN_ENABLED` flag (default `true`); `false` disables break-glass. */
export function isLocalAdminEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return getEnvBool('LOCAL_ADMIN_ENABLED', true, env);
}

/**
 * Reads `LOCAL_ADMIN_USERNAME` + `LOCAL_ADMIN_PASSWORD_HASH` from the env.
 * Returns `null` when `LOCAL_ADMIN_ENABLED=false`, even if both are set.
 */
export function getEnvLocalAdmin(env: NodeJS.ProcessEnv = process.env): LocalAdminCredentials | null {
  if (!isLocalAdminEnabled(env)) return null;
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
  /**
   * Atomically creates the first admin only when the store is empty.
   * Returns `true` if created, `false` if a user already existed.
   */
  createFirstUser?(input: { username: string; passwordHash: string; role: 'admin' }): Promise<boolean>;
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
  const user = { username: options.username, passwordHash, role: 'admin' as const };
  if (options.store.createFirstUser) {
    const created = await options.store.createFirstUser(user);
    if (!created) return null;
  } else {
    await options.store.createUser(user);
  }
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

export type LocalUserRole = 'admin' | 'user';

/** A local credential holder; never carries the plaintext password. */
export interface LocalUserRecord {
  id: string;
  username: string;
  passwordHash: string;
  role: LocalUserRole;
  isActive: boolean;
  /** Tenant scope; defaults to `'default'`. */
  tenantId?: string | null;
  email?: string | null;
  displayName?: string | null;
  /** Monotonic version bumped on credential, role, or activation changes to revoke stale sessions. */
  sessionVersion?: number;
  /** Timestamp of the most recent credential, role, or activation change. */
  passwordChangedAt?: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
  /** True when backed by read-only environment variables (`LOCAL_ADMIN_*`). */
  readOnly?: boolean;
}

/** Public projection of {@link LocalUserRecord} with `passwordHash` omitted. */
export type PublicLocalUser = Omit<LocalUserRecord, 'passwordHash'>;

/** Strips `passwordHash` from a {@link LocalUserRecord}. */
export function toPublicLocalUser(user: LocalUserRecord): PublicLocalUser {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    isActive: user.isActive,
    tenantId: normalizeTenantId(user.tenantId),
    email: user.email ?? null,
    displayName: user.displayName ?? null,
    ...(user.createdAt !== undefined ? { createdAt: user.createdAt } : {}),
    ...(user.updatedAt !== undefined ? { updatedAt: user.updatedAt } : {}),
    ...(user.readOnly ? { readOnly: true } : {}),
  };
}

export interface LocalUserCreateInput {
  username: string;
  passwordHash: string;
  role?: LocalUserRole;
  tenantId?: string | null;
  email?: string | null;
  displayName?: string | null;
  isActive?: boolean;
}

export interface LocalUserUpdateInput {
  role?: LocalUserRole;
  email?: string | null;
  displayName?: string | null;
  isActive?: boolean;
}

/** Thrown when creating a local user violates the `(tenant_id, username)` uniqueness constraint. */
export class LocalUserConflictError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status = 409 as const;
  readonly code = 'conflict' as const;

  constructor(message = 'Username already exists') {
    super(message);
    this.name = 'LocalUserConflictError';
  }
}

/** Thrown when a referenced local user does not exist. */
export class LocalUserNotFoundError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status = 404 as const;
  readonly code = 'not_found' as const;

  constructor(message = 'Local user not found') {
    super(message);
    this.name = 'LocalUserNotFoundError';
  }
}

/** Thrown when attempting to mutate a read-only environment break-glass account. */
export class LocalUserReadOnlyError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status = 403 as const;
  readonly code = 'read_only_user' as const;

  constructor(message = 'The env break-glass local admin is read-only; change LOCAL_ADMIN_* instead') {
    super(message);
    this.name = 'LocalUserReadOnlyError';
  }
}

export interface SetPasswordOptions {
  tenantId?: string;
  expectedPasswordHash?: string;
}

/**
 * Internal enumerable symbol marking stores whose `setPassword` natively
 * supports `{ tenantId, expectedPasswordHash }` compare-and-set options.
 * Preserved across shallow wrapper spreads (`{ ...store, setPassword }`).
 */
export const SET_PASSWORD_CAS_MARKER: unique symbol = Symbol.for('af-core/local-user-store-cas-set-password');

export type SetPasswordCasMarker =
  | boolean
  | {
      set?: LocalUserStore['setPassword'];
      cas?: LocalUserStore['compareAndSetPassword'];
    };

/**
 * Persistence contract for local users.
 *
 * Core carries the interface, the DB-backed Drizzle adapter, and the credential
 * checks; services can also supply their own adapter. The env-admin break-glass
 * implementation below works with no database at all.
 */
export interface LocalUserStore {
  readonly [SET_PASSWORD_CAS_MARKER]?: SetPasswordCasMarker;
  findByUsername(username: string, tenantId?: string): Promise<LocalUserRecord | null> | LocalUserRecord | null;
  /**
   * Returns all matching candidate accounts in precedence order (used by composite
   * stores so a DB row never prevents env break-glass authentication).
   */
  findCandidatesByUsername?(
    username: string,
    tenantId?: string,
  ): Promise<LocalUserRecord[]> | LocalUserRecord[];
  findById?(id: string, tenantId?: string): Promise<LocalUserRecord | null> | LocalUserRecord | null;
  listUsers?(tenantId?: string): Promise<LocalUserRecord[]> | LocalUserRecord[];
  countUsers?(tenantId?: string): Promise<number> | number;
  createUser(input: LocalUserCreateInput): Promise<LocalUserRecord> | LocalUserRecord;
  createFirstUser?(input: { username: string; passwordHash: string; role: 'admin' }): Promise<boolean>;
  updateUser?(
    id: string,
    patch: LocalUserUpdateInput,
    tenantId?: string,
  ): Promise<LocalUserRecord | null> | LocalUserRecord | null;
  setPassword?(
    id: string,
    passwordHash: string,
    tenantIdOrOptions?: string | SetPasswordOptions,
    expectedPasswordHash?: string,
  ): Promise<boolean | void> | boolean | void;
  /**
   * Atomically updates `passwordHash` only if the stored hash still equals
   * `expectedPasswordHash` (returns `true` on swap). Used for login rehash
   * without overwriting concurrent admin resets or bumping `sessionVersion`.
   */
  compareAndSetPassword?(
    id: string,
    passwordHash: string,
    expectedPasswordHash: string,
    tenantId?: string,
  ): Promise<boolean> | boolean;
  setActive?(id: string, isActive: boolean, tenantId?: string): Promise<void> | void;
  /**
   * Atomically increments `sessionVersion` for the user (revoking all active
   * session cookies for that account) and returns the new version if known.
   */
  bumpSessionVersion?(id: string, tenantId?: string): Promise<number | void> | number | void;
}

export interface AuthenticateLocalOptions {
  /** Tenant scope for user lookup and rehash writes; defaults to the store's default tenant. */
  tenantId?: string;
  /**
   * Max accepted password length; over-long inputs are rejected, but the dummy
   * scrypt verify still runs so the response timing matches a real attempt.
   */
  maxPasswordChars?: number;
  /**
   * scrypt params for the timing-equalising dummy verify. MUST match the params
   * used to hash stored passwords, or the unknown-user path costs a different
   * amount of work and leaks account existence through timing.
   */
  dummyParams?: ScryptParams;
  /**
   * Transparently rehash and persist stored passwords whose scrypt cost is
   * below `rehashParams` on successful login (default `true`).
   */
  rehashOnLogin?: boolean;
  /** Target scrypt params for transparent login rehash (default `DEFAULT_SCRYPT_PARAMS`). */
  rehashParams?: ScryptParams;
  /**
   * Legacy password verifiers tried when a stored hash is not in the current
   * `scrypt$N$r$p$salt$hash` format. Defaults to `[taskSaltHash, msgsScrypt]`.
   */
  legacy?: readonly LegacyPasswordVerifier[];
  /** Warning sink for operator-visible auth anomalies (such as case collisions); defaults to `console.warn`. */
  warn?: (message: string) => void;
}

/**
 * Folds ASCII `A-Z` to `a-z` only, matching SQLite `lower()` and Postgres
 * `translate()` regardless of database locale.
 */
export function foldAsciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function isConcurrentCredentialChange(previous: LocalUserRecord, latest: LocalUserRecord): boolean {
  if (
    previous.sessionVersion !== undefined &&
    latest.sessionVersion !== undefined &&
    latest.sessionVersion !== previous.sessionVersion
  ) {
    return true;
  }
  if (latest.passwordChangedAt) {
    const prevMs = previous.passwordChangedAt ? previous.passwordChangedAt.getTime() : null;
    if (prevMs === null || latest.passwordChangedAt.getTime() > prevMs) {
      return true;
    }
  }
  return false;
}

/**
 * Verifies a username/password against a `LocalUserStore`.
 *
 * The username is compared in constant time and an unknown or inactive user
 * still performs a dummy `scrypt` verify, so response timing does not reveal
 * whether the account exists. Returns the record on success, else `null`.
 */
export async function authenticateLocalUser(
  store: LocalUserStore,
  credentials: { username: string; password: string; tenantId?: string },
  options: AuthenticateLocalOptions = {},
): Promise<LocalUserRecord | null> {
  const maxPasswordChars = options.maxPasswordChars ?? 1024;
  const username = String(credentials.username ?? '').trim();
  const password = String(credentials.password ?? '');
  const rawTenantId = credentials.tenantId ?? options.tenantId;
  const tenantId = rawTenantId !== undefined ? normalizeTenantId(rawTenantId) : undefined;

  if (!username || password.length === 0 || password.length > maxPasswordChars) {
    await dummyVerify(password, options.dummyParams);
    return null;
  }

  const warn = options.warn ?? ((message: string) => console.warn(message));
  let candidates: LocalUserRecord[];
  try {
    if (store.findCandidatesByUsername) {
      candidates = await store.findCandidatesByUsername(username, tenantId);
    } else {
      const user = await store.findByUsername(username, tenantId);
      candidates = user ? [user] : [];
    }
  } catch (error) {
    if (error instanceof LocalUserConflictError) {
      warn(`[auth] Local username case collision on sign-in for "${username}": ${error.message}`);
      await dummyVerify(password, options.dummyParams);
      return null;
    }
    throw error;
  }

  // Always run the dummy path when no candidate exists so timing is flat.
  if (candidates.length === 0) {
    await dummyVerify(password, options.dummyParams);
    return null;
  }

  const normalizedUsername = foldAsciiLower(username);
  const matchingDbCandidates = candidates.filter(
    (candidate) =>
      !candidate.readOnly &&
      timingSafeEqualString(foldAsciiLower(candidate.username.trim()), normalizedUsername),
  );
  let effectiveCandidates = candidates;
  if (matchingDbCandidates.length > 1) {
    const exactDbMatches = matchingDbCandidates.filter((candidate) =>
      timingSafeEqualString(candidate.username.trim(), username),
    );
    if (exactDbMatches.length === 1) {
      const exactMatch = exactDbMatches[0]!;
      effectiveCandidates = candidates.filter((candidate) => candidate.readOnly || candidate === exactMatch);
    } else {
      warn(
        `[auth] Local username case collision on sign-in for "${username}": ${matchingDbCandidates.map((c) => c.username).join(', ')}`,
      );
      effectiveCandidates = candidates.filter((candidate) => candidate.readOnly);
      if (effectiveCandidates.length === 0) {
        await dummyVerify(password, options.dummyParams);
        return null;
      }
    }
  }

  const legacy = options.legacy ?? [taskSaltHash, msgsScrypt];
  let authenticated: LocalUserRecord | null = null;
  for (const candidate of effectiveCandidates) {
    const usernameMatches = timingSafeEqualString(foldAsciiLower(candidate.username.trim()), normalizedUsername);
    const verified = await verifyPassword(password, candidate.passwordHash, { legacy });
    if (!authenticated && usernameMatches && candidate.isActive && verified) {
      authenticated = candidate;
      break;
    }
  }

  if (!authenticated) return null;

  const targetParams = options.rehashParams ?? DEFAULT_SCRYPT_PARAMS;
  if (
    options.rehashOnLogin !== false &&
    !authenticated.readOnly &&
    authenticated.passwordHash &&
    (needsPasswordRehash(authenticated.passwordHash, targetParams) ||
      !parsePasswordHash(authenticated.passwordHash))
  ) {
    const writeTenantId = tenantId ?? (authenticated.tenantId ? normalizeTenantId(authenticated.tenantId) : undefined);
    const resolveAfterCas = async (swapped: boolean | void): Promise<LocalUserRecord | null> => {
      if (swapped === true) {
        return { ...authenticated, passwordHash: upgradedHash };
      }
      if (store.findById) {
        const latest = (await store.findById(authenticated.id, writeTenantId)) ?? null;
        if (!latest || !latest.isActive || isConcurrentCredentialChange(authenticated, latest)) {
          return null;
        }
        return latest;
      }
      return swapped === false ? null : { ...authenticated, passwordHash: upgradedHash };
    };

    const marker = store[SET_PASSWORD_CAS_MARKER];
    const casOverridden =
      typeof marker === 'object' &&
      marker !== null &&
      marker.cas !== undefined &&
      store.compareAndSetPassword !== marker.cas;
    const useSetPasswordCas = Boolean(marker) && !casOverridden && Boolean(store.setPassword);

    let upgradedHash = '';
    if (useSetPasswordCas && store.setPassword) {
      try {
        upgradedHash = await hashPassword(password, targetParams);
        const swapped = await store.setPassword(authenticated.id, upgradedHash, {
          tenantId: writeTenantId,
          expectedPasswordHash: authenticated.passwordHash,
        });
        return await resolveAfterCas(swapped);
      } catch {
        // Fail open: never fail a valid login if an unexpected storage error occurs.
      }
    } else if (store.compareAndSetPassword) {
      try {
        upgradedHash = await hashPassword(password, targetParams);
        const swapped = await store.compareAndSetPassword(
          authenticated.id,
          upgradedHash,
          authenticated.passwordHash,
          writeTenantId,
        );
        return await resolveAfterCas(swapped);
      } catch {
        // Fail open: never fail a valid login if an unexpected storage error occurs.
      }
    } else if (store.setPassword) {
      try {
        upgradedHash = await hashPassword(password, targetParams);
        if (store.findById) {
          const current = (await store.findById(authenticated.id, writeTenantId)) ?? null;
          if (
            !current ||
            !current.isActive ||
            current.passwordHash !== authenticated.passwordHash ||
            isConcurrentCredentialChange(authenticated, current)
          ) {
            return null;
          }
        }
        await store.setPassword(authenticated.id, upgradedHash, writeTenantId);
        return { ...authenticated, passwordHash: upgradedHash };
      } catch {
        // Fail open: read-only stores (e.g. createEnvLocalAdminStore) throw on
        // setPassword; never fail a valid login when upgrading the stored hash.
      }
    }
  }
  return authenticated;
}

/** Constant-time string compare that never throws on length mismatch. */
function timingSafeEqualString(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) {
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

const DUMMY_HASH_CACHE = new Map<string, string>();

/** Runs one scrypt derivation so a missing user costs the same as a wrong password. */
async function dummyVerify(password: string, params: ScryptParams = DEFAULT_SCRYPT_PARAMS): Promise<void> {
  const key = `${params.N}:${params.r}:${params.p}:${params.keylen}`;
  let hash = DUMMY_HASH_CACHE.get(key);
  if (!hash) {
    hash = await hashPassword('af-core-dummy-password', params, Buffer.alloc(16));
    DUMMY_HASH_CACHE.set(key, hash);
  }
  await verifyPassword(password, hash);
}

const ENV_ADMIN_SESSION_VERSION_DOMAIN = 'af-core:env-admin-session-v1:';

/**
 * Derives a deterministic positive 31-bit integer `sessionVersion` from the
 * break-glass `passwordHash`, so rotating `LOCAL_ADMIN_PASSWORD_HASH`
 * automatically invalidates previously minted break-glass session cookies.
 */
function deriveEnvAdminSessionVersion(passwordHash: string): number {
  const digest = createHash('sha256')
    .update(ENV_ADMIN_SESSION_VERSION_DOMAIN)
    .update(passwordHash)
    .digest();
  return (digest.readUInt32BE(0) & 0x7fff_fffe) + 1;
}

/**
 * Env-only break-glass `LocalUserStore` (no database).
 *
 * Reads `LOCAL_ADMIN_USERNAME` + `LOCAL_ADMIN_PASSWORD_HASH` and is read-only:
 * mutation methods throw, because rotating a break-glass admin is an env
 * change, not a database edit. Returns `null` when no env admin is configured.
 */
export function createEnvLocalAdminStore(
  env: NodeJS.ProcessEnv = process.env,
): LocalUserStore | null {
  const admin = getEnvLocalAdmin(env);
  if (!admin) return null;

  const record: LocalUserRecord = {
    id: `env:${admin.username}`,
    username: admin.username,
    passwordHash: admin.passwordHash,
    role: 'admin',
    isActive: true,
    tenantId: DEFAULT_TENANT_ID,
    sessionVersion: deriveEnvAdminSessionVersion(admin.passwordHash),
    readOnly: true,
  };

  const readOnly = (): never => {
    throw new LocalUserReadOnlyError('The env break-glass local admin is read-only; change LOCAL_ADMIN_* instead');
  };

  const inDefaultTenant = (tenantId?: string): boolean =>
    tenantId === undefined || normalizeTenantId(tenantId) === DEFAULT_TENANT_ID;

  return {
    findByUsername: (username, tenantId) =>
      inDefaultTenant(tenantId) &&
      timingSafeEqualString(foldAsciiLower(username.trim()), foldAsciiLower(admin.username.trim()))
        ? record
        : null,
    findById: (id, tenantId) => (inDefaultTenant(tenantId) && id === record.id ? record : null),
    listUsers: (tenantId) => (inDefaultTenant(tenantId) ? [record] : []),
    countUsers: (tenantId) => (inDefaultTenant(tenantId) ? 1 : 0),
    createUser: readOnly,
    updateUser: readOnly,
    setPassword: readOnly,
    setActive: readOnly,
  };
}

export interface CompositeLocalUserStoreOptions {
  dbStore: LocalUserStore;
  env?: NodeJS.ProcessEnv;
}

/**
 * Constant-time case-normalized check against the configured env break-glass
 * username (`LOCAL_ADMIN_USERNAME`). Returns `false` when break-glass is off.
 */
export function isBreakGlassUsername(username: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const admin = getEnvLocalAdmin(env);
  if (!admin) return false;
  const candidate = foldAsciiLower(username.trim());
  const target = foldAsciiLower(admin.username.trim());
  return candidate.length > 0 && timingSafeEqualString(candidate, target);
}

/**
 * Composite `LocalUserStore` combining a mutable DB store with the optional
 * read-only `LOCAL_ADMIN_*` break-glass account.
 *
 * - Reads check `dbStore` first and fall back to `createEnvLocalAdminStore(env)`
 *   when `LOCAL_LOGIN_ENABLED` and `LOCAL_ADMIN_ENABLED` allow it.
 * - `createUser` rejects usernames colliding with the env break-glass admin.
 * - Mutations target `dbStore` only and reject virtual `env:` accounts with
 *   {@link LocalUserReadOnlyError}.
 */
export function createCompositeLocalUserStore(options: CompositeLocalUserStoreOptions): LocalUserStore {
  const { dbStore } = options;
  const env = options.env ?? process.env;

  const activeEnvStore = (): LocalUserStore | null =>
    isLocalLoginEnabled(env) ? createEnvLocalAdminStore(env) : null;

  const assertMutableId = async (id: string, tenantId?: string): Promise<void> => {
    const envStore = createEnvLocalAdminStore(env);
    if (envStore?.findById?.(id, tenantId) != null) {
      throw new LocalUserReadOnlyError();
    }
    if (id.startsWith('env:') && !(await dbStore.findById?.(id, tenantId))) {
      throw new LocalUserReadOnlyError();
    }
  };

  const setPassword: NonNullable<LocalUserStore['setPassword']> = async (
    id,
    passwordHash,
    tenantIdOrOptions,
    expectedPasswordHash,
  ) => {
    const tenantId =
      typeof tenantIdOrOptions === 'string' ? tenantIdOrOptions : tenantIdOrOptions?.tenantId;
    await assertMutableId(id, tenantId);
    if (!dbStore.setPassword) {
      throw new Error('Backing store does not support setPassword');
    }
    return await dbStore.setPassword(id, passwordHash, tenantIdOrOptions, expectedPasswordHash);
  };

  const compareAndSetPassword: LocalUserStore['compareAndSetPassword'] = dbStore.compareAndSetPassword
    ? async (id: string, passwordHash: string, expectedPasswordHash: string, tenantId?: string) => {
        await assertMutableId(id, tenantId);
        return dbStore.compareAndSetPassword!(id, passwordHash, expectedPasswordHash, tenantId);
      }
    : undefined;

  return {
    ...(dbStore[SET_PASSWORD_CAS_MARKER]
      ? { [SET_PASSWORD_CAS_MARKER]: { set: setPassword, cas: compareAndSetPassword } }
      : {}),
    async findByUsername(username, tenantId) {
      if (!isLocalLoginEnabled(env)) return null;
      const dbUser = await dbStore.findByUsername(username, tenantId);
      if (dbUser) return dbUser;
      const envStore = activeEnvStore();
      return envStore ? await envStore.findByUsername(username, tenantId) : null;
    },

    async findCandidatesByUsername(username, tenantId) {
      if (!isLocalLoginEnabled(env)) return [];
      const candidates: LocalUserRecord[] = [];
      if (dbStore.findCandidatesByUsername) {
        candidates.push(...(await dbStore.findCandidatesByUsername(username, tenantId)));
      } else {
        const dbUser = await dbStore.findByUsername(username, tenantId);
        if (dbUser) candidates.push(dbUser);
      }
      const envStore = activeEnvStore();
      if (envStore) {
        const envUser = await envStore.findByUsername(username, tenantId);
        if (envUser) candidates.push(envUser);
      }
      return candidates;
    },

    async findById(id, tenantId) {
      const dbUser = (await dbStore.findById?.(id, tenantId)) ?? null;
      if (dbUser) return dbUser;
      const envStore = activeEnvStore();
      return envStore ? ((await envStore.findById?.(id, tenantId)) ?? null) : null;
    },

    async listUsers(tenantId) {
      const dbUsers = (await dbStore.listUsers?.(tenantId)) ?? [];
      const envStore = activeEnvStore();
      if (!envStore) return dbUsers;
      const envUsers = (await envStore.listUsers?.(tenantId)) ?? [];
      const dbUsernames = new Set(dbUsers.map((user) => foldAsciiLower(user.username.trim())));
      return [...dbUsers, ...envUsers.filter((user) => !dbUsernames.has(foldAsciiLower(user.username.trim())))];
    },

    async countUsers(tenantId) {
      const dbCount = dbStore.countUsers
        ? await dbStore.countUsers(tenantId)
        : ((await dbStore.listUsers?.(tenantId))?.length ?? 0);
      const envStore = activeEnvStore();
      if (!envStore) return dbCount;
      const envUsers = (await envStore.listUsers?.(tenantId)) ?? [];
      let extra = 0;
      for (const envUser of envUsers) {
        if (!(await dbStore.findByUsername(envUser.username, tenantId))) {
          extra += 1;
        }
      }
      return dbCount + extra;
    },

    async createUser(input) {
      const tenant =
        input.tenantId !== undefined && input.tenantId !== null
          ? normalizeTenantId(input.tenantId)
          : DEFAULT_TENANT_ID;
      if (tenant === DEFAULT_TENANT_ID && isBreakGlassUsername(input.username, env)) {
        throw new LocalUserConflictError('Username is reserved for the break-glass local admin');
      }
      return dbStore.createUser(input);
    },

    ...(dbStore.createFirstUser
      ? {
          async createFirstUser(input: { username: string; passwordHash: string; role: 'admin' }) {
            if (isBreakGlassUsername(input.username, env)) {
              throw new LocalUserConflictError('Username is reserved for the break-glass local admin');
            }
            return await dbStore.createFirstUser!(input);
          },
        }
      : {}),

    async updateUser(id, patch, tenantId) {
      await assertMutableId(id, tenantId);
      if (!dbStore.updateUser) {
        throw new Error('Backing store does not support updateUser');
      }
      return dbStore.updateUser(id, patch, tenantId);
    },

    setPassword,

    ...(compareAndSetPassword ? { compareAndSetPassword } : {}),

    async setActive(id, isActive, tenantId) {
      await assertMutableId(id, tenantId);
      if (!dbStore.setActive) {
        throw new Error('Backing store does not support setActive');
      }
      await dbStore.setActive(id, isActive, tenantId);
    },

    async bumpSessionVersion(id, tenantId) {
      if (!id) return;
      const envStore = createEnvLocalAdminStore(env);
      if (envStore?.findById?.(id, tenantId) != null) {
        return;
      }
      if (id.startsWith('env:') && !(await dbStore.findById?.(id, tenantId))) {
        return;
      }
      return await dbStore.bumpSessionVersion?.(id, tenantId);
    },
  };
}

/**
 * Authenticated local actor carrying revocation metadata.
 *
 * Custom local authenticators passed to `LocalUsersRouteOptions.authenticate`
 * must forward `sessionVersion` so logout revocations (in addition to role
 * changes and password resets) take immediate effect, and should also forward
 * `issuedAtMs` / `tokenIat` (as {@link createLocalSessionAuthenticator} does);
 * `issuedAtMs` / `tokenIat` (`iat`) alone covers password changes
 * (`passwordChangedAt`) only and does not enforce logout revocation.
 */
export interface LocalSessionActor extends Actor {
  sessionVersion?: number;
  issuedAtMs?: number;
  tokenIat?: number;
}

export interface LocalSessionRevocationInfo {
  reason: 'user_not_found' | 'user_inactive' | 'session_version_mismatch' | 'password_changed';
  payload: SessionTokenPayload;
  user?: LocalUserRecord | null;
}

export interface LocalSessionAuthenticatorOptions {
  sessionManager: SessionManager | AsyncSessionManager;
  store: LocalUserStore;
  env?: NodeJS.ProcessEnv;
  onBeforeRevoke?: (info: LocalSessionRevocationInfo) => void | Promise<void>;
}

/**
 * Mints a session cookie carrying the local user's live `role`, `tenantId`,
 * `sessionVersion`, and millisecond-precision `issuedAtMs`.
 */
export function createLocalUserSession(
  sessionManager: SessionManager,
  user: Pick<LocalUserRecord, 'id' | 'role' | 'tenantId' | 'sessionVersion'>,
  extraData?: Record<string, unknown>,
  now?: () => Date,
): { token: string; setCookie: string };
export function createLocalUserSession(
  sessionManager: AsyncSessionManager,
  user: Pick<LocalUserRecord, 'id' | 'role' | 'tenantId' | 'sessionVersion'>,
  extraData?: Record<string, unknown>,
  now?: () => Date,
): Promise<{ token: string; setCookie: string }>;
export function createLocalUserSession(
  sessionManager: SessionManager | AsyncSessionManager,
  user: Pick<LocalUserRecord, 'id' | 'role' | 'tenantId' | 'sessionVersion'>,
  extraData?: Record<string, unknown>,
  now: () => Date = () => new Date(),
): { token: string; setCookie: string } | Promise<{ token: string; setCookie: string }> {
  return sessionManager.create({
    ...extraData,
    sub: user.id,
    tenantId: normalizeTenantId(user.tenantId),
    authMethod: 'local',
    roles: [user.role],
    ...(user.sessionVersion !== undefined ? { sessionVersion: user.sessionVersion } : {}),
    issuedAtMs: now().getTime(),
  });
}

/**
 * Bumps a DB-backed local user's `sessionVersion` to revoke all active session
 * cookies for that account. No-ops safely on read-only `env:` break-glass
 * accounts or stores that do not implement `bumpSessionVersion`.
 */
export async function revokeLocalUserSession(
  store: LocalUserStore,
  userId: string,
  tenantId?: string,
): Promise<number | undefined> {
  const trimmed = userId.trim();
  if (!trimmed || !store.bumpSessionVersion) {
    return undefined;
  }
  try {
    const next = await store.bumpSessionVersion(trimmed, tenantId);
    return typeof next === 'number' ? next : undefined;
  } catch (error) {
    if (error instanceof LocalUserReadOnlyError) {
      return undefined;
    }
    throw error;
  }
}

/** Resolves a local user record by `sub` (supporting `env:` break-glass and username fallback). */
export async function resolveLocalUserBySubject(
  store: LocalUserStore,
  subject: string,
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: { authMethod?: string },
): Promise<LocalUserRecord | null> {
  if (options && options.authMethod !== 'local') {
    return null;
  }
  const trimmed = subject.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('env:')) {
    if (!isLocalLoginEnabled(env)) return null;
    const fromStore = (await store.findById?.(trimmed, tenantId)) ?? null;
    if (fromStore) return fromStore;
    return (await createEnvLocalAdminStore(env)?.findById?.(trimmed, tenantId)) ?? null;
  }
  const byId = (await store.findById?.(trimmed, tenantId)) ?? null;
  if (byId) return byId;
  return await store.findByUsername(trimmed, tenantId);
}

/**
 * Checks whether a local session token/actor has been revoked by a
 * `sessionVersion` bump or `passwordChangedAt` timestamp.
 */
export function checkLocalSessionRevocation(
  user: Pick<LocalUserRecord, 'sessionVersion' | 'passwordChangedAt'>,
  tokenMeta: { sessionVersion?: unknown; issuedAtMs?: unknown; iat?: unknown },
): 'session_version_mismatch' | 'password_changed' | null {
  const hasSessionVersion = typeof tokenMeta.sessionVersion === 'number' && Number.isFinite(tokenMeta.sessionVersion);
  if (hasSessionVersion && user.sessionVersion !== undefined && tokenMeta.sessionVersion !== user.sessionVersion) {
    return 'session_version_mismatch';
  }
  if (user.passwordChangedAt) {
    const changedAtMs = user.passwordChangedAt.getTime();
    const hasIssuedAtMs = typeof tokenMeta.issuedAtMs === 'number' && Number.isFinite(tokenMeta.issuedAtMs);
    const issuedAtMs = hasIssuedAtMs
      ? (tokenMeta.issuedAtMs as number)
      : typeof tokenMeta.iat === 'number' && Number.isFinite(tokenMeta.iat)
        ? tokenMeta.iat * 1000
        : null;
    if (issuedAtMs !== null) {
      if (hasIssuedAtMs && issuedAtMs < changedAtMs) return 'password_changed';
      if (!hasIssuedAtMs && !hasSessionVersion && issuedAtMs < changedAtMs) return 'password_changed';
    }
  }
  return null;
}

/**
 * Authenticates a request's session cookie against live local-user state.
 * Rejects missing/disabled users, stale `sessionVersion` or pre-change tokens,
 * and always populates `roles` from the live DB/env record.
 */
export function createLocalSessionAuthenticator(
  options: LocalSessionAuthenticatorOptions,
): (request: Request) => Promise<LocalSessionActor | null> {
  const env = options.env ?? process.env;
  return async function authenticateLocalSession(request: Request): Promise<LocalSessionActor | null> {
    const payload = await options.sessionManager.get(request);
    if (!payload) return null;

    const authMethod = typeof payload.data?.authMethod === 'string' ? payload.data.authMethod : undefined;
    if (authMethod !== 'local') {
      return null;
    }

    const tenantId = normalizeTenantId(payload.tenantId);
    const user = await resolveLocalUserBySubject(options.store, payload.sub, tenantId, env, { authMethod });
    if (!user) {
      await options.onBeforeRevoke?.({ reason: 'user_not_found', payload, user: null });
      return null;
    }
    if (!user.isActive) {
      await options.onBeforeRevoke?.({ reason: 'user_inactive', payload, user });
      return null;
    }

    const revokedReason = checkLocalSessionRevocation(user, {
      sessionVersion: payload.data?.sessionVersion,
      issuedAtMs: payload.data?.issuedAtMs,
      iat: payload.iat,
    });
    if (revokedReason) {
      await options.onBeforeRevoke?.({ reason: revokedReason, payload, user });
      return null;
    }

    return {
      ...createActor({
        subject: user.id,
        tenantId: normalizeTenantId(user.tenantId ?? tenantId),
        authMethod: 'local',
        roles: [user.role],
      }),
      ...(typeof payload.data?.sessionVersion === 'number' ? { sessionVersion: payload.data.sessionVersion } : {}),
      ...(typeof payload.data?.issuedAtMs === 'number' ? { issuedAtMs: payload.data.issuedAtMs } : {}),
      tokenIat: payload.iat,
    };
  };
}

/**
 * True when the deployment has any local credential source.
 *
 * The env break-glass admin counts only when `LOCAL_ADMIN_ENABLED` is on (the
 * default) and the credential vars are set. When `LOCAL_LOGIN_ENABLED=false`,
 * no local source is reported, since the local-login route is off entirely.
 * Services with their own `local_users` table should use
 * {@link hasLocalUserSourceAsync} or OR in their store check.
 */
export function hasLocalUserSource(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!getEnvBool('LOCAL_LOGIN_ENABLED', true, env)) return false;
  return createEnvLocalAdminStore(env) !== null;
}

export interface HasLocalUserSourceOptions {
  store?: LocalUserStore | null;
  env?: NodeJS.ProcessEnv;
  tenantId?: string;
}

/** Async local-source check supporting both env break-glass and DB-backed stores. */
export async function hasLocalUserSourceAsync(options: HasLocalUserSourceOptions = {}): Promise<boolean> {
  const env = options.env ?? process.env;
  if (!getEnvBool('LOCAL_LOGIN_ENABLED', true, env)) return false;
  if (createEnvLocalAdminStore(env) !== null) return true;
  if (options.store?.countUsers) {
    return (await options.store.countUsers(options.tenantId)) > 0;
  }
  if (options.store?.listUsers) {
    return (await options.store.listUsers(options.tenantId)).length > 0;
  }
  return false;
}