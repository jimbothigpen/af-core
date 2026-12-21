import type { RedisOptions } from 'ioredis';

import { getEnvBool, getEnvInt, getEnvOrFile } from '../config/env.js';

export type RedisBackend = 'memory' | 'standalone' | 'sentinel';

export interface RedisConnectionConfig {
  backend: RedisBackend;
  url?: string;
  host?: string;
  port?: number;
  db?: number;
  username?: string;
  password?: string;
  tls?: boolean;
  sentinelHosts?: string;
  sentinelMaster?: string;
  sentinelUsername?: string;
  sentinelPassword?: string;
  keyPrefix?: string;
  enableClientKeyPrefix?: boolean;
}

export function parseSentinelHosts(raw: string): { host: string; port: number }[] {
  return raw.split(',').reduce<{ host: string; port: number }[]>((hosts, entry) => {
    const value = entry.trim();
    if (!value) return hosts;

    const colon = value.lastIndexOf(':');
    const host = colon === -1 ? value : value.slice(0, colon);
    const portValue = colon === -1 ? undefined : value.slice(colon + 1);
    const port = portValue && /^\d+$/.test(portValue) ? Number(portValue) : 26379;
    hosts.push({ host, port });
    return hosts;
  }, []);
}

export function resolveRedisConfig(env: NodeJS.ProcessEnv = process.env): RedisConnectionConfig {
  const url = getEnvOrFile('REDIS_URL', env);
  const sentinelHosts = getEnvOrFile('REDIS_SENTINELS', env);

  return {
    backend: sentinelHosts ? 'sentinel' : url ? 'standalone' : 'memory',
    url,
    db: getEnvInt('REDIS_DB', 0, env),
    username: getEnvOrFile('REDIS_USERNAME', env),
    password: getEnvOrFile('REDIS_PASSWORD', env),
    tls: getEnvBool('REDIS_TLS', false, env),
    sentinelHosts,
    sentinelMaster: getEnvOrFile('REDIS_MASTER_NAME', env) || 'mymaster',
    sentinelUsername: getEnvOrFile('REDIS_SENTINEL_USERNAME', env),
    sentinelPassword: getEnvOrFile('REDIS_SENTINEL_PASSWORD', env),
    keyPrefix: getEnvOrFile('REDIS_KEY_PREFIX', env) || 'af:',
    enableClientKeyPrefix: getEnvBool('REDIS_ENABLE_CLIENT_KEY_PREFIX', false, env),
  };
}

export function isRedisConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(getEnvOrFile('REDIS_URL', env) || getEnvOrFile('REDIS_SENTINELS', env));
}

export const REDIS_SUBSCRIBER_OVERRIDES: Partial<RedisOptions> = {
  maxRetriesPerRequest: null,
  commandTimeout: undefined,
};

export function buildRedisOptions(
  cfg: RedisConnectionConfig,
  overrides: Partial<RedisOptions> = {},
): RedisOptions {
  const options: RedisOptions = {
    db: cfg.db ?? 0,
    username: cfg.username,
    password: cfg.password,
    tls: cfg.tls ? {} : undefined,
    keyPrefix: cfg.enableClientKeyPrefix === true ? cfg.keyPrefix : undefined,
    connectTimeout: 4000,
    commandTimeout: 3000,
    maxRetriesPerRequest: 1,
    lazyConnect: false,
    // A restricted Redis ACL user is denied INFO, so the ready check fails with NOPERM and aborts client init.
    enableReadyCheck: false,
    // () => null permanently disables reconnect, which leaves every later command failing with Connection is closed.
    retryStrategy: (times) => Math.min(times * 250, 5000),
  };

  if (cfg.backend === 'sentinel') {
    options.sentinels = parseSentinelHosts(cfg.sentinelHosts ?? '');
    options.name = cfg.sentinelMaster ?? 'mymaster';
    options.sentinelUsername = cfg.sentinelUsername;
    options.sentinelPassword = cfg.sentinelPassword;
    options.sentinelTLS = cfg.tls ? {} : undefined;
    options.sentinelRetryStrategy = (times) => Math.min(times * 250, 5000);
  }

  return { ...options, ...overrides };
}
