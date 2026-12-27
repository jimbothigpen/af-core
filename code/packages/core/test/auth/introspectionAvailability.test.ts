/**
 * af-task f0242874: an unavailable or slow af-keys introspector must never be
 * reported as an inactive key (401). Introspection is tri-state:
 * active / inactive / unavailable. Unavailable stays fail-closed but maps to
 * 503 + Retry-After (or 429 for the client throttle) at the service layer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TO_ISO_STRING_SHAPE,
  DEFAULT_INTROSPECTION_STALE_IF_ERROR_MS,
  MAX_INTROSPECTION_STALENESS_MS,
  afKeysIntrospectionFailure,
  apiKeyAuthHeaders,
  apiKeyAuthToMcp,
  authenticateApiKey,
  createAfKeysClient,
  createInMemoryApiKeyStore,
  hashApiKey,
  keyPrefix,
  type AfKeysClientOptions,
  type AfKeysIntrospection,
} from '../../src/auth/apiKeys.js';

const KEY = 'af_live_abc12345'; // af-verify-scrub-ignore

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

type Step = Response | Error | 'hang' | (() => Response | Promise<Response>);

/** Scripted fetch: each call consumes the next step; the last step repeats. */
function scriptedFetch(steps: Step[]) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = ((input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)] as Step;
    if (step === 'hang') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError')));
      });
    }
    if (step instanceof Error) return Promise.reject(step);
    if (typeof step === 'function') return Promise.resolve(step());
    return Promise.resolve(step.clone());
  }) as typeof fetch;
  return { impl, calls };
}

function makeClient(fetchImpl: typeof fetch, extra: Partial<AfKeysClientOptions> = {}) {
  const sleeps: number[] = [];
  const client = createAfKeysClient({
    url: 'https://keys.example.test',
    introspectToken: 't',
    fetch: fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    ...extra,
  });
  return { client, sleeps };
}

function bearer(token: string): Request {
  return new Request('https://app.example.test/api/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}` } });
}

describe('createAfKeysClient tri-state introspection (f0242874)', () => {
  it('reports a definitive active answer as status active', async () => {
    const { impl, calls } = scriptedFetch([json({ active: true, grants: ['x'] })]);
    const { client } = makeClient(impl);
    const result = await client.introspect(KEY, { now: 0 });
    expect(result).toMatchObject({ status: 'active', active: true });
    expect(calls).toHaveLength(1);
  });

  it('reports a definitive inactive answer as status inactive without retrying', async () => {
    const { impl, calls } = scriptedFetch([json({ active: false })]);
    const { client, sleeps } = makeClient(impl);
    const result = await client.introspect(KEY, { now: 0 });
    expect(result).toMatchObject({ status: 'inactive', active: false });
    expect(result.unavailable).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
  });

  it('reports a kill-switch answer as inactive with killSwitch', async () => {
    const { impl } = scriptedFetch([json({ active: true, disabled: true })]);
    const { client } = makeClient(impl);
    expect(await client.introspect(KEY, { now: 0 })).toMatchObject({ status: 'inactive', active: false, killSwitch: true });
  });

  it('maps a timeout to unavailable(timeout) after one retry, never inactive', async () => {
    const { impl, calls } = scriptedFetch(['hang']);
    const { client, sleeps } = makeClient(impl, { timeoutMs: 10 });
    const result = await client.introspect(KEY, { now: 0 });
    expect(result.status).toBe('unavailable');
    expect(result.active).toBe(false);
    expect(result.unavailable?.reason).toBe('timeout');
    expect(result.unavailable?.retryAfter).toBeGreaterThanOrEqual(1);
    expect(calls).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
  });

  it('maps a network error to unavailable(network) after one retry', async () => {
    const { impl, calls } = scriptedFetch([new TypeError('fetch failed')]);
    const { client } = makeClient(impl);
    const result = await client.introspect(KEY, { now: 0 });
    expect(result).toMatchObject({ status: 'unavailable', active: false });
    expect(result.unavailable?.reason).toBe('network');
    expect(calls).toHaveLength(2);
  });

  it('maps a 5xx to unavailable(upstream_status) after one retry', async () => {
    const { impl, calls } = scriptedFetch([json({ error: 'boom' }, 503)]);
    const { client } = makeClient(impl);
    const result = await client.introspect(KEY, { now: 0 });
    expect(result.status).toBe('unavailable');
    expect(result.unavailable).toMatchObject({ reason: 'upstream_status', upstreamStatus: 503 });
    expect(calls).toHaveLength(2);
  });

  it('maps an upstream 429 to unavailable(upstream_throttled) honoring Retry-After', async () => {
    const { impl, calls } = scriptedFetch([json({ error: 'slow down' }, 429, { 'retry-after': '7' })]);
    const { client } = makeClient(impl);
    const result = await client.introspect(KEY, { now: 0 });
    expect(result.status).toBe('unavailable');
    expect(result.unavailable).toMatchObject({ reason: 'upstream_throttled', upstreamStatus: 429, retryAfter: 7 });
    expect(calls).toHaveLength(2);
  });

  it('does not retry a non-retryable upstream 4xx and reports unavailable', async () => {
    const { impl, calls } = scriptedFetch([json({ error: 'bad request' }, 400)]);
    const { client, sleeps } = makeClient(impl);
    const result = await client.introspect(KEY, { now: 0 });
    expect(result.status).toBe('unavailable');
    expect(result.unavailable).toMatchObject({ reason: 'upstream_status', upstreamStatus: 400 });
    expect(calls).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
  });

  it('maps an unparseable 200 body to unavailable(invalid_response)', async () => {
    const { impl } = scriptedFetch([() => new Response('<html>proxy</html>', { status: 200 })]);
    const { client } = makeClient(impl);
    const result = await client.introspect(KEY, { now: 0 });
    expect(result.status).toBe('unavailable');
    expect(result.unavailable?.reason).toBe('invalid_response');
  });

  it('retries once with bounded jitter and returns the recovered answer', async () => {
    const { impl, calls } = scriptedFetch([json({}, 502), json({ active: true })]);
    const { client, sleeps } = makeClient(impl);
    const result = await client.introspect(KEY, { now: 0 });
    expect(result).toMatchObject({ status: 'active', active: true });
    expect(calls).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(50);
    expect(sleeps[0]).toBeLessThanOrEqual(250);
  });

  it('uses the random source for jitter within the configured range', async () => {
    const { impl } = scriptedFetch([json({}, 500), json({ active: true })]);
    const low = makeClient(impl, { random: () => 0 });
    await low.client.introspect(KEY, { now: 0 });
    const high = makeClient(scriptedFetch([json({}, 500), json({ active: true })]).impl, { random: () => 0.999999 });
    await high.client.introspect(KEY, { now: 0 });
    expect(low.sleeps[0]).toBe(50);
    expect(high.sleeps[0]).toBeLessThanOrEqual(250);
    expect(high.sleeps[0]).toBeGreaterThan(240);
  });

  it('reports the client throttle as unavailable(throttled) with Retry-After, never inactive', async () => {
    const { impl, calls } = scriptedFetch([json({ active: false })]);
    const { client } = makeClient(impl, { introspectionRpm: 1 });
    await client.introspect('af_live_unknown1', { now: 0 }); // af-verify-scrub-ignore
    const result = await client.introspect('af_live_unknown1', { now: 1_000 }); // af-verify-scrub-ignore
    expect(result.status).toBe('unavailable');
    expect(result.active).toBe(false);
    expect(result.throttled).toBe(true);
    expect(result.unavailable?.reason).toBe('throttled');
    expect(result.unavailable?.retryAfter).toBe(59);
    expect(calls).toHaveLength(1);
  });

  it('coalesces concurrent cache misses for one key into a single upstream call', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { impl, calls } = scriptedFetch([
      async () => {
        await gate;
        return json({ active: true });
      },
    ]);
    const { client } = makeClient(impl, { introspectionRpm: 1 });
    const pending = Array.from({ length: 20 }, () => client.introspect(KEY, { now: 0 }));
    release();
    const results = await Promise.all(pending);
    expect(calls).toHaveLength(1);
    for (const result of results) expect(result).toMatchObject({ status: 'active', active: true });
  });

  it('does not coalesce calls for different services of the same key', async () => {
    const { impl, calls } = scriptedFetch([json({ active: true })]);
    const { client } = makeClient(impl);
    await Promise.all([client.introspect(KEY, { now: 0, service: 'a' }), client.introspect(KEY, { now: 0, service: 'b' })]);
    expect(calls).toHaveLength(2);
  });

  it('never caches an unavailable answer', async () => {
    const { impl, calls } = scriptedFetch([new TypeError('down'), new TypeError('down'), json({ active: true })]);
    const { client } = makeClient(impl, { staleIfErrorMs: 0 });
    expect((await client.introspect(KEY, { now: 0 })).status).toBe('unavailable');
    expect((await client.introspect(KEY, { now: 1 })).status).toBe('active');
    expect(calls).toHaveLength(3);
  });
});

