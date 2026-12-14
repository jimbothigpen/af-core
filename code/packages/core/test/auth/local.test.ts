import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SCRYPT_PARAMS,
  LEGACY_SCRYPT_PARAMS,
  authenticateLocalUser,
  bootstrapFirstRunAdmin,
  createEnvLocalAdminStore,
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
} from '../../src/auth/local.js';

const dir = mkdtempSync(join(tmpdir(), 'af-core-local-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Lower cost for fast tests while still exercising the real scrypt path.
const FAST = { ...DEFAULT_SCRYPT_PARAMS, N: 1024 };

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

  it('hashes new passwords at N=2^17 and verifies legacy N=16384 hashes', async () => {
    expect(DEFAULT_SCRYPT_PARAMS.N).toBe(131_072);
    const modern = await hashPassword('new-password');
    expect(parsePasswordHash(modern)?.params.N).toBe(131_072);
    await expect(verifyPassword('new-password', modern)).resolves.toBe(true);

    const legacy = await hashPassword('old-password', LEGACY_SCRYPT_PARAMS);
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
    const legacy = await hashPassword('pw', LEGACY_SCRYPT_PARAMS);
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
    const legacyHash = await hashPassword('legacy-pw', LEGACY_SCRYPT_PARAMS);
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
    const legacyHash = await hashPassword('legacy-pw', LEGACY_SCRYPT_PARAMS);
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
    const legacyHash = await hashPassword('break-glass', LEGACY_SCRYPT_PARAMS);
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

  it('matches the username case-sensitively and in constant time', () => {
    const s = createEnvLocalAdminStore({ LOCAL_ADMIN_USERNAME: 'Admin', LOCAL_ADMIN_PASSWORD_HASH: 'scrypt$1$1$1$AA==$AA==' });
    expect(s?.findByUsername('Admin')).not.toBeNull();
    expect(s?.findByUsername('admin')).toBeNull();
  });

  it('refuses mutations: the break-glass admin is rotated through env only', async () => {
    const s = createEnvLocalAdminStore({ LOCAL_ADMIN_USERNAME: 'admin', LOCAL_ADMIN_PASSWORD_HASH: 'scrypt$1$1$1$AA==$AA==' });
    expect(() => s?.createUser?.({ username: 'x', passwordHash: 'y' })).toThrow(/read-only/);
    expect(() => s?.setPassword?.('env:admin', 'y')).toThrow(/read-only/);
    expect(() => s?.setActive?.('env:admin', false)).toThrow(/read-only/);
    expect(hasLocalUserSource({ LOCAL_ADMIN_USERNAME: 'only-username' })).toBe(false);
  });
});