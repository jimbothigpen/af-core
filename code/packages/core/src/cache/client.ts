import { Redis, type RedisOptions } from 'ioredis';

import {
  buildRedisOptions,
  type RedisConnectionConfig,
  REDIS_SUBSCRIBER_OVERRIDES,
  resolveRedisConfig,
} from './config.js';

export type RedisRole = 'publisher' | 'subscriber';

export interface CreateRedisClientOptions {
  role?: RedisRole;
  overrides?: Partial<RedisOptions>;
  log?: (message: string) => void;
}

export function createRedisClient(
  cfg: RedisConnectionConfig,
  options: CreateRedisClientOptions = {},
): Redis | null {
  if (cfg.backend === 'memory') return null;

  const log = options.log ?? console.warn;
  const redisOptions = buildRedisOptions(cfg, {
    ...(options.role === 'subscriber' ? REDIS_SUBSCRIBER_OVERRIDES : {}),
    ...options.overrides,
  });
  const client = cfg.backend === 'standalone' && cfg.url
    ? new Redis(cfg.url, redisOptions)
    : new Redis(redisOptions);

  client.on('error', (error) => log(`redis client error: ${error.message}`));
  return client;
}

export function createRedisClientFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: CreateRedisClientOptions = {},
): Redis | null {
  const cfg = resolveRedisConfig(env);
  if (cfg.backend === 'memory') return null;

  const log = options.log ?? console.warn;
  if (cfg.backend === 'sentinel' && cfg.url) {
    log('redis: REDIS_SENTINELS is set, using sentinel configuration over REDIS_URL');
  }
  return createRedisClient(cfg, options);
}

export interface RedisClients {
  publisher: Redis;
  subscriber: Redis;
}

export function createRedisClients(
  cfg: RedisConnectionConfig,
  options: Omit<CreateRedisClientOptions, 'role'> = {},
): RedisClients | null {
  if (cfg.backend === 'memory') return null;
  return {
    publisher: createRedisClient(cfg, { ...options, role: 'publisher' }) as Redis,
    subscriber: createRedisClient(cfg, { ...options, role: 'subscriber' }) as Redis,
  };
}

const TRANSIENT_REDIS_ERRORS = [
  'connection is closed',
  "stream isn't writeable",
  'max retries per request',
  'command timed out',
  'connect timeout',
  'econnrefused',
  'econnreset',
  'etimedout',
  'enotfound',
  'ehostunreach',
  'socket closed',
  'reconnecting',
];

export function isTransientRedisError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT_REDIS_ERRORS.some((pattern) => message.toLowerCase().includes(pattern));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function publishChannel(
  client: Redis | null,
  channel: string,
  payload: unknown,
  options: { log?: (message: string) => void } = {},
): Promise<boolean> {
  if (!client) return false;

  try {
    await client.publish(channel, JSON.stringify(payload));
    return true;
  } catch (error) {
    const message = errorMessage(error);
    (options.log ?? console.warn)(
      `redis publish dropped (transient=${isTransientRedisError(error)}) channel=${channel}: ${message}`,
    );
    return false;
  }
}

export function subscribeChannel(
  client: Redis | null,
  channel: string,
  onMessage: (payload: unknown) => void,
  options: { log?: (message: string) => void } = {},
): () => void {
  if (!client) return () => undefined;

  const log = options.log ?? console.warn;
  void client.subscribe(channel).catch((error: unknown) => {
    log(`redis subscribe failed channel=${channel}: ${errorMessage(error)}`);
  });
  client.on('message', (receivedChannel, message) => {
    if (receivedChannel !== channel) return;
    try {
      onMessage(JSON.parse(message));
    } catch {
      onMessage(message);
    }
  });

  return () => {
    void client.unsubscribe(channel).catch(() => undefined);
  };
}

export async function probeRedis(
  client: Redis | null,
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  if (!client) return { ok: false, latencyMs: 0 };

  const startedAt = Date.now();
  try {
    await client.ping();
    return { ok: true, latencyMs: Date.now() - startedAt };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - startedAt, error: errorMessage(error) };
  }
}
