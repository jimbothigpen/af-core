import { describe, expect, it } from 'vitest';

import {
  buildRedisOptions,
  isRedisConfigured,
  parseSentinelHosts,
  REDIS_SUBSCRIBER_OVERRIDES,
  resolveRedisConfig,
} from '../../src/cache/config.js';

describe('cache Redis configuration', () => {
  it('parses sentinel hosts', () => {
    expect(parseSentinelHosts('a:26379,b')).toEqual([{ host: 'a', port: 26379 }, { host: 'b', port: 26379 }]);
    expect(parseSentinelHosts('host')).toEqual([{ host: 'host', port: 26379 }]);
    expect(parseSentinelHosts('[::1]:26379')).toEqual([{ host: '[::1]', port: 26379 }]);
    expect(parseSentinelHosts('a:garbage')).toEqual([{ host: 'a', port: 26379 }]);
  });

  it('resolves standalone, sentinel, and memory configurations', () => {
    expect(resolveRedisConfig({ REDIS_URL: 'redis://redis.example.test' }).backend).toBe('standalone');
    expect(resolveRedisConfig({ REDIS_SENTINELS: 'a:26379' }).backend).toBe('sentinel');
    expect(resolveRedisConfig({}).backend).toBe('memory');
    const config = resolveRedisConfig({ REDIS_URL: 'redis://redis.example.test', REDIS_TLS: 'true', REDIS_DB: '3' });
    expect(config).toMatchObject({ tls: true, db: 3, keyPrefix: 'af:' });
  });

  it('detects configured Redis', () => {
    expect(isRedisConfigured({ REDIS_URL: 'redis://redis.example.test' })).toBe(true);
    expect(isRedisConfigured({ REDIS_SENTINELS: 'a' })).toBe(true);
    expect(isRedisConfigured({})).toBe(false);
  });

  it('builds hardened options and supports overrides', () => {
    const options = buildRedisOptions({ backend: 'standalone' });
    expect(options.enableReadyCheck).toBe(false);
    expect(options.maxRetriesPerRequest).toBe(1);
    expect(options.commandTimeout).toBe(3000);
    expect(options.connectTimeout).toBe(4000);
    expect(options.lazyConnect).toBe(false);
    expect(options.retryStrategy?.(1)).toBe(250);
    expect(options.retryStrategy?.(100)).toBe(5000);
    expect(buildRedisOptions({ backend: 'standalone' }, { commandTimeout: 7 }).commandTimeout).toBe(7);
    expect(REDIS_SUBSCRIBER_OVERRIDES.maxRetriesPerRequest).toBeNull();
  });

  it('builds sentinel options', () => {
    const options = buildRedisOptions({ backend: 'sentinel', sentinelHosts: 'a:1,b', sentinelMaster: 'primary' });
    expect(options.sentinels).toEqual([{ host: 'a', port: 1 }, { host: 'b', port: 26379 }]);
    expect(options.name).toBe('primary');
    expect(options.sentinelRetryStrategy?.(100)).toBe(5000);
  });
});
