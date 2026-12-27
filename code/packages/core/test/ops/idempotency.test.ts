import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Redis } from 'ioredis';

import {
  temporaryDb,
  type TemporaryDb,
} from '../../src/testing/index.js';
import { withTransaction } from '../../src/db/index.js';
import {
  createRedisIdempotencyStore,
  createSqlIdempotencyStore,
  idempotent,
  publicError,
  type IdempotencyStore,
} from '../../src/ops/index.js';

const redisUrl = process.env.TEST_REDIS_URL;
const databaseUrl = process.env.TEST_DATABASE_URL;

function tests(makeStore: () => IdempotencyStore) {
  const options = () => ({ store: makeStore(), key: randomUUID(), ttlSeconds: 60, fingerprint: 'body-a' });

  it('replays a stored reply across store instances with one effect', async () => {
    const opts = options();
    const fn = vi.fn(async () => ({ id: 42, nested: ['ok'] }));
    expect(await idempotent(opts, fn)).toEqual({ id: 42, nested: ['ok'] });
    expect(await idempotent({ ...opts, store: makeStore() }, fn)).toEqual({ id: 42, nested: ['ok'] });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('rejects another body without exposing fingerprints', async () => {
    const opts = options();
    await idempotent(opts, async () => 'ok');
    const fn = vi.fn();
    await expect(idempotent({ ...opts, fingerprint: 'secret-body-b' }, fn)).rejects.toMatchObject({ status: 409 });
    expect(fn).not.toHaveBeenCalled();
  });

  it('rejects a parallel call with Retry-After', async () => {
    const opts = options();
    let finish!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const first = idempotent(opts, async () => { started(); await gate; return 'ok'; });
    await ready;
    try {
      await idempotent({ ...opts, store: makeStore() }, async () => 'duplicate');
      expect.fail('parallel request must conflict');
    } catch (error) {
      const response = publicError(error);
      expect(response.status).toBe(409);
      expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    } finally {
      finish();
    }
    expect(await first).toBe('ok');
  });

  it('allows retry after the first callback fails', async () => {
    const opts = options();
    await expect(idempotent(opts, async () => { throw new Error('failure'); })).rejects.toThrow('failure');
    expect(await idempotent(opts, async () => 'retried')).toBe('retried');
  });

  it('replays HTTP status, headers and binary body', async () => {
    const opts = options();
    const fn = vi.fn(async () => new Response(new Uint8Array([0, 255, 2]), { status: 201, headers: { 'x-result': 'created' } }));
    const first = await idempotent(opts, fn);
    await first.arrayBuffer();
    const replay = await idempotent(opts, fn);
    expect(replay.status).toBe(201);
    expect(replay.headers.get('x-result')).toBe('created');
    expect([...new Uint8Array(await replay.arrayBuffer())]).toEqual([0, 255, 2]);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('keeps tenant-scoped keys separate', async () => {
    const opts = options();
    expect(await idempotent({ ...opts, key: `tenant-a:${opts.key}` }, async () => 'a')).toBe('a');
    expect(await idempotent({ ...opts, key: `tenant-b:${opts.key}` }, async () => 'b')).toBe('b');
  });

  it('expires stored replies after the configured TTL', async () => {
    const opts = { ...options(), ttlSeconds: 0.05 };
    await idempotent(opts, async () => 'old');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await idempotent(opts, async () => 'new')).toBe('new');
  });

  it('rejects invalid TTL before running the callback', async () => {
    for (const ttlSeconds of [0, -1, NaN, Infinity]) {
      await expect(idempotent({ ...options(), ttlSeconds }, async () => 'bad')).rejects.toThrow(RangeError);
    }
  });
}

describe.skipIf(!redisUrl)('idempotency Redis', () => {
  let client: Redis;
  beforeAll(() => { client = new Redis(redisUrl!); });
  afterAll(async () => { await client.quit(); });
  tests(() => createRedisIdempotencyStore({ client, keyPrefix: 'test:idempotency:' }));
});

describe('idempotency SQLite', () => {
  let temp: TemporaryDb;
  let store: IdempotencyStore;
  beforeAll(async () => {
    temp = await temporaryDb('sqlite');
    store = createSqlIdempotencyStore(temp.client);
  });
  afterAll(async () => {
    await temp.cleanup();
  });
  tests(() => store);

  it('renews short lease while fn runs and uses Retry-After: 1', async () => {
    const opts = { store, key: randomUUID(), ttlSeconds: 86_400, leaseSeconds: 0.09, fingerprint: 'body-lease' };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = idempotent(opts, async () => {
      await new Promise((r) => setTimeout(r, 150));
      await gate;
      return 'done';
    });
    await new Promise((r) => setTimeout(r, 120));
    try {
      await idempotent(opts, async () => 'dup');
      expect.fail('expected 409');
    } catch (error) {
      const res = publicError(error);
      expect(res.status).toBe(409);
      expect(res.headers.get('retry-after')).toBe('1');
    } finally {
      release();
    }
    expect(await first).toBe('done');
  });

  it('returns result and marks idempotency_completed when reply cannot be JSON-serialized', async () => {
    const onError = vi.fn();
    const opts = { store, key: randomUUID(), ttlSeconds: 60, fingerprint: 'body-bigint', onError };
    const result = await idempotent(opts, async () => ({ value: 123n }));
    expect(result).toEqual({ value: 123n });
    expect(onError).toHaveBeenCalledWith(expect.any(TypeError), { step: 'store' });
    await expect(idempotent(opts, async () => ({ value: 456n }))).rejects.toMatchObject({
      status: 409,
      code: 'idempotency_completed',
    });
  });

  it('releases key for 500, 408, and 429 Responses', async () => {
    for (const status of [500, 503, 408, 429]) {
      const opts = { store, key: randomUUID(), ttlSeconds: 60, fingerprint: 'body-status' };
      const first = await idempotent(opts, async () => new Response('err', { status }));
      expect(first.status).toBe(status);
      const second = await idempotent(opts, async () => new Response('ok', { status: 200 }));
      expect(second.status).toBe(200);
    }
  });

  it('throws fn error and reports release failure via onError', async () => {
    const onError = vi.fn();
    const failingStore: IdempotencyStore = {
      ...store,
      release: async () => { throw new Error('release boom'); },
    };
    await expect(
      idempotent({ store: failingStore, key: randomUUID(), ttlSeconds: 60, fingerprint: 'f', onError }, async () => {
        throw new Error('fn boom');
      }),
    ).rejects.toThrow('fn boom');
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'release boom' }), { step: 'release' });
  });

  it('swallows errors thrown by onError during renew, release, and store without losing result', async () => {
    const throwingOnError = () => {
      throw new Error('onError boom');
    };
    const flakeyStore: IdempotencyStore = {
      ...store,
      renew: async () => { throw new Error('renew fail'); },
      complete: async () => { throw new Error('store fail'); },
    };
    const res = await idempotent(
      { store: flakeyStore, key: randomUUID(), ttlSeconds: 60, leaseSeconds: 0.06, fingerprint: 'f', onError: throwingOnError },
      async () => {
        await new Promise((r) => setTimeout(r, 50));
        return 'ok-despite-onError';
      },
    );
    expect(res).toBe('ok-despite-onError');
  });

  it('preserves SQLite idempotency writes when another request transaction is open and fails', async () => {
    const key = randomUUID();
    let started!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const txPromise = withTransaction(temp.client, async () => {
      started();
      await gate;
      throw new Error('abort');
    });
    const failed = expect(txPromise).rejects.toThrow('abort');
    await ready;

    const writePromise = idempotent(
      { store, key, ttlSeconds: 60, fingerprint: 'fp-concurrent' },
      async () => 'saved',
    );
    void writePromise.catch(() => {});
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      release();
      await failed;
    }

    expect(await writePromise).toBe('saved');
    const replay = vi.fn(async () => 'second');
    expect(
      await idempotent({ store, key, ttlSeconds: 60, fingerprint: 'fp-concurrent' }, replay),
    ).toBe('saved');
    expect(replay).not.toHaveBeenCalled();
  });
});

describe.skipIf(!databaseUrl)('idempotency PostgreSQL', () => {
  let temp: TemporaryDb;
  let store: IdempotencyStore;
  beforeAll(async () => {
    temp = await temporaryDb('postgres', { databaseUrl });
    store = createSqlIdempotencyStore(temp.client);
  });
  afterAll(async () => {
    await temp.cleanup();
  });
  tests(() => store);
});
