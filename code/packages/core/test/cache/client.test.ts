import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';

import { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';

import {
  createConfigInvalidation,
  createRedisClient,
  isTransientRedisError,
  probeRedis,
  publishChannel,
  subscribeChannel,
} from '../../src/cache/client.js';
import {
  createCache,
  createMemoizedCache,
  type SubscribeChannelOptions,
} from '../../src/cache/index.js';

class FakeRedisClient extends EventEmitter {
  subscribe = vi.fn().mockResolvedValue(1);
  unsubscribe = vi.fn().mockResolvedValue(1);
  disconnect = vi.fn();
}

const fakeClient = () => new FakeRedisClient() as unknown as Redis;

describe('cache client helpers', () => {
  it('publishes best effort', async () => {
    expect(await publishChannel(null, 'events', { ok: true })).toBe(false);
    const publish = vi.fn().mockResolvedValue(1);
    expect(await publishChannel({ publish } as unknown as Redis, 'events', { ok: true })).toBe(true);
    expect(publish).toHaveBeenCalledWith('events', '{"ok":true}');

    const log = vi.fn();
    expect(await publishChannel({ publish: vi.fn().mockRejectedValue(new Error('Connection is closed.')) } as unknown as Redis, 'events', {}, { log })).toBe(false);
    expect(log).toHaveBeenCalledOnce();
    expect(await publishChannel({ publish: vi.fn().mockRejectedValue(new Error('NOPERM denied')) } as unknown as Redis, 'events', {})).toBe(false);
  });

  it('classifies transient errors', () => {
    expect(isTransientRedisError(new Error('Connection is closed'))).toBe(true);
    expect(isTransientRedisError(new Error('ECONNRESET'))).toBe(true);
    expect(isTransientRedisError(new Error('NOPERM denied'))).toBe(false);
    expect(isTransientRedisError(new Error('WRONGTYPE value'))).toBe(false);
  });

  it('subscribes safely and parses matching messages', async () => {
    let listener: ((channel: string, message: string) => void) | undefined;
    const subscribe = vi.fn().mockRejectedValue(new Error('closed'));
    const unsubscribe = vi.fn().mockResolvedValue(1);
    const on = vi.fn((event: string, callback: (channel: string, message: string) => void) => {
      if (event === 'message') listener = callback;
    });
    const removeListener = vi.fn();
    const received: unknown[] = [];
    const log = vi.fn();
    const stop = subscribeChannel({ subscribe, unsubscribe, on, removeListener } as unknown as Redis, 'events', (value) => received.push(value), { log });
    await Promise.resolve();
    listener?.('other', '{"skip":true}');
    listener?.('events', '{"ok":true}');
    listener?.('events', 'raw');
    expect(received).toEqual([{ ok: true }, 'raw']);
    expect(log).toHaveBeenCalledOnce();
    stop();
    await Promise.resolve();
    expect(unsubscribe).toHaveBeenCalledWith('events');
  });

  it('calls a throwing handler once with parsed JSON and reports to onHandlerError or log', () => {
    const client = fakeClient();
    const onHandlerError = vi.fn();
    const handler = vi.fn(() => {
      throw new Error('boom');
    });

    const stop = subscribeChannel(client, 'events', handler, { onHandlerError });
    client.emit('message', 'events', '{"ok":true}');

    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith({ ok: true });
    expect(onHandlerError).toHaveBeenCalledOnce();
    expect(onHandlerError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    stop();

    const log = vi.fn();
    const defaultHandler = vi.fn(() => {
      throw new Error('boom-default');
    });
    const stopDefault = subscribeChannel(client, 'events', defaultHandler, { log });
    client.emit('message', 'events', '{"ok":true}');

    expect(defaultHandler).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledOnce();
    stopDefault();
  });

  it('still passes raw text when JSON.parse fails', () => {
    const client = fakeClient();
    const handler = vi.fn();
    const onHandlerError = vi.fn();

    const stop = subscribeChannel(client, 'events', handler, { onHandlerError });
    client.emit('message', 'events', 'not-json');

    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith('not-json');
    expect(onHandlerError).not.toHaveBeenCalled();
    stop();
  });

  it('catches async handler rejections and reports to onHandlerError or log', async () => {
    const client = fakeClient();
    const onHandlerError = vi.fn();
    const handler = vi.fn().mockRejectedValue(new Error('async boom'));

    const stop = subscribeChannel(client, 'events', handler, { onHandlerError });
    client.emit('message', 'events', '{"ok":true}');
    await Promise.resolve();

    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith({ ok: true });
    expect(onHandlerError).toHaveBeenCalledOnce();
    expect(onHandlerError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    stop();

    const log = vi.fn();
    const defaultHandler = vi.fn().mockRejectedValue(new Error('async boom default'));
    const stopDefault = subscribeChannel(client, 'events', defaultHandler, { log });
    client.emit('message', 'events', '{"ok":true}');
    await Promise.resolve();

    expect(defaultHandler).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledOnce();
    stopDefault();
  });

  it('returns listenerCount to baseline after repeated subscribe/unsubscribe cycles', () => {
    const client = fakeClient();
    const baseline = client.listenerCount('message');

    const stops = Array.from({ length: 5 }, () => subscribeChannel(client, 'events', () => undefined));
    expect(client.listenerCount('message')).toBe(baseline + 5);

    for (const stop of stops) stop();
    expect(client.listenerCount('message')).toBe(baseline);
  });

  it('treats two same-channel handlers independently', () => {
    const client = fakeClient();
    const first: unknown[] = [];
    const second: unknown[] = [];

    const stopFirst = subscribeChannel(client, 'events', (value) => first.push(value));
    const stopSecond = subscribeChannel(client, 'events', (value) => second.push(value));

    expect(client.subscribe).toHaveBeenCalledOnce();

    client.emit('message', 'events', '{"n":1}');
    expect(first).toEqual([{ n: 1 }]);
    expect(second).toEqual([{ n: 1 }]);

    stopFirst();
    expect(client.unsubscribe).not.toHaveBeenCalled();

    client.emit('message', 'events', '{"n":2}');
    expect(first).toEqual([{ n: 1 }]);
    expect(second).toEqual([{ n: 1 }, { n: 2 }]);

    stopSecond();
    expect(client.unsubscribe).toHaveBeenCalledWith('events');
    expect(client.unsubscribe).toHaveBeenCalledOnce();
  });

  it('removes only the requested channel listener and unsubscribes the channel after the last one', () => {
    const client = fakeClient();
    const stopA = subscribeChannel(client, 'a', () => undefined);
    const stopB = subscribeChannel(client, 'b', () => undefined);

    stopA();
    expect(client.unsubscribe).toHaveBeenCalledWith('a');
    expect(client.unsubscribe).not.toHaveBeenCalledWith('b');
    expect(client.listenerCount('message')).toBe(1);

    stopB();
    expect(client.unsubscribe).toHaveBeenCalledWith('b');
    expect(client.listenerCount('message')).toBe(0);
  });

  it('is safe to clean up more than once', () => {
    const client = fakeClient();
    const stop = subscribeChannel(client, 'events', () => undefined);

    expect(() => stop()).not.toThrow();
    expect(client.unsubscribe).toHaveBeenCalledOnce();

    expect(() => stop()).not.toThrow();
    expect(client.unsubscribe).toHaveBeenCalledOnce();
    expect(client.listenerCount('message')).toBe(0);
  });

  it('probes with PING only', async () => {
    expect(await probeRedis(null)).toEqual({ ok: false, latencyMs: 0 });
    expect((await probeRedis({ ping: vi.fn().mockResolvedValue('PONG') } as unknown as Redis)).ok).toBe(true);
  });

  it('fails open cache operations and prefixes once', async () => {
    const rejecting = {
      get: vi.fn().mockRejectedValue(new Error('closed')),
      set: vi.fn().mockRejectedValue(new Error('closed')),
      del: vi.fn().mockRejectedValue(new Error('closed')),
    } as unknown as Redis;
    const cache = createCache({ client: rejecting });
    expect(await cache.get('key')).toBeNull();
    await cache.set('key', { ok: true }, 1);
    await cache.del('key');

    const get = vi.fn().mockResolvedValue(null);
    const set = vi.fn().mockResolvedValue('OK');
    const loader = vi.fn().mockResolvedValue({ value: 1 });
    const cached = createCache({ client: { get, set } as unknown as Redis });
    expect(await cached.getOrSet('af:key', 1.8, loader)).toEqual({ value: 1 });
    expect(loader).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledWith('af:key');
    expect(set).toHaveBeenCalledWith('af:key', '{"value":1}', 'EX', 1);
  });

  it('memoizes createMemoizedCache until client or keyPrefix changes and supports dynamic getters', async () => {
    const getA = vi.fn().mockResolvedValue('"a"');
    const getB = vi.fn().mockResolvedValue('"b"');
    const clientA = { get: getA } as unknown as Redis;
    const clientB = { get: getB } as unknown as Redis;
    let currentClient: Redis | null = clientA;
    let currentPrefix: string | undefined = 'p1:';

    const getCache = createMemoizedCache({
      client: () => currentClient,
      keyPrefix: () => currentPrefix,
    });

    const first = getCache();
    expect(getCache()).toBe(first);
    expect(await first.get('k')).toBe('a');
    expect(getA).toHaveBeenCalledWith('p1:k');

    currentPrefix = 'p2:';
    const second = getCache();
    expect(second).not.toBe(first);
    expect(getCache()).toBe(second);
    expect(await second.get('k')).toBe('a');
    expect(getA).toHaveBeenCalledWith('p2:k');

    currentClient = clientB;
    const third = getCache();
    expect(third).not.toBe(second);
    expect(await third.get('k')).toBe('b');
    expect(getB).toHaveBeenCalledWith('p2:k');

    // Dynamic getters directly in createCache resolve on each operation
    let directClient: Redis | null = clientA;
    let directPrefix = 'd1:';
    const direct = createCache({
      client: () => directClient,
      keyPrefix: () => directPrefix,
    });
    expect(await direct.get('x')).toBe('a');
    expect(getA).toHaveBeenCalledWith('d1:x');
    directClient = clientB;
    directPrefix = 'd2:';
    expect(await direct.get('x')).toBe('b');
    expect(getB).toHaveBeenCalledWith('d2:x');
  });

  it('disconnects subscriber on unsubscribe only when disconnectOnUnsubscribe is true', () => {
    const defaultClient = fakeClient() as unknown as FakeRedisClient;
    const stopDefault = subscribeChannel(defaultClient as unknown as Redis, 'events', () => undefined);
    stopDefault();
    expect(defaultClient.disconnect).not.toHaveBeenCalled();

    const optFalseClient = fakeClient() as unknown as FakeRedisClient;
    const optsFalse: SubscribeChannelOptions = { disconnectOnUnsubscribe: false };
    const stopFalse = subscribeChannel(optFalseClient as unknown as Redis, 'events', () => undefined, optsFalse);
    stopFalse();
    expect(optFalseClient.disconnect).not.toHaveBeenCalled();

    const discClient = fakeClient() as unknown as FakeRedisClient;
    const optsTrue: SubscribeChannelOptions = { disconnectOnUnsubscribe: true };
    const stopDisc = subscribeChannel(discClient as unknown as Redis, 'events', () => undefined, optsTrue);
    stopDisc();
    expect(discClient.unsubscribe).toHaveBeenCalledWith('events');
    expect(discClient.disconnect).toHaveBeenCalledOnce();
    stopDisc();
    expect(discClient.disconnect).toHaveBeenCalledOnce();
  });
});

function hasRedisServer(): boolean {
  try {
    execFileSync('redis-server', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on('error', reject);
  });
}

async function startRedisServer(port: number): Promise<ChildProcess> {
  const proc = spawn(
    'redis-server',
    ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'],
    { stdio: 'ignore' },
  );
  const probe = new Redis({ host: '127.0.0.1', port, lazyConnect: true, maxRetriesPerRequest: 1 });
  probe.on('error', () => undefined);
  try {
    await vi.waitFor(
      async () => {
        if (probe.status === 'wait') await probe.connect();
        await probe.ping();
      },
      { timeout: 5000, interval: 50 },
    );
  } finally {
    probe.disconnect();
  }
  return proc;
}

async function stopRedisServer(proc: ChildProcess | undefined): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    proc.once('exit', () => resolve());
    proc.kill('SIGTERM');
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }, 2000).unref();
  });
}

