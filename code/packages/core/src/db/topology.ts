/**
 * HA topology guard for `@agent-fabric/core/db`.
 *
 * A multi-replica deployment must not run on a per-process store: SQLite and
 * in-memory caches give each replica its own database, key store and rate
 * limiter, which is split-brain rather than high availability. `assertHaTopology`
 * fails fast at boot instead.
 */

import { getEnvBool, getEnvInt } from '../config/env.js';
import { resolveRedisConfig } from '../cache/config.js';

export class HaTopologyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HaTopologyError';
  }
}

export interface HaTopology {
  /** True when the deployment declares more than one replica or `HA_MODE`. */
  required: boolean;
  /** Effective replica count (>= 1). */
  replicas: number;
  haMode: boolean;
}

/** Reads `HA_MODE` (truthy) and `REPLICAS` (integer, default 1). */
export function resolveHaTopology(env: NodeJS.ProcessEnv = process.env): HaTopology {
  const haMode = getEnvBool('HA_MODE', false, env);
  const replicas = Math.max(1, getEnvInt('REPLICAS', 1, env));
  return { required: haMode || replicas > 1, replicas, haMode };
}

/** `standalone` (the `RedisBackend` name for a single Redis server) is a shared cache, like `redis`. */
export type CacheBackend = 'redis' | 'standalone' | 'memory' | 'sentinel';

/**
 * The cache backend the deployment has: `memory` when neither `REDIS_URL` nor
 * `REDIS_SENTINELS` is set. Only read under HA, so that a single replica with a
 * malformed Redis setting is not stopped at the database client.
 */
export function resolveCacheBackend(env: NodeJS.ProcessEnv = process.env): CacheBackend {
  if (!resolveHaTopology(env).required) return 'memory';
  return resolveRedisConfig(env).backend;
}


export interface AssertHaTopologyInput {
  /** Database backend in use. */
  backend: 'postgres' | 'sqlite';
  /** Cache backend in use; omit when the service has no cache. */
  cache?: CacheBackend;
  env?: NodeJS.ProcessEnv;
  /** Explicit overrides (tests / programmatic config). */
  haMode?: boolean;
  replicas?: number;
}

/**
 * Throws {@link HaTopologyError} when HA is required but a per-process store is
 * selected. Returns the resolved topology otherwise.
 */
export function assertHaTopology(input: AssertHaTopologyInput): HaTopology {
  const resolved = resolveHaTopology(input.env ?? process.env);
  const haMode = input.haMode ?? resolved.haMode;
  const replicas = Math.max(1, input.replicas ?? resolved.replicas);
  const topology: HaTopology = {
    required: haMode || replicas > 1,
    replicas,
    haMode,
  };
  if (!topology.required) return topology;

  const problems: string[] = [];
  if (input.backend === 'sqlite') problems.push('database backend is sqlite');
  if (input.cache === 'memory') problems.push('cache backend is in-memory');
  if (problems.length === 0) return topology;

  throw new HaTopologyError(
    `HA topology misconfigured (HA_MODE=${topology.haMode}, REPLICAS=${topology.replicas}): ` +
      `${problems.join(' and ')}. Set DATABASE_URL (PostgreSQL) and REDIS_URL (shared cache) for a multi-replica deployment, ` +
      'or run a single replica.',
  );
}