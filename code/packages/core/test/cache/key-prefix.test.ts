import { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';

import { createRedisClient, createRedisClients } from '../../src/cache/client.js';
import { buildRedisOptions, resolveRedisConfig, type RedisConnectionConfig } from '../../src/cache/config.js';
import { createCache } from '../../src/cache/index.js';

function offlineClient(cfg: RedisConnectionConfig) {
  const client = createRedisClient(cfg, { overrides: { lazyConnect: true } })!;
  const send = vi.spyOn(client, 'sendCommand').mockResolvedValue(null);
  return { client, send };
}

describe('Redis client key prefix opt-in', () => {
  it.each([undefined, false])('leaves client keys unprefixed when enableClientKeyPrefix is %s', async (enableClientKeyPrefix) => {
    const cfg = { backend: 'standalone' as const, keyPrefix: 'ns:', enableClientKeyPrefix };
    expect(buildRedisOptions(cfg).keyPrefix).toBeUndefined();
    const { client, send } = offlineClient(cfg);
    try {
      await client.get('key');
      expect(send.mock.calls[0]?.[0].args).toEqual(['key']);
    } finally {
      client.disconnect();
    }
  });

  it('prefixes key commands only when explicitly enabled', async () => {
    const { client, send } = offlineClient({ backend: 'standalone', keyPrefix: 'ns:', enableClientKeyPrefix: true });
    try {
      await client.get('key');
      await client.set('key', 'value');
      await client.del('key');
      expect(send.mock.calls.map(([command]) => command.args)).toEqual([
        ['ns:key'], ['ns:key', 'value'], ['ns:key'],
      ]);
      await client.publish('events', 'payload');
      await client.subscribe('events');
      expect(send.mock.calls.slice(3).map(([command]) => command.args)).toEqual([
        ['events', 'payload'], ['events'],
      ]);
    } finally {
      client.disconnect();
    }
  });

  it('keeps createCache manual prefixing unchanged when client prefixing is off', async () => {
    const { client, send } = offlineClient(resolveRedisConfig({ REDIS_URL: 'redis://redis.example.test' }));
    try {
      const cache = createCache({ client });
      await cache.get('key');
      await cache.set('af:key', { ok: true }, 2);
      await cache.del('key');
      expect(send.mock.calls.map(([command]) => command.args)).toEqual([
        ['af:key'], ['af:key', '{"ok":true}', 'EX', '2'], ['af:key'],
      ]);
      await createCache({ client, keyPrefix: 'custom:' }).get('key');
      expect(send.mock.calls[3]?.[0].args).toEqual(['custom:key']);
    } finally {
      client.disconnect();
    }
  });

  it('supports client-only cache prefixing and exposes the double-prefix hazard', async () => {
    const { client, send } = offlineClient({ backend: 'standalone', keyPrefix: 'af:', enableClientKeyPrefix: true });
    try {
      await createCache({ client, keyPrefix: '' }).get('key');
      await createCache({ client }).get('key');
      expect(send.mock.calls.map(([command]) => command.args)).toEqual([['af:key'], ['af:af:key']]);
    } finally {
      client.disconnect();
    }
  });

  it.each([true, false])('preserves explicit overrides with enableClientKeyPrefix=%s', (enableClientKeyPrefix) => {
    const cfg = { backend: 'standalone' as const, keyPrefix: 'ns:', enableClientKeyPrefix };
    for (const keyPrefix of ['override:', '', undefined]) {
      expect(buildRedisOptions(cfg, { keyPrefix }).keyPrefix).toBe(keyPrefix);
    }
  });

  it('uses the opt-in for both publisher and subscriber clients', () => {
    const clients = createRedisClients(
      { backend: 'sentinel', sentinelHosts: 'redis.example.test:26379', keyPrefix: 'ns:', enableClientKeyPrefix: true },
      { overrides: { lazyConnect: true } },
    )!;
    try {
      expect(clients.publisher).toBeInstanceOf(Redis);
      expect(clients.publisher.options.keyPrefix).toBe('ns:');
      expect(clients.subscriber.options.keyPrefix).toBe('ns:');
      expect(clients.subscriber.options.maxRetriesPerRequest).toBeNull();
    } finally {
      clients.publisher.disconnect();
      clients.subscriber.disconnect();
    }
  });

  it.each([undefined, '', 'false', '0'])('defaults env client prefixing off for %s', (flag) => {
    const cfg = resolveRedisConfig({ REDIS_KEY_PREFIX: 'ns:', REDIS_ENABLE_CLIENT_KEY_PREFIX: flag });
    expect(cfg.keyPrefix).toBe('ns:');
    expect(cfg.enableClientKeyPrefix).toBe(false);
    expect(buildRedisOptions(cfg).keyPrefix).toBeUndefined();
  });

  it.each([undefined, '', 'ns:'])('opts in via env with prefix %s', (prefix) => {
    const cfg = resolveRedisConfig({ REDIS_KEY_PREFIX: prefix, REDIS_ENABLE_CLIENT_KEY_PREFIX: 'true' });
    expect(cfg.enableClientKeyPrefix).toBe(true);
    expect(buildRedisOptions(cfg).keyPrefix).toBe(prefix || 'af:');
  });
});