describe('introspect endpoint auth failure (f0242874 coordinator condition 4)', () => {
  const SECRET = 'introspect-secret-value-do-not-log';

  for (const status of [401, 403]) {
    it(`maps HTTP ${status} from the introspect endpoint to unavailable(introspect_auth_failed), no retry, loud log without secrets`, async () => {
      const { impl, calls } = scriptedFetch([json({ error: 'unauthorized' }, status)]);
      const warnings: string[] = [];
      const { client, sleeps } = makeClient(impl, { introspectToken: SECRET, warn: (message) => warnings.push(message) });
      const result = await client.introspect(KEY, { now: 0 });
      expect(result.status).toBe('unavailable');
      expect(result.active).toBe(false);
      expect(result.unavailable).toMatchObject({ reason: 'introspect_auth_failed', upstreamStatus: status });
      expect(calls).toHaveLength(1);
      expect(sleeps).toHaveLength(0);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('AF_KEYS_INTROSPECT_TOKEN');
      expect(warnings[0]).toContain(String(status));
      expect(warnings.join('\n')).not.toContain(SECRET);
      expect(warnings.join('\n')).not.toContain(KEY);
    });
  }

  it('rate-limits the introspect-auth warning to once per minute', async () => {
    const warnings: string[] = [];
    const { client } = makeClient(scriptedFetch([json({}, 401)]).impl, { warn: (message) => warnings.push(message) });
    await client.introspect('af_live_one', { now: 0 });
    await client.introspect('af_live_two', { now: 30_000 });
    expect(warnings).toHaveLength(1);
    await client.introspect('af_live_three', { now: 60_000 });
    expect(warnings).toHaveLength(2);
  });

  it('answers 503 at the service layer for an introspect auth failure', async () => {
    const { client } = makeClient(scriptedFetch([json({}, 401)]).impl, { warn: () => undefined });
    const result = await authenticateApiKey(bearer(KEY), { service: 'svc', afKeys: client });
    expect(result).toMatchObject({ ok: false, status: 503, code: 'introspection_unavailable' });
  });
});

describe('revocation bound during an af-keys outage (f0242874 coordinator condition 2)', () => {
  it('caps ttl + stale at the 60s T3 worst-case bound', () => {
    expect(MAX_INTROSPECTION_STALENESS_MS).toBe(60_000);
  });

  it('with defaults, refuses a key revoked during an outage no later than 60s after the last successful introspection', async () => {
    // t=0 active; af-keys then goes down and the key is revoked meanwhile.
    const { impl } = scriptedFetch([json({ active: true }), new TypeError('down')]);
    const { client } = makeClient(impl);
    expect((await client.introspect(KEY, { now: 0 })).status).toBe('active');
    expect((await client.introspect(KEY, { now: 59_999 })).status).toBe('active');
    const atBound = await client.introspect(KEY, { now: 60_000 });
    expect(atBound.status).toBe('unavailable');
    expect(atBound.active).toBe(false);
  });

  it('refuses a key revoked during an outage as soon as af-keys answers again', async () => {
    const { impl } = scriptedFetch([json({ active: true }), new TypeError('down'), new TypeError('down'), json({ active: false, revoked: true })]);
    const { client } = makeClient(impl);
    await client.introspect(KEY, { now: 0 });
    expect((await client.introspect(KEY, { now: 31_000 })).stale).toBe(true);
    const recovered = await client.introspect(KEY, { now: 31_500 });
    expect(recovered).toMatchObject({ status: 'inactive', active: false });
  });

  it('measures staleness from the last successful introspection, not from the last stale serve', async () => {
    const { impl } = scriptedFetch([json({ active: true }), new TypeError('down')]);
    const { client } = makeClient(impl);
    await client.introspect(KEY, { now: 0 });
    for (const now of [30_001, 40_000, 50_000, 59_000]) {
      expect((await client.introspect(KEY, { now })).stale).toBe(true);
    }
    expect((await client.introspect(KEY, { now: 60_000 })).status).toBe('unavailable');
  });

  it('clamps staleIfErrorMs so a larger ttl cannot exceed the 60s bound', async () => {
    const { impl } = scriptedFetch([json({ active: true }), new TypeError('down')]);
    const { client } = makeClient(impl, { ttlMs: 50_000, staleIfErrorMs: 30_000 });
    await client.introspect(KEY, { now: 0 });
    expect((await client.introspect(KEY, { now: 59_999 })).stale).toBe(true);
    expect((await client.introspect(KEY, { now: 60_000 })).status).toBe('unavailable');
  });
});

