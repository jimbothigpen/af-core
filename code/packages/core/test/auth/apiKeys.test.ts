import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  Client as ClientV2,
  StreamableHTTPClientTransport as StreamableHTTPClientTransportV2,
} from '@modelcontextprotocol/client';
import {
  EventsClientExtension,
  generateWebhookSecret,
  verifyWebhookRequest,
  type WebhookSecrets,
} from '@modelcontextprotocol/client/ext/events';
import { createRateLimiter } from '../../src/cache/rateLimit.js';
import { coreMigrations, createDbClient, runAdvisoryMigrations } from '../../src/db/index.js';
import {
  createMcpHandler,
  createSqlWebhookSubscriptionStore,
  defineMcpEvent,
  type McpEventContext,
} from '../../src/mcp/index.js';
import { createSqlSecretStore } from '../../src/secrets/index.js';
import {
  DEFAULT_LIMITER_MAX_KEYS,
  RateLimiter,
  apiKeyAuthHeaders,
  apiKeyAuthToMcp,
  authenticateApiKey,
  createAfKeysClient,
  createInMemoryApiKeyStore,
  generateApiKey,
  getEnvAfKeysClient,
  hashApiKey,
  hmacSha256,
  keyPrefix,
  sha256,
  type AfKeysClient,
  type ApiKeyRecord,
  type ApiKeyStore,
} from '../../src/auth/apiKeys.js';
import { hmacSha256 as indexHmacSha256, sha256 as indexSha256 } from '../../src/auth/index.js';

describe('authenticateApiKey async limits', () => {
  it('awaits a shared limiter across callers', async () => {
    const key = generateApiKey('rsch').key;
    const store = createInMemoryApiKeyStore([recordFor(key, { rateLimitRpm: 1 })]);
    const memory = new RateLimiter();
    const rateLimiter = { check: async (bucket: string, options: { limit: number }) => memory.check(bucket, options.limit) };
    const options = { service: 'rsch', store, rateLimiter };
    expect((await authenticateApiKey(bearerRequest(key), { ...options })).ok).toBe(true);
    expect(await authenticateApiKey(bearerRequest(key), { ...options })).toMatchObject({ ok: false, status: 429 });
  });

  it.each([undefined, 'open', 'closed'] as const)(
    'uses the caller API key policy when the failing Redis factory policy is %s',
    async (factoryPolicy) => {
      const key = generateApiKey('rsch').key;
      const store = createInMemoryApiKeyStore([recordFor(key, { rateLimitRpm: 1 })]);
      const evalRedis = vi.fn().mockRejectedValue(new Error('Redis unavailable'));
      const rateLimiter = createRateLimiter({
        client: { eval: evalRedis } as unknown as Redis,
        onStoreError: factoryPolicy,
        log: vi.fn(),
      });
      const options = { service: 'rsch', store, rateLimiter };

      expect((await authenticateApiKey(bearerRequest(key), options)).ok).toBe(true);
      expect((await authenticateApiKey(bearerRequest(key), { ...options, onStoreError: 'open' })).ok).toBe(true);
      expect(await authenticateApiKey(bearerRequest(key), { ...options, onStoreError: 'closed' })).toMatchObject({
        ok: false,
        status: 429,
        code: 'rate_limited',
      });
      expect(evalRedis).toHaveBeenCalledTimes(3);
    },
  );

  it('fails open by default, supports closed, and skips the store without a limit', async () => {
    const key = generateApiKey('rsch').key;
    const check = vi.fn(async () => { throw new Error('store unavailable'); });
    const rateLimiter = { check };
    const store = createInMemoryApiKeyStore([recordFor(key, { rateLimitRpm: 1 })]);
    const options = { service: 'rsch', store, rateLimiter };
    expect((await authenticateApiKey(bearerRequest(key), options)).ok).toBe(true);
    expect(await authenticateApiKey(bearerRequest(key), { ...options, onStoreError: 'closed' })).toMatchObject({ ok: false, status: 429 });
    check.mockClear();
    const unlimited = createInMemoryApiKeyStore([recordFor(key)]);
    expect((await authenticateApiKey(bearerRequest(key), { ...options, store: unlimited })).ok).toBe(true);
    expect(check).not.toHaveBeenCalled();
  });
});

