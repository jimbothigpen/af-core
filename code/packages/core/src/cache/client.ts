import { Redis, type RedisOptions } from 'ioredis';

import type { RedisInvalidationHook } from '../config/manager.js';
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

const channelSubscriptions = new WeakMap<Redis, Map<string, Set<(channel: string, message: string) => void>>>();

function registerChannelListener(
  client: Redis,
  channel: string,
  listener: (receivedChannel: string, message: string) => void,
): { isFirst: boolean; remove: () => void } {
  const subscriptions = channelSubscriptions.get(client) ?? new Map<string, Set<(channel: string, message: string) => void>>();
  channelSubscriptions.set(client, subscriptions);
  const handlers = subscriptions.get(channel) ?? new Set<(channel: string, message: string) => void>();
  const isFirst = handlers.size === 0;

  handlers.add(listener);
  subscriptions.set(channel, handlers);
  client.on('message', listener);

  let stopped = false;
  const remove = () => {
    if (stopped) return;
    stopped = true;

    client.removeListener('message', listener);
    handlers.delete(listener);
    if (handlers.size > 0) return;

    subscriptions.delete(channel);
    if (subscriptions.size === 0) channelSubscriptions.delete(client);
    void client.unsubscribe(channel).catch(() => undefined);
  };

  return { isFirst, remove };
}

export function subscribeChannel(
  client: Redis | null,
  channel: string,
  onMessage: (payload: unknown) => void,
  options: { log?: (message: string) => void; onHandlerError?: (error: unknown) => void } = {},
): () => void {
  if (!client) return () => undefined;

  const log = options.log ?? console.warn;
  const onHandlerError =
    options.onHandlerError ??
    ((error: unknown) => {
      log(`redis message handler failed channel=${channel}: ${errorMessage(error)}`);
    });
  const listener = (receivedChannel: string, message: string) => {
    if (receivedChannel !== channel) return;
    let payload: unknown;
    try {
      payload = JSON.parse(message);
    } catch {
      payload = message;
    }
    try {
      void Promise.resolve(onMessage(payload)).catch(onHandlerError);
    } catch (error) {
      onHandlerError(error);
    }
  };

  const { isFirst, remove } = registerChannelListener(client, channel, listener);
  if (isFirst) {
    void client.subscribe(channel).catch((error: unknown) => {
      log(`redis subscribe failed channel=${channel}: ${errorMessage(error)}`);
    });
  }
  return remove;
}

/**
 * Adapts a publisher/subscriber `ioredis` pair into the `RedisInvalidationHook`
 * contract expected by `ConfigManager`.
 */
export function createConfigInvalidation(
  redis: Redis | null,
  subscriber: Redis | null,
  options: { log?: (message: string) => void; onHandlerError?: (error: unknown) => void } = {},
): RedisInvalidationHook {
  const log = options.log ?? console.warn;

  return {
    async publish(channel: string, message: string): Promise<boolean> {
      if (!redis) return false;
      try {
        await redis.publish(channel, message);
        return true;
      } catch (error) {
        log(
          `redis publish dropped (transient=${isTransientRedisError(error)}) channel=${channel}: ${errorMessage(error)}`,
        );
        return false;
      }
    },

    async subscribe(channel: string, handler: (message: string) => void): Promise<() => void> {
      if (!subscriber) return () => undefined;

      const onHandlerError =
        options.onHandlerError ??
        ((error: unknown) => {
          log(`redis message handler failed channel=${channel}: ${errorMessage(error)}`);
        });
      const invokeHandler = (message: string) => {
        try {
          void Promise.resolve(handler(message)).catch(onHandlerError);
        } catch (error) {
          onHandlerError(error);
        }
      };
      const listener = (receivedChannel: string, message: string) => {
        if (receivedChannel !== channel) return;
        invokeHandler(message);
      };

      const { isFirst, remove } = registerChannelListener(subscriber, channel, listener);

      let stopped = false;
      let subscribed = !isFirst;
      let inFlight = false;
      let hasBeenReady = subscriber.status === 'ready';
      let hadOutage =
        subscriber.status === 'reconnecting' ||
        subscriber.status === 'close' ||
        subscriber.status === 'end';
      let loggedOutage = false;

      const markOutage = () => {
        if (!subscribed) hadOutage = true;
      };

      const detachOutageListeners = () => {
        if (!isFirst) return;
        subscriber.removeListener('close', markOutage);
        subscriber.removeListener('reconnecting', markOutage);
      };

      const attemptSubscribe = () => {
        if (stopped || subscribed || inFlight) return;
        inFlight = true;
        void Promise.resolve(subscriber.subscribe(channel)).then(
          () => {
            inFlight = false;
            if (stopped) {
              if (!channelSubscriptions.get(subscriber)?.has(channel)) {
                void subscriber.unsubscribe(channel).catch(() => undefined);
              }
              return;
            }
            subscribed = true;
            hasBeenReady = true;
            loggedOutage = false;
            detachOutageListeners();
            if (hadOutage) {
              hadOutage = false;
              invokeHandler(JSON.stringify({ reconnect: true }));
            }
          },
          (error: unknown) => {
            inFlight = false;
            if (stopped) return;
            hadOutage = true;
            if (!loggedOutage) {
              loggedOutage = true;
              log(`redis subscribe failed channel=${channel}: ${errorMessage(error)}`);
            }
          },
        );
      };

      const onReady = () => {
        if (stopped) return;
        if (!subscribed) {
          attemptSubscribe();
          return;
        }
        if (!hasBeenReady) {
          hasBeenReady = true;
          return;
        }
        invokeHandler(JSON.stringify({ reconnect: true }));
      };

      subscriber.on('ready', onReady);
      if (isFirst) {
        subscriber.on('close', markOutage);
        subscriber.on('reconnecting', markOutage);
      }

      const cleanup = () => {
        if (stopped) return;
        stopped = true;
        subscriber.removeListener('ready', onReady);
        detachOutageListeners();
        remove();
      };

      if (isFirst) {
        attemptSubscribe();
      }
      return cleanup;
    },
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
