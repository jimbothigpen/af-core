import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import BetterSqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SCRYPT_PARAMS,
  LocalUserConflictError,
  authenticateLocalUser,
  bootstrapFirstRunAdmin,
  createCompositeLocalUserStore,
  createEnvLocalAdminStore,
  createLocalSessionAuthenticator,
  createLocalUserSession,
  getEnvLocalAdmin,
  hashPassword,
  hasEnvLocalAdmin,
  hasLocalUserSource,
  isLocalAdminEnabled,
  needsFirstRunBootstrap,
  needsPasswordRehash,
  parsePasswordHash,
  scryptMaxmem,
  verifyPassword,
  type LocalUserRecord,
  type LocalUserStore,
} from '../../src/auth/local.js';
import { createDbLocalUserStore } from '../../src/auth/localDb.js';
import { createSessionManager } from '../../src/auth/session.js';
import { assertProductionAuthSecrets, readSession, resolveSessionSecret } from '../../src/auth/index.js';

// Watches every scrypt derivation; `delayMs` stands in for a loaded runner.
const kdf = vi.hoisted(() => ({ calls: [] as string[], delayMs: null as null | (() => number) }));

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  const scrypt = (
    password: string,
    salt: Buffer,
    keylen: number,
    options: import('node:crypto').ScryptOptions,
    callback: (error: Error | null, derived: Buffer) => void,
  ) => {
    kdf.calls.push(`N=${options.N} r=${options.r} p=${options.p} keylen=${keylen}`);
    actual.scrypt(password, salt, keylen, options, (error, derived) => {
      if (kdf.delayMs) setTimeout(() => callback(error, derived), kdf.delayMs());
      else callback(error, derived);
    });
  };
  return { ...actual, default: { ...actual, scrypt }, scrypt };
});
import { runAdvisoryMigrations, sqliteSchema, type SqliteDbClient } from '../../src/db/index.js';