function bearerRequest(token: string | null, url = 'https://app.example.test/api/mcp'): Request {
  return new Request(url, {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

function recordFor(key: string, extra: Partial<ApiKeyRecord> = {}): ApiKeyRecord {
  return { id: 'k1', name: 'test', keyHash: hashApiKey(key), keyPrefix: keyPrefix(key), ...extra };
}

describe('key generation', () => {
  it('creates <svc>_live_<random> keys with a hash and prefix', () => {
    const generated = generateApiKey('rsch');
    expect(generated.key).toMatch(/^rsch_live_[A-Za-z0-9_-]{20,}$/);
    expect(generated.hash).toBe(hashApiKey(generated.key));
    expect(generated.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(generated.prefix).toBe(generated.key.slice(0, 16));
    expect(generated.key.startsWith(generated.prefix)).toBe(true);
  });

  it('produces unique keys', () => {
    expect(generateApiKey('wiki').key).not.toBe(generateApiKey('wiki').key);
  });

  it('rejects an empty service name', () => {
    expect(() => generateApiKey('   ')).toThrow();
  });

  it('gives keys for long service names distinct prefixes with 6 random characters (F46)', () => {
    const first = generateApiKey('af-template');
    const second = generateApiKey('af-template');
    expect(first.prefix).toMatch(/^af-template_live_[A-Za-z0-9_-]{6}$/);
    expect(second.prefix).toMatch(/^af-template_live_[A-Za-z0-9_-]{6}$/);
    expect(first.key.startsWith(first.prefix)).toBe(true);
    expect(second.key.startsWith(second.prefix)).toBe(true);
    expect(first.prefix).not.toBe(second.prefix);
    expect(keyPrefix(first.key)).toBe(first.prefix);
    expect(keyPrefix(first.key, 16)).toBe(first.prefix);
  });
});

describe('RateLimiter', () => {
  it('allows requests up to the limit then denies with Retry-After', () => {
    const limiter = new RateLimiter(60_000);
    const start = 1_000_000;
    expect(limiter.check('k', 3, start).allowed).toBe(true);
    expect(limiter.check('k', 3, start + 1).allowed).toBe(true);
    const last = limiter.check('k', 3, start + 2);
    expect(last.allowed).toBe(true);
    expect(last.info?.remaining).toBe(0);
    const denied = limiter.check('k', 3, start + 3);
    expect(denied.allowed).toBe(false);
    expect(denied.info?.retryAfter).toBeGreaterThanOrEqual(1);
    expect(denied.info?.resetAt).toBe(start + 60_000);
  });

  it('resets after the window elapses', () => {
    const limiter = new RateLimiter(1_000);
    expect(limiter.check('k', 1, 0).allowed).toBe(true);
    expect(limiter.check('k', 1, 500).allowed).toBe(false);
    expect(limiter.check('k', 1, 1_001).allowed).toBe(true);
  });

  it('disables limiting when no rpm is set', () => {
    const limiter = new RateLimiter();
    expect(limiter.check('k', undefined).allowed).toBe(true);
    expect(limiter.check('k', 0).allowed).toBe(true);
  });

  it('can be reset per key or entirely', () => {
    const limiter = new RateLimiter();
    limiter.check('a', 1);
    limiter.check('b', 1);
    expect(limiter.check('a', 1).allowed).toBe(false);
    limiter.reset('a');
    expect(limiter.check('a', 1).allowed).toBe(true);
    limiter.reset();
    expect(limiter.check('b', 1).allowed).toBe(true);
  });

  it('bounds the number of tracked keys (M3)', () => {
    const limiter = new RateLimiter(60_000, 3);
    for (let i = 0; i < 10; i += 1) limiter.check(`k${i}`, 1, 1_000);
    expect(limiter.size).toBeLessThanOrEqual(3);
  });

  it('sweeps expired windows so stale keys free memory (M3)', () => {
    const limiter = new RateLimiter(1_000);
    limiter.check('a', 1, 0);
    limiter.check('a', 1, 1_500);
    expect(limiter.size).toBe(1);
  });

  it('never evicts an active limited bucket when a new key arrives at capacity', () => {
    const limiter = new RateLimiter(60_000, 3);
    const start = 1_000;
    // Two limited buckets: both have exhausted their rpm.
    limiter.check('attacker0', 2, start);
    limiter.check('attacker1', 2, start + 1);
    limiter.check('attacker0', 2, start + 2); // attacker0 count 2 >= rpm 2: limited
    limiter.check('attacker1', 2, start + 3); // attacker1 count 2 >= rpm 2: limited
    // A new key at capacity must not reset a limited bucket.
    expect(limiter.check('victim', 5, start + 4).allowed).toBe(true);
    // attacker0 is still limited and its window was not evicted: one more denial.
    expect(limiter.check('attacker0', 2, start + 5).allowed).toBe(false);
  });

  it('evicts only unlimited (and expired) keys first, oldest first', () => {
    const limiter = new RateLimiter(60_000, 3);
    const start = 1_000;
    limiter.check('free1', 10, start); // unlimited, oldest
    limiter.check('free2', 10, start + 1); // unlimited, newer
    limiter.check('limited', 1, start + 2); // limited: count 1 >= rpm 1
    // A new key at capacity evicts the oldest unlimited, never the limited bucket.
    expect(limiter.check('newcomer', 10, start + 3).allowed).toBe(true);
    // A second new key evicts the remaining unlimited key; the limited bucket still survives.
    expect(limiter.check('newcomer2', 10, start + 4).allowed).toBe(true);
    // Re-check the limited key: still denied, window intact.
    expect(limiter.check('limited', 1, start + 5).allowed).toBe(false);
  });

  it('defaults maxKeys to DEFAULT_LIMITER_MAX_KEYS (10_000)', () => {
    expect(DEFAULT_LIMITER_MAX_KEYS).toBe(10_000);
  });
});

describe('authenticateApiKey — service-local keys', () => {
  it('accepts a valid key and reports its grants', async () => {
    const generated = generateApiKey('rsch');
    const store = createInMemoryApiKeyStore([recordFor(generated.key, { grants: ['reader'] })]);
    const result = await authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.authMethod).toBe('api_key');
      expect(result.keyId).toBe('k1');
      expect(result.grants).toEqual(['reader']);
    }
  });

  it('rejects a missing or malformed Authorization header', async () => {
    const store = createInMemoryApiKeyStore();
    expect((await authenticateApiKey(bearerRequest(null), { service: 'rsch', store })).ok).toBe(false);
    const basic = new Request('https://x.test', { headers: { authorization: 'Basic abc' } });
    const result = await authenticateApiKey(basic, { service: 'rsch', store });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(401);
  });

  it('is Bearer-only by default and accepts X-API-Key only when opted in (A1)', async () => {
    const generated = generateApiKey('rsch');
    const store = createInMemoryApiKeyStore([recordFor(generated.key)]);
    const headerOnly = new Request('https://x.test', {
      method: 'POST',
      headers: { 'x-api-key': generated.key },
    });
    const byDefault = await authenticateApiKey(headerOnly, { service: 'rsch', store });
    expect(byDefault.ok).toBe(false);
    if (!byDefault.ok) expect(byDefault.code).toBe('missing_token');

    const optedIn = await authenticateApiKey(headerOnly, { service: 'rsch', store, headers: ['bearer', 'x-api-key'] });
    expect(optedIn.ok).toBe(true);
    if (optedIn.ok) {
      expect(optedIn.authMethod).toBe('api_key');
      expect(optedIn.keyId).toBe('k1');
    }
    expect((await authenticateApiKey(headerOnly, { service: 'rsch', store, headers: ['x-api-key'] })).ok).toBe(true);
  });

  it('gives the Bearer header precedence and rejects multi-token X-API-Key values', async () => {
    const good = generateApiKey('rsch');
    const other = generateApiKey('rsch');
    const store = createInMemoryApiKeyStore([recordFor(good.key), recordFor(other.key, { id: 'k2' })]);
    const both = new Request('https://x.test', {
      method: 'POST',
      headers: { authorization: `Bearer ${good.key}`, 'x-api-key': other.key },
    });
    const result = await authenticateApiKey(both, { service: 'rsch', store, headers: ['bearer', 'x-api-key'] });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.keyId).toBe('k1');

    const multi = new Request('https://x.test', {
      method: 'POST',
      headers: { 'x-api-key': `${good.key} ${other.key}` },
    });
    expect((await authenticateApiKey(multi, { service: 'rsch', store, headers: ['x-api-key'] })).ok).toBe(false);
  });

  it('rejects a key belonging to another service', async () => {
    const generated = generateApiKey('wiki');
    const store = createInMemoryApiKeyStore([recordFor(generated.key)]);
    const result = await authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('invalid_token');
  });

  it('rejects an unknown key', async () => {
    const generated = generateApiKey('rsch');
    const store = createInMemoryApiKeyStore();
    const result = await authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(401);
  });

  it('rejects a revoked key', async () => {
    const generated = generateApiKey('rsch');
    const store = createInMemoryApiKeyStore([recordFor(generated.key, { revokedAt: new Date(0) })]);
    const result = await authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('revoked');
  });

  it('enforces per-key rateLimitRpm with 429 + Retry-After', async () => {
    const generated = generateApiKey('rsch');
    const store = createInMemoryApiKeyStore([recordFor(generated.key, { rateLimitRpm: 2 })]);
    const limiter = new RateLimiter();
    const options = { service: 'rsch', store, rateLimiter: limiter };
    expect((await authenticateApiKey(bearerRequest(generated.key), options)).ok).toBe(true);
    expect((await authenticateApiKey(bearerRequest(generated.key), options)).ok).toBe(true);
    const denied = await authenticateApiKey(bearerRequest(generated.key), options);
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.status).toBe(429);
      expect(denied.retryAfter).toBeGreaterThanOrEqual(1);
      const headers = apiKeyAuthHeaders(denied);
      expect(headers['retry-after']).toBe(String(denied.retryAfter));
    }
  });

  it('emits rate-limit headers on success', async () => {
    const generated = generateApiKey('rsch');
    const store = createInMemoryApiKeyStore([recordFor(generated.key, { rateLimitRpm: 10 })]);
    const result = await authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store });
    const headers = apiKeyAuthHeaders(result);
    expect(headers['x-ratelimit-limit']).toBe('10');
    expect(headers['x-ratelimit-remaining']).toBe('9');
  });

  it.each(['sync', 'async'] as const)('authenticates and reports a %s touchLastUsed failure once', async (mode) => {
    const generated = generateApiKey('rsch');
    const error = new Error('last-used write failed');
    const onTouchError = vi.fn();
    const store = {
      findByPrefix: () => [recordFor(generated.key, { grants: ['reader'], tenantId: 'tenant-1' })],
      touchLastUsed: vi.fn(() => {
        if (mode === 'sync') throw error;
        return Promise.reject(error);
      }),
    };
    const options = { service: 'rsch', store, onTouchError, now: () => 1234 };
    await expect(authenticateApiKey(bearerRequest(generated.key), options)).resolves.toMatchObject({
      ok: true,
      authMethod: 'api_key',
      keyId: 'k1',
      tenantId: 'tenant-1',
      grants: ['reader'],
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(store.touchLastUsed).toHaveBeenCalledExactlyOnceWith('k1', new Date(1234));
    expect(onTouchError).toHaveBeenCalledExactlyOnceWith(error);
  });

  it('does not wait for touchLastUsed to settle', async () => {
    const generated = generateApiKey('rsch');
    const store = {
      findByPrefix: () => [recordFor(generated.key)],
      touchLastUsed: () => new Promise<void>(() => {}),
    };
    await expect(authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store })).resolves.toMatchObject({ ok: true });
  });

  it.each(['sync', 'async'] as const)('logs one warning by default for a %s touchLastUsed failure', async (mode) => {
    const generated = generateApiKey('rsch');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = {
        findByPrefix: () => [recordFor(generated.key)],
        touchLastUsed: () => {
          const error = new Error(generated.key);
          if (mode === 'sync') throw error;
          return Promise.reject(error);
        },
      };
      await expect(authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store })).resolves.toMatchObject({ ok: true });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(warn).toHaveBeenCalledExactlyOnceWith('[api-keys] Failed to update last-used timestamp');
    } finally {
      warn.mockRestore();
    }
  });

  it('touches lastUsedAt on success', async () => {
    const generated = generateApiKey('rsch');
    let touched = false;
    const store = {
      findByPrefix: () => [recordFor(generated.key)],
      touchLastUsed: () => {
        touched = true;
      },
    };
    await authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store });
    expect(touched).toBe(true);
  });

  it.each([
    { service: 'af-mmry', prefix: 'af_mmry_live_', key: 'af_mmry_live_samplekey1234567890' },
    { service: 'af-wiki', prefix: 'af_wiki_live_', key: 'af_wiki_live_samplekey1234567890' },
    { service: 'af-fntn', prefix: 'fntn_live_', key: 'fntn_live_samplekey1234567890' },
  ])('accepts sample local key for $service via localKeyPrefixes', async ({ service, prefix, key }) => {
    const store = createInMemoryApiKeyStore([recordFor(key, { grants: ['read'] })]);
    const rejected = await authenticateApiKey(bearerRequest(key), { service, store });
    expect(rejected.ok).toBe(false);

    const accepted = await authenticateApiKey(bearerRequest(key), {
      service,
      localKeyPrefixes: [prefix],
      store,
    });
    expect(accepted).toMatchObject({ ok: true, authMethod: 'api_key', keyId: 'k1', grants: ['read'] });
  });

  it('accepts af-msgs HMAC local key using hashers in order and findByHash', async () => {
    const pepper = 'msgs-test-pepper';
    const hmac = hmacSha256(pepper);
    const msgsKey = 'msgs_live_samplehmackey1234567890';
    const shaKey = 'msgs_live_samplesha256key12345678';
    const byHash = new Map<string, ApiKeyRecord>([
      [hmac(msgsKey), { id: 'k-hmac', keyHash: hmac(msgsKey), keyPrefix: keyPrefix(msgsKey), grants: ['msgs:send'] }],
      [sha256(shaKey), { id: 'k-sha', keyHash: sha256(shaKey), keyPrefix: keyPrefix(shaKey), grants: ['msgs:read'] }],
    ]);
    const lookups: string[] = [];
    const store: ApiKeyStore = {
      findByHash(hash) {
        lookups.push(hash);
        return byHash.get(hash) ?? null;
      },
    };
    const options = {
      service: 'af-msgs',
      localKeyPrefixes: ['msgs_live_'],
      hashers: [sha256, hmac],
      store,
    };

    const hmacResult = await authenticateApiKey(bearerRequest(msgsKey), options);
    expect(hmacResult).toMatchObject({ ok: true, keyId: 'k-hmac', grants: ['msgs:send'] });
    expect(lookups).toEqual([sha256(msgsKey), hmac(msgsKey)]);

    lookups.length = 0;
    const shaResult = await authenticateApiKey(bearerRequest(shaKey), options);
    expect(shaResult).toMatchObject({ ok: true, keyId: 'k-sha', grants: ['msgs:read'] });
    expect(lookups).toEqual([sha256(shaKey)]);
  });

  it('rejects expired local keys and accepts unexpired ones', async () => {
    const generated = generateApiKey('rsch');
    const nowMs = 1_700_000_000_000;
    const expiredDate = createInMemoryApiKeyStore([recordFor(generated.key, { expiresAt: new Date(nowMs - 1) })]);
    const expiredIso = createInMemoryApiKeyStore([recordFor(generated.key, { expiresAt: new Date(nowMs).toISOString() })]);
    const valid = createInMemoryApiKeyStore([recordFor(generated.key, { expiresAt: new Date(nowMs + 60_000) })]);

    expect(await authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store: expiredDate, now: () => nowMs }))
      .toMatchObject({ ok: false, status: 401, code: 'expired' });
    expect(await authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store: expiredIso, now: () => nowMs }))
      .toMatchObject({ ok: false, status: 401, code: 'expired' });
    expect(await authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store: valid, now: () => nowMs }))
      .toMatchObject({ ok: true, keyId: 'k1' });
  });

  it('rejects local keys when ownerActive is false', async () => {
    const generated = generateApiKey('rsch');
    const inactive = createInMemoryApiKeyStore([recordFor(generated.key, { ownerActive: false })]);
    const active = createInMemoryApiKeyStore([recordFor(generated.key, { ownerActive: true })]);

    expect(await authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store: inactive }))
      .toMatchObject({ ok: false, status: 401, code: 'owner_inactive' });
    expect(await authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store: active }))
      .toMatchObject({ ok: true, keyId: 'k1' });
  });

  it('authenticates a long-name key stored with the legacy 16-char prefix via findByPrefix (F46)', async () => {
    const generated = generateApiKey('af-template');
    const legacyPrefix = generated.key.slice(0, 16);
    expect(legacyPrefix).toBe('af-template_live');

    const oldRecord: ApiKeyRecord = {
      id: 'k-old',
      name: 'legacy',
      keyHash: generated.hash,
      keyPrefix: legacyPrefix,
      grants: ['template:read'],
    };
    const byPrefix = new Map<string, ApiKeyRecord[]>([[legacyPrefix, [oldRecord]]]);
    const store: ApiKeyStore = {
      findByPrefix(prefix) {
        return byPrefix.get(prefix) ?? [];
      },
    };

    const result = await authenticateApiKey(bearerRequest(generated.key), {
      service: 'af-template',
      store,
    });
    expect(result).toMatchObject({
      ok: true,
      authMethod: 'api_key',
      keyId: 'k-old',
      grants: ['template:read'],
    });
  });
});

