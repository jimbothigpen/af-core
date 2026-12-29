import { describe, expect, it, vi } from 'vitest';
import {
  authenticateApiKey,
  authenticateLocalUser,
  createRedisSessionStore,
  createSessionManager,
  generateApiKey,
  hashPassword,
  type LocalUserRecord,
  type LocalUserStore,
  type SessionStore,
} from '../../src/auth/index.js';

const FAST = { N: 1024, r: 8, p: 1, keylen: 64 };
const STRONGER = { ...FAST, N: 2048 };
const DOWN = 'store down';
const down = async (): Promise<never> => {
  throw new Error(DOWN);
};

async function legacyUser(): Promise<LocalUserRecord> {
  return {
    id: 'u1',
    username: 'rita',
    passwordHash: await hashPassword('old-pw', FAST),
    role: 'user',
    isActive: true,
    tenantId: 'default',
    sessionVersion: 1,
    passwordChangedAt: null,
  };
}

const signIn = (store: LocalUserStore) =>
  authenticateLocalUser(store, { username: 'rita', password: 'old-pw' }, { rehashParams: STRONGER, dummyParams: FAST });

describe('login revocation re-check fails closed when the user store errors', () => {
  it('rejects when the re-read after a lost compare-and-set fails', async () => {
    const user = await legacyUser();
    const store: LocalUserStore = {
      findByUsername: () => user,
      findById: down,
      createUser: () => user,
      compareAndSetPassword: () => false,
    };
    await expect(signIn(store)).rejects.toThrow(DOWN);
  });

  it('rejects, without writing the hash, when the re-read before setPassword fails', async () => {
    const user = await legacyUser();
    const setPassword = vi.fn();
    const store: LocalUserStore = { findByUsername: () => user, findById: down, createUser: () => user, setPassword };
    await expect(signIn(store)).rejects.toThrow(DOWN);
    expect(setPassword).not.toHaveBeenCalled();
  });

  it.each(['compareAndSetPassword', 'setPassword'] as const)(
    'still signs in when only the %s hash upgrade fails',
    async (method) => {
      const user = await legacyUser();
      const store: LocalUserStore = {
        findByUsername: () => user,
        findById: () => user,
        createUser: () => user,
        [method]: down,
      };
      await expect(signIn(store)).resolves.toMatchObject({ id: 'u1' });
    },
  );
});

describe('Redis session create fails closed when the revocation index is not written', () => {
  function fakeRedis(exec: () => Promise<Array<[Error | null, unknown]> | null>) {
    const del = vi.fn(async () => 1);
    const chain = { set: () => chain, sadd: () => chain, pexpire: () => chain, exec };
    return { del, redis: { pttl: async () => -2, multi: () => chain, del } };
  }
  const input = { idHash: 'h1', sub: 'u1', expiresAt: new Date(Date.now() + 60_000) };

  it('rejects and removes the session when a queued command errors', async () => {
    const { redis, del } = fakeRedis(async () => [[null, 'OK'], [new Error('WRONGTYPE'), null], [null, 1]]);
    await expect(createRedisSessionStore(redis as never).create(input)).rejects.toThrow('WRONGTYPE');
    expect(del).toHaveBeenCalledWith('af:sess:s:h1');
  });

  it('rejects when the transaction is aborted', async () => {
    const { redis } = fakeRedis(async () => null);
    await expect(createRedisSessionStore(redis as never).create(input)).rejects.toThrow('aborted');
  });
});

describe('session and API key checks propagate store errors', () => {
  it('session get rejects instead of authenticating', async () => {
    const store: SessionStore = { create: down, get: down, touch: down, revoke: down, revokeSubject: down };
    const manager = createSessionManager({ service: 'svc', secret: 'x7Qp2mVb9LrT4sWz8KcN6hJd3FgY5aEu', store });
    const req = new Request('https://svc.test/', { headers: { cookie: 'af_svc_session=abc' } });
    await expect(manager.get(req)).rejects.toThrow(DOWN);
    await expect(manager.destroy(req)).rejects.toThrow(DOWN);
    await expect(manager.revokeSubject('u1')).rejects.toThrow(DOWN);
  });

  it('service-local API key lookup rejects instead of authenticating', async () => {
    const { key } = generateApiKey('svc');
    const req = new Request('https://svc.test/', { headers: { authorization: `Bearer ${key}` } });
    await expect(authenticateApiKey(req, { service: 'svc', store: { findByHash: down } })).rejects.toThrow(DOWN);
  });
});
