import { describe, expect, it } from 'vitest';
import {
  CsrfError,
  assertCsrf,
  buildLoginAllowedOrigins,
  checkLoginCsrfAndMediaType,
  guardLoginRequest,
  hasSessionCookie,
  isBearerAuthenticated,
} from '../../src/auth/csrf.js';

const PUBLIC_URL = 'https://af-rsch.example.test';
const SESSION = 'af_rsch_session';

function mutation(headers: Record<string, string> = {}, method = 'POST'): Request {
  return new Request(`${PUBLIC_URL}/api/items`, { method, headers });
}

const config = { publicUrl: PUBLIC_URL, sessionCookieName: SESSION };

describe('isBearerAuthenticated', () => {
  it('detects Bearer credentials', () => {
    expect(isBearerAuthenticated(mutation({ authorization: 'Bearer af_rsch_live_x' }))).toBe(true);
    expect(isBearerAuthenticated(mutation({ authorization: 'Basic abc' }))).toBe(false);
    expect(isBearerAuthenticated(mutation())).toBe(false);
  });
});

describe('hasSessionCookie', () => {
  it('finds the service session cookie among others', () => {
    expect(hasSessionCookie(mutation({ cookie: `theme=dark; ${SESSION}=v1.a.b` }), SESSION)).toBe(true);
    expect(hasSessionCookie(mutation({ cookie: 'theme=dark' }), SESSION)).toBe(false);
  });
});