describe('apiKeyAuthToMcp', () => {
  it.each([
    { subject: undefined, expectedSubject: 'k1' },
    { subject: 'svc-1', expectedSubject: 'svc-1' },
  ])('maps subject $subject to $expectedSubject', async ({ subject, expectedSubject }) => {
    const generated = generateApiKey('rsch');
    const store = createInMemoryApiKeyStore([recordFor(generated.key, { subject })]);
    const result = await authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store });

    expect(result.ok).toBe(true);
    expect(apiKeyAuthToMcp(result)).toMatchObject({ subject: expectedSubject, keyId: 'k1' });
  });

  it('returns keyId in the MCP auth context', async () => {
    const generated = generateApiKey('rsch');
    const store = createInMemoryApiKeyStore([recordFor(generated.key, { id: 'key-42', subject: 'svc-1' })]);
    const result = await authenticateApiKey(bearerRequest(generated.key), { service: 'rsch', store });

    expect(result.ok).toBe(true);
    expect(apiKeyAuthToMcp(result)).toEqual({
      subject: 'svc-1',
      scopes: [],
      authMethod: 'api_key',
      tenantId: 'default',
      keyId: 'key-42',
    });
  });
});

describe('createInMemoryApiKeyStore', () => {
  it('returns all seeded records that share a prefix from findByPrefix', async () => {
    const key1 = 'rsch_live_sharedprefix_key_one';
    const key2 = 'rsch_live_sharedprefix_key_two';
    const rec1 = recordFor(key1, { id: 'k1' });
    const rec2 = recordFor(key2, { id: 'k2' });
    expect(rec1.keyPrefix).toBe(rec2.keyPrefix);

    const store = createInMemoryApiKeyStore([rec1, rec2]);
    expect(await store.findByPrefix(rec1.keyPrefix)).toEqual([rec1, rec2]);

    expect((await authenticateApiKey(bearerRequest(key1), { service: 'rsch', store })).ok).toBe(true);
    expect((await authenticateApiKey(bearerRequest(key2), { service: 'rsch', store })).ok).toBe(true);
  });

  it('intersects wildcard and admin grants symmetrically via defaultScopeMatcher', async () => {
    const token = 'af_live_intersect_wildcard';
    const makeCentral = (grants: string[]) => ({
      async introspect() {
        return { active: true as const, subject: 'u1', grants, scopes: grants };
      },
    });

    const starCentral = await authenticateApiKey(bearerRequest(token), {
      service: 'rsch',
      afKeys: makeCentral(['*']),
      store: createInMemoryApiKeyStore([recordFor(token, { grants: ['read'] })]),
    });
    expect(starCentral).toMatchObject({ ok: true, grants: ['read'] });

    const starLocal = await authenticateApiKey(bearerRequest(token), {
      service: 'rsch',
      afKeys: makeCentral(['read']),
      store: createInMemoryApiKeyStore([recordFor(token, { grants: ['*'] })]),
    });
    expect(starLocal).toMatchObject({ ok: true, grants: ['read'] });

    const adminCentral = await authenticateApiKey(bearerRequest(token), {
      service: 'rsch',
      afKeys: makeCentral(['admin']),
      store: createInMemoryApiKeyStore([recordFor(token, { grants: ['read'] })]),
    });
    expect(adminCentral).toMatchObject({ ok: true, grants: ['read'] });
  });
});

