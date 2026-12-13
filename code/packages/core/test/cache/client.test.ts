import type { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';

import {
  isTransientRedisError,
  probeRedis,
  publishChannel,
  subscribeChannel,
} from '../../src/cache/client.js';
import { createCache } from '../../src/cache/index.js';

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
    const received: unknown[] = [];
    const log = vi.fn();
    const stop = subscribeChannel({ subscribe, unsubscribe, on } as unknown as Redis, 'events', (value) => received.push(value), { log });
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
