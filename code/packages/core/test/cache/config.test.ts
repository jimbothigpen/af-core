import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
    expect(parseSentinelHosts('[::1]:26379')).toEqual([{ host: '::1', port: 26379 }]);
    expect(parseSentinelHosts('[::1]')).toEqual([{ host: '::1', port: 26379 }]);
  });

  it.each(['REDIS_PASSWORD', 'REDIS_SENTINEL_PASSWORD'])('reads an empty %s as unset', (name) => {
    const env = { REDIS_URL: 'redis://redis.example.test' };
    expect(resolveRedisConfig({ ...env, [name]: '' })).toStrictEqual(resolveRedisConfig(env));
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

  it('passes host and port for standalone without url and rejects url with host', () => {
    const options = buildRedisOptions({ backend: 'standalone', host: 'redis.example.test', port: 6380 });
    expect(options.host).toBe('redis.example.test');
    expect(options.port).toBe(6380);

    expect(() =>
      buildRedisOptions({ backend: 'standalone', url: 'redis://redis.example.test', host: 'redis.example.test' }),
    ).toThrow(/url.*host|host.*url/i);
  });

  it('rejects empty sentinel lists, empty hosts, and invalid or out-of-range ports', () => {
    expect(() => parseSentinelHosts('')).toThrow();
    expect(() => parseSentinelHosts(' ,  ')).toThrow();
    expect(() => parseSentinelHosts(':26379')).toThrow(/:26379/);
    expect(() => parseSentinelHosts('[]:26379')).toThrow(/\[\]:26379/);
    expect(() => parseSentinelHosts('a:0')).toThrow(/a:0/);
    expect(() => parseSentinelHosts('a:65536')).toThrow(/a:65536/);
    expect(() => parseSentinelHosts('a:garbage')).toThrow(/a:garbage/);
    expect(() => parseSentinelHosts('a:')).toThrow(/a:/);
    expect(() => parseSentinelHosts('[::1]:')).toThrow(/\[::1\]:/);
    expect(() => parseSentinelHosts('[::1]:garbage')).toThrow(/\[::1\]:garbage/);
  });

  it('loads caFile from REDIS_CA_FILE into tls.ca', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-redis-ca-'));
    try {
      const caPath = join(dir, 'ca.pem');
      const caPem = '-----BEGIN CERTIFICATE-----\ntest-ca\n-----END CERTIFICATE-----\n';
      writeFileSync(caPath, caPem, 'utf8');

      const config = resolveRedisConfig({ REDIS_URL: 'rediss://redis.example.test', REDIS_CA_FILE: caPath });
      expect(config.caFile).toBe(caPath);

      const options = buildRedisOptions(config);
      expect(options.tls).toEqual({ ca: caPem });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws Cannot read REDIS_CA_FILE without path or cause when caFile is unreadable', () => {
    const missingPath = join(tmpdir(), 'af-missing-redis-ca-path', 'ca.pem');
    const config = resolveRedisConfig({ REDIS_URL: 'rediss://redis.example.test', REDIS_CA_FILE: missingPath });
    let caught: unknown;
    try {
      buildRedisOptions(config);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('Cannot read REDIS_CA_FILE');
    expect((caught as Error).cause).toBeUndefined();
    expect((caught as Error).message).not.toContain(missingPath);
  });

  it('supports REDIS_BACKEND override and rejects unknown or incomplete backends', () => {
    expect(resolveRedisConfig({ REDIS_BACKEND: 'memory', REDIS_URL: 'redis://redis.example.test' }).backend).toBe(
      'memory',
    );
    expect(
      resolveRedisConfig({
        REDIS_BACKEND: 'standalone',
        REDIS_URL: 'redis://redis.example.test',
        REDIS_SENTINELS: 'a:26379',
      }).backend,
    ).toBe('standalone');
    expect(
      resolveRedisConfig({
        REDIS_BACKEND: 'sentinel',
        REDIS_SENTINELS: 'a:26379',
      }).backend,
    ).toBe('sentinel');

    expect(() => resolveRedisConfig({ REDIS_BACKEND: 'cluster' })).toThrow(/cluster/);
    expect(() => resolveRedisConfig({ REDIS_BACKEND: 'standalone' })).toThrow(/standalone|REDIS_URL/);
    expect(() => resolveRedisConfig({ REDIS_BACKEND: 'sentinel' })).toThrow(/sentinel|REDIS_SENTINELS/);
  });
});