describe('assertCsrf', () => {
  it('allows a same-origin cookie-authenticated mutation', () => {
    expect(() =>
      assertCsrf(mutation({ origin: PUBLIC_URL, cookie: `${SESSION}=v1.a.b` }), config),
    ).not.toThrow();
  });

  it('allows a same-site Sec-Fetch-Site mutation without Origin', () => {
    expect(() =>
      assertCsrf(mutation({ 'sec-fetch-site': 'same-origin', cookie: `${SESSION}=v1.a.b` }), config),
    ).not.toThrow();
  });

  it('rejects Sec-Fetch-Site: same-site without Origin with 403 by default', () => {
    try {
      assertCsrf(mutation({ 'sec-fetch-site': 'same-site', cookie: `${SESSION}=v1.a.b` }), config);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(CsrfError);
      expect((error as CsrfError).status).toBe(403);
      expect((error as CsrfError).code).toBe('csrf_rejected');
    }
  });

  it('allows Sec-Fetch-Site: same-site without Origin when allowSameSite is true', () => {
    expect(() =>
      assertCsrf(mutation({ 'sec-fetch-site': 'same-site', cookie: `${SESSION}=v1.a.b` }), {
        ...config,
        allowSameSite: true,
      }),
    ).not.toThrow();
  });

  it('allows an allowed Origin with Sec-Fetch-Site: same-site even when allowSameSite is false', () => {
    expect(() =>
      assertCsrf(
        mutation({
          origin: 'https://sister.af-rsch.example.test',
          'sec-fetch-site': 'same-site',
          cookie: `${SESSION}=v1.a.b`,
        }),
        {
          ...config,
          allowedOrigins: ['https://sister.af-rsch.example.test'],
        },
      ),
    ).not.toThrow();
  });

  it('rejects a disallowed Origin with Sec-Fetch-Site: same-site even when allowSameSite is true', () => {
    expect(() =>
      assertCsrf(
        mutation({
          origin: 'https://sister.af-rsch.example.test',
          'sec-fetch-site': 'same-site',
          cookie: `${SESSION}=v1.a.b`,
        }),
        {
          ...config,
          allowSameSite: true,
        },
      ),
    ).toThrow(CsrfError);
  });

  it('rejects a cross-site Origin', () => {
    expect(() =>
      assertCsrf(mutation({ origin: 'https://evil.example.test', cookie: `${SESSION}=v1.a.b` }), config),
    ).toThrow(CsrfError);
  });

  it('rejects Origin: null even with a same-origin Sec-Fetch-Site', () => {
    try {
      assertCsrf(mutation({ origin: 'null', 'sec-fetch-site': 'same-origin', cookie: `${SESSION}=v1.a.b` }), config);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(CsrfError);
      expect((error as CsrfError).code).toBe('csrf_rejected');
    }
  });

  it('rejects Origin: null without Sec-Fetch-Site', () => {
    expect(() => assertCsrf(mutation({ origin: 'null', cookie: `${SESSION}=v1.a.b` }), config)).toThrow(CsrfError);
  });

  it('rejects a malformed Origin rather than treating it as absent', () => {
    expect(() =>
      assertCsrf(mutation({ origin: 'not a url', cookie: `${SESSION}=v1.a.b` }), config),
    ).toThrow(CsrfError);
  });

  it('rejects a cross-site Sec-Fetch-Site', () => {
    try {
      assertCsrf(mutation({ 'sec-fetch-site': 'cross-site', cookie: `${SESSION}=v1.a.b` }), config);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(CsrfError);
      expect((error as CsrfError).code).toBe('csrf_rejected');
    }
  });

  it('bypasses the check for Bearer-authenticated requests', () => {
    expect(() =>
      assertCsrf(mutation({ origin: 'https://evil.example.test', authorization: 'Bearer af_rsch_live_x' }), config),
    ).not.toThrow();
  });

  it('rejects a cookie-authenticated mutation with a stray Bearer under the default config', () => {
    expect(() =>
      assertCsrf(
        mutation({
          origin: 'https://evil.example.test',
          cookie: `${SESSION}=v1.a.b`,
          authorization: 'Bearer af_rsch_live_x',
        }),
        config,
      ),
    ).toThrow(CsrfError);
  });

  it('allows explicit bearer-first authentication with a session cookie', () => {
    expect(() =>
      assertCsrf(
        mutation({
          origin: 'https://evil.example.test',
          cookie: `${SESSION}=v1.a.b`,
          authorization: 'Bearer af_rsch_live_x',
        }),
        { ...config, prefersBearer: true },
      ),
    ).not.toThrow();
  });

  it.each(['authorization', 'x-api-key'])('allows same-origin cookies with %s', (header) => {
    expect(() =>
      assertCsrf(mutation({ origin: PUBLIC_URL, cookie: `${SESSION}=v1.a.b`, [header]: 'Bearer key' }), config),
    ).not.toThrow();
  });

  it('rejects cross-origin cookies even with an API key', () => {
    expect(() =>
      assertCsrf(mutation({ origin: 'https://evil.example.test', cookie: `${SESSION}=v1.a.b`, 'x-api-key': 'key' }), config),
    ).toThrow(CsrfError);
  });

  it.each(['authorization', 'x-api-key', 'x-custom-key'])('bypasses %s without cookies when no cookie name is configured', (header) => {
    expect(() =>
      assertCsrf(mutation({ origin: 'https://evil.example.test', [header]: 'Bearer key' }), {
        publicUrl: PUBLIC_URL,
        apiKeyHeaders: ['x-api-key', 'x-custom-key'],
      }),
    ).not.toThrow();
  });

  it('bypasses the default API key header without cookies', () => {
    expect(() =>
      assertCsrf(mutation({ origin: 'https://evil.example.test', 'x-api-key': 'key' })),
    ).not.toThrow();
  });

  it.each(['authorization', 'x-api-key'])('checks cookies without a configured cookie name with %s', (header) => {
    expect(() =>
      assertCsrf(mutation({ origin: 'https://evil.example.test', cookie: `${SESSION}=v1.a.b`, [header]: 'Bearer key' })),
    ).toThrow(CsrfError);
  });

  it('does not bypass unconfigured API key headers', () => {
    expect(() =>
      assertCsrf(mutation({ origin: 'https://evil.example.test', 'x-custom-key': 'key' }), { publicUrl: PUBLIC_URL }),
    ).toThrow(CsrfError);
  });

  it('rejects a cross-site cookie-authenticated mutation with a stray Bearer when prefersBearer is false', () => {
    // Same request but the service authenticates the cookie first: the bearer
    // must not silence CSRF, so a cross-site Origin is rejected.
    expect(() =>
      assertCsrf(
        mutation({
          origin: 'https://evil.example.test',
          cookie: `${SESSION}=v1.a.b`,
          authorization: 'Bearer af_rsch_live_x',
        }),
        { ...config, prefersBearer: false },
      ),
    ).toThrow(CsrfError);
  });

  it('still allows a same-origin cookie-authenticated mutation with a Bearer when prefersBearer is false', () => {
    // prefersBearer: false only disables the bypass; a genuine same-origin
    // request with a session cookie and a Bearer header is still allowed.
    expect(() =>
      assertCsrf(
        mutation({
          origin: PUBLIC_URL,
          cookie: `${SESSION}=v1.a.b`,
          authorization: 'Bearer af_rsch_live_x',
        }),
        { ...config, prefersBearer: false },
      ),
    ).not.toThrow();
  });

  it('ignores safe methods', () => {
    expect(() => assertCsrf(mutation({ origin: 'https://evil.example.test' }, 'GET'), config)).not.toThrow();
    expect(() => assertCsrf(mutation({ origin: 'https://evil.example.test' }, 'HEAD'), config)).not.toThrow();
  });

  it('allows mutations without a session cookie (no ambient credentials)', () => {
    expect(() => assertCsrf(mutation({ origin: 'https://evil.example.test' }), config)).not.toThrow();
  });

  it('trusts the request host for same-origin requests', () => {
    const request = new Request('https://af-mmry.example.test/api/x', {
      method: 'POST',
      headers: { origin: 'https://af-mmry.example.test', cookie: `${SESSION}=v1.a.b` },
    });
    expect(() => assertCsrf(request, config)).not.toThrow();
  });

  it('honours extra allowedOrigins', () => {
    expect(() =>
      assertCsrf(mutation({ origin: 'https://admin.example.test', cookie: `${SESSION}=v1.a.b` }), {
        ...config,
        allowedOrigins: ['https://admin.example.test'],
      }),
    ).not.toThrow();
  });
});

