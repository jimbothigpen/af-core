import type { Redis } from 'ioredis';

export * from './config.js';
export * from './client.js';
export * from './guarded.js';
export * from './rateLimit.js';
export * from './lock.js';

export interface CacheOptions {
  client: Redis | null;
  keyPrefix?: string;
  log?: (message: string) => void;
}

export interface Cache {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  getOrSet<T>(key: string, ttlSeconds: number, loader: () => Promise<T>): Promise<T>;
}

export function createCache(options: CacheOptions): Cache {
  const prefix = options.keyPrefix ?? 'af:';
  const log = options.log ?? console.warn;
  const cacheKey = (key: string) => key.startsWith(prefix) ? key : `${prefix}${key}`;

  return {
    async get<T = unknown>(key: string): Promise<T | null> {
      if (!options.client) return null;
      try {
        const value = await options.client.get(cacheKey(key));
        return value === null ? null : JSON.parse(value) as T;
      } catch (error) {
        log(`redis cache get failed key=${cacheKey(key)}: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
    },

    async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
      if (!options.client) return;
      try {
        await options.client.set(
          cacheKey(key),
          JSON.stringify(value),
          'EX',
          Math.max(1, Math.floor(ttlSeconds)),
        );
      } catch (error) {
        log(`redis cache set failed key=${cacheKey(key)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },

    async del(key: string): Promise<void> {
      if (!options.client) return;
      try {
        await options.client.del(cacheKey(key));
      } catch (error) {
        log(`redis cache del failed key=${cacheKey(key)}: ${error instanceof Error ? error.message : String(error)}`);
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
