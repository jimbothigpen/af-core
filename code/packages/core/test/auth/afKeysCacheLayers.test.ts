/**
 * af-task f0242874 (review of 8498e92): each expiry layer of the af-keys
 * introspection cache is redundant by design, so black-box tests cannot kill a
 * mutant that removes only one layer. These unit tests drive each layer with
 * hand-built entries that deliberately violate the other layers' invariants.
 * The helpers are internal (not exported from `@agent-fabric/core/auth`).
 */
import { describe, expect, it } from 'vitest';
import {
  cacheEntryWindow,
  freshCacheHit,
  staleCacheAnswer,
  type CachedIntrospection,
} from '../../src/auth/apiKeys.js';

function activeEntry(overrides: Partial<CachedIntrospection> = {}): CachedIntrospection {
  return {
    value: { status: 'active', active: true, killSwitch: false, grants: ['g'], scopes: ['g'], subject: 's', tenantId: 'default' },
    expiresAt: 30_000,
    staleUntil: 60_000,
    expiryInvalid: false,
    ...overrides,
  };
}

describe('layer: cache entry window capped at key expiry (M3, M4)', () => {
  it('caps the fresh window at the key expiry', () => {
    expect(cacheEntryWindow({ active: true, startMs: 0, ttlMs: 30_000, negativeTtlMs: 0, staleIfErrorMs: 0, keyExpiryMs: 10_000 }))
      .toEqual({ expiresAt: 10_000, staleUntil: 10_000 });
  });

  it('caps the stale window at the key expiry even when the fresh window ends earlier', () => {
    expect(cacheEntryWindow({ active: true, startMs: 0, ttlMs: 5_000, negativeTtlMs: 0, staleIfErrorMs: 30_000, keyExpiryMs: 10_000 }))
      .toEqual({ expiresAt: 5_000, staleUntil: 10_000 });
  });

  it('uses ttl + stale when there is no key expiry', () => {
    expect(cacheEntryWindow({ active: true, startMs: 100, ttlMs: 30_000, negativeTtlMs: 0, staleIfErrorMs: 30_000 }))
      .toEqual({ expiresAt: 30_100, staleUntil: 60_100 });
  });

  it('gives inactive entries the negative ttl and no stale window', () => {
    expect(cacheEntryWindow({ active: false, startMs: 0, ttlMs: 30_000, negativeTtlMs: 1_000, staleIfErrorMs: 30_000, keyExpiryMs: 500 }))
      .toEqual({ expiresAt: 1_000, staleUntil: 1_000 });
  });

  it('returns null when the relevant ttl is zero', () => {
    expect(cacheEntryWindow({ active: false, startMs: 0, ttlMs: 30_000, negativeTtlMs: 0, staleIfErrorMs: 0 })).toBeNull();
  });
});

describe('layer: expiry enforced on a fresh cache hit (M2)', () => {
  it('denies an entry whose fresh window outlives the key expiry', () => {
    const entry = activeEntry({ keyExpiryMs: 10_000 });
    expect(freshCacheHit(entry, 10_000)).toMatchObject({ status: 'inactive', active: false, inactiveReason: 'expired' });
  });

  it('denies an entry marked expiryInvalid', () => {
    expect(freshCacheHit(activeEntry({ expiryInvalid: true }), 0)).toMatchObject({ status: 'inactive', inactiveReason: 'invalid_expiry' });
  });

  it('serves a valid entry before its key expiry', () => {
    expect(freshCacheHit(activeEntry({ keyExpiryMs: 10_000 }), 9_999)).toMatchObject({ status: 'active', active: true });
  });

  it('misses once the fresh window is over, and on NaN time', () => {
    expect(freshCacheHit(activeEntry(), 30_000)).toBeUndefined();
    expect(freshCacheHit(activeEntry(), Number.NaN)).toBeUndefined();
  });
});

describe('layer: stale eligibility checks key expiry itself (M9)', () => {
  it('refuses stale past the key expiry even inside the stale window', () => {
    expect(staleCacheAnswer(activeEntry({ keyExpiryMs: 10_000 }), 20_000)).toBeUndefined();
  });

  it('refuses stale for expiryInvalid entries', () => {
    expect(staleCacheAnswer(activeEntry({ expiryInvalid: true }), 31_000)).toBeUndefined();
  });

  it('refuses stale for inactive entries and outside the stale window', () => {
    const inactive: CachedIntrospection = {
      value: { status: 'inactive', active: false, killSwitch: false },
      expiresAt: 30_000,
      staleUntil: 60_000,
      expiryInvalid: false,
    };
    expect(staleCacheAnswer(inactive, 31_000)).toBeUndefined();
    expect(staleCacheAnswer(activeEntry(), 60_000)).toBeUndefined();
    expect(staleCacheAnswer(activeEntry(), Number.NaN)).toBeUndefined();
  });

  it('serves a marked stale copy inside the window before key expiry', () => {
    expect(staleCacheAnswer(activeEntry({ keyExpiryMs: 50_000 }), 31_000)).toMatchObject({ status: 'active', stale: true });
  });
});