describe('buildLoginAllowedOrigins & checkLoginCsrfAndMediaType', () => {
  it('collects publicUrl, request.url, host, and x-forwarded-host/proto', () => {
    const req = new Request('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: {
        host: 'origin.example.test:3000',
        'x-forwarded-host': 'app.example.test, proxy.example.test',
        'x-forwarded-proto': 'https',
      },
    });
    const origins = buildLoginAllowedOrigins(req, 'https://public.example.test/subpath', ['https://extra.example.test']);
    expect(origins).toContain('https://public.example.test');
    expect(origins).toContain('https://extra.example.test');
    expect(origins).toContain('http://localhost:3000');
    expect(origins).toContain('https://origin.example.test:3000');
    expect(origins).toContain('https://app.example.test');
  });

  it('rejects cross-origin Origin with 403 and no-store', async () => {
    const req = new Request('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    });
    const res = checkLoginCsrfAndMediaType(req, { publicUrl: 'http://localhost:3000' });
    expect(res?.status).toBe(403);
    expect(res?.headers.get('cache-control')).toBe('no-store');
    expect(await res?.json()).toMatchObject({ error: 'csrf_origin_mismatch' });
  });

  it('rejects cross-site Referer when Origin is omitted', async () => {
    const req = new Request('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: { referer: 'https://evil.example/login.html', 'content-type': 'application/json' },
    });
    const res = checkLoginCsrfAndMediaType(req, { publicUrl: 'http://localhost:3000' });
    expect(res?.status).toBe(403);
    expect(res?.headers.get('cache-control')).toBe('no-store');
    expect(await res?.json()).toMatchObject({ error: 'csrf_origin_mismatch' });
  });

  it('rejects non-JSON Content-Type with 415 and no-store', async () => {
    const req = new Request('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: { origin: 'http://localhost:3000', 'content-type': 'text/plain' },
    });
    const res = guardLoginRequest(req, { publicUrl: 'http://localhost:3000' });
    expect(res?.status).toBe(415);
    expect(res?.headers.get('cache-control')).toBe('no-store');
    expect(await res?.json()).toMatchObject({ error: 'unsupported_media_type' });
  });

  it('allows same-origin application/json with charset and forwarded host', () => {
    const req = new Request('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: {
        origin: 'https://app.example.test',
        'x-forwarded-host': 'app.example.test',
        'x-forwarded-proto': 'https',
        'content-type': 'application/json; charset=utf-8',
      },
    });
    expect(checkLoginCsrfAndMediaType(req, { publicUrl: 'http://localhost:3000' })).toBeNull();
  });
});