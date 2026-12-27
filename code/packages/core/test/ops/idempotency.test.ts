import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Redis } from 'ioredis';

import {
  temporaryDb,
  type TemporaryDb,
} from '../../src/testing/index.js';
import {
  createDbClient,
  withTransaction,
  withWriteLock,
  runAdvisoryMigrations,
  type DbClient,
  type TransactionClient,
} from '../../src/db/index.js';
import {
  createRedisIdempotencyStore,
  createSqlIdempotencyStore,
  idempotent,
  idempotentInTransaction,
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

async function insertRow(tx: TransactionClient, id: string): Promise<void> {
  if (tx.backend === 'postgres') await tx.client.query('INSERT INTO app_rows (id) VALUES ($1)', [id]);
  else tx.sqlite.prepare('INSERT INTO app_rows (id) VALUES (?)').run(id);
}

async function count(client: DbClient, table: 'app_rows' | 'af_idempotency', column: 'id' | 'key', value: string): Promise<number> {
  if (client.backend === 'postgres') {
    const result = await client.pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`, [value]);
    return result.rows[0].n;
  }
  return withWriteLock(client, () =>
    (client.sqlite.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ?`).get(value) as { n: number }).n);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function transactionTests(db: () => DbClient) {
  beforeAll(async () => {
    const client = db();
    if (client.backend === 'postgres') await client.pool.query('CREATE TABLE app_rows (id text)');
    else client.sqlite.exec('CREATE TABLE app_rows (id text)');
  });

  const options = () => ({ key: randomUUID(), ttlSeconds: 60, fingerprint: 'body-a' });
  const rows = (id: string) => count(db(), 'app_rows', 'id', id);
  const records = (key: string) => count(db(), 'af_idempotency', 'key', key);
  const write = (opts: ReturnType<typeof options>, reply = 'created') =>
    withTransaction(db(), (tx) => idempotentInTransaction(tx, opts, async () => {
      await insertRow(tx, opts.key);
      return { reply };
    }));

  it('leaves no record and no row when fn fails', async () => {
    const opts = options();
    await expect(withTransaction(db(), (tx) => idempotentInTransaction(tx, opts, async () => {
      await insertRow(tx, opts.key);
      throw new Error('fn boom');
    }))).rejects.toThrow('fn boom');
    expect(await records(opts.key)).toBe(0);
    expect(await rows(opts.key)).toBe(0);
    expect(await write(opts)).toEqual({ reply: 'created' });
    expect(await rows(opts.key)).toBe(1);
  });

  it('leaves no record and no row when the caller catches the failure and commits', async () => {
    const opts = options();
    await withTransaction(db(), async (tx) => {
      await insertRow(tx, `before-${opts.key}`);
      await expect(idempotentInTransaction(tx, opts, async () => {
        await insertRow(tx, opts.key);
        throw new Error('fn boom');
      })).rejects.toThrow('fn boom');
    });
    expect(await rows(`before-${opts.key}`)).toBe(1);
    expect(await records(opts.key)).toBe(0);
    expect(await rows(opts.key)).toBe(0);
  });

  it('drops record and row when the caller transaction fails later', async () => {
    const opts = options();
    await expect(withTransaction(db(), async (tx) => {
      await idempotentInTransaction(tx, opts, () => insertRow(tx, opts.key).then(() => 'ok'));
      throw new Error('later boom');
    })).rejects.toThrow('later boom');
    expect(await records(opts.key)).toBe(0);
    expect(await rows(opts.key)).toBe(0);
  });

  it('returns the stored reply on repeat without writing again', async () => {
    const opts = options();
    expect(await write(opts, 'first')).toEqual({ reply: 'first' });
    expect(await write(opts, 'second')).toEqual({ reply: 'first' });
    expect(await rows(opts.key)).toBe(1);
    expect(await records(opts.key)).toBe(1);
  });

  it('rejects other content with 409', async () => {
    const opts = options();
    await write(opts);
    await expect(write({ ...opts, fingerprint: 'body-b' })).rejects.toMatchObject({
      status: 409,
      code: 'idempotency_conflict',
    });
    expect(await rows(opts.key)).toBe(1);
  });

  async function race(firstFails: boolean) {
    const opts = options();
    const started = deferred();
    const gate = deferred();
    const first = withTransaction(db(), (tx) => idempotentInTransaction(tx, opts, async () => {
      await insertRow(tx, opts.key);
      started.resolve();
      await gate.promise;
      if (firstFails) throw new Error('first boom');
      return { reply: 'first' };
    }));
    const firstOutcome = first.catch((error: Error) => error.message);
    await started.promise;
    let settled = false;
    const second = write(opts, 'second').finally(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);
    gate.resolve();
    expect(await firstOutcome).toEqual(firstFails ? 'first boom' : { reply: 'first' });
    expect(await second).toEqual({ reply: firstFails ? 'second' : 'first' });
    expect(await rows(opts.key)).toBe(1);
  }

  it('lets a parallel call wait for the first and replay its reply', async () => { await race(false); });

  it('lets a parallel call write once when the first fails', async () => { await race(true); });

  it('returns a key found by lookup without writing', async () => {
    const opts = options();
    const fn = vi.fn(async () => ({ reply: 'new' }));
    const lookup = vi.fn(async (_key: string) => ({ fingerprint: 'body-a', reply: { reply: 'old' } }));
    const call = (fingerprint: string) => withTransaction(db(), (tx) =>
      idempotentInTransaction(tx, { ...opts, fingerprint, lookup }, fn));
    expect(await call('body-a')).toEqual({ reply: 'old' });
    await expect(call('body-b')).rejects.toMatchObject({ status: 409, code: 'idempotency_conflict' });
    expect(lookup).toHaveBeenCalledWith(opts.key);
    expect(fn).not.toHaveBeenCalled();
    expect(await records(opts.key)).toBe(0);
  });

  it('runs fn when lookup finds nothing and does not ask it again for a stored key', async () => {
    const opts = options();
    const lookup = vi.fn(async () => null);
    const call = () => withTransaction(db(), (tx) =>
      idempotentInTransaction(tx, { ...opts, lookup }, () => 'fresh'));
    expect(await call()).toBe('fresh');
    expect(await call()).toBe('fresh');
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('replays an HTTP reply', async () => {
    const opts = options();
    const call = () => withTransaction(db(), (tx) => idempotentInTransaction(tx, opts, () =>
      new Response('made', { status: 201, headers: { 'x-result': 'created' } })));
    expect(await (await call()).text()).toBe('made');
    const replay = await call();
    expect(replay.status).toBe(201);
    expect(replay.headers.get('x-result')).toBe('created');
    expect(await replay.text()).toBe('made');
  });

  it('writes nothing for a transient Response', async () => {
    for (const status of [500, 408, 429]) {
      const opts = options();
      const response = await withTransaction(db(), (tx) => idempotentInTransaction(tx, opts, async () => {
        await insertRow(tx, opts.key);
        return new Response('later', { status });
      }));
      expect(response.status).toBe(status);
      expect(await records(opts.key)).toBe(0);
      expect(await rows(opts.key)).toBe(0);
    }
  });

  it('writes nothing when the reply cannot be stored', async () => {
    const opts = options();
    await expect(withTransaction(db(), (tx) => idempotentInTransaction(tx, opts, async () => {
      await insertRow(tx, opts.key);
      return 1n;
    }))).rejects.toThrow(TypeError);
    expect(await records(opts.key)).toBe(0);
    expect(await rows(opts.key)).toBe(0);
  });

  it('respects a key held by idempotent() and replays its reply', async () => {
    const opts = options();
    const store = createSqlIdempotencyStore(db());
    await store.claim(opts.key, { token: 'other', fingerprint: 'body-a' }, 60);
    await expect(write(opts)).rejects.toMatchObject({ status: 409, code: 'idempotency_in_progress', retryAfter: 1 });
    await store.release(opts.key, 'other');
    await idempotent({ ...opts, store }, async () => ({ reply: 'plain' }));
    expect(await write(opts)).toEqual({ reply: 'plain' });
    expect(await rows(opts.key)).toBe(0);
  });

  it('runs again after the TTL', async () => {
    const opts = { ...options(), ttlSeconds: 0.05 };
    await write(opts, 'old');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await write(opts, 'new')).toEqual({ reply: 'new' });
  });

  it('removes expired records', async () => {
    const stale = { ...options(), ttlSeconds: 0.01 };
    await write(stale);
    await new Promise((resolve) => setTimeout(resolve, 50));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 120_000 });
    try {
      await write(options());
    } finally {
      vi.useRealTimers();
    }
    expect(await records(stale.key)).toBe(0);
  });

  it('rejects an invalid TTL, a plain client and an ended transaction', async () => {
    const fn = vi.fn();
    await expect(withTransaction(db(), (tx) =>
      idempotentInTransaction(tx, { ...options(), ttlSeconds: 0 }, fn))).rejects.toThrow(RangeError);
    await expect(idempotentInTransaction(db() as unknown as TransactionClient, options(), fn))
      .rejects.toThrow(TypeError);
    const ended = await withTransaction(db(), (tx) => tx);
    await expect(idempotentInTransaction(ended, options(), fn)).rejects.toThrow('already ended');
    expect(fn).not.toHaveBeenCalled();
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
  transactionTests(() => temp.client);

  it('serializes two clients of one database file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'idempotency-'));
    const path = join(dir, 'db.sqlite');
    const a = await createDbClient({ backend: 'sqlite', sqlitePath: path, env: {} });
    const b = await createDbClient({ backend: 'sqlite', sqlitePath: path, env: {} });
    try {
      await runAdvisoryMigrations(a, { env: {} });
      const opts = { key: randomUUID(), ttlSeconds: 60, fingerprint: 'body-a' };
      const call = (client: DbClient) => withTransaction(client, (tx) =>
        idempotentInTransaction(tx, opts, () => randomUUID()));
      const [first, second] = await Promise.all([call(a), call(b)]);
      expect(second).toBe(first);
    } finally {
      await a.close();
      await b.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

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
  transactionTests(() => temp.client);

  async function held(run: (opts: { key: string; ttlSeconds: number; fingerprint: string }) => Promise<void>) {
    const opts = { key: randomUUID(), ttlSeconds: 60, fingerprint: 'body-a' };
    const started = deferred();
    const gate = deferred();
    const first = withTransaction(temp.client, (tx) => idempotentInTransaction(tx, opts, async () => {
      started.resolve();
      await gate.promise;
      return 'first';
    }));
    await started.promise;
    try {
      await run(opts);
    } finally {
      gate.resolve();
      await first;
    }
  }

  it('answers 409 with Retry-After when the wait hits lock_timeout, and the transaction stays usable', async () => {
    await held(async (opts) => {
      await withTransaction(temp.client, async (tx) => {
        if (tx.backend !== 'postgres') throw new Error('expected postgres');
        await tx.client.query("SET LOCAL lock_timeout = '100ms'");
        const error = await idempotentInTransaction(tx, opts, () => 'dup').catch((err: unknown) => err);
        const response = publicError(error);
        expect(response.status).toBe(409);
        expect(response.headers.get('retry-after')).toBe('1');
        expect((await tx.client.query('SELECT 1 AS one')).rows[0].one).toBe(1);
      });
    });
  });

  it('answers 409 with Retry-After when a repeatable read snapshot predates the first commit', async () => {
    const opts = { key: randomUUID(), ttlSeconds: 60, fingerprint: 'body-a' };
    await expect(withTransaction(temp.client, async (tx) => {
      if (tx.backend !== 'postgres') throw new Error('expected postgres');
      await tx.client.query('SELECT 1');
      const other = await (temp.client as Extract<DbClient, { backend: 'postgres' }>).pool.query(
        `INSERT INTO af_idempotency (key, token, fingerprint, reply, expires_at)
         VALUES ($1, 'other', 'body-a', '{"kind":"json","value":"first"}', now() + interval '1 minute')`,
        [opts.key],
      );
      expect(other.rowCount).toBe(1);
      return idempotentInTransaction(tx, opts, () => 'dup');
    }, { isolation: 'repeatable read' })).rejects.toMatchObject({ status: 409, retryAfter: 1 });
  });
});
