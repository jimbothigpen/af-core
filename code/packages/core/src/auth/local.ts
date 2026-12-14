/**
 * Local admin authentication for `@agent-fabric/core/auth`.
 *
 * Passwords are hashed with `scrypt` and compared in constant time. The admin
 * account can be bootstrapped from the environment
 * (`LOCAL_ADMIN_USERNAME` + `LOCAL_ADMIN_PASSWORD_HASH`) or, on a fresh
 * standalone install, through the first-run helper below.
 */

import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { getEnvBool, getEnvOrFile } from '../config/env.js';
import { DEFAULT_TENANT_ID, normalizeTenantId } from './actor.js';
import { isLocalLoginEnabled } from './login.js';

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
  readonly status = 409 as const;
  readonly code = 'conflict' as const;

  constructor(message = 'Username already exists') {
    super(message);
    this.name = 'LocalUserConflictError';
  }
}

/** Thrown when a referenced local user does not exist. */
export class LocalUserNotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = 'not_found' as const;

  constructor(message = 'Local user not found') {
    super(message);
    this.name = 'LocalUserNotFoundError';
  }
}

/** Thrown when attempting to mutate a read-only environment break-glass account. */
export class LocalUserReadOnlyError extends Error {
  readonly status = 403 as const;
  readonly code = 'read_only_user' as const;

  constructor(message = 'The env break-glass local admin is read-only; change LOCAL_ADMIN_* instead') {
    super(message);
    this.name = 'LocalUserReadOnlyError';
  }
}

/**
 * Persistence contract for local users.
 *
 * Core carries the interface, the DB-backed Drizzle adapter, and the credential
 * checks; services can also supply their own adapter. The env-admin break-glass
 * implementation below works with no database at all.
 */
export interface LocalUserStore {
  findByUsername(username: string, tenantId?: string): Promise<LocalUserRecord | null> | LocalUserRecord | null;
  findById?(id: string, tenantId?: string): Promise<LocalUserRecord | null> | LocalUserRecord | null;
  listUsers?(tenantId?: string): Promise<LocalUserRecord[]> | LocalUserRecord[];
  countUsers?(tenantId?: string): Promise<number> | number;
  createUser(input: LocalUserCreateInput): Promise<LocalUserRecord> | LocalUserRecord;
  updateUser?(
    id: string,
    patch: LocalUserUpdateInput,
    tenantId?: string,
  ): Promise<LocalUserRecord | null> | LocalUserRecord | null;
  setPassword?(id: string, passwordHash: string, tenantId?: string): Promise<void> | void;
  setActive?(id: string, isActive: boolean, tenantId?: string): Promise<void> | void;
}

export interface AuthenticateLocalOptions {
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
  credentials: { username: string; password: string },
  options: AuthenticateLocalOptions = {},
): Promise<LocalUserRecord | null> {
  const maxPasswordChars = options.maxPasswordChars ?? 1024;
  const username = String(credentials.username ?? '').trim();
  const password = String(credentials.password ?? '');
  if (!username || password.length === 0 || password.length > maxPasswordChars) {
    await dummyVerify(password, options.dummyParams);
    return null;
  }

  const user = await store.findByUsername(username);
  const usernameMatches = user !== null && timingSafeEqualString(user.username, username);
  const verified = await verifyPassword(password, user?.passwordHash);

  // Always run the dummy path when the record is absent so timing is flat.
  if (!user) await dummyVerify(password, options.dummyParams);

  if (!user || !usernameMatches || !user.isActive || !verified) return null;

  const targetParams = options.rehashParams ?? DEFAULT_SCRYPT_PARAMS;
  if (
    options.rehashOnLogin !== false &&
    store.setPassword &&
    user.passwordHash &&
    needsPasswordRehash(user.passwordHash, targetParams)
  ) {
    try {
      const upgradedHash = await hashPassword(password, targetParams);
      await store.setPassword(user.id, upgradedHash);
      return { ...user, passwordHash: upgradedHash };
    } catch {
      // Fail open: read-only stores (e.g. createEnvLocalAdminStore) throw on
      // setPassword; never fail a valid login when upgrading the stored hash.
    }
  }
  return user;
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
    readOnly: true,
  };

  const readOnly = (): never => {
    throw new LocalUserReadOnlyError('The env break-glass local admin is read-only; change LOCAL_ADMIN_* instead');
  };

  const inDefaultTenant = (tenantId?: string): boolean =>
    tenantId === undefined || normalizeTenantId(tenantId) === DEFAULT_TENANT_ID;

  return {
    findByUsername: (username, tenantId) =>
      inDefaultTenant(tenantId) && timingSafeEqualString(username, admin.username) ? record : null,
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
 * Composite `LocalUserStore` combining a mutable DB store with the optional
 * read-only `LOCAL_ADMIN_*` break-glass account.
 *
 * - Reads check `dbStore` first and fall back to `createEnvLocalAdminStore(env)`
 *   when `LOCAL_LOGIN_ENABLED` and `LOCAL_ADMIN_ENABLED` allow it.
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

  return {
    async findByUsername(username, tenantId) {
      if (!isLocalLoginEnabled(env)) return null;
      const dbUser = await dbStore.findByUsername(username, tenantId);
      if (dbUser) return dbUser;
      const envStore = activeEnvStore();
      return envStore ? await envStore.findByUsername(username, tenantId) : null;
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
      const dbUsernames = new Set(dbUsers.map((user) => user.username));
      return [...dbUsers, ...envUsers.filter((user) => !dbUsernames.has(user.username))];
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

    createUser(input) {
      return dbStore.createUser(input);
    },

    async updateUser(id, patch, tenantId) {
      await assertMutableId(id, tenantId);
      if (!dbStore.updateUser) {
        throw new Error('Backing store does not support updateUser');
      }
      return dbStore.updateUser(id, patch, tenantId);
    },

    async setPassword(id, passwordHash, tenantId) {
      await assertMutableId(id, tenantId);
      if (!dbStore.setPassword) {
        throw new Error('Backing store does not support setPassword');
      }
      await dbStore.setPassword(id, passwordHash, tenantId);
    },

    async setActive(id, isActive, tenantId) {
      await assertMutableId(id, tenantId);
      if (!dbStore.setActive) {
        throw new Error('Backing store does not support setActive');
      }
      await dbStore.setActive(id, isActive, tenantId);
    },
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