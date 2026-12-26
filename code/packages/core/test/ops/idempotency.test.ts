import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Redis } from 'ioredis';
import pg from 'pg';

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

describe.skipIf(!databaseUrl)('idempotency SQL', () => {
  let pool: pg.Pool;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl });
    await createSqlIdempotencyStore({ pg: pool });
  });
  afterAll(async () => { await pool.end(); });
  let store: IdempotencyStore;
  beforeAll(async () => { store = await createSqlIdempotencyStore({ pg: pool }); });
  tests(() => store);
});