describe('review blocker: ttlMs above the 60s bound (f0242874 review of e25663f)', () => {
  it('clamps the fresh ttl to 60s so a key revoked at t=0 is refused at t=60_000 while af-keys is reachable', async () => {
    const { impl, calls } = scriptedFetch([json({ active: true }), json({ active: false, revoked: true })]);
    const { client } = makeClient(impl, { ttlMs: 120_000, warn: () => undefined });
    expect((await client.introspect(KEY, { now: 0 })).status).toBe('active');
    expect((await client.introspect(KEY, { now: 59_999 })).status).toBe('active');
    expect(calls).toHaveLength(1);
    const refused = await client.introspect(KEY, { now: 60_000 });
    expect(refused).toMatchObject({ status: 'inactive', active: false });
    expect(calls).toHaveLength(2);
    expect((await client.introspect(KEY, { now: 100_000 })).active).toBe(false);
  });

  it('serves no stale answer when the clamped ttl already uses the whole 60s bound', async () => {
    const { impl } = scriptedFetch([json({ active: true }), new TypeError('down')]);
    const { client } = makeClient(impl, { ttlMs: 120_000, staleIfErrorMs: 30_000, warn: () => undefined });
    await client.introspect(KEY, { now: 0 });
    expect((await client.introspect(KEY, { now: 60_000 })).status).toBe('unavailable');
  });

  it('warns once at construction when a configured ttlMs is reduced, without secrets', () => {
    const warnings: string[] = [];
    makeClient(scriptedFetch([json({ active: true })]).impl, {
      ttlMs: 120_000,
      introspectToken: 'introspect-secret-value-do-not-log',
      warn: (message) => warnings.push(message),
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ttlMs');
    expect(warnings[0]).toContain('60000');
    expect(warnings[0]).not.toContain('introspect-secret-value-do-not-log');
    const quiet: string[] = [];
    makeClient(scriptedFetch([json({ active: true })]).impl, { ttlMs: 60_000, warn: (message) => quiet.push(message) });
    expect(quiet).toHaveLength(0);
  });
});

describe('review fix: unparseable expiresAt (f0242874 review of e25663f)', () => {
  it('does not serve a stale answer whose expiresAt cannot be parsed (fail closed)', async () => {
    const { impl } = scriptedFetch([json({ active: true, expires_at: 'not-a-date' }), new TypeError('down')]);
    const { client } = makeClient(impl, { ttlMs: 1_000, staleIfErrorMs: 5_000 });
    // Since the 63b5db7 review, the fresh answer itself is denied (invalid_expiry).
    expect((await client.introspect(KEY, { now: 0 })).active).toBe(false);
    const result = await client.introspect(KEY, { now: 1_500 });
    expect(result.status).toBe('unavailable');
    expect(result.active).toBe(false);
  });
});

describe('review blocker: non-finite and non-number options (f0242874 review of 3db45dd)', () => {
  const SECRET = 'introspect-secret-value-do-not-log';

  /** Active at 0, af-keys down afterwards; returns what is served at `at`. */
  async function servedDuringOutage(extra: Record<string, unknown>, at: number) {
    const warnings: string[] = [];
    const { impl } = scriptedFetch([json({ active: true }), new TypeError('down')]);
    const { client } = makeClient(impl, {
      introspectToken: SECRET,
      warn: (message) => warnings.push(message),
      ...(extra as Partial<AfKeysClientOptions>),
    });
    await client.introspect(KEY, { now: 0 });
    return { result: await client.introspect(KEY, { now: at }), warnings };
  }

  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['NaN ttlMs', { ttlMs: Number.NaN }, 'ttlMs'],
    ['NaN staleIfErrorMs', { staleIfErrorMs: Number.NaN }, 'staleIfErrorMs'],
    ['NaN staleIfErrorMs with ttlMs 120000', { ttlMs: 120_000, staleIfErrorMs: Number.NaN }, 'staleIfErrorMs'],
    ['string ttlMs', { ttlMs: '120000' }, 'ttlMs'],
    ['string staleIfErrorMs', { staleIfErrorMs: '30000' }, 'staleIfErrorMs'],
    ['null staleIfErrorMs', { staleIfErrorMs: null }, 'staleIfErrorMs'],
  ];

  for (const [label, extra, option] of cases) {
    it(`${label}: serves no active answer at or after 60s during an outage and warns naming ${option}`, async () => {
      for (const at of [60_000, 200_000]) {
        const { result, warnings } = await servedDuringOutage(extra, at);
        expect(result.active).toBe(false);
        expect(result.status).toBe('unavailable');
        expect(warnings.some((message) => message.includes(option))).toBe(true);
        expect(warnings.join('\n')).not.toContain(SECRET);
      }
    });
  }

  it('NaN staleIfErrorMs falls back to 0 (no stale answers at all)', async () => {
    const { result } = await servedDuringOutage({ staleIfErrorMs: Number.NaN, ttlMs: 1_000 }, 1_001);
    expect(result.status).toBe('unavailable');
  });

  it('NaN ttlMs falls back to the 30s default', async () => {
    const { impl, calls } = scriptedFetch([json({ active: true })]);
    const { client } = makeClient(impl, { ttlMs: Number.NaN, warn: () => undefined });
    await client.introspect(KEY, { now: 0 });
    await client.introspect(KEY, { now: 29_999 });
    expect(calls).toHaveLength(1);
    await client.introspect(KEY, { now: 30_000 });
    expect(calls).toHaveLength(2);
  });

  it('undefined options use defaults without warnings', async () => {
    const warnings: string[] = [];
    makeClient(scriptedFetch([json({ active: true })]).impl, {
      ttlMs: undefined,
      staleIfErrorMs: undefined,
      negativeTtlMs: undefined,
      timeoutMs: undefined,
      maxRetries: undefined,
      introspectionRpm: undefined,
      maxEntries: undefined,
      warn: (message) => warnings.push(message),
    });
    expect(warnings).toHaveLength(0);
  });

  it('normalizes NaN negativeTtlMs, timeoutMs, maxRetries, introspectionRpm, maxEntries and retryJitterMs with warnings', async () => {
    const warnings: string[] = [];
    const { impl, calls } = scriptedFetch([json({}, 503), json({ active: false })]);
    const { client, sleeps } = makeClient(impl, {
      negativeTtlMs: Number.NaN,
      timeoutMs: Number.NaN,
      maxRetries: Number.NaN,
      introspectionRpm: Number.NaN,
      maxEntries: Number.NaN,
      retryJitterMs: [Number.NaN, Number.NaN],
      warn: (message) => warnings.push(message),
    });
    for (const option of ['negativeTtlMs', 'timeoutMs', 'maxRetries', 'introspectionRpm', 'maxEntries', 'retryJitterMs']) {
      expect(warnings.some((message) => message.includes(option))).toBe(true);
    }
    const result = await client.introspect(KEY, { now: 0 });
    // maxRetries -> default 1, jitter -> default range, negative cache -> default 0.
    expect(calls).toHaveLength(2);
    expect(result.status).toBe('inactive');
    expect(sleeps[0]).toBeGreaterThanOrEqual(50);
    expect(sleeps[0]).toBeLessThanOrEqual(250);
    await client.introspect(KEY, { now: 1 });
    expect(calls).toHaveLength(3);
  });

  it('bounds the cache when maxEntries is NaN', async () => {
    const { impl, calls } = scriptedFetch([json({ active: true })]);
    const { client } = makeClient(impl, { maxEntries: Number.NaN, warn: () => undefined });
    for (let index = 0; index < 1_001; index += 1) await client.introspect(`af_live_k${index}`, { now: 0 });
    await client.introspect('af_live_k0', { now: 1 });
    expect(calls).toHaveLength(1_002);
  });

  it('treats a non-finite per-call now as the current time and never serves stale forever', async () => {
    const { impl } = scriptedFetch([json({ active: true }), new TypeError('down')]);
    const { client } = makeClient(impl);
    await client.introspect(KEY, { now: 0 });
    const result = await client.introspect(KEY, { now: Number.NaN });
    expect(result.status).toBe('unavailable');
  });
});

describe('review major: malformed expires_at (f0242874 review of 3db45dd)', () => {
  const malformed: Array<[string, unknown]> = [
    ['numeric', 40_000],
    ['boolean', true],
    ['object', { at: '2027-01-01T00:00:00Z' }],
    ['number-like string', '40000'],
    ['date-only string', '2099-01-01'],
    ['empty string', ''],
  ];

  for (const [label, value] of malformed) {
    it(`never serves stale for a ${label} expires_at`, async () => {
      const { impl } = scriptedFetch([json({ active: true, expires_at: value }), new TypeError('down')]);
      const { client } = makeClient(impl, { ttlMs: 1_000, staleIfErrorMs: 30_000 });
      // Since the 63b5db7 review, the fresh answer itself is denied (invalid_expiry).
      expect((await client.introspect(KEY, { now: 0 })).active).toBe(false);
      const result = await client.introspect(KEY, { now: 1_500 });
      expect(result.status).toBe('unavailable');
      expect(result.active).toBe(false);
    });
  }

  for (const [label, body] of [
    ['null', { active: true, expires_at: null }],
    ['absent', { active: true }],
  ] as const) {
    it(`treats a ${label} expires_at as no expiry and still serves bounded stale`, async () => {
      const { impl } = scriptedFetch([json(body), new TypeError('down')]);
      const { client } = makeClient(impl, { ttlMs: 1_000, staleIfErrorMs: 30_000 });
      await client.introspect(KEY, { now: 0 });
      expect((await client.introspect(KEY, { now: 1_500 })).stale).toBe(true);
    });
  }

  it('serves stale for a valid ISO-8601 expires_at until that instant', async () => {
    const { impl } = scriptedFetch([json({ active: true, expires_at: new Date(5_000).toISOString() }), new TypeError('down')]);
    const { client } = makeClient(impl, { ttlMs: 1_000, staleIfErrorMs: 30_000 });
    await client.introspect(KEY, { now: 0 });
    expect((await client.introspect(KEY, { now: 4_999 })).stale).toBe(true);
    expect((await client.introspect(KEY, { now: 5_000 })).status).toBe('unavailable');
  });

  it('does not expose a non-string expires_at as expiresAt', async () => {
    const { client } = makeClient(scriptedFetch([json({ active: true, expires_at: 40_000 })]).impl);
    expect((await client.introspect(KEY, { now: 0 })).expiresAt).toBeUndefined();
  });
});

describe('review blocker: expires_at enforced on fresh answers and cache hits (f0242874 review of 63b5db7)', () => {
  const invalid: Array<[string, unknown]> = [
    ['malformed string', 'not-a-date'],
    ['number-like string', '40000'],
    ['number', 40_000],
    ['boolean', true],
    ['object', { at: '2099-01-01T00:00:00Z' }],
    ['empty string', ''],
  ];

  it('refuses an active answer whose ISO expires_at is already past (inactive, expired)', async () => {
    const { impl } = scriptedFetch([json({ active: true, expires_at: new Date(1_000).toISOString() })]);
    const { client } = makeClient(impl);
    const result = await client.introspect(KEY, { now: 2_000 });
    expect(result).toMatchObject({ status: 'inactive', active: false, inactiveReason: 'expired' });
    const auth = await authenticateApiKey(bearer(KEY), { service: 'svc', afKeys: client });
    expect(auth).toMatchObject({ ok: false, status: 401 });
  });

  it('refuses an active answer expiring exactly now (expiry is inclusive)', async () => {
    const { client } = makeClient(scriptedFetch([json({ active: true, expires_at: new Date(2_000).toISOString() })]).impl);
    expect((await client.introspect(KEY, { now: 2_000 })).active).toBe(false);
  });

  for (const [label, value] of invalid) {
    it(`fails closed on a ${label} expires_at (inactive, invalid_expiry)`, async () => {
      const { client } = makeClient(scriptedFetch([json({ active: true, expires_at: value })]).impl);
      const result = await client.introspect(KEY, { now: 0 });
      expect(result).toMatchObject({ status: 'inactive', active: false, inactiveReason: 'invalid_expiry' });
      expect(result.expiresAt).toBeUndefined();
      const auth = await authenticateApiKey(bearer(KEY), { service: 'svc', afKeys: client });
      expect(auth.ok).toBe(false);
    });
  }

  it('stops serving a cached active answer once expires_at passes inside the cache window', async () => {
    const expiry = new Date(10_000).toISOString();
    const { impl } = scriptedFetch([json({ active: true, expires_at: expiry })]);
    const { client } = makeClient(impl, { ttlMs: 30_000 });
    expect((await client.introspect(KEY, { now: 0 })).status).toBe('active');
    expect((await client.introspect(KEY, { now: 9_999 })).status).toBe('active');
    const after = await client.introspect(KEY, { now: 10_000 });
    expect(after.active).toBe(false);
    expect(after.status).not.toBe('active');
  });

  it('caps a cache entry at the key expiry so no stale answer outlives it either', async () => {
    const { impl } = scriptedFetch([json({ active: true, expires_at: new Date(10_000).toISOString() }), new TypeError('down')]);
    const { client } = makeClient(impl, { ttlMs: 30_000, staleIfErrorMs: 30_000 });
    await client.introspect(KEY, { now: 0 });
    expect((await client.introspect(KEY, { now: 10_000 })).active).toBe(false);
    expect((await client.introspect(KEY, { now: 40_000 })).active).toBe(false);
  });

  for (const [label, body] of [
    ['null', { active: true, expires_at: null }],
    ['absent', { active: true }],
  ] as const) {
    it(`a ${label} expires_at still authorizes (no expiry)`, async () => {
      const { client } = makeClient(scriptedFetch([json(body)]).impl);
      expect((await client.introspect(KEY, { now: 0 })).status).toBe('active');
      const auth = await authenticateApiKey(bearer(KEY), { service: 'svc', afKeys: client });
      expect(auth.ok).toBe(true);
    });
  }

  it('maps expired and invalid_expiry answers to distinct 401 codes', () => {
    expect(afKeysIntrospectionFailure({ status: 'inactive', active: false, inactiveReason: 'expired' })).toMatchObject({ status: 401, code: 'expired' });
    expect(afKeysIntrospectionFailure({ status: 'inactive', active: false, inactiveReason: 'invalid_expiry' })).toMatchObject({ status: 401, code: 'invalid_expiry' });
  });
});

describe('review major: surviving mutants (f0242874 review of 63b5db7)', () => {
  it('caps maxRetries at 3 (M8)', async () => {
    const { impl, calls } = scriptedFetch([json({}, 503)]);
    const { client, sleeps } = makeClient(impl, { maxRetries: 10 });
    await client.introspect(KEY, { now: 0 });
    expect(calls).toHaveLength(4);
    expect(sleeps).toHaveLength(3);
  });

  it('replaces timeoutMs Infinity with the default so requests still work (M12)', async () => {
    const warnings: string[] = [];
    const { impl, calls } = scriptedFetch([json({ active: true })]);
    const { client } = makeClient(impl, { timeoutMs: Number.POSITIVE_INFINITY, warn: (message) => warnings.push(message) });
    expect((await client.introspect(KEY, { now: 0 })).status).toBe('active');
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(warnings.some((message) => message.includes('timeoutMs'))).toBe(true);
  });

  it('clamps negativeTtlMs to 60s (M14)', async () => {
    const { impl, calls } = scriptedFetch([json({ active: false })]);
    const { client } = makeClient(impl, { negativeTtlMs: 120_000 });
    await client.introspect(KEY, { now: 0 });
    await client.introspect(KEY, { now: 59_999 });
    expect(calls).toHaveLength(1);
    await client.introspect(KEY, { now: 60_000 });
    expect(calls).toHaveLength(2);
  });

  it('uses the real clock for a NaN per-call now, so a fresh entry is still a cache hit (M10)', async () => {
    const { impl, calls } = scriptedFetch([json({ active: true })]);
    const { client } = makeClient(impl);
    await client.introspect(KEY);
    expect((await client.introspect(KEY, { now: Number.NaN })).status).toBe('active');
    expect(calls).toHaveLength(1);
  });
});

describe('review blocker: expiry checked with the post-fetch clock (f0242874 review of 8498e92)', () => {
  // Times are offsets from the real clock so that, without clock support, the
  // client's Date.now() reading lands before the injected mid-flight time.
  const base = Date.now() + 60_000;
  const iso = (offset: number) => new Date(base + offset).toISOString();

  it('denies a key whose expires_at passes during a slow fetch', async () => {
    let t = base;
    const { impl } = scriptedFetch([
      () => {
        t = base + 400;
        return json({ active: true, expires_at: iso(150) });
      },
    ]);
    const { client } = makeClient(impl, { clock: () => t });
    const result = await client.introspect(KEY);
    expect(result).toMatchObject({ status: 'inactive', active: false, inactiveReason: 'expired' });
    t = base;
    const auth = await authenticateApiKey(bearer(KEY), { service: 'svc', afKeys: client });
    expect(auth.ok).toBe(false);
  });

  it('still authorizes a valid key after a slow fetch', async () => {
    let t = base;
    const { impl } = scriptedFetch([
      () => {
        t = base + 400;
        return json({ active: true, expires_at: iso(10_000) });
      },
    ]);
    const { client } = makeClient(impl, { clock: () => t });
    expect((await client.introspect(KEY)).status).toBe('active');
  });

  it('denies a joiner arriving after expiry while the first caller keeps its computed result', async () => {
    let t = base;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { impl, calls } = scriptedFetch([
      async () => {
        await gate;
        t = base + 100;
        return json({ active: true, expires_at: iso(150) });
      },
    ]);
    const { client } = makeClient(impl, { clock: () => t });
    const first = client.introspect(KEY);
    const joiner = client.introspect(KEY, { now: base + 250 });
    release();
    expect(await first).toMatchObject({ status: 'active', active: true });
    expect(await joiner).toMatchObject({ status: 'inactive', active: false, inactiveReason: 'expired' });
    expect(calls).toHaveLength(1);
  });

  it('a joiner before expiry gets the shared active result', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { impl, calls } = scriptedFetch([
      async () => {
        await gate;
        return json({ active: true, expires_at: iso(10_000) });
      },
    ]);
    const { client } = makeClient(impl, { clock: () => base + 100 });
    const first = client.introspect(KEY);
    const joiner = client.introspect(KEY, { now: base + 200 });
    release();
    expect((await first).status).toBe('active');
    expect((await joiner).status).toBe('active');
    expect(calls).toHaveLength(1);
  });

  it('checks stale eligibility with the post-fetch clock', async () => {
    let t = base;
    const { impl } = scriptedFetch([
      json({ active: true, expires_at: iso(5_000) }),
      () => {
        t = base + 6_000;
        throw new TypeError('down');
      },
    ]);
    const { client } = makeClient(impl, { clock: () => t, ttlMs: 1_000, staleIfErrorMs: 30_000, maxRetries: 0 });
    await client.introspect(KEY);
    t = base + 2_000;
    const result = await client.introspect(KEY);
    expect(result.active).toBe(false);
  });

  it('does not cache an answer that is already past its TTL when the fetch completes', async () => {
    let t = base;
    const { impl, calls } = scriptedFetch([
      () => {
        t = base + 2_000;
        return json({ active: true });
      },
    ]);
    const { client } = makeClient(impl, { clock: () => t, ttlMs: 1_000 });
    expect((await client.introspect(KEY)).status).toBe('active');
    await client.introspect(KEY);
    expect(calls).toHaveLength(2);
  });
});