const dir = mkdtempSync(join(tmpdir(), 'af-core-local-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Lower cost for fast tests while still exercising the real scrypt path.
const FAST = { ...DEFAULT_SCRYPT_PARAMS, N: 1024 };
// A stored hash made with less cost than today's numbers.
const LOWER_N = { ...DEFAULT_SCRYPT_PARAMS, N: 16_384 };

describe('hashPassword / verifyPassword', () => {
  it('produces the documented scrypt wire format', async () => {
    const hash = await hashPassword('correct horse battery staple', FAST);
    const parts = hash.split('$');
    expect(parts[0]).toBe('scrypt');
    expect(parts).toHaveLength(6);
    expect(parts[1]).toBe('1024');
    expect(parts[2]).toBe('8');
    expect(parts[3]).toBe('1');
    expect(Buffer.from(parts[4]!, 'base64')).toHaveLength(16);
    expect(Buffer.from(parts[5]!, 'base64')).toHaveLength(FAST.keylen);
  });

  it('verifies the correct password and rejects the wrong one', async () => {
    const hash = await hashPassword('s3cret-pass', FAST);
    await expect(verifyPassword('s3cret-pass', hash)).resolves.toBe(true);
    await expect(verifyPassword('s3cret-pasS', hash)).resolves.toBe(false);
    await expect(verifyPassword('', hash)).resolves.toBe(false);
  });

  it('uses a fresh salt per hash', async () => {
    const a = await hashPassword('same', FAST);
    const b = await hashPassword('same', FAST);
    expect(a).not.toBe(b);
    await expect(verifyPassword('same', a)).resolves.toBe(true);
    await expect(verifyPassword('same', b)).resolves.toBe(true);
  });

  it('rejects empty passwords at hash time', async () => {
    await expect(hashPassword('', FAST)).rejects.toThrow(/empty/i);
  });

  it('returns false for malformed or missing hashes', async () => {
    await expect(verifyPassword('x', null)).resolves.toBe(false);
    await expect(verifyPassword('x', undefined)).resolves.toBe(false);
    await expect(verifyPassword('x', 'plaintext')).resolves.toBe(false);
    await expect(verifyPassword('x', 'scrypt$0$8$1$AA==$AA==')).resolves.toBe(false);
    await expect(verifyPassword('x', 'scrypt$1024$8$1$notbase64$notbase64')).resolves.toBe(false);
  });
});

describe('parsePasswordHash', () => {
  it('round-trips a generated hash', async () => {
    const hash = await hashPassword('pw', FAST);
    const parsed = parsePasswordHash(hash);
    expect(parsed?.params).toEqual(FAST);
    expect(parsed?.salt).toHaveLength(16);
  });

  it('returns null for invalid input', () => {
    expect(parsePasswordHash('nope')).toBeNull();
    expect(parsePasswordHash('scrypt$abc$8$1$AA==$AA==')).toBeNull();
  });
});

describe('M5 scrypt cost', () => {
  it('derives a memory ceiling large enough for N=2^17, r=8', () => {
    expect(scryptMaxmem({ N: 131_072, r: 8 })).toBe(128 * 131_072 * 8 * 2);
    expect(scryptMaxmem({ N: 1024, r: 8, maxmem: 1234 })).toBe(1234);
  });

  it('hashes new passwords at N=2^17 and verifies lower N=16384 hashes', async () => {
    expect(DEFAULT_SCRYPT_PARAMS.N).toBe(131_072);
    const modern = await hashPassword('new-password');
    expect(parsePasswordHash(modern)?.params.N).toBe(131_072);
    await expect(verifyPassword('new-password', modern)).resolves.toBe(true);

    const legacy = await hashPassword('old-password', LOWER_N);
    expect(parsePasswordHash(legacy)?.params.N).toBe(16_384);
    await expect(verifyPassword('old-password', legacy)).resolves.toBe(true);
    await expect(verifyPassword('wrong', legacy)).resolves.toBe(false);
  }, 60_000);
});

describe('env bootstrap', () => {
  it('reads LOCAL_ADMIN_USERNAME and LOCAL_ADMIN_PASSWORD_HASH', () => {
    const creds = getEnvLocalAdmin({ LOCAL_ADMIN_USERNAME: 'admin', LOCAL_ADMIN_PASSWORD_HASH: 'scrypt$1$1$1$AA==$AA==' });
    expect(creds).toEqual({ username: 'admin', passwordHash: 'scrypt$1$1$1$AA==$AA==' });
  });

  it('supports the _FILE variants', () => {
    const path = join(dir, 'hash');
    writeFileSync(path, 'scrypt$1$1$1$AA==$AA==\n');
    const creds = getEnvLocalAdmin({ LOCAL_ADMIN_USERNAME: 'admin', LOCAL_ADMIN_PASSWORD_HASH_FILE: path });
    expect(creds?.passwordHash).toBe('scrypt$1$1$1$AA==$AA==');
  });

  it('returns null when unset and reports presence', () => {
    expect(getEnvLocalAdmin({})).toBeNull();
    expect(hasEnvLocalAdmin({})).toBe(false);
    expect(hasEnvLocalAdmin({ LOCAL_ADMIN_USERNAME: 'a', LOCAL_ADMIN_PASSWORD_HASH: 'b' })).toBe(true);
  });

  it('honours the LOCAL_ADMIN_ENABLED off switch', () => {
    const configured = { LOCAL_ADMIN_USERNAME: 'a', LOCAL_ADMIN_PASSWORD_HASH: 'b' };
    expect(isLocalAdminEnabled({})).toBe(true);
    expect(isLocalAdminEnabled({ LOCAL_ADMIN_ENABLED: 'false' })).toBe(false);
    expect(getEnvLocalAdmin({ ...configured, LOCAL_ADMIN_ENABLED: 'false' })).toBeNull();
    expect(hasEnvLocalAdmin({ ...configured, LOCAL_ADMIN_ENABLED: 'false' })).toBe(false);
    expect(createEnvLocalAdminStore({ ...configured, LOCAL_ADMIN_ENABLED: 'false' })).toBeNull();
    expect(hasLocalUserSource({ ...configured, LOCAL_ADMIN_ENABLED: 'false' })).toBe(false);
  });

  it('reports no local source when local login is disabled', () => {
    const configured = { LOCAL_ADMIN_USERNAME: 'a', LOCAL_ADMIN_PASSWORD_HASH: 'b' };
    expect(hasLocalUserSource(configured)).toBe(true);
    expect(hasLocalUserSource({ ...configured, LOCAL_LOGIN_ENABLED: 'false' })).toBe(false);
  });
});

describe('first-run bootstrap', () => {
  function store(seed = 0) {
    const users: Array<{ username: string; passwordHash: string; role: string }> = [];
    for (let i = 0; i < seed; i += 1) users.push({ username: `u${i}`, passwordHash: 'x', role: 'user' });
    return {
      users,
      countUsers: () => users.length,
      createUser: (input: { username: string; passwordHash: string; role: 'admin' }) => {
        users.push(input);
      },
    };
  }

  it('prefers the env-configured admin without touching the store', async () => {
    const s = store(0);
    const result = await bootstrapFirstRunAdmin({
      store: s,
      username: 'ignored',
      password: 'ignored',
      env: { LOCAL_ADMIN_USERNAME: 'admin', LOCAL_ADMIN_PASSWORD_HASH: 'scrypt$1$1$1$AA==$AA==' },
    });
    expect(result?.username).toBe('admin');
    expect(s.users).toHaveLength(0);
  });

  it('creates an admin on an empty store', async () => {
    const s = store(0);
    const result = await bootstrapFirstRunAdmin({ store: s, username: 'admin', password: 'pw', env: {} });
    expect(result?.username).toBe('admin');
    expect(s.users).toHaveLength(1);
    expect(s.users[0]?.role).toBe('admin');
    await expect(verifyPassword('pw', s.users[0]?.passwordHash)).resolves.toBe(true);
  });

  it('returns null when users already exist', async () => {
    const s = store(2);
    const result = await bootstrapFirstRunAdmin({ store: s, username: 'admin', password: 'pw', env: {} });
    expect(result).toBeNull();
    expect(s.users).toHaveLength(2);
  });

  it('reports whether bootstrap is needed', async () => {
    await expect(needsFirstRunBootstrap({ countUsers: () => 0 }, {})).resolves.toBe(true);
    await expect(needsFirstRunBootstrap({ countUsers: () => 1 }, {})).resolves.toBe(false);
    await expect(
      needsFirstRunBootstrap({ countUsers: () => 0 }, { LOCAL_ADMIN_USERNAME: 'a', LOCAL_ADMIN_PASSWORD_HASH: 'b' }),
    ).resolves.toBe(false);
  });

  it('uses createFirstUser when present and returns null on false', async () => {
    const createUser = vi.fn();
    const createFirstUser = vi.fn().mockResolvedValue(false);
    const s = {
      countUsers: () => 0,
      createUser,
      createFirstUser,
    };
    const result = await bootstrapFirstRunAdmin({ store: s, username: 'admin', password: 'pw', env: {} });
    expect(result).toBeNull();
    expect(createFirstUser).toHaveBeenCalledTimes(1);
    expect(createFirstUser).toHaveBeenCalledWith({
      username: 'admin',
      passwordHash: expect.any(String),
      role: 'admin',
    });
    expect(createUser).not.toHaveBeenCalled();
  });

  it('returns credentials when createFirstUser returns true', async () => {
    const createUser = vi.fn();
    const createFirstUser = vi.fn().mockResolvedValue(true);
    const s = {
      countUsers: () => 0,
      createUser,
      createFirstUser,
    };
    const result = await bootstrapFirstRunAdmin({ store: s, username: 'admin', password: 'pw', env: {} });
    expect(result?.username).toBe('admin');
    expect(createFirstUser).toHaveBeenCalledTimes(1);
    expect(createUser).not.toHaveBeenCalled();
    await expect(verifyPassword('pw', result?.passwordHash)).resolves.toBe(true);
  });
});

describe('LocalUserStore', () => {
  const FAST = { ...DEFAULT_SCRYPT_PARAMS, N: 1024 };

  function store(seed: Array<{ username: string; password: string; role: 'admin' | 'user'; isActive?: boolean }>) {
    const users = seed.map((entry, index) => ({
      id: `u${index}`,
      username: entry.username,
      passwordHash: '',
      role: entry.role,
      isActive: entry.isActive ?? true,
      tenantId: 'default' as string | null,
    }));
    return {
      users,
      async init() {
        for (const [index, entry] of seed.entries()) users[index]!.passwordHash = await hashPassword(entry.password, FAST);
      },
      findByUsername(username: string) {
        return users.find((user) => user.username === username) ?? null;
      },
      findById(id: string) {
        return users.find((user) => user.id === id) ?? null;
      },
      listUsers() {
        return users;
      },
      createUser(input: { username: string; passwordHash: string; role: 'admin' | 'user'; isActive?: boolean }) {
        const record = { id: `u${users.length}`, tenantId: 'default' as string | null, email: null, displayName: null, isActive: true, ...input };
        users.push(record);
        return record;
      },
      setPassword(id: string, passwordHash: string) {
        const user = users.find((entry) => entry.id === id);
        if (user) user.passwordHash = passwordHash;
      },
      setActive(id: string, isActive: boolean) {
        const user = users.find((entry) => entry.id === id);
        if (user) user.isActive = isActive;
      },
    };
  }

  it('authenticates an active user with the correct password', async () => {
    const s = store([{ username: 'alice', password: 'pw-a', role: 'user' }]);
    await s.init();
    const user = await authenticateLocalUser(s, { username: 'alice', password: 'pw-a' });
    expect(user?.username).toBe('alice');
    expect(user?.role).toBe('user');
  });

  it('rejects a wrong password, an unknown user and a disabled user', async () => {
    const s = store([
      { username: 'alice', password: 'pw-a', role: 'user' },
      { username: 'bob', password: 'pw-b', role: 'admin', isActive: false },
    ]);
    await s.init();
    expect(await authenticateLocalUser(s, { username: 'alice', password: 'wrong' })).toBeNull();
    expect(await authenticateLocalUser(s, { username: 'nobody', password: 'pw-a' })).toBeNull();
    expect(await authenticateLocalUser(s, { username: 'bob', password: 'pw-b' })).toBeNull();
  });

  it('rejects empty and oversized passwords without hashing them', async () => {
    const s = store([{ username: 'alice', password: 'pw-a', role: 'user' }]);
    await s.init();
    const dummyParams = FAST;
    expect(await authenticateLocalUser(s, { username: 'alice', password: '' }, { dummyParams })).toBeNull();
    expect(await authenticateLocalUser(s, { username: '', password: 'pw-a' }, { dummyParams })).toBeNull();
    expect(await authenticateLocalUser(s, { username: 'alice', password: 'x'.repeat(2000) }, { dummyParams })).toBeNull();
    expect(
      await authenticateLocalUser(s, { username: 'alice', password: 'x'.repeat(2000) }, { maxPasswordChars: 4000, dummyParams }),
    ).toBeNull();
  }, 30_000);

  it('does not reveal whether the account exists through timing', async () => {
    const s = store([{ username: 'alice', password: 'pw-a', role: 'user' }]);
    await s.init();
    const options = { dummyParams: FAST };
    const samples = { hit: [] as number[], miss: [] as number[] };
    for (let i = 0; i < 6; i += 1) {
      let started = process.hrtime.bigint();
      await authenticateLocalUser(s, { username: 'alice', password: 'wrong' }, options);
      samples.hit.push(Number(process.hrtime.bigint() - started));
      started = process.hrtime.bigint();
      await authenticateLocalUser(s, { username: 'nobody', password: 'wrong' }, options);
      samples.miss.push(Number(process.hrtime.bigint() - started));
    }
    const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
    const ratio = median(samples.miss) / median(samples.hit);
    expect(ratio).toBeGreaterThan(0.5);
    expect(ratio).toBeLessThan(2);
  });

  it('detects hashes below target scrypt params via needsPasswordRehash', async () => {
    const legacy = await hashPassword('pw', LOWER_N);
    const fast = await hashPassword('pw', FAST);
    const customTarget = { ...FAST, N: 2048 };
    expect(needsPasswordRehash(legacy)).toBe(true);
    expect(needsPasswordRehash(fast, FAST)).toBe(false);
    expect(needsPasswordRehash(fast, customTarget)).toBe(true);
    expect(needsPasswordRehash(fast, { ...FAST, r: FAST.r + 1 })).toBe(true);
    expect(needsPasswordRehash(fast, { ...FAST, p: FAST.p + 1 })).toBe(true);
    expect(needsPasswordRehash(fast, { ...FAST, keylen: FAST.keylen + 1 })).toBe(true);
    expect(needsPasswordRehash('not-a-hash')).toBe(false);
  });

  it('rehashes a legacy N=16384 password on login and skips rehash on subsequent logins', async () => {
    const legacyHash = await hashPassword('legacy-pw', LOWER_N);
    const userRecord = {
      id: 'u-legacy',
      username: 'alice',
      passwordHash: legacyHash,
      role: 'user' as const,
      isActive: true,
      tenantId: 'default' as string | null,
    };
    const setPassword = vi.fn((id: string, passwordHash: string) => {
      if (id === userRecord.id) userRecord.passwordHash = passwordHash;
    });
    const legacyStore = {
      findByUsername: (username: string) => (username === userRecord.username ? { ...userRecord } : null),
      createUser: () => userRecord,
      setPassword,
    };

    const first = await authenticateLocalUser(legacyStore, { username: 'alice', password: 'legacy-pw' });
    expect(first).not.toBeNull();
    expect(setPassword).toHaveBeenCalledTimes(1);
    const [updatedId, upgradedHash] = setPassword.mock.calls[0]!;
    expect(updatedId).toBe('u-legacy');
    expect(parsePasswordHash(upgradedHash)?.params.N).toBe(DEFAULT_SCRYPT_PARAMS.N);
    expect(first?.passwordHash).toBe(upgradedHash);
    expect(userRecord.passwordHash).toBe(upgradedHash);

    const second = await authenticateLocalUser(legacyStore, { username: 'alice', password: 'legacy-pw' });
    expect(second?.passwordHash).toBe(upgradedHash);
    expect(setPassword).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('does not rehash when rehashOnLogin is false', async () => {
    const legacyHash = await hashPassword('legacy-pw', LOWER_N);
    const setPassword = vi.fn();
    const s = {
      findByUsername: (username: string) =>
        username === 'alice'
          ? { id: 'u1', username: 'alice', passwordHash: legacyHash, role: 'user' as const, isActive: true }
          : null,
      createUser: () => {
        throw new Error('unused');
      },
      setPassword,
    };
    const user = await authenticateLocalUser(
      s,
      { username: 'alice', password: 'legacy-pw' },
      { rehashOnLogin: false },
    );
    expect(user?.passwordHash).toBe(legacyHash);
    expect(setPassword).not.toHaveBeenCalled();
  });

  it('succeeds cleanly when setPassword throws on a read-only store with a legacy N=16384 hash', async () => {
    const legacyHash = await hashPassword('break-glass', LOWER_N);
    const envStore = createEnvLocalAdminStore({
      LOCAL_ADMIN_USERNAME: 'admin',
      LOCAL_ADMIN_PASSWORD_HASH: legacyHash,
    });
    expect(envStore).not.toBeNull();
    const envUser = await authenticateLocalUser(envStore!, { username: 'admin', password: 'break-glass' });
    expect(envUser?.username).toBe('admin');
    expect(envUser?.passwordHash).toBe(legacyHash);

    const failingStore = {
      findByUsername: (username: string) =>
        username === 'alice'
          ? { id: 'u1', username: 'alice', passwordHash: legacyHash, role: 'user' as const, isActive: true }
          : null,
      createUser: () => {
        throw new Error('read-only');
      },
      setPassword: async () => {
        throw new Error('write failed');
      },
    };
    const user = await authenticateLocalUser(failingStore, { username: 'alice', password: 'break-glass' });
    expect(user?.username).toBe('alice');
    expect(user?.passwordHash).toBe(legacyHash);
  }, 60_000);
});

describe('createEnvLocalAdminStore', () => {
  const FAST = { ...DEFAULT_SCRYPT_PARAMS, N: 1024 };

  it('returns null when no env admin is configured', () => {
    expect(createEnvLocalAdminStore({})).toBeNull();
    expect(hasLocalUserSource({})).toBe(false);
  });

  it('exposes the env admin as an active read-only admin record', async () => {
    const hash = await hashPassword('break-glass', FAST);
    const s = createEnvLocalAdminStore({ LOCAL_ADMIN_USERNAME: 'admin', LOCAL_ADMIN_PASSWORD_HASH: hash });
    expect(s).not.toBeNull();
    expect(hasLocalUserSource({ LOCAL_ADMIN_USERNAME: 'admin', LOCAL_ADMIN_PASSWORD_HASH: hash })).toBe(true);
    expect(s?.listUsers?.()).toMatchObject([{ id: 'env:admin', username: 'admin', role: 'admin', isActive: true }]);
    expect(s?.findById?.('env:admin')).toMatchObject({ username: 'admin' });
    expect(s?.findById?.('other')).toBeNull();
    const user = await authenticateLocalUser(s!, { username: 'admin', password: 'break-glass' });
    expect(user?.role).toBe('admin');
    expect(await authenticateLocalUser(s!, { username: 'admin', password: 'nope' })).toBeNull();
  });

  it('matches the username case-insensitively and in constant time', () => {
    const s = createEnvLocalAdminStore({ LOCAL_ADMIN_USERNAME: 'Admin', LOCAL_ADMIN_PASSWORD_HASH: 'scrypt$1$1$1$AA==$AA==' });
    expect(s?.findByUsername('Admin')).not.toBeNull();
    expect(s?.findByUsername('admin')).not.toBeNull();
    expect(s?.findByUsername('ADMIN')).not.toBeNull();
  });

  it('refuses mutations: the break-glass admin is rotated through env only', async () => {
    const s = createEnvLocalAdminStore({ LOCAL_ADMIN_USERNAME: 'admin', LOCAL_ADMIN_PASSWORD_HASH: 'scrypt$1$1$1$AA==$AA==' });
    expect(() => s?.createUser?.({ username: 'x', passwordHash: 'y' })).toThrow(/read-only/);
    expect(() => s?.setPassword?.('env:admin', 'y')).toThrow(/read-only/);
    expect(() => s?.setActive?.('env:admin', false)).toThrow(/read-only/);
    expect(hasLocalUserSource({ LOCAL_ADMIN_USERNAME: 'only-username' })).toBe(false);
  });
});

describe('CORE-001/004/005/017 unit coverage', () => {
  const FAST = { ...DEFAULT_SCRYPT_PARAMS, N: 1024 };

  it('CORE-005: scopes authenticateLocalUser and rehash writes by tenantId', async () => {
    const legacyHash = await hashPassword('pw-b', FAST);
    const records: LocalUserRecord[] = [
      {
        id: 'u-b',
        username: 'tina',
        passwordHash: legacyHash,
        role: 'user',
        isActive: true,
        tenantId: 'tenant-b',
        sessionVersion: 1,
        passwordChangedAt: null,
      },
    ];
    const casCalls: Array<{ id: string; tenantId?: string }> = [];
    const multiTenantStore: LocalUserStore = {
      findByUsername: (username, tenantId = 'default') =>
        records.find((r) => r.username === username && (r.tenantId ?? 'default') === tenantId) ?? null,
      createUser: () => {
        throw new Error('unused');
      },
      compareAndSetPassword: (id, passwordHash, expectedHash, tenantId = 'default') => {
        casCalls.push({ id, tenantId });
        const row = records.find((r) => r.id === id && (r.tenantId ?? 'default') === tenantId && r.passwordHash === expectedHash);
        if (!row) return false;
        row.passwordHash = passwordHash;
        return true;
      },
    };

    expect(
      await authenticateLocalUser(
        multiTenantStore,
        { username: 'tina', password: 'pw-b' },
        { rehashOnLogin: false, dummyParams: FAST },
      ),
    ).toBeNull();
    expect(
      await authenticateLocalUser(
        multiTenantStore,
        { username: 'tina', password: 'pw-b', tenantId: 'tenant-a' },
        { rehashOnLogin: false, dummyParams: FAST },
      ),
    ).toBeNull();

    const authed = await authenticateLocalUser(
      multiTenantStore,
      { username: 'tina', password: 'pw-b', tenantId: 'tenant-b' },
      { rehashParams: { ...FAST, N: 2048 }, dummyParams: FAST },
    );
    expect(authed?.id).toBe('u-b');
    expect(casCalls).toEqual([{ id: 'u-b', tenantId: 'tenant-b' }]);
  });

  it('CORE-004: prevents break-glass shadowing on create and falls back to env admin on login', async () => {
    const envHash = await hashPassword('break-glass-pw', FAST);
    const dbHash = await hashPassword('db-other-pw', FAST);
    const rows: LocalUserRecord[] = [
      {
        id: 'pre-existing-db-admin',
        username: 'Admin',
        passwordHash: dbHash,
        role: 'user',
        isActive: false,
        tenantId: 'default',
      },
    ];
    const dbStore: LocalUserStore = {
      findByUsername: (username, tenantId = 'default') =>
        rows.find((r) => r.username === username && (r.tenantId ?? 'default') === tenantId) ?? null,
      findById: (id, tenantId = 'default') =>
        rows.find((r) => r.id === id && (r.tenantId ?? 'default') === tenantId) ?? null,
      createUser: (input) => {
        const rec: LocalUserRecord = { id: 'new-1', isActive: true, role: 'user', ...input };
        rows.push(rec);
        return rec;
      },
    };
    const composite = createCompositeLocalUserStore({
      dbStore,
      env: { LOCAL_ADMIN_USERNAME: 'Admin', LOCAL_ADMIN_PASSWORD_HASH: envHash },
    });

    await expect(composite.createUser({ username: 'admin', passwordHash: dbHash })).rejects.toBeInstanceOf(
      LocalUserConflictError,
    );
    await expect(composite.createUser({ username: ' Admin ', passwordHash: dbHash })).rejects.toBeInstanceOf(
      LocalUserConflictError,
    );

    // Pre-existing inactive/different-password DB row does not shadow env break-glass login.
    const authed = await authenticateLocalUser(
      composite,
      { username: 'Admin', password: 'break-glass-pw' },
      { rehashOnLogin: false, dummyParams: FAST },
    );
    expect(authed?.id).toBe('env:Admin');
    expect(authed?.readOnly).toBe(true);
  });

  it('CORE-001: createLocalSessionAuthenticator rejects revoked, demoted, and disabled local sessions', async () => {
    const pwHash = await hashPassword('pw-123456', FAST);
    const user: LocalUserRecord = {
      id: 'u-1',
      username: 'bob',
      passwordHash: pwHash,
      role: 'admin',
      isActive: true,
      tenantId: 'default',
      sessionVersion: 1,
      passwordChangedAt: null,
    };
    let present = true;
    const store: LocalUserStore = {
      findByUsername: (username) => (present && username === user.username ? { ...user } : null),
      findById: (id) => (present && id === user.id ? { ...user } : null),
      createUser: () => user,
    };
    let nowMs = 1_700_000_000_000;
    const sm = createSessionManager({ service: 'test', secret: 's'.repeat(40), now: () => new Date(nowMs) });
    const revocations: string[] = [];
    const authn = createLocalSessionAuthenticator({
      sessionManager: sm,
      store,
      onBeforeRevoke: ({ reason }) => {
        revocations.push(reason);
      },
    });

    const { setCookie: v1Cookie } = createLocalUserSession(sm, user, undefined, () => new Date(nowMs));
    const reqFor = (cookie: string) =>
      new Request('http://localhost/api/test', { headers: { cookie: cookie.split(';')[0]! } });

    const okActor = await authn(reqFor(v1Cookie));
    expect(okActor?.roles).toEqual(['admin']);

    // Role change without sessionVersion bump still populates live role and rejects pre-change token.
    nowMs += 500;
    user.passwordChangedAt = new Date(nowMs);
    user.role = 'user';
    expect(await authn(reqFor(v1Cookie))).toBeNull();
    expect(revocations).toContain('password_changed');

    // Session version mismatch rejection.
    user.sessionVersion = 2;
    expect(await authn(reqFor(v1Cookie))).toBeNull();
    expect(revocations).toContain('session_version_mismatch');

    // Fresh session after change works and carries live role 'user'.
    nowMs += 100;
    const { setCookie: v2Cookie } = createLocalUserSession(sm, user, undefined, () => new Date(nowMs));
    const freshActor = await authn(reqFor(v2Cookie));
    expect(freshActor?.roles).toEqual(['user']);

    // Disabled user rejection.
    user.isActive = false;
    expect(await authn(reqFor(v2Cookie))).toBeNull();
    expect(revocations).toContain('user_inactive');

    // Missing user rejection.
    user.isActive = true;
    present = false;
    expect(await authn(reqFor(v2Cookie))).toBeNull();
    expect(revocations).toContain('user_not_found');
  });

  it('CORE-017: rejects login and preserves reset hash when admin resets password during rehash', async () => {
    const legacyHash = await hashPassword('old-pw', FAST);
    const resetHash = await hashPassword('RESET-by-admin', FAST);
    const record: LocalUserRecord = {
      id: 'u-race',
      username: 'rita',
      passwordHash: legacyHash,
      role: 'user',
      isActive: true,
      tenantId: 'default',
      sessionVersion: 1,
      passwordChangedAt: null,
    };
    const store: LocalUserStore = {
      findByUsername: (username) => (username === 'rita' ? { ...record } : null),
      findById: (id) => (id === 'u-race' ? { ...record } : null),
      createUser: () => record,
      setPassword: (id, passwordHash) => {
        if (id === 'u-race') {
          record.passwordHash = passwordHash;
          record.sessionVersion = (record.sessionVersion ?? 1) + 1;
          record.passwordChangedAt = new Date();
        }
      },
      compareAndSetPassword: (id, passwordHash, expectedPasswordHash) => {
        // Simulate concurrent admin reset before CAS runs.
        store.setPassword!(id, resetHash);
        if (record.passwordHash !== expectedPasswordHash) return false;
        record.passwordHash = passwordHash;
        return true;
      },
    };

    const result = await authenticateLocalUser(
      store,
      { username: 'rita', password: 'old-pw' },
      { rehashParams: { ...FAST, N: 2048 }, dummyParams: FAST },
    );
    expect(result).toBeNull();
    expect(record.passwordHash).toBe(resetHash);
    await expect(verifyPassword('old-pw', record.passwordHash)).resolves.toBe(false);
    await expect(verifyPassword('RESET-by-admin', record.passwordHash)).resolves.toBe(true);
  });

  it('CORE-024: derives deterministic positive safe-int sessionVersion for env admin and revokes on hash rotation', async () => {
    const hash1 = await hashPassword('break-glass-1', FAST);
    const hash2 = await hashPassword('break-glass-2', FAST);
    const s1a = createEnvLocalAdminStore({ LOCAL_ADMIN_USERNAME: 'admin', LOCAL_ADMIN_PASSWORD_HASH: hash1 })!;
    const s1b = createEnvLocalAdminStore({ LOCAL_ADMIN_USERNAME: 'admin', LOCAL_ADMIN_PASSWORD_HASH: hash1 })!;
    const s2 = createEnvLocalAdminStore({ LOCAL_ADMIN_USERNAME: 'admin', LOCAL_ADMIN_PASSWORD_HASH: hash2 })!;

    const rec1a = await s1a.findById!('env:admin');
    const rec1b = await s1b.findById!('env:admin');
    const rec2 = await s2.findById!('env:admin');
    expect(Number.isSafeInteger(rec1a?.sessionVersion)).toBe(true);
    expect(rec1a!.sessionVersion!).toBeGreaterThan(0);
    expect(rec1a!.sessionVersion!).toBeLessThanOrEqual(0x7fff_ffff);
    expect(rec1a?.sessionVersion).toBe(rec1b?.sessionVersion);
    expect(rec1a?.sessionVersion).not.toBe(rec2?.sessionVersion);

    const sm = createSessionManager({ service: 'test', secret: 's'.repeat(40) });
    const cookie = createLocalUserSession(sm, rec1a!).setCookie.split(';')[0]!;
    const req = new Request('http://localhost/api/me', { headers: { cookie } });

    const auth1 = createLocalSessionAuthenticator({ sessionManager: sm, store: s1a });
    expect((await auth1(req))?.roles).toEqual(['admin']);

    const auth2 = createLocalSessionAuthenticator({ sessionManager: sm, store: s2 });
    expect(await auth2(req)).toBeNull();
  });

  it('CORE-026: createLocalSessionAuthenticator rejects tokens without authMethod or with non-local authMethod', async () => {
    const carolHash = await hashPassword('carol-pw', FAST);
    const carol: LocalUserRecord = {
      id: 'u-carol',
      username: 'carol@example.com',
      passwordHash: carolHash,
      role: 'admin',
      isActive: true,
      tenantId: 'default',
      sessionVersion: 1,
      passwordChangedAt: null,
    };
    const findByUsername = vi.fn((u: string) => (u === 'carol@example.com' ? { ...carol } : null));
    const findById = vi.fn((id: string) => (id === 'u-carol' ? { ...carol } : null));
    const store: LocalUserStore = {
      findByUsername,
      findById,
      createUser: () => carol,
    };
    const sm = createSessionManager({ service: 'test', secret: 's'.repeat(40) });
    const authn = createLocalSessionAuthenticator({ sessionManager: sm, store });

    // Token minted for { sub: 'carol@example.com' } with NO authMethod must be rejected without DB lookup.
    const noMethodCookie = sm.create({ sub: 'carol@example.com' }).setCookie.split(';')[0]!;
    expect(await authn(new Request('http://localhost/api/me', { headers: { cookie: noMethodCookie } }))).toBeNull();

    // Non-local authMethods must also be rejected without DB lookup.
    for (const authMethod of ['oidc', 'api_key', 'af_keys']) {
      const foreignCookie = sm.create({ sub: 'carol@example.com', authMethod }).setCookie.split(';')[0]!;
      expect(await authn(new Request('http://localhost/api/me', { headers: { cookie: foreignCookie } }))).toBeNull();
    }
    expect(findByUsername).not.toHaveBeenCalled();
    expect(findById).not.toHaveBeenCalled();

    // Proper authMethod: 'local' succeeds.
    const localCookie = createLocalUserSession(sm, carol).setCookie.split(';')[0]!;
    const actor = await authn(new Request('http://localhost/api/me', { headers: { cookie: localCookie } }));
    expect(actor?.authMethod).toBe('local');
    expect(actor?.roles).toEqual(['admin']);
  });
});

describe('stored hash form', () => {
  // Fixed samples in two forms core does not read: <salt>:<hash> and scrypt$<salt>$<hash base64url>.
  const OTHER_FORMS = [
    {
      password: 'task-secret-pw',
      hash: 'YWYtdGFzay1zYWx0LTAwMQ==:WSpjf++ubkCy/V2yczG3ebIrOx8/s95aLY+GyTwt+76GvilDXziDO4RvV4fbSW08KVTejfOswlzktTPU3tR5KA==',
    },
    {
      password: 'msgs-secret-pw',
      hash: 'scrypt$af-msgs-salt-001$FzoB2p07kqzHLpn6Sqq1cHRtXyv3oUUZPqLgMFy6HKbx9ssdIgTYpLz-a2wgn1ScuzWy1hiS7EOFM9KxNG4-nQ',
    },
  ];

  const storeWith = (passwordHash: string) => {
    const record: LocalUserRecord = {
      id: 'u-form',
      username: 'alice',
      passwordHash,
      role: 'user',
      isActive: true,
      tenantId: 'default',
    };
    const setPassword = vi.fn();
    const store: LocalUserStore = {
      findByUsername: (username) => (username === record.username ? { ...record } : null),
      createUser: () => record,
      setPassword,
    };
    return { store, setPassword };
  };

  it.each(OTHER_FORMS)('refuses the right password for a hash of another form: $password', async ({ password, hash }) => {
    const { store, setPassword } = storeWith(hash);
    await expect(verifyPassword(password, hash, { dummyParams: FAST })).resolves.toBe(false);
    await expect(
      authenticateLocalUser(store, { username: 'alice', password }, { dummyParams: FAST, rehashParams: FAST }),
    ).resolves.toBeNull();
    expect(setPassword).not.toHaveBeenCalled();
  });

  // Compares the scrypt work, which is what takes the time, so runner load cannot fail it.
  it('does the same scrypt work to refuse another form, or no hash, as a wrong password', async () => {
    const params = LOWER_N;
    const good = await hashPassword('pw', params);
    const work = async (run: () => Promise<unknown>) => {
      kdf.calls.length = 0;
      await run();
      return [...kdf.calls];
    };
    const signIn = (hash: string) => {
      const { store } = storeWith(hash);
      return () => authenticateLocalUser(store, { username: 'alice', password: 'wrong' }, { dummyParams: params });
    };
    // The first refusal also builds the cached dummy hash.
    await signIn('warm-up')();
    // A loaded runner: every second derivation is held up.
    let derivations = 0;
    kdf.delayMs = () => (derivations++ % 2 === 1 ? 500 : 0);
    try {
      const wrong = await work(signIn(good));
      expect(wrong).toEqual([`N=${params.N} r=${params.r} p=${params.p} keylen=${params.keylen}`]);
      for (const hash of [...OTHER_FORMS.map((form) => form.hash), 'plaintext', '']) {
        for (const run of [signIn(hash), () => verifyPassword('wrong', hash, { dummyParams: params })]) {
          expect(await work(run)).toEqual(wrong);
        }
      }
    } finally {
      kdf.delayMs = null;
    }
  }, 60_000);

  it('accepts a hash with its own lower N, r and p and renews it at sign-in', async () => {
    const own = { N: 2048, r: 4, p: 2, keylen: 32 };
    const hash = await hashPassword('pw-own', own);
    await expect(verifyPassword('pw-own', hash)).resolves.toBe(true);
    const { store, setPassword } = storeWith(hash);
    const user = await authenticateLocalUser(
      store,
      { username: 'alice', password: 'pw-own' },
      { dummyParams: FAST, rehashParams: FAST },
    );
    expect(user?.id).toBe('u-form');
    expect(setPassword).toHaveBeenCalledTimes(1);
    expect(parsePasswordHash(user!.passwordHash)?.params).toEqual(FAST);
  });
});

describe('case-insensitive usernames (core-306)', () => {
  const FAST = { ...DEFAULT_SCRYPT_PARAMS, N: 1024 };

  it('compares usernames case-insensitively in authenticateLocalUser and composite listUsers', async () => {
    const hash = await hashPassword('pw-case', FAST);
    const record: LocalUserRecord = {
      id: 'u-case',
      username: 'Alice',
      passwordHash: hash,
      role: 'user',
      isActive: true,
      tenantId: 'default',
    };
    const dbStore: LocalUserStore = {
      findByUsername: (username) =>
        username.trim().toLowerCase() === record.username.toLowerCase() ? { ...record } : null,
      listUsers: () => [{ ...record }],
      createUser: () => record,
    };

    const authed = await authenticateLocalUser(
      dbStore,
      { username: 'aLiCe', password: 'pw-case' },
      { rehashOnLogin: false, dummyParams: FAST },
    );
    expect(authed?.id).toBe('u-case');

    const composite = createCompositeLocalUserStore({
      dbStore,
      env: { LOCAL_ADMIN_USERNAME: 'alice', LOCAL_ADMIN_PASSWORD_HASH: hash },
    });
    const listed = await composite.listUsers?.();
    expect(listed?.map((u) => u.username)).toEqual(['Alice']);
  });

  it('compares usernames case-insensitively in DbLocalUserStore and reports existing case collisions without merging', async () => {
    const sqlite = new BetterSqlite(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const client: SqliteDbClient = {
      backend: 'sqlite',
      db: drizzle(sqlite, { schema: sqliteSchema }),
      sqlite,
      path: ':memory:',
      close() {
        sqlite.close();
      },
    };
    try {
      await runAdvisoryMigrations(client);
      const store = createDbLocalUserStore(client);
      const hash = await hashPassword('pw-db', FAST);

      const created = await store.createUser({ username: 'Alice', passwordHash: hash });
      expect((await store.findByUsername('alice'))?.id).toBe(created.id);
      expect((await store.findByUsername('ALICE'))?.id).toBe(created.id);

      await expect(store.createUser({ username: 'alice', passwordHash: hash })).rejects.toBeInstanceOf(
        LocalUserConflictError,
      );

      // Simulate two pre-existing rows differing only in case.
      const now = Date.now();
      sqlite
        .prepare(
          `INSERT INTO local_users (id, tenant_id, username, password_hash, role, is_active, session_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('u-collision', 'default', 'alice', hash, 'user', 1, 1, now, now);

      // They are not merged in listUsers, and lookup reports the case collision.
      const all = await store.listUsers?.();
      expect(all?.map((u) => u.username).sort()).toEqual(['Alice', 'alice']);
      await expect(store.findByUsername('alice')).rejects.toBeInstanceOf(LocalUserConflictError);
    } finally {
      client.close();
    }
  });

  it('masks case collisions on sign-in as wrong password, logs the clash, and preserves exact-case login', async () => {
    const sqlite = new BetterSqlite(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const client: SqliteDbClient = {
      backend: 'sqlite',
      db: drizzle(sqlite, { schema: sqliteSchema }),
      sqlite,
      path: ':memory:',
      close() {
        sqlite.close();
      },
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runAdvisoryMigrations(client);
      const store = createDbLocalUserStore(client);
      const bobUpperHash = await hashPassword('pw-Bob', FAST);
      const bobLowerHash = await hashPassword('pw-bob', FAST);

      const now = Date.now();
      const insert = sqlite.prepare(
        `INSERT INTO local_users (id, tenant_id, username, password_hash, role, is_active, session_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insert.run('u-bob-upper', 'default', 'Bob', bobUpperHash, 'user', 1, 1, now, now);
      insert.run('u-bob-lower', 'default', 'bob', bobLowerHash, 'user', 1, 1, now, now);

      // Ambiguous case-variant sign-in must return null (not 409) and log the clash.
      await expect(
        authenticateLocalUser(store, { username: 'BOB', password: 'wrong-password' }, { dummyParams: FAST }),
      ).resolves.toBeNull();
      expect(warnSpy).toHaveBeenCalled();
      expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('Bob') && String(call[0]).includes('bob'))).toBe(
        true,
      );

      // Even with a matching password for one of the colliding accounts, non-exact 'BOB' must return null.
      await expect(
        authenticateLocalUser(store, { username: 'BOB', password: 'pw-Bob' }, { dummyParams: FAST }),
      ).resolves.toBeNull();

      // Exact letter-for-letter match succeeds for both Bob and bob.
      const authedUpper = await authenticateLocalUser(
        store,
        { username: 'Bob', password: 'pw-Bob' },
        { rehashOnLogin: false, dummyParams: FAST },
      );
      expect(authedUpper?.id).toBe('u-bob-upper');

      const authedLower = await authenticateLocalUser(
        store,
        { username: 'bob', password: 'pw-bob' },
        { rehashOnLogin: false, dummyParams: FAST },
      );
      expect(authedLower?.id).toBe('u-bob-lower');

      // Exact match with wrong password returns null.
      await expect(
        authenticateLocalUser(store, { username: 'Bob', password: 'wrong-password' }, { dummyParams: FAST }),
      ).resolves.toBeNull();

      // Admin creation of another case variant still throws 409 LocalUserConflictError.
      await expect(store.createUser({ username: 'BOB', passwordHash: bobUpperHash })).rejects.toBeInstanceOf(
        LocalUserConflictError,
      );
    } finally {
      warnSpy.mockRestore();
      client.close();
    }
  });

  it('folds ASCII A-Z only for non-English capitals in SQLite and composite stores', async () => {
    const sqlite = new BetterSqlite(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const client: SqliteDbClient = {
      backend: 'sqlite',
      db: drizzle(sqlite, { schema: sqliteSchema }),
      sqlite,
      path: ':memory:',
      close() {
        sqlite.close();
      },
    };
    try {
      await runAdvisoryMigrations(client);
      const store = createDbLocalUserStore(client);
      const hashUpper = await hashPassword('pw-aerzte-1', FAST);
      const hashLower = await hashPassword('pw-aerzte-2', FAST);

      const createdUpper = await store.createUser({ username: 'Ärzte', passwordHash: hashUpper });
      // Sign-in with exact 'Ärzte' and ASCII-folded 'ÄRZTE' both succeed.
      expect(
        (
          await authenticateLocalUser(
            store,
            { username: 'Ärzte', password: 'pw-aerzte-1' },
            { rehashOnLogin: false, dummyParams: FAST },
          )
        )?.id,
      ).toBe(createdUpper.id);
      expect(
        (
          await authenticateLocalUser(
            store,
            { username: 'ÄRZTE', password: 'pw-aerzte-1' },
            { rehashOnLogin: false, dummyParams: FAST },
          )
        )?.id,
      ).toBe(createdUpper.id);

      // ASCII-only variant 'ÄRZTE' collides with 'Ärzte'.
      await expect(store.createUser({ username: 'ÄRZTE', passwordHash: hashUpper })).rejects.toBeInstanceOf(
        LocalUserConflictError,
      );

      // Non-ASCII 'ärzte' does not fold to 'Ärzte' under the single ASCII-only rule.
      const createdLower = await store.createUser({ username: 'ärzte', passwordHash: hashLower });
      expect(createdLower.id).not.toBe(createdUpper.id);
      expect(
        (
          await authenticateLocalUser(
            store,
            { username: 'ärzte', password: 'pw-aerzte-2' },
            { rehashOnLogin: false, dummyParams: FAST },
          )
        )?.id,
      ).toBe(createdLower.id);
      expect(
        await authenticateLocalUser(
          store,
          { username: 'ärzte', password: 'pw-aerzte-1' },
          { rehashOnLogin: false, dummyParams: FAST },
        ),
      ).toBeNull();

      // Env/composite store follows the same ASCII-only rule.
      const composite = createCompositeLocalUserStore({
        dbStore: store,
        env: { LOCAL_ADMIN_USERNAME: 'Öffentlich', LOCAL_ADMIN_PASSWORD_HASH: hashUpper },
      });
      await expect(composite.createUser({ username: 'ÖFFENTLICH', passwordHash: hashUpper })).rejects.toBeInstanceOf(
        LocalUserConflictError,
      );
      expect(
        (
          await authenticateLocalUser(
            composite,
            { username: 'ÖFFENTLICH', password: 'pw-aerzte-1' },
            { rehashOnLogin: false, dummyParams: FAST },
          )
        )?.id,
      ).toBe('env:Öffentlich');
    } finally {
      client.close();
    }
  });
});
describe('createLocalUserSession name', () => {
  it('is the display name, else the username', async () => {
    const sm = createSessionManager({ service: 'testsvc', secret: 'x7Qm2Lp9Vz4Kd8Rt3Wn6Yb1Hc5Jf0Sg-name' });
    const base = { id: 'usr-1', role: 'user' as const, tenantId: 'default', username: 'alice' };
    const nameOf = async (displayName: string | null) => {
      const { setCookie } = createLocalUserSession(sm, { ...base, displayName });
      const request = new Request('http://localhost/', { headers: { cookie: setCookie.split(';')[0]! } });
      return sm.get(request)?.data?.name;
    };
    expect(await nameOf('Alice Example')).toBe('Alice Example');
    expect(await nameOf(null)).toBe('alice');
    expect(await nameOf('  ')).toBe('alice');
  });
});

describe('readSession', () => {
  const COOKIE = 'af_testsvc_session';
  const newManager = () => createSessionManager({ service: 'testsvc', secret: 'x7Qm2Lp9Vz4Kd8Rt3Wn6Yb1Hc5Jf0Sg-read' });
  const requestWith = (setCookie: string) =>
    new Request('http://localhost/', { headers: { cookie: setCookie.split(';')[0]! } });
  const user = { id: 'usr-1', role: 'admin' as const, tenantId: 'acme', username: 'alice', sessionVersion: 1 };
  const storeWith = (record: Partial<LocalUserRecord> | null) => {
    const findById = vi.fn(async () => record as LocalUserRecord | null);
    return { findById, store: { findById, findByUsername: async () => null } as unknown as LocalUserStore };
  };

  it('returns null without reading the session manager when the cookie is absent', async () => {
    const get = vi.fn(() => null);
    const sessionManager = { ...newManager(), get };
    expect(await readSession(new Request('http://localhost/'), { cookieName: COOKIE, sessionManager })).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it('returns null for a cookie that does not verify', async () => {
    const request = new Request('http://localhost/', { headers: { cookie: `${COOKIE}=nonsense` } });
    expect(await readSession(request, { cookieName: COOKIE, sessionManager: newManager() })).toBeNull();
  });

  it('maps a session to the default user', async () => {
    const sessionManager = newManager();
    const { setCookie } = createLocalUserSession(sessionManager, user);
    expect(await readSession(requestWith(setCookie), { cookieName: COOKIE, sessionManager })).toEqual({
      id: 'usr-1',
      username: 'alice',
      role: 'admin',
      tenantId: 'acme',
      authMethod: 'local',
    });
  });

  it('takes the role of a local session from the live record', async () => {
    const sessionManager = newManager();
    const { setCookie } = createLocalUserSession(sessionManager, user);
    const { store } = storeWith({ ...user, role: 'user', isActive: true });
    const read = await readSession(requestWith(setCookie), { cookieName: COOKIE, sessionManager, localUserStore: store });
    expect(read).toMatchObject({ id: 'usr-1', role: 'user' });
  });

  it.each([
    ['missing', null],
    ['disabled', { ...user, isActive: false }],
    ['revoked', { ...user, isActive: true, sessionVersion: 2 }],
  ])('returns null for a local session of a %s user', async (_label, record) => {
    const sessionManager = newManager();
    const { setCookie } = createLocalUserSession(sessionManager, user);
    const { store } = storeWith(record);
    expect(
      await readSession(requestWith(setCookie), { cookieName: COOKIE, sessionManager, localUserStore: store }),
    ).toBeNull();
  });

  it.each([
    ['a local session without sessionVersion', { authMethod: 'local', role: 'admin' }],
    ['an oidc session', { authMethod: 'oidc', role: 'admin', sessionVersion: 1 }],
  ])('does not check the local store for %s', async (_label, data) => {
    const sessionManager = newManager();
    const { setCookie } = sessionManager.create({ sub: 'env:admin', ...data });
    const { store, findById } = storeWith(null);
    const read = await readSession(requestWith(setCookie), { cookieName: COOKIE, sessionManager, localUserStore: store });
    expect(read).toMatchObject({ id: 'env:admin', role: 'admin', authMethod: data.authMethod });
    expect(findById).not.toHaveBeenCalled();
  });

  it.each([false, true])('returns null when mapUser rejects the user (async: %s)', async (asyncMapper) => {
    const sessionManager = newManager();
    const { setCookie } = createLocalUserSession(sessionManager, user);
    const { store } = storeWith({ ...user, isActive: true });
    const mapUser = vi.fn(() => asyncMapper ? Promise.resolve(null) : null);
    const read = await readSession<string>(requestWith(setCookie), {
      cookieName: COOKIE,
      sessionManager,
      localUserStore: store,
      mapUser,
    });
    expect(read).toBeNull();
    expect(mapUser).toHaveBeenCalledWith(
      expect.objectContaining({ sub: user.id }),
      expect.objectContaining({ subject: user.id, roles: ['admin'] }),
    );
  });

  it('applies mapUser to the payload and the verified actor', async () => {
    const sessionManager = newManager();
    const { setCookie } = createLocalUserSession(sessionManager, user);
    const { store } = storeWith({ ...user, isActive: true });
    const read = await readSession<string>(requestWith(setCookie), {
      cookieName: COOKIE,
      sessionManager,
      localUserStore: store,
      mapUser: (payload, actor) => `${payload.sub}:${actor?.roles?.join(',')}`,
    });
    expect(read).toBe('usr-1:admin');
  });
});

describe('assertProductionAuthSecrets', () => {
  const production = (secret?: string): NodeJS.ProcessEnv => ({
    NODE_ENV: 'production',
    ...(secret === undefined ? {} : { AUTH_SESSION_SECRET: secret }),
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['blank', '   '],
    ['a placeholder', 'change-me'],
  ])('throws in production when the secret is %s', (_label, secret) => {
    expect(() => assertProductionAuthSecrets(production(secret))).toThrow(/AUTH_SESSION_SECRET/);
  });

  it('accepts a configured secret in production', () => {
    expect(() => assertProductionAuthSecrets(production('k9'.repeat(32)))).not.toThrow();
  });

  it('does not check outside production', () => {
    expect(() => assertProductionAuthSecrets({ NODE_ENV: 'development' })).not.toThrow();
    expect(() => assertProductionAuthSecrets({ NODE_ENV: 'test', AUTH_SESSION_SECRET: 'change-me' })).not.toThrow();
  });

  it('reads process.env by default', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AUTH_SESSION_SECRET', '');
    try {
      expect(() => assertProductionAuthSecrets()).toThrow(/AUTH_SESSION_SECRET/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('resolveSessionSecret', () => {
  const configured = 'k9'.repeat(32);

  it.each(['production', 'development'])('returns the configured secret in %s', (nodeEnv) => {
    const env = { NODE_ENV: nodeEnv, AUTH_SESSION_SECRET: configured };
    expect(resolveSessionSecret({ env })).toBe(configured);
  });

  it('reads AUTH_SESSION_SECRET_FILE', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-session-secret-'));
    try {
      const file = join(dir, 'secret');
      writeFileSync(file, configured);
      expect(resolveSessionSecret({ env: { NODE_ENV: 'production', AUTH_SESSION_SECRET_FILE: file } })).toBe(configured);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([undefined, '', '   '])('throws in production when the secret is %j', (secret) => {
    const env = { NODE_ENV: 'production', AUTH_SESSION_SECRET: secret };
    expect(() => resolveSessionSecret({ env })).toThrow('AUTH_SESSION_SECRET is required in production');
  });

  it('throws in production for a placeholder secret', () => {
    const env = { NODE_ENV: 'production', AUTH_SESSION_SECRET: 'change-me' };
    expect(() => resolveSessionSecret({ env })).toThrow(/placeholder/);
  });

  it('caches one ephemeral 64-hex secret per devKey outside production', () => {
    const keys = ['af/test/dev-secret-a', 'af/test/dev-secret-b'] as const;
    const env = { NODE_ENV: 'development' };
    try {
      const first = resolveSessionSecret({ env, devKey: keys[0] });
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(resolveSessionSecret({ env: { NODE_ENV: 'test' }, devKey: keys[0] })).toBe(first);
      expect((globalThis as Record<symbol, unknown>)[Symbol.for(keys[0])]).toBe(first);
      expect(resolveSessionSecret({ env, devKey: keys[1] })).not.toBe(first);
    } finally {
      for (const key of keys) delete (globalThis as Record<symbol, unknown>)[Symbol.for(key)];
    }
  });

  it('uses process.env and the default cache key when called without options', () => {
    const slot = Symbol.for('af/core/dev-session-secret');
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('AUTH_SESSION_SECRET', '');
    try {
      const secret = resolveSessionSecret();
      expect(secret).toMatch(/^[0-9a-f]{64}$/);
      expect((globalThis as Record<symbol, unknown>)[slot]).toBe(secret);
    } finally {
      delete (globalThis as Record<symbol, unknown>)[slot];
      vi.unstubAllEnvs();
    }
  });
});
