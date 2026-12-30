import { describe, expect, it } from 'vitest';
import { HaTopologyError, assertHaTopology, resolveHaTopology } from '../../src/db/topology.js';
import type { RedisBackend } from '../../src/cache/config.js';

describe('resolveHaTopology (X6)', () => {
  it('defaults to a single replica with no HA mode', () => {
    expect(resolveHaTopology({})).toEqual({ required: false, replicas: 1, haMode: false });
  });

  it('requires HA when HA_MODE is truthy or REPLICAS > 1', () => {
    expect(resolveHaTopology({ HA_MODE: 'true' }).required).toBe(true);
    expect(resolveHaTopology({ REPLICAS: '3' }).required).toBe(true);
    expect(resolveHaTopology({ REPLICAS: '1' }).required).toBe(false);
    expect(resolveHaTopology({ REPLICAS: '0' }).replicas).toBe(1);
    expect(() => resolveHaTopology({ REPLICAS: 'bogus' })).toThrow(/Invalid integer for REPLICAS/);
  });
});

describe('assertHaTopology (X6)', () => {
  it('allows SQLite and memory cache for a single replica', () => {
    expect(assertHaTopology({ backend: 'sqlite', cache: 'memory', env: {} })).toMatchObject({ required: false });
  });

  it('refuses SQLite when HA is required', () => {
    expect(() => assertHaTopology({ backend: 'sqlite', env: { REPLICAS: '3' } })).toThrow(HaTopologyError);
    expect(() => assertHaTopology({ backend: 'sqlite', env: { HA_MODE: 'true' } })).toThrow(/sqlite/);
  });

  it('refuses an in-memory cache when HA is required', () => {
    expect(() => assertHaTopology({ backend: 'postgres', cache: 'memory', env: { REPLICAS: '2' } })).toThrow(
      /in-memory/,
    );
  });

  it('allows PostgreSQL with Redis when HA is required', () => {
    expect(
      assertHaTopology({ backend: 'postgres', cache: 'redis', env: { HA_MODE: 'true', REPLICAS: '3' } }),
    ).toMatchObject({ required: true, replicas: 3 });
  });

  it("accepts the 'standalone' Redis backend of the cache config as a shared cache", () => {
    const cache: RedisBackend = 'standalone';
    expect(assertHaTopology({ backend: 'postgres', cache, env: { REPLICAS: '2' } })).toMatchObject({ required: true });
  });

  it('accepts explicit overrides', () => {
    expect(assertHaTopology({ backend: 'sqlite', haMode: false, replicas: 1 })).toMatchObject({ required: false });
    expect(() => assertHaTopology({ backend: 'sqlite', haMode: true, replicas: 1 })).toThrow(HaTopologyError);
    expect(() => assertHaTopology({ backend: 'sqlite', replicas: 2 })).toThrow(HaTopologyError);
    expect(() => assertHaTopology({ backend: 'sqlite', haMode: false, replicas: 2 })).toThrow(HaTopologyError);
    expect(() => assertHaTopology({ backend: 'sqlite', haMode: false, env: { REPLICAS: '3' } })).toThrow(
      HaTopologyError,
    );
    expect(
      assertHaTopology({
        backend: 'sqlite',
        haMode: false,
        replicas: 1,
        env: { HA_MODE: 'true', REPLICAS: '3' },
      }),
    ).toMatchObject({ required: false, haMode: false, replicas: 1 });
  });

  it('reports both problems in one error', () => {
    try {
      assertHaTopology({ backend: 'sqlite', cache: 'memory', env: { REPLICAS: '4' } });
      throw new Error('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(HaTopologyError);
      expect((error as Error).message).toMatch(/sqlite.*in-memory|in-memory.*sqlite/);
      expect((error as Error).message).toContain('REPLICAS=4');
    }
  });
});