import type { Redis } from 'ioredis';

export * from './config.js';
export * from './client.js';
export * from './guarded.js';
export * from './rateLimit.js';
export * from './lock.js';

export interface CacheOptions {
  client: Redis | null | (() => Redis | null);
  keyPrefix?: string | (() => string | undefined);
  log?: (message: string) => void;
}

export interface Cache {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  getOrSet<T>(key: string, ttlSeconds: number, loader: () => Promise<T>): Promise<T>;
}

function resolveOption<T>(value: T | (() => T)): T {
  return typeof value === 'function' ? (value as () => T)() : value;
}

function formatCacheKey(prefix: string, key: string): string {
  return key.startsWith(prefix) ? key : `${prefix}${key}`;
}

export function createCache(options: CacheOptions): Cache {
  const log = options.log ?? console.warn;
  const resolveClient = () => resolveOption(options.client);
  const resolvePrefix = () => resolveOption(options.keyPrefix) ?? 'af:';

  return {
    async get<T = unknown>(key: string): Promise<T | null> {
      const client = resolveClient();
      if (!client) return null;
      const cacheKey = formatCacheKey(resolvePrefix(), key);
      try {
        const value = await client.get(cacheKey);
        return value === null ? null : JSON.parse(value) as T;
      } catch (error) {
        log(`redis cache get failed key=${cacheKey}: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
    },

    async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
      const client = resolveClient();
      if (!client) return;
      const cacheKey = formatCacheKey(resolvePrefix(), key);
      try {
        await client.set(
          cacheKey,
          JSON.stringify(value),
          'EX',
          Math.max(1, Math.floor(ttlSeconds)),
        );
      } catch (error) {
        log(`redis cache set failed key=${cacheKey}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },

    async del(key: string): Promise<void> {
      const client = resolveClient();
      if (!client) return;
      const cacheKey = formatCacheKey(resolvePrefix(), key);
      try {
        await client.del(cacheKey);
      } catch (error) {
        log(`redis cache del failed key=${cacheKey}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },

    async getOrSet<T>(key: string, ttlSeconds: number, loader: () => Promise<T>): Promise<T> {
      const cached = await this.get<T>(key);
      if (cached !== null) return cached;
      const value = await loader();
      await this.set(key, value, ttlSeconds);
      return value;
    },
  };
}

/**
 * Returns a memoized `Cache` accessor that recreates the underlying cache only
 * when the resolved `client` or `keyPrefix` changes.
 */
export function createMemoizedCache(options: CacheOptions): () => Cache {
  let hasInstance = false;
  let lastClient: Redis | null = null;
  let lastPrefix: string | undefined;
  let instance: Cache | undefined;

  return () => {
    const client = resolveOption(options.client);
    const keyPrefix = resolveOption(options.keyPrefix);
    if (!hasInstance || client !== lastClient || keyPrefix !== lastPrefix || !instance) {
      hasInstance = true;
      lastClient = client;
      lastPrefix = keyPrefix;
      instance = createCache({ client, keyPrefix, log: options.log });
    }
    return instance;
  };
}
