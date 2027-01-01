import { readFileSync } from 'node:fs';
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
  caFile?: string;
  sentinelHosts?: string;
  sentinelMaster?: string;
  sentinelUsername?: string;
  sentinelPassword?: string;
  keyPrefix?: string;
  enableClientKeyPrefix?: boolean;
}

function parseSentinelHostEntry(value: string): { host: string; port: number } {
  let host: string;
  let portValue: string | undefined;

  if (value.startsWith('[')) {
    const closeBracket = value.indexOf(']');
    if (closeBracket === -1) {
      throw new Error(`Invalid sentinel host entry "${value}": unclosed IPv6 bracket`);
    }
    // Node's net.createConnection (used by ioredis) requires bare IPv6 addresses without brackets.
    host = value.slice(1, closeBracket).trim();
    const rest = value.slice(closeBracket + 1);
    if (rest) {
      if (!rest.startsWith(':')) {
        throw new Error(`Invalid sentinel host entry "${value}": unexpected characters after "]"`);
      }
      portValue = rest.slice(1);
    }
  } else {
    const colon = value.lastIndexOf(':');
    host = (colon === -1 ? value : value.slice(0, colon)).trim();
    portValue = colon === -1 ? undefined : value.slice(colon + 1);
  }

  if (!host) {
    throw new Error(`Invalid sentinel host entry "${value}": host cannot be empty`);
  }

  let port = 26379;
  if (portValue !== undefined) {
    if (!/^\d+$/.test(portValue)) {
      throw new Error(`Invalid sentinel host entry "${value}": port must be a number between 1 and 65535`);
    }
    port = Number(portValue);
    if (port < 1 || port > 65535) {
      throw new Error(`Invalid sentinel host entry "${value}": port must be between 1 and 65535`);
    }
  }

  return { host, port };
}

export function parseSentinelHosts(raw: string): { host: string; port: number }[] {
  const hosts = raw.split(',').reduce<{ host: string; port: number }[]>((acc, entry) => {
    const value = entry.trim();
    if (!value) return acc;
    acc.push(parseSentinelHostEntry(value));
    return acc;
  }, []);

  if (hosts.length === 0) {
    throw new Error('Sentinel host list cannot be empty');
  }

  return hosts;
}

function resolveRedisBackend(
  rawBackend: string | undefined,
  url: string | undefined,
  sentinelHosts: string | undefined,
): RedisBackend {
  if (!rawBackend) {
    return sentinelHosts ? 'sentinel' : url ? 'standalone' : 'memory';
  }
  if (rawBackend !== 'memory' && rawBackend !== 'standalone' && rawBackend !== 'sentinel') {
    throw new Error(`Unknown REDIS_BACKEND "${rawBackend}"; expected memory, standalone, or sentinel`);
  }
  if (rawBackend === 'standalone' && !url) {
    throw new Error('REDIS_BACKEND=standalone requires REDIS_URL');
  }
  if (rawBackend === 'sentinel' && !sentinelHosts) {
    throw new Error('REDIS_BACKEND=sentinel requires REDIS_SENTINELS');
  }
  return rawBackend;
}

export function resolveRedisConfig(env: NodeJS.ProcessEnv = process.env): RedisConnectionConfig {
  const url = getEnvOrFile('REDIS_URL', env);
  const sentinelHosts = getEnvOrFile('REDIS_SENTINELS', env);
  const backend = resolveRedisBackend(
    getEnvOrFile('REDIS_BACKEND', env)?.trim().toLowerCase(),
    url,
    sentinelHosts,
  );

  if (backend === 'sentinel') {
    parseSentinelHosts(sentinelHosts ?? '');
  }

  return {
    backend,
    url,
    db: getEnvInt('REDIS_DB', 0, env),
    username: getEnvOrFile('REDIS_USERNAME', env),
    password: getEnvOrFile('REDIS_PASSWORD', env) || undefined,
    tls: getEnvBool('REDIS_TLS', false, env),
    caFile: getEnvOrFile('REDIS_CA_FILE', env)?.trim() || undefined,
    sentinelHosts,
    sentinelMaster: getEnvOrFile('REDIS_MASTER_NAME', env) || 'mymaster',
    sentinelUsername: getEnvOrFile('REDIS_SENTINEL_USERNAME', env),
    sentinelPassword: getEnvOrFile('REDIS_SENTINEL_PASSWORD', env) || undefined,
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
  if (cfg.url && cfg.host) {
    throw new Error('Redis configuration cannot specify both url and host');
  }

  let ca: string | undefined;
  if (cfg.caFile) {
    try {
      ca = readFileSync(cfg.caFile, 'utf8');
    } catch {
      throw new Error('Cannot read REDIS_CA_FILE');
    }
  }
  const tlsOptions =
    cfg.tls || ca !== undefined ? { ...(ca !== undefined ? { ca } : {}) } : undefined;

  const options: RedisOptions = {
    db: cfg.db ?? 0,
    username: cfg.username,
    password: cfg.password,
    tls: tlsOptions,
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

  if (cfg.backend === 'standalone' && !cfg.url) {
    if (cfg.host !== undefined) options.host = cfg.host;
    if (cfg.port !== undefined) options.port = cfg.port;
  }

  if (cfg.backend === 'sentinel') {
    options.sentinels = parseSentinelHosts(cfg.sentinelHosts ?? '');
    options.name = cfg.sentinelMaster ?? 'mymaster';
    options.sentinelUsername = cfg.sentinelUsername;
    options.sentinelPassword = cfg.sentinelPassword;
    options.sentinelTLS = tlsOptions;
    options.sentinelRetryStrategy = (times) => Math.min(times * 250, 5000);
  }

  return { ...options, ...overrides };
}