describe('mutant guard: no cache entry when the TTL ended during the fetch (f0242874)', () => {
  it('offers no stale copy of an answer whose fresh window was over when its fetch completed', async () => {
    let t = 0;
    const { impl } = scriptedFetch([
      () => {
        t = 2_000;
        return json({ active: true });
      },
      new TypeError('down'),
    ]);
    const { client } = makeClient(impl, { clock: () => t, ttlMs: 1_000, staleIfErrorMs: 30_000, maxRetries: 0 });
    expect((await client.introspect(KEY)).status).toBe('active');
    t = 3_000;
    expect((await client.introspect(KEY)).status).toBe('unavailable');
  });
});

describe('review minors (f0242874 review of 8498e92)', () => {
  it('caps a huge timeoutMs at 30s so requests still work, with a warning', async () => {
    const warnings: string[] = [];
    const { impl, calls } = scriptedFetch([json({ active: true })]);
    const { client } = makeClient(impl, { timeoutMs: 1e308, warn: (message) => warnings.push(message) });
    expect((await client.introspect(KEY, { now: 0 })).status).toBe('active');
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(warnings.some((message) => message.includes('timeoutMs') && message.includes('30000'))).toBe(true);
  });

  it('treats lowercase t/z expires_at as invalid (only the uppercase toISOString form is accepted)', async () => {
    const { client } = makeClient(scriptedFetch([json({ active: true, expires_at: '2099-01-01t00:00:00z' })]).impl);
    expect(await client.introspect(KEY, { now: 0 })).toMatchObject({ status: 'inactive', inactiveReason: 'invalid_expiry' });
  });
});

describe('review major 1: only the exact toISOString form is a valid expires_at (f0242874 review of 5ea87ff)', () => {
  const rejected = [
    '2030-02-30T00:00:00.000Z',
    '2026-13-01T00:00:00.000Z',
    '2026-12-18T24:00:00.000Z',
    '2026-12-18T10:00:00+05:00',
    '2026-12-18T10:00:00.5Z',
    '2026-12-18T10:00:00Z',
    '2030-02-28T00:00:60.000Z',
  ];

  for (const value of rejected) {
    it(`treats ${value} as invalid_expiry`, async () => {
      const { client } = makeClient(scriptedFetch([json({ active: true, expires_at: value })]).impl);
      const result = await client.introspect(KEY, { now: 0 });
      expect(result).toMatchObject({ status: 'inactive', active: false, inactiveReason: 'invalid_expiry' });
      expect(result.expiresAt).toBeUndefined();
    });
  }

  it('still authorizes a real toISOString value and exposes it unchanged', async () => {
    const value = new Date(Date.UTC(2099, 0, 31, 23, 59, 59, 999)).toISOString();
    const { client } = makeClient(scriptedFetch([json({ active: true, expires_at: value })]).impl);
    const result = await client.introspect(KEY, { now: 0 });
    expect(result).toMatchObject({ status: 'active', active: true, expiresAt: value });
  });

  it('rejects expanded-year values that round-trip but are not the 4-digit shape (shape guard)', async () => {
    const value = new Date(Date.UTC(10_000, 0, 1)).toISOString();
    expect(value.startsWith('+')).toBe(true);
    const { client } = makeClient(scriptedFetch([json({ active: true, expires_at: value })]).impl);
    expect(await client.introspect(KEY, { now: 0 })).toMatchObject({ status: 'inactive', inactiveReason: 'invalid_expiry' });
  });

  it('accepts a leap day that exists', async () => {
    const { client } = makeClient(scriptedFetch([json({ active: true, expires_at: '2028-02-29T00:00:00.000Z' })]).impl);
    expect((await client.introspect(KEY, { now: 0 })).status).toBe('active');
  });
});

