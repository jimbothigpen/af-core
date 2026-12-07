import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_SCRYPT_PARAMS,
  bootstrapFirstRunAdmin,
  getEnvLocalAdmin,
  hashPassword,
  hasEnvLocalAdmin,
  needsFirstRunBootstrap,
  parsePasswordHash,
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