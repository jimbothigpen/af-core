import { EventEmitter } from 'node:events';

import type { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';

import {
  isTransientRedisError,
  probeRedis,
  publishChannel,
  subscribeChannel,
} from '../../src/cache/client.js';
import { createCache } from '../../src/cache/index.js';

class FakeRedisClient extends EventEmitter {
  subscribe = vi.fn().mockResolvedValue(1);
  unsubscribe = vi.fn().mockResolvedValue(1);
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
});