describe('f80b3e20: a 200 body without a boolean active is unavailable, not revoked', () => {
  const malformed: Array<[string, unknown]> = [
    ['{}', {}],
    ['{"active":"yes"}', { active: 'yes' }],
    ['{"active":"true"}', { active: 'true' }],
    ['{"active":null}', { active: null }],
    ['{"active":1}', { active: 1 }],
    ['{"active":{}}', { active: {} }],
    ['{"x":1}', { x: 1 }],
    ['[]', []],
    ['null', null],
  ];

  for (const [label, body] of malformed) {
    it(`maps ${label} to unavailable invalid_response (503), never inactive`, async () => {
      const { client } = makeClient(scriptedFetch([json(body)]).impl, { maxRetries: 0 });
      const result = await client.introspect(KEY, { now: 0 });
      expect(result).toMatchObject({
        status: 'unavailable',
        active: false,
        unavailable: { reason: 'invalid_response', retryAfter: 5 },
      });
      expect(afKeysIntrospectionFailure(result)).toMatchObject({ status: 503, retryAfter: 5 });
    });
  }

  it('does not cache a malformed body and never serves it stale as active', async () => {
    const { impl, calls } = scriptedFetch([json({}), json({ active: true })]);
    const { client } = makeClient(impl, { maxRetries: 0 });
    expect((await client.introspect(KEY, { now: 0 })).status).toBe('unavailable');
    expect((await client.introspect(KEY, { now: 1 })).status).toBe('active');
    expect(calls).toHaveLength(2);
  });

  it('does not replace a cached active answer with a malformed body (stale-while-error still bounded)', async () => {
    const { impl } = scriptedFetch([json({ active: true }), json({})]);
    const { client } = makeClient(impl, { maxRetries: 0, ttlMs: 1_000, staleIfErrorMs: 30_000 });
    expect((await client.introspect(KEY, { now: 0 })).status).toBe('active');
    const during = await client.introspect(KEY, { now: 2_000 });
    expect(during).toMatchObject({ status: 'active', stale: true });
  });

  it('keeps active:false as inactive (401), regardless of other fields', async () => {
    for (const body of [{ active: false }, { active: false, revoked: true }]) {
      const { client } = makeClient(scriptedFetch([json(body)]).impl);
      const result = await client.introspect(KEY, { now: 0 });
      expect(result).toMatchObject({ status: 'inactive', active: false });
      expect(afKeysIntrospectionFailure(result)).toMatchObject({ status: 401 });
    }
  });

  it('keeps active:true valid, and a boolean active with revoked/kill_switch flags unchanged', async () => {
    const ok = makeClient(scriptedFetch([json({ active: true, subject: 's' })]).impl);
    expect(await ok.client.introspect(KEY, { now: 0 })).toMatchObject({ status: 'active', active: true });
    const kill = makeClient(scriptedFetch([json({ active: true, kill_switch: true })]).impl);
    const result = await kill.client.introspect(KEY, { now: 0 });
    expect(result).toMatchObject({ status: 'inactive', killSwitch: true });
    expect(afKeysIntrospectionFailure(result)).toMatchObject({ status: 403 });
  });

  it('leaves outage and throttle mapping unchanged', async () => {
    const down = makeClient(scriptedFetch([new TypeError('down')]).impl, { maxRetries: 0 });
    expect(afKeysIntrospectionFailure(await down.client.introspect(KEY, { now: 0 }))).toMatchObject({ status: 503 });
    const limited = makeClient(scriptedFetch([json({ active: true }), json({ active: true })]).impl, { introspectionRpm: 1 });
    await limited.client.introspect(KEY, { now: 0, force: true });
    expect(afKeysIntrospectionFailure(await limited.client.introspect(KEY, { now: 1, force: true }))).toMatchObject({ status: 429 });
  });
});

describe('f80b3e20 delta: non-boolean revoked/kill-switch flags are unavailable, not authenticated', () => {
  const FLAGS = ['revoked', 'revocation', 'kill_switch', 'killSwitch', 'disabled'] as const;
  const BAD: Array<[string, unknown]> = [
    ['"true"', 'true'],
    ['"yes"', 'yes'],
    ['"false"', 'false'],
    ['1', 1],
    ['0', 0],
    ['null', null],
    ['{}', {}],
    ['[]', []],
  ];

  for (const flag of FLAGS) {
    for (const [label, value] of BAD) {
      it(`maps active:true with ${flag}=${label} to unavailable invalid_response (503)`, async () => {
        const { impl, calls } = scriptedFetch([json({ active: true, [flag]: value })]);
        const { client } = makeClient(impl, { maxRetries: 2 });
        const result = await client.introspect(KEY, { now: 0 });
        expect(result).toMatchObject({
          status: 'unavailable',
          active: false,
          unavailable: { reason: 'invalid_response', retryAfter: 5 },
        });
        expect(afKeysIntrospectionFailure(result)).toMatchObject({ status: 503, retryAfter: 5 });
        expect(calls).toHaveLength(1);
      });
    }

    it(`keeps ${flag} absent or false as today and ${flag}=true as a denial`, async () => {
      const absent = makeClient(scriptedFetch([json({ active: true })]).impl);
      expect(await absent.client.introspect(KEY, { now: 0 })).toMatchObject({ status: 'active', active: true });
      const off = makeClient(scriptedFetch([json({ active: true, [flag]: false })]).impl);
      expect(await off.client.introspect(KEY, { now: 0 })).toMatchObject({ status: 'active', active: true });
      const on = makeClient(scriptedFetch([json({ active: true, [flag]: true })]).impl);
      const denied = await on.client.introspect(KEY, { now: 0 });
      expect(denied).toMatchObject({ status: 'inactive', active: false });
      expect(afKeysIntrospectionFailure(denied)).toMatchObject({ status: flag === 'revoked' || flag === 'revocation' ? 401 : 403 });
    });
  }

  it('does not cache a malformed-flag reply and still bounds stale serving', async () => {
    const { impl } = scriptedFetch([json({ active: true }), json({ active: true, revoked: 'true' })]);
    const { client } = makeClient(impl, { maxRetries: 0, ttlMs: 1_000, staleIfErrorMs: 30_000 });
    expect((await client.introspect(KEY, { now: 0 })).status).toBe('active');
    expect(await client.introspect(KEY, { now: 2_000 })).toMatchObject({ status: 'active', stale: true });
    expect((await client.introspect(KEY, { now: 40_000 })).status).toBe('unavailable');
  });

  it('a malformed flag on an inactive answer is also unavailable', async () => {
    const { client } = makeClient(scriptedFetch([json({ active: false, revoked: 'yes' })]).impl);
    expect((await client.introspect(KEY, { now: 0 })).status).toBe('unavailable');
  });
});