describe('createConfigInvalidation background subscribe', () => {
  it('returns cleanup immediately, logs once per outage, retries on ready, and emits reconnect when late', async () => {
    const client = new FakeRedisClient();
    client.subscribe
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce(1);

    const log = vi.fn();
    const received: string[] = [];
    const hook = createConfigInvalidation(null, client as unknown as Redis, { log });

    const stop = await hook.subscribe('config:invalidate', (msg) => {
      received.push(msg);
    });
    expect(typeof stop).toBe('function');

    await Promise.resolve();
    expect(log).toHaveBeenCalledTimes(1);

    // Second failure during same outage must not log again
    client.emit('ready');
    await Promise.resolve();
    expect(client.subscribe).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);

    // Late success on next ready emits {"reconnect":true}
    client.emit('ready');
    await Promise.resolve();
    expect(client.subscribe).toHaveBeenCalledTimes(3);
    expect(received).toEqual([JSON.stringify({ reconnect: true })]);

    if (typeof stop === 'function') stop();
  });
});

describe.skipIf(!hasRedisServer())('createConfigInvalidation with real redis-server', () => {
  it('serves a second handler of the channel after a late start, also when the first one has left', async () => {
    const port = await getFreePort();
    const channel = `test:invalidation:second:${Date.now()}`;
    const second: string[] = [];
    const third: string[] = [];
    let redisProc: ChildProcess | undefined;
    const sub = createRedisClient(
      { backend: 'standalone', host: '127.0.0.1', port },
      { role: 'subscriber', log: vi.fn(), overrides: { retryStrategy: (times) => Math.min(times * 50, 200) } },
    )!;
    let pub: Redis | null = null;
    try {
      const hook = createConfigInvalidation(null, sub, { log: vi.fn() });
      const stopFirst = await hook.subscribe(channel, () => undefined);
      await hook.subscribe(channel, (msg) => void second.push(msg));
      await hook.subscribe(channel, (msg) => void third.push(msg));
      (stopFirst as () => void)();

      redisProc = await startRedisServer(port);
      await vi.waitFor(() => expect([second.length, third.length]).toEqual([1, 1]), { timeout: 8000, interval: 25 });
      expect(JSON.parse(second[0]!)).toEqual({ reconnect: true });

      pub = createRedisClient({ backend: 'standalone', host: '127.0.0.1', port }, { role: 'publisher', log: vi.fn() });
      await createConfigInvalidation(pub, null).publish(channel, 'x');
      await vi.waitFor(() => expect([second[1], third[1]]).toEqual(['x', 'x']), { timeout: 5000, interval: 25 });
    } finally {
      pub?.disconnect();
      sub.disconnect();
      await stopRedisServer(redisProc);
    }
  });

  it('returns in <5s when Redis is off, then emits reconnect and published messages once Redis starts', async () => {
    const port = await getFreePort();
    const channel = `test:invalidation:late:${Date.now()}`;
    const received: string[] = [];
    let redisProc: ChildProcess | undefined;
    let pub: Redis | null = null;
    let sub: Redis | null = null;
    let stop: (() => void) | undefined;

    try {
      sub = createRedisClient(
        { backend: 'standalone', host: '127.0.0.1', port },
        {
          role: 'subscriber',
          log: vi.fn(),
          overrides: {
            retryStrategy: (times) => Math.min(times * 50, 200),
          },
        },
      );
      const hook = createConfigInvalidation(null, sub, { log: vi.fn() });

      const startedAt = Date.now();
      const unsub = await hook.subscribe(channel, (msg) => {
        received.push(msg);
      });
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeLessThan(5000);
      expect(typeof unsub).toBe('function');
      stop = unsub as () => void;

      redisProc = await startRedisServer(port);

      await vi.waitFor(
        () => {
          expect(received.length).toBeGreaterThanOrEqual(1);
        },
        { timeout: 8000, interval: 25 },
      );
      expect(JSON.parse(received[0]!)).toEqual({ reconnect: true });

      pub = createRedisClient(
        { backend: 'standalone', host: '127.0.0.1', port },
        { role: 'publisher', log: vi.fn() },
      );
      const pubHook = createConfigInvalidation(pub, null, { log: vi.fn() });
      await expect(pubHook.publish(channel, JSON.stringify({ key: 'theme' }))).resolves.toBe(true);

      await vi.waitFor(
        () => {
          expect(received.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 5000, interval: 25 },
      );
      expect(JSON.parse(received[1]!)).toEqual({ key: 'theme' });
    } finally {
      stop?.();
      pub?.disconnect();
      sub?.disconnect();
      await stopRedisServer(redisProc);
    }
  });

  it('leaves no listener if cleaned up before Redis starts', async () => {
    const port = await getFreePort();
    const channel = `test:invalidation:cleanup:${Date.now()}`;
    const received: string[] = [];
    let redisProc: ChildProcess | undefined;
    let pub: Redis | null = null;
    let sub: Redis | null = null;

    try {
      sub = createRedisClient(
        { backend: 'standalone', host: '127.0.0.1', port },
        {
          role: 'subscriber',
          log: vi.fn(),
          overrides: {
            retryStrategy: (times) => Math.min(times * 50, 200),
          },
        },
      )!;
      const baseMessage = sub.listenerCount('message');
      const baseReady = sub.listenerCount('ready');
      const baseClose = sub.listenerCount('close');
      const baseReconnecting = sub.listenerCount('reconnecting');

      const hook = createConfigInvalidation(null, sub, { log: vi.fn() });
      const stop = await hook.subscribe(channel, (msg) => {
        received.push(msg);
      });
      expect(typeof stop).toBe('function');
      (stop as () => void)();

      expect(sub.listenerCount('message')).toBe(baseMessage);
      expect(sub.listenerCount('ready')).toBe(baseReady);
      expect(sub.listenerCount('close')).toBe(baseClose);
      expect(sub.listenerCount('reconnecting')).toBe(baseReconnecting);

      redisProc = await startRedisServer(port);
      await vi.waitFor(() => expect(sub!.status).toBe('ready'), { timeout: 8000, interval: 25 });

      pub = createRedisClient(
        { backend: 'standalone', host: '127.0.0.1', port },
        { role: 'publisher', log: vi.fn() },
      );
      const pubHook = createConfigInvalidation(pub, null, { log: vi.fn() });
      await expect(pubHook.publish(channel, JSON.stringify({ key: 'after-cleanup' }))).resolves.toBe(true);

      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(received).toEqual([]);
    } finally {
      pub?.disconnect();
      sub?.disconnect();
      await stopRedisServer(redisProc);
    }
  });
});