describe('authenticateApiKey — af_live_* introspection', () => {
  function afKeys(value: Awaited<ReturnType<AfKeysClient['introspect']>>): AfKeysClient & { calls: number } {
    const client = {
      calls: 0,
      async introspect() {
        client.calls += 1;
        return value;
      },
    };
    return client;
  }

  it('accepts an active central key and merges additive local grants', async () => {
    const centralToken = 'af_live_centralkey12345';
    const central = afKeys({ active: true, grants: ['central'], subject: 'svc-1' });
    const store = createInMemoryApiKeyStore([recordFor(centralToken, { grants: ['local'] })]);
    const result = await authenticateApiKey(bearerRequest(centralToken), {
      service: 'rsch',
      store,
      afKeys: central,
      grantMode: 'additive',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.authMethod).toBe('af_keys');
      expect(result.grants.sort()).toEqual(['central', 'local']);
      expect(result.subject).toBe('svc-1');
    }
  });

  it('defaults grantMode to intersect so a local row never widens a central key (CORE-5)', async () => {
    const centralToken = 'af_live_centralkey12345';
    const central = afKeys({ active: true, grants: ['rsch:read'] });
    const store = createInMemoryApiKeyStore([recordFor(centralToken, { grants: ['rsch:read', 'rsch:write'] })]);
    const result = await authenticateApiKey(bearerRequest(centralToken), {
      service: 'rsch',
      store,
      afKeys: central,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.grants).toEqual(['rsch:read']);
  });

  it('intersect keeps only grants present in both central and local (CORE-5)', async () => {
    const centralToken = 'af_live_centralkey12345';
    const central = afKeys({ active: true, grants: ['rsch:read', 'rsch:write'] });
    const store = createInMemoryApiKeyStore([recordFor(centralToken, { grants: ['rsch:read'] })]);
    const result = await authenticateApiKey(bearerRequest(centralToken), {
      service: 'rsch',
      store,
      afKeys: central,
      grantMode: 'intersect',
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.grants).toEqual(['rsch:read']);
  });

  it('intersect with no local row yields the central grants (CORE-5)', async () => {
    const centralToken = 'af_live_centralkey12345';
    const central = afKeys({ active: true, grants: ['rsch:read', 'rsch:write'] });
    const result = await authenticateApiKey(bearerRequest(centralToken), {
      service: 'rsch',
      afKeys: central,
      grantMode: 'intersect',
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.grants).toEqual(['rsch:read', 'rsch:write']);
  });

  it('intersect with local grants wholly outside central yields empty grants, still authenticated (CORE-5)', async () => {
    const centralToken = 'af_live_centralkey12345';
    const central = afKeys({ active: true, grants: ['rsch:read'] });
    const store = createInMemoryApiKeyStore([recordFor(centralToken, { grants: ['other:admin'] })]);
    const result = await authenticateApiKey(bearerRequest(centralToken), {
      service: 'rsch',
      store,
      afKeys: central,
      grantMode: 'intersect',
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.grants).toEqual([]);
  });

  it('intersect narrows scopes by the local row as well as grants for MCP (F05)', async () => {
    const centralToken = 'af_live_centralkey_scopes';
    const central = afKeys({
      active: true,
      subject: 'svc-1',
      grants: ['svc:read', 'svc:write'],
      scopes: ['svc:read', 'svc:write'],
    });
    const store = createInMemoryApiKeyStore([
      recordFor(centralToken, { id: 'k-local', grants: ['svc:read'] }),
    ]);
    const result = await authenticateApiKey(bearerRequest(centralToken), {
      service: 'svc',
      store,
      afKeys: central,
      grantMode: 'intersect',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.grants).toEqual(['svc:read']);
      expect(result.scopes).toEqual(['svc:read']);
      expect(apiKeyAuthToMcp(result)).toEqual({
        subject: 'svc-1',
        scopes: ['svc:read'],
        authMethod: 'af_keys',
        tenantId: 'default',
        keyId: 'k-local',
      });
    }
  });

  it('central kill-switch and inactive key still deny under intersect (CORE-5)', async () => {
    const centralToken = 'af_live_centralkey12345';
    const store = createInMemoryApiKeyStore([recordFor(centralToken, { grants: ['rsch:read'] })]);
    const killSwitch = await authenticateApiKey(bearerRequest(centralToken), {
      service: 'rsch',
      store,
      afKeys: afKeys({ active: false, killSwitch: true, grants: ['rsch:read'] }),
      grantMode: 'intersect',
    });
    expect(killSwitch.ok).toBe(false);
    if (!killSwitch.ok) {
      expect(killSwitch.status).toBe(403);
      expect(killSwitch.code).toBe('kill_switch');
    }

    const inactive = await authenticateApiKey(bearerRequest(centralToken), {
      service: 'rsch',
      store,
      afKeys: afKeys({ active: false, grants: ['rsch:read'] }),
      grantMode: 'intersect',
    });
    expect(inactive.ok).toBe(false);
    if (!inactive.ok) expect(inactive.status).toBe(401);
  });

  it('central kill-switch overrides local grants', async () => {
    const central = afKeys({ active: false, killSwitch: true, grants: ['admin'] });
    const result = await authenticateApiKey(bearerRequest('af_live_centralkey12345'), {
      service: 'rsch',
      afKeys: central,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.code).toBe('kill_switch');
    }
  });

  it('central revocation denies even with a valid local record', async () => {
    const centralToken = 'af_live_centralkey12345';
    const store = createInMemoryApiKeyStore([recordFor(centralToken, { grants: ['admin'] })]);
    const central = afKeys({ active: false });
    const result = await authenticateApiKey(bearerRequest(centralToken), {
      service: 'rsch',
      store,
      afKeys: central,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(401);
  });

  it('maps a throttled introspection to 429 rate_limited (CORE-2)', async () => {
    const central = afKeys({ active: false, throttled: true });
    const result = await authenticateApiKey(bearerRequest('af_live_centralkey12345'), {
      service: 'rsch',
      afKeys: central,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(429);
      expect(result.code).toBe('rate_limited');
      expect(result.message).toBe('API key introspection rate limit exceeded');
    }
  });

  it('rejects af_live_* keys when no introspector is configured', async () => {
    const result = await authenticateApiKey(bearerRequest('af_live_centralkey12345'), { service: 'rsch' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('central_keys_disabled');
  });

  it('rejects a locally-revoked key even when central introspection is active', async () => {
    const centralToken = 'af_live_centralkey12345';
    const store = createInMemoryApiKeyStore([recordFor(centralToken, { revokedAt: new Date(0) })]);
    const result = await authenticateApiKey(bearerRequest(centralToken), {
      service: 'rsch',
      store,
      afKeys: afKeys({ active: true }),
    });
    expect(result.ok).toBe(false);
  });
});

describe('createAfKeysClient', () => {
  function fakeFetch(body: unknown, status = 200) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    return { impl, calls };
  }

  it('introspects with the bearer token and caches within the TTL', async () => {
    const { impl, calls } = fakeFetch({ active: true, grants: ['read'] });
    const client = createAfKeysClient({ url: 'https://keys.example.test/', introspectToken: 'introspect-secret', ttlMs: 1_000, fetch: impl });
    const first = await client.introspect('af_live_abc12345', { now: 0 });
    const second = await client.introspect('af_live_abc12345', { now: 500 });
    expect(first.active).toBe(true);
    expect(second).toEqual(first);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://keys.example.test/api/keys/introspect');
    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get('authorization')).toBe('Bearer introspect-secret');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ token: 'af_live_abc12345' });
  });

  it('does not cache unknown keys by default (CORE-2)', async () => {
    const { impl, calls } = fakeFetch({ active: false });
    const client = createAfKeysClient({ url: 'https://keys.example.test', introspectToken: 't', maxEntries: 2, fetch: impl });
    for (const key of ['af_live_unknown1', 'af_live_unknown2', 'af_live_unknown3']) {
      expect((await client.introspect(key, { now: 0 })).active).toBe(false);
    }
    expect(calls).toHaveLength(3);
    await client.introspect('af_live_unknown1', { now: 1 });
    expect(calls).toHaveLength(4);
  });

  it('bounds cached entries and refreshes LRU order on a hit (CORE-2)', async () => {
    const { impl, calls } = fakeFetch({ active: true });
    const client = createAfKeysClient({ url: 'https://keys.example.test', introspectToken: 't', maxEntries: 2, fetch: impl });
    await client.introspect('af_live_first', { now: 0 });
    await client.introspect('af_live_second', { now: 0 });
    await client.introspect('af_live_first', { now: 1 });
    expect(calls).toHaveLength(2);
    await client.introspect('af_live_third', { now: 2 });
    await client.introspect('af_live_first', { now: 3 });
    expect(calls).toHaveLength(3);
    await client.introspect('af_live_second', { now: 4 });
    expect(calls).toHaveLength(4);
  });

  it('bounds negative caching and expires it at negativeTtlMs (CORE-2)', async () => {
    const { impl, calls } = fakeFetch({ active: false });
    const client = createAfKeysClient({ url: 'https://keys.example.test', introspectToken: 't', maxEntries: 2, negativeTtlMs: 100, ttlMs: 1_000, fetch: impl });
    await client.introspect('af_live_first', { now: 0 });
    await client.introspect('af_live_second', { now: 0 });
    await client.introspect('af_live_third', { now: 0 });
    expect(calls).toHaveLength(3);
    await client.introspect('af_live_third', { now: 99 });
    expect(calls).toHaveLength(3);
    await client.introspect('af_live_first', { now: 99 });
    expect(calls).toHaveLength(4);
    await client.introspect('af_live_third', { now: 100 });
    expect(calls).toHaveLength(5);
  });

  it('throttles before outbound introspection, including forced calls (CORE-2)', async () => {
    const { impl, calls } = fakeFetch({ active: true });
    const client = createAfKeysClient({ url: 'https://keys.example.test', introspectToken: 't', introspectionRpm: 1, fetch: impl });
    expect((await client.introspect('af_live_first', { now: 0 })).active).toBe(true);
    expect((await client.introspect('af_live_first', { now: 1 })).active).toBe(true);
    await expect(client.introspect('af_live_first', { now: 2, force: true, service: 'other' })).resolves.toMatchObject({
      status: 'unavailable',
      active: false,
      throttled: true,
      unavailable: { reason: 'throttled' },
    });
    expect(calls).toHaveLength(1);
    expect((await client.introspect('af_live_first', { now: 60_000, force: true })).active).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('allows disabling the introspection throttle (CORE-2)', async () => {
    const { impl, calls } = fakeFetch({ active: false });
    const client = createAfKeysClient({ url: 'https://keys.example.test', introspectToken: 't', introspectionRpm: 0, fetch: impl });
    for (let i = 0; i < 61; i += 1) {
      expect((await client.introspect('af_live_unknown', { now: 0 })).throttled).toBeUndefined();
    }
    expect(calls).toHaveLength(61);
  });

  it('refetches after the TTL expires or when forced', async () => {
    const { impl, calls } = fakeFetch({ active: true });
    const client = createAfKeysClient({ url: 'https://keys.example.test', introspectToken: 't', ttlMs: 1_000, fetch: impl });
    await client.introspect('af_live_abc12345', { now: 0 });
    await client.introspect('af_live_abc12345', { now: 2_000 });
    await client.introspect('af_live_abc12345', { now: 2_100, force: true });
    expect(calls).toHaveLength(3);
  });

  it('fails closed on a non-2xx introspection response', async () => {
    const { impl } = fakeFetch({ error: 'nope' }, 500);
    const client = createAfKeysClient({ url: 'https://keys.example.test', introspectToken: 't', fetch: impl });
    const result = await client.introspect('af_live_abc12345');
    expect(result.active).toBe(false);
  });

  it('fails closed on a network error', async () => {
    const impl = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const client = createAfKeysClient({ url: 'https://keys.example.test', introspectToken: 't', fetch: impl });
    await expect(client.introspect('af_live_abc12345')).resolves.toMatchObject({
      status: 'unavailable',
      active: false,
      unavailable: { reason: 'network' },
    });
  });

  it('passes an AbortSignal and fails closed when introspection times out', async () => {
    let receivedSignal: AbortSignal | undefined;
    const impl = ((_input: string | URL | Request, init?: RequestInit) => {
      receivedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        receivedSignal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }) as typeof fetch;
    const client = createAfKeysClient({
      url: 'https://keys.example.test',
      introspectToken: 't',
      timeoutMs: 10,
      fetch: impl,
    });
    const result = await client.introspect('af_live_abc12345');
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    expect(receivedSignal?.aborted).toBe(true);
    expect(result.active).toBe(false);
  });

  it('does not cache a failed introspection', async () => {
    let calls = 0;
    const impl = (async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ active: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    // maxRetries: 0 isolates caching from the one-retry behavior (f0242874).
    const client = createAfKeysClient({ url: 'https://keys.example.test', introspectToken: 't', maxRetries: 0, fetch: impl });
    expect((await client.introspect('af_live_abc12345', { now: 0 })).active).toBe(false);
    expect((await client.introspect('af_live_abc12345', { now: 1 })).active).toBe(true);
    expect(calls).toBe(2);
  });

  it('normalizes revoked/disabled payloads', async () => {
    const revoked = createAfKeysClient({
      url: 'https://keys.example.test',
      introspectToken: 't',
      fetch: fakeFetch({ active: true, revoked: true }).impl,
    });
    expect((await revoked.introspect('af_live_x1234567')).active).toBe(false);
    const disabled = createAfKeysClient({
      url: 'https://keys.example.test',
      introspectToken: 't',
      fetch: fakeFetch({ active: true, disabled: true }).impl,
    });
    const result = await disabled.introspect('af_live_x1234567');
    expect(result.active).toBe(false);
    expect(result.killSwitch).toBe(true);
  });

  it('builds a client from AF_KEYS_URL + AF_KEYS_INTROSPECT_TOKEN and returns one client per configuration', () => {
    expect(getEnvAfKeysClient({})).toBeNull();
    expect(getEnvAfKeysClient({ AF_KEYS_URL: 'https://keys.example.test' })).toBeNull();
    const env = {
      AF_KEYS_URL: 'https://keys.example.test',
      AF_KEYS_INTROSPECT_TOKEN: 'secret',
    };
    const client1 = getEnvAfKeysClient(env);
    const client2 = getEnvAfKeysClient({ ...env });
    expect(client1).not.toBeNull();
    expect(client2).toBe(client1);

    const withService1 = getEnvAfKeysClient(env, { service: 'af-wiki' });
    const withService2 = getEnvAfKeysClient(env, { service: 'af-wiki' });
    expect(withService1).toBe(withService2);
    expect(withService1).not.toBe(client1);

    const otherToken = getEnvAfKeysClient({
      AF_KEYS_URL: 'https://keys.example.test',
      AF_KEYS_INTROSPECT_TOKEN: 'other-secret',
    });
    expect(otherToken).not.toBe(client1);
  });
});

describe('core-331: refusal reasons and central role/groups', () => {
  it('reports every refusal reason while preserving status and code', async () => {
    const centralKey = 'af_live_centralkey12345';
    const localKey = generateApiKey('rsch').key;
    const nowMs = 1_700_000_000_000;

    const throttled = await authenticateApiKey(bearerRequest(centralKey), {
      service: 'rsch',
      afKeys: {
        introspect: async () => ({
          status: 'unavailable',
          active: false,
          throttled: true,
          unavailable: { reason: 'throttled', retryAfter: 4 },
        }),
      },
    });
    expect(throttled).toMatchObject({
      ok: false,
      status: 429,
      code: 'rate_limited',
      reason: 'introspection_throttled',
    });

    const limiter = new RateLimiter();
    const limitStore = createInMemoryApiKeyStore([recordFor(localKey, { rateLimitRpm: 1 })]);
    expect((await authenticateApiKey(bearerRequest(localKey), { service: 'rsch', store: limitStore, rateLimiter: limiter, now: () => nowMs })).ok).toBe(true);
    const keyLimited = await authenticateApiKey(bearerRequest(localKey), {
      service: 'rsch',
      store: limitStore,
      rateLimiter: limiter,
      now: () => nowMs,
    });
    expect(keyLimited).toMatchObject({
      ok: false,
      status: 429,
      code: 'rate_limited',
      reason: 'key_limit',
    });

    const expiredStore = createInMemoryApiKeyStore([recordFor(localKey, { expiresAt: new Date(nowMs - 1) })]);
    const expired = await authenticateApiKey(bearerRequest(localKey), {
      service: 'rsch',
      store: expiredStore,
      now: () => nowMs,
    });
    expect(expired).toMatchObject({
      ok: false,
      status: 401,
      code: 'expired',
      reason: 'expired',
    });

    const revokedStore = createInMemoryApiKeyStore([recordFor(localKey, { revokedAt: new Date(0) })]);
    const revoked = await authenticateApiKey(bearerRequest(localKey), {
      service: 'rsch',
      store: revokedStore,
    });
    expect(revoked).toMatchObject({
      ok: false,
      status: 401,
      code: 'revoked',
      reason: 'revoked',
    });

    const inactiveOwnerStore = createInMemoryApiKeyStore([recordFor(localKey, { ownerActive: false })]);
    const ownerInactive = await authenticateApiKey(bearerRequest(localKey), {
      service: 'rsch',
      store: inactiveOwnerStore,
    });
    expect(ownerInactive).toMatchObject({
      ok: false,
      status: 401,
      code: 'owner_inactive',
      reason: 'owner_inactive',
    });

    const unknown = await authenticateApiKey(bearerRequest(localKey), {
      service: 'rsch',
      store: createInMemoryApiKeyStore(),
    });
    expect(unknown).toMatchObject({
      ok: false,
      status: 401,
      code: 'invalid_token',
      reason: 'unknown',
    });

    const unavailable = await authenticateApiKey(bearerRequest(centralKey), {
      service: 'rsch',
      afKeys: {
        introspect: async () => ({
          status: 'unavailable',
          active: false,
          unavailable: { reason: 'network', retryAfter: 5 },
        }),
      },
    });
    expect(unavailable).toMatchObject({
      ok: false,
      status: 503,
      code: 'introspection_unavailable',
      reason: 'unavailable',
    });
  });

  it('carries role and groups from af-keys reply when present and omits them when absent', async () => {
    const centralKey = 'af_live_centralkey12345';
    const withRoleAndGroups = createAfKeysClient({
      url: 'https://keys.example.test',
      introspectToken: 't',
      fetch: (async () => new Response(JSON.stringify({
        active: true,
        subject: 'usr-1',
        role: 'admin',
        groups: ['eng', 'ops'],
        grants: ['rsch:read'],
      }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
    });

    const presentResult = await authenticateApiKey(bearerRequest(centralKey), {
      service: 'rsch',
      afKeys: withRoleAndGroups,
    });
    expect(presentResult).toMatchObject({
      ok: true,
      authMethod: 'af_keys',
      subject: 'usr-1',
      role: 'admin',
      groups: ['eng', 'ops'],
      grants: ['rsch:read'],
    });

    const withoutRoleAndGroups = createAfKeysClient({
      url: 'https://keys.example.test',
      introspectToken: 't',
      fetch: (async () => new Response(JSON.stringify({
        active: true,
        subject: 'usr-2',
        grants: ['rsch:read'],
      }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
    });

    const absentResult = await authenticateApiKey(bearerRequest(centralKey), {
      service: 'rsch',
      afKeys: withoutRoleAndGroups,
    });
    expect(absentResult.ok).toBe(true);
    if (absentResult.ok) {
      expect(absentResult.role).toBeUndefined();
      expect(absentResult.groups).toBeUndefined();
      expect('role' in absentResult).toBe(false);
      expect('groups' in absentResult).toBe(false);
    }
  });

  it('exports sha256 and hmacSha256 from auth/index for use with apiKeys hashers', async () => {
    expect(indexSha256).toBe(sha256);
    expect(typeof indexHmacSha256).toBe('function');

    const peppered = indexHmacSha256('test-pepper');
    const plainKey = generateApiKey('rsch').key;
    const hmacKey = generateApiKey('rsch').key;
    const store = createInMemoryApiKeyStore([
      { id: 'k-sha', name: 'sha', keyHash: indexSha256(plainKey), keyPrefix: keyPrefix(plainKey) },
      { id: 'k-hmac', name: 'hmac', keyHash: peppered(hmacKey), keyPrefix: keyPrefix(hmacKey) },
    ]);

    const hashers = [indexSha256, peppered];
    const shaResult = await authenticateApiKey(bearerRequest(plainKey), { service: 'rsch', store, hashers });
    const hmacResult = await authenticateApiKey(bearerRequest(hmacKey), { service: 'rsch', store, hashers });
    expect(shaResult).toMatchObject({ ok: true, keyId: 'k-sha' });
    expect(hmacResult).toMatchObject({ ok: true, keyId: 'k-hmac' });
  });
});

describe('apiKeyAuthToMcp + guide isStillAllowed webhook revocation (F54)', () => {
  const cleanups: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await Promise.resolve(fn()).catch(() => {});
    }
  });

  it('stops delivering events to a webhook once the API key is revoked', async () => {
    const db = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' });
    cleanups.push(() => db.close());
    await runAdvisoryMigrations(db, { migrations: coreMigrations });
    const secrets = createSqlSecretStore(db, { key: randomBytes(32).toString('base64') });
    const webhookStore = createSqlWebhookSubscriptionStore({ client: db, secrets });

    const generated = generateApiKey('rsch');
    const keyRecord: ApiKeyRecord = recordFor(generated.key, {
      id: 'k-revokable',
      grants: ['events:read'],
    });
    const keyStore = createInMemoryApiKeyStore([keyRecord]);
    const isKeyActive = ({ keyId }: { tenantId: string; keyId: string }) =>
      keyId === keyRecord.id && !keyRecord.revokedAt;

    const eventStore: Array<{ id: string; tenantId: string; item: string }> = [];
    const delivered: Array<{ item: string }> = [];
    const pendingSecrets = new Set<string>();
    const secretsBySub = new Map<string, string[]>();
    const webhookSecrets: WebhookSecrets = {
      forSubscription: (id) => secretsBySub.get(id),
      pending: () => [...pendingSecrets],
    };

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        res.statusCode = 500;
        res.end();
        return;
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else if (v !== undefined) {
          headers.set(k, v);
        }
      }
      const request = new Request(`http://127.0.0.1:${addr.port}${req.url ?? '/'}`, {
        method: req.method ?? 'POST',
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : new Uint8Array(Buffer.concat(chunks)),
      });
      const verified = await verifyWebhookRequest(request, webhookSecrets);
      if (verified.kind === 'verification' || verified.kind === 'rejected') {
        res.statusCode = verified.response.status;
        verified.response.headers.forEach((v, k) => res.setHeader(k, v));
        res.end(Buffer.from(await verified.response.arrayBuffer()));
        return;
      }
      if (verified.kind === 'event') {
        delivered.push(verified.event.data as { item: string });
      }
      res.statusCode = 204;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind receiver');
    const receiverOrigin = `http://127.0.0.1:${addr.port}`;
    const receiverUrl = `${receiverOrigin}/webhook`;

    const orderEvent = defineMcpEvent({
      name: 'item.created',
      description: 'Item created',
      inputSchema: z.object({}).strict(),
      payloadSchema: z.object({ item: z.string() }).strict(),
      scopes: ['events:read'],
      check: (ctx: McpEventContext, _args, cursor) => {
        const tenantEvents = eventStore.filter((e) => e.tenantId === ctx.tenantId);
        const start = cursor === null ? tenantEvents.length : Number(cursor);
        const slice = tenantEvents.slice(start);
        return {
          events: slice.map((item) => ({ eventId: item.id, data: { item: item.item } })),
          cursor: String(start + slice.length),
        };
      },
    });

    const handler = createMcpHandler({
      name: 'api-key-webhook-test',
      version: '1.0.0',
      authenticate: async (request) => {
        const result = await authenticateApiKey(request, { service: 'rsch', store: keyStore });
        return apiKeyAuthToMcp(result);
      },
      tools: [],
      events: [orderEvent],
      eventOptions: {
        checkIntervalMs: 25,
        webhooks: {
          store: webhookStore,
          trustedOrigins: [receiverOrigin],
          isStillAllowed: async ({ tenantId, keyId }) => {
            if (!keyId) return false;
            return isKeyActive({ tenantId, keyId });
          },
        },
      },
    });

    const eventsExt = new EventsClientExtension({ pollIntervalFloorMs: 10 });
    const client = new ClientV2(
      { name: 'api-key-webhook-client', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' }, extensions: [eventsExt] },
    );
    const transport = new StreamableHTTPClientTransportV2(new URL('http://localhost/api/mcp'), {
      fetch: (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const headers = new Headers(req.headers);
        headers.set('authorization', `Bearer ${generated.key}`);
        return handler(new Request(req, { headers }));
      },
    });
    await client.connect(transport);
    cleanups.push(async () => {
      await transport.terminateSession?.().catch(() => {});
      await client.close();
    });

    const secret = generateWebhookSecret();
    pendingSecrets.add(secret);
    const sub = await client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'item.created',
          arguments: {},
          delivery: { mode: 'webhook', url: receiverUrl, secret },
        },
      } as never,
      z.object({ id: z.string() }).passthrough(),
    );
    pendingSecrets.delete(secret);
    secretsBySub.set(sub.id, [secret]);

    // Event 1 is delivered while key is active.
    eventStore.push({ id: 'ev-1', tenantId: 'default', item: 'one' });
    const deadline1 = Date.now() + 5_000;
    while (delivered.length < 1 && Date.now() < deadline1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(delivered).toEqual([{ item: 'one' }]);

    // Revoke the key; no further event should be delivered.
    keyRecord.revokedAt = new Date();
    eventStore.push({ id: 'ev-2', tenantId: 'default', item: 'two' });
    const deadline2 = Date.now() + 5_000;
    while ((await webhookStore.get(sub.id)) !== undefined && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(await webhookStore.get(sub.id)).toBeUndefined();
    await new Promise((r) => setTimeout(r, 100));
    expect(delivered).toEqual([{ item: 'one' }]);
  });
});

describe('authenticateApiKey — requiredScopes, extraLocalGrants, and mapResult', () => {
  it('rejects with 403 insufficient_scope when requiredScopes are missing, before rate-limit increment and touchLastUsed', async () => {
    const generated = generateApiKey('rsch');
    const touchLastUsed = vi.fn();
    const store: ApiKeyStore = {
      findByPrefix: () => [recordFor(generated.key, { grants: ['rsch:read'], rateLimitRpm: 1 })],
      touchLastUsed,
    };
    const limiter = new RateLimiter();
    const checkSpy = vi.spyOn(limiter, 'check');

    const denied = await authenticateApiKey(bearerRequest(generated.key), {
      service: 'rsch',
      store,
      rateLimiter: limiter,
      requiredScopes: ['rsch:read', 'rsch:write'],
    });
    expect(denied).toMatchObject({
      ok: false,
      status: 403,
      code: 'insufficient_scope',
      reason: 'insufficient_scope',
    });
    expect(checkSpy).not.toHaveBeenCalled();
    expect(touchLastUsed).not.toHaveBeenCalled();

    // Rate limit budget was not consumed by the 403 above, so a permitted request succeeds.
    const allowed = await authenticateApiKey(bearerRequest(generated.key), {
      service: 'rsch',
      store,
      rateLimiter: limiter,
      requiredScopes: ['rsch:read'],
    });
    expect(allowed.ok).toBe(true);
    expect(checkSpy).toHaveBeenCalledTimes(1);
    expect(touchLastUsed).toHaveBeenCalledTimes(1);
  });

  it('allows wildcard "*" grant to satisfy requiredScopes', async () => {
    const generated = generateApiKey('rsch');
    const store = createInMemoryApiKeyStore([recordFor(generated.key, { grants: ['*'] })]);

    const result = await authenticateApiKey(bearerRequest(generated.key), {
      service: 'rsch',
      store,
      requiredScopes: ['rsch:admin', 'rsch:write'],
    });
    expect(result.ok).toBe(true);
  });

  it('unions extraLocalGrants with central af-keys scopes and grants under grantMode: additive', async () => {
    const centralToken = 'af_live_centralextra123';
    const afKeys: AfKeysClient = {
      introspect: async () => ({
        status: 'active',
        active: true,
        subject: 'usr-1',
        grants: ['central:grant'],
        scopes: ['central:scope'],
      }),
    };
    const store = createInMemoryApiKeyStore([
      recordFor(centralToken, { id: 'k-local', grants: ['local:grant'] }),
    ]);

    const result = await authenticateApiKey(bearerRequest(centralToken), {
      service: 'rsch',
      store,
      afKeys,
      grantMode: 'additive',
      extraLocalGrants: async ({ token, central, localRecord }) => {
        expect(token).toBe(centralToken);
        expect(central?.subject).toBe('usr-1');
        expect(localRecord?.id).toBe('k-local');
        return ['extra:scope'];
      },
      requiredScopes: ['central:scope', 'local:grant', 'extra:scope'],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.grants.sort()).toEqual(['central:grant', 'extra:scope', 'local:grant']);
      expect(result.scopes.sort()).toEqual(['central:scope', 'extra:scope', 'local:grant']);
    }
  });

  it('unions extraLocalGrants with local record grants', async () => {
    const generated = generateApiKey('rsch');
    const store = createInMemoryApiKeyStore([recordFor(generated.key, { id: 'k-loc', grants: ['base:read'] })]);

    const result = await authenticateApiKey(bearerRequest(generated.key), {
      service: 'rsch',
      store,
      extraLocalGrants: ({ localRecord }) => (localRecord?.id === 'k-loc' ? ['extra:write'] : undefined),
      requiredScopes: ['base:read', 'extra:write'],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.grants.sort()).toEqual(['base:read', 'extra:write']);
      expect(result.scopes.sort()).toEqual(['base:read', 'extra:write']);
    }
  });

  it('uses a custom scopeMatcher function for requiredScopes', async () => {
    const generated = generateApiKey('rsch');
    const store = createInMemoryApiKeyStore([recordFor(generated.key, { grants: ['rsch:*'] })]);
    const scopeMatcher = vi.fn((granted: readonly string[], required: string) =>
      granted.includes('rsch:*') && required.startsWith('rsch:'),
    );
    const options = { service: 'rsch', store, scopeMatcher };

    const allowed = await authenticateApiKey(bearerRequest(generated.key), { ...options, requiredScopes: ['rsch:write'] });
    expect(allowed.ok).toBe(true);
    expect(scopeMatcher).toHaveBeenCalledWith(['rsch:*'], 'rsch:write');

    const denied = await authenticateApiKey(bearerRequest(generated.key), { ...options, requiredScopes: ['mmry:write'] });
    expect(denied).toMatchObject({ ok: false, status: 403, code: 'insufficient_scope' });
  });

  it('applies McpScopeMatcherOptions aliases to requiredScopes for local and af_live_* keys', async () => {
    const generated = generateApiKey('rsch');
    const centralToken = 'af_live_centralalias123';
    const afKeys: AfKeysClient = {
      introspect: async () => ({ status: 'active', active: true, subject: 'usr-1', scopes: ['editor'] }),
    };
    const options = {
      service: 'rsch',
      store: createInMemoryApiKeyStore([recordFor(generated.key, { grants: ['editor'] })]),
      afKeys,
      scopeMatcher: { aliases: { editor: ['rsch:write'] } },
    };

    for (const token of [generated.key, centralToken]) {
      const allowed = await authenticateApiKey(bearerRequest(token), { ...options, requiredScopes: ['rsch:write'] });
      expect(allowed.ok).toBe(true);
      const denied = await authenticateApiKey(bearerRequest(token), { ...options, requiredScopes: ['rsch:delete'] });
      expect(denied).toMatchObject({ ok: false, status: 403, code: 'insufficient_scope' });
    }
  });

  it('matches requiredScopes exactly or by admin super-scope when scopeMatcher is omitted', async () => {
    const generated = generateApiKey('rsch');
    const options = {
      service: 'rsch',
      store: createInMemoryApiKeyStore([recordFor(generated.key, { grants: ['rsch:*'] })]),
    };

    const exact = await authenticateApiKey(bearerRequest(generated.key), { ...options, requiredScopes: ['rsch:*'] });
    expect(exact.ok).toBe(true);
    const denied = await authenticateApiKey(bearerRequest(generated.key), { ...options, requiredScopes: ['rsch:write'] });
    expect(denied).toMatchObject({ ok: false, status: 403, code: 'insufficient_scope' });
  });

  it('calls mapResult before returning an ok result to transform key/actor/roles', async () => {
    const generated = generateApiKey('rsch');
    const store = createInMemoryApiKeyStore([recordFor(generated.key, { id: 'k-map', subject: 'raw-user', grants: ['reader'] })]);

    const localMapped = await authenticateApiKey(bearerRequest(generated.key), {
      service: 'rsch',
      store,
      mapResult: async (result, context) => ({
        ...result,
        keyId: `mapped-${context.localRecord?.id}`,
        subject: 'actor-42',
        role: 'editor',
        groups: ['team-a'],
      }),
    });

    expect(localMapped).toMatchObject({
      ok: true,
      keyId: 'mapped-k-map',
      subject: 'actor-42',
      role: 'editor',
      groups: ['team-a'],
    });

    const centralToken = 'af_live_centralmap123';
    const afKeys: AfKeysClient = {
      introspect: async () => ({
        status: 'active',
        active: true,
        keyId: 'ck-1',
        subject: 'central-user',
        role: 'viewer',
        grants: ['rsch:read'],
        scopes: ['rsch:read'],
      }),
    };

    const centralMapped = await authenticateApiKey(bearerRequest(centralToken), {
      service: 'rsch',
      afKeys,
      mapResult: (result, context) => ({
        ...result,
        subject: `${context.central?.subject}-mapped`,
        role: 'admin',
      }),
    });

    expect(centralMapped).toMatchObject({
      ok: true,
      keyId: 'ck-1',
      subject: 'central-user-mapped',
      role: 'admin',
    });
  });
});