describe('follow-up guards (f0242874, f382a05 review)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('the TO_ISO_STRING_SHAPE regex itself rejects offsets, short fractions, lowercase and expanded years', () => {
    const real = new Date(Date.UTC(2099, 0, 31, 23, 59, 59, 999)).toISOString();
    expect(TO_ISO_STRING_SHAPE.test(real)).toBe(true);
    for (const value of [
      '2026-12-18T10:00:00+05:00',
      '2026-12-18T10:00:00.5Z',
      '2026-12-18T10:00:00.50Z',
      '2026-12-18T10:00:00.5000Z',
      '2026-12-18T10:00:00Z',
      '2026-12-18t10:00:00.000z',
      '2026-12-18T10:00:00.000',
      '2026-12-18',
      '+010000-01-01T00:00:00.000Z',
      ' 2026-12-18T10:00:00.000Z',
      '2026-12-18T10:00:00.000Z\n',
    ]) {
      expect(TO_ISO_STRING_SHAPE.test(value), value).toBe(false);
    }
  });

  it('a joiner re-checks the shared answer with the production clock (Date.now), not its start time', async () => {
    // Every Date.now() call advances 100ms. Call order: first caller start (t0),
    // joiner start (t0+100), first caller fetch completion (t0+200), joiner
    // after the shared await (t0+300). The key expires at t0+250: the shared
    // answer is active when computed (t0+200) but expired for the joiner.
    const t0 = 1_900_000_000_000;
    let calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => t0 + 100 * calls++);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { impl, calls: upstream } = scriptedFetch([
      async () => {
        await gate;
        return json({ active: true, expires_at: new Date(t0 + 250).toISOString() });
      },
    ]);
    const { client } = makeClient(impl);
    const first = client.introspect(KEY);
    const joiner = client.introspect(KEY);
    release();
    expect(await first).toMatchObject({ status: 'active', active: true });
    expect(await joiner).toMatchObject({ status: 'inactive', active: false, inactiveReason: 'expired' });
    expect(upstream).toHaveLength(1);
  });
});

describe('review major 2: default Retry-After on upstream non-2xx (f0242874 review of 5ea87ff)', () => {
  for (const status of [500, 503]) {
    it(`reports retryAfter 5 for an upstream ${status} without a Retry-After header`, async () => {
      const { client } = makeClient(scriptedFetch([json({ error: 'x' }, status)]).impl);
      const result = await client.introspect(KEY, { now: 0 });
      expect(result.status).toBe('unavailable');
      expect(result.unavailable).toMatchObject({ reason: 'upstream_status', upstreamStatus: status, retryAfter: 5 });
    });
  }
});

describe('tri-state result type (f0242874 coordinator condition 3)', () => {
  it('narrows on status so unavailable details need no optional chaining', async () => {
    const { client } = makeClient(scriptedFetch([new TypeError('down')]).impl);
    const result = await client.introspect(KEY, { now: 0 });
    if (result.status === 'unavailable') {
      const reason: string = result.unavailable.reason;
      const active: false = result.active;
      expect(reason).toBe('network');
      expect(active).toBe(false);
    } else if (result.status === 'active') {
      const active: true = result.active;
      expect(active).toBe(true);
    } else {
      const status: 'inactive' = result.status;
      const details: undefined = result.unavailable;
      expect(details).toBeUndefined();
      expect(status).toBe('inactive');
    }
    expect(result.status).toBe('unavailable');
  });

  it('keeps 0.2.x property reads compiling on every variant', async () => {
    const { client } = makeClient(scriptedFetch([new TypeError('down')]).impl);
    const result = await client.introspect(KEY, { now: 0 });
    const legacy: { tenantId?: string; grants?: string[]; subject?: string; killSwitch?: boolean; expiresAt?: string; active: boolean } = result;
    expect(legacy.active).toBe(false);
    expect(legacy.tenantId).toBeUndefined();
  });
});

describe('createAfKeysClient stale-while-error (f0242874)', () => {
  it('defaults the stale-if-error grace to 30s so total staleness stays within the T3 60s bound', () => {
    expect(DEFAULT_INTROSPECTION_STALE_IF_ERROR_MS).toBe(30_000);
  });

  it('serves the last active answer while af-keys is unavailable inside the grace window', async () => {
    const { impl } = scriptedFetch([json({ active: true, grants: ['g'], subject: 'pm-x' }), new TypeError('down')]);
    const { client } = makeClient(impl, { ttlMs: 1_000, staleIfErrorMs: 1_000 });
    await client.introspect(KEY, { now: 0 });
    const stale = await client.introspect(KEY, { now: 1_500 });
    expect(stale).toMatchObject({ status: 'active', active: true, stale: true, grants: ['g'], subject: 'pm-x' });
  });

  it('stops serving stale after ttl + grace and reports unavailable', async () => {
    const { impl } = scriptedFetch([json({ active: true }), new TypeError('down')]);
    const { client } = makeClient(impl, { ttlMs: 1_000, staleIfErrorMs: 1_000 });
    await client.introspect(KEY, { now: 0 });
    const result = await client.introspect(KEY, { now: 2_000 });
    expect(result.status).toBe('unavailable');
    expect(result.active).toBe(false);
    expect(result.stale).toBeUndefined();
  });

  it('serves stale while throttled inside the grace window', async () => {
    const { impl, calls } = scriptedFetch([json({ active: true })]);
    const { client } = makeClient(impl, { ttlMs: 1_000, staleIfErrorMs: 1_000, introspectionRpm: 1 });
    await client.introspect(KEY, { now: 0 });
    const result = await client.introspect(KEY, { now: 1_500 });
    expect(result).toMatchObject({ status: 'active', active: true, stale: true });
    expect(calls).toHaveLength(1);
  });

  it('never resurrects a key after a definitive revocation answer', async () => {
    const { impl } = scriptedFetch([json({ active: true }), json({ active: false, revoked: true }), new TypeError('down')]);
    const { client } = makeClient(impl, { ttlMs: 1_000, staleIfErrorMs: 5_000 });
    await client.introspect(KEY, { now: 0 });
    expect((await client.introspect(KEY, { now: 1_100 })).status).toBe('inactive');
    const after = await client.introspect(KEY, { now: 1_200 });
    expect(after.status).toBe('unavailable');
    expect(after.active).toBe(false);
  });

  it('never resurrects a key after a kill-switch answer', async () => {
    const { impl } = scriptedFetch([json({ active: true }), json({ active: true, kill_switch: true }), new TypeError('down')]);
    const { client } = makeClient(impl, { ttlMs: 1_000, staleIfErrorMs: 5_000 });
    await client.introspect(KEY, { now: 0 });
    expect((await client.introspect(KEY, { now: 1_100 })).killSwitch).toBe(true);
    expect((await client.introspect(KEY, { now: 1_200 })).active).toBe(false);
  });

  it('does not serve stale for force:true calls (strict revocation latency)', async () => {
    const { impl } = scriptedFetch([json({ active: true }), new TypeError('down')]);
    const { client } = makeClient(impl, { ttlMs: 1_000, staleIfErrorMs: 5_000 });
    await client.introspect(KEY, { now: 0 });
    const result = await client.introspect(KEY, { now: 10, force: true });
    expect(result.status).toBe('unavailable');
    expect(result.active).toBe(false);
  });

  it('does not serve stale past the key expiresAt', async () => {
    const { impl } = scriptedFetch([json({ active: true, expires_at: new Date(1_200).toISOString() }), new TypeError('down')]);
    const { client } = makeClient(impl, { ttlMs: 1_000, staleIfErrorMs: 5_000 });
    await client.introspect(KEY, { now: 0 });
    expect((await client.introspect(KEY, { now: 1_100 })).status).toBe('active');
    expect((await client.introspect(KEY, { now: 1_300 })).status).toBe('unavailable');
  });

  it('staleIfErrorMs: 0 disables stale serving', async () => {
    const { impl } = scriptedFetch([json({ active: true }), new TypeError('down')]);
    const { client } = makeClient(impl, { ttlMs: 1_000, staleIfErrorMs: 0 });
    await client.introspect(KEY, { now: 0 });
    expect((await client.introspect(KEY, { now: 1_001 })).status).toBe('unavailable');
  });
});

describe('afKeysIntrospectionFailure (f0242874)', () => {
  it('returns null for an active answer', () => {
    expect(afKeysIntrospectionFailure({ status: 'active', active: true })).toBeNull();
  });

  it('maps inactive to 401 revoked and kill-switch to 403', () => {
    expect(afKeysIntrospectionFailure({ status: 'inactive', active: false })).toMatchObject({ status: 401, code: 'revoked' });
    expect(afKeysIntrospectionFailure({ status: 'inactive', active: false, killSwitch: true })).toMatchObject({ status: 403, code: 'kill_switch' });
  });

  it('maps unavailable to 503 + retryAfter and throttled to 429 + retryAfter', () => {
    expect(
      afKeysIntrospectionFailure({ status: 'unavailable', active: false, unavailable: { reason: 'timeout', retryAfter: 5 } }),
    ).toEqual({ status: 503, code: 'introspection_unavailable', message: expect.any(String), retryAfter: 5 });
    expect(
      afKeysIntrospectionFailure({ status: 'unavailable', active: false, throttled: true, unavailable: { reason: 'throttled', retryAfter: 9 } }),
    ).toEqual({ status: 429, code: 'rate_limited', message: expect.any(String), retryAfter: 9 });
  });

  it('fails closed on a legacy result without status (active false => 401)', () => {
    expect(afKeysIntrospectionFailure({ active: false })).toMatchObject({ status: 401 });
    expect(afKeysIntrospectionFailure({ active: false, throttled: true })).toMatchObject({ status: 429 });
  });

  it('denies a contradictory result (status active but active false)', () => {
    expect(afKeysIntrospectionFailure({ status: 'active', active: false } as AfKeysIntrospection)).not.toBeNull();
  });
});

describe('authenticateApiKey with an unavailable introspector (f0242874)', () => {
  const failures: Array<[string, Step, Partial<AfKeysClientOptions>]> = [
    ['timeout', 'hang', { timeoutMs: 10 }],
    ['network error', new TypeError('fetch failed'), {}],
    ['5xx', json({ error: 'x' }, 500), {}],
    ['upstream 429', json({ error: 'x' }, 429, { 'retry-after': '3' }), {}],
  ];

  for (const [label, step, extra] of failures) {
    it(`answers 503 + Retry-After (not 401) on ${label}`, async () => {
      const { client } = makeClient(scriptedFetch([step]).impl, extra);
      const result = await authenticateApiKey(bearer(KEY), { service: 'svc', afKeys: client });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.status).toBe(503);
      expect(result.code).toBe('introspection_unavailable');
      expect(result.retryAfter).toBeGreaterThanOrEqual(1);
      expect(apiKeyAuthHeaders(result)['retry-after']).toBe(String(result.retryAfter));
    });
  }

  it('answers 429 + Retry-After when the client throttle trips', async () => {
    const { client } = makeClient(scriptedFetch([json({ active: false })]).impl, { introspectionRpm: 1 });
    await authenticateApiKey(bearer(KEY), { service: 'svc', afKeys: client, now: () => 0 });
    const result = await authenticateApiKey(bearer(KEY), { service: 'svc', afKeys: client });
    expect(result).toMatchObject({ ok: false, status: 429, code: 'rate_limited' });
    if (result.ok) return;
    expect(result.retryAfter).toBeGreaterThanOrEqual(1);
    expect(apiKeyAuthHeaders(result)['retry-after']).toBe(String(result.retryAfter));
  });

  it('still answers 401 for a revoked key', async () => {
    const { client } = makeClient(scriptedFetch([json({ active: false, revoked: true })]).impl);
    const result = await authenticateApiKey(bearer(KEY), { service: 'svc', afKeys: client });
    expect(result).toMatchObject({ ok: false, status: 401, code: 'revoked' });
  });

  it('never authorizes on unavailable, even with a valid local record carrying grants', async () => {
    const store = createInMemoryApiKeyStore([
      { id: 'k1', keyHash: hashApiKey(KEY), keyPrefix: keyPrefix(KEY), grants: ['admin'] },
    ]);
    const { client } = makeClient(scriptedFetch([new TypeError('down')]).impl);
    const result = await authenticateApiKey(bearer(KEY), { service: 'svc', afKeys: client, store });
    expect(result.ok).toBe(false);
  });

  it('never authorizes a legacy client result with active:false and no status', async () => {
    const legacy = { introspect: async () => ({ active: false }) };
    const result = await authenticateApiKey(bearer(KEY), { service: 'svc', afKeys: legacy });
    expect(result).toMatchObject({ ok: false, status: 401 });
  });
});

describe('apiKeyAuthToMcp (f0242874)', () => {
  it('maps success to an MCP auth context', () => {
    expect(
      apiKeyAuthToMcp({ ok: true, authMethod: 'af_keys', subject: 's', tenantId: 't', grants: ['g'], scopes: ['a'] }),
    ).toEqual({ subject: 's', scopes: ['a'], authMethod: 'af_keys', tenantId: 't' });
  });

  it('maps 503/429 failures to an MCP rejection carrying status and retryAfter', () => {
    expect(
      apiKeyAuthToMcp({ ok: false, status: 503, code: 'introspection_unavailable', message: 'm', retryAfter: 5 }),
    ).toEqual({ reject: { status: 503, code: 'introspection_unavailable', message: 'm', retryAfter: 5 } });
  });

  it('maps 401 failures to a 401 rejection', () => {
    expect(apiKeyAuthToMcp({ ok: false, status: 401, code: 'revoked', message: 'm' })).toEqual({
      reject: { status: 401, code: 'revoked', message: 'm' },
    });
  });
});
