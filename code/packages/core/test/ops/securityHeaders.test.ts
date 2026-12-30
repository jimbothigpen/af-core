import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SECURITY_HEADERS,
  applySecurityHeaders,
  buildSecurityHeaders,
} from '../../src/ops/index.js';

describe('DEFAULT_SECURITY_HEADERS', () => {
  it('defines the baseline browser security headers and is frozen', () => {
    expect(Object.isFrozen(DEFAULT_SECURITY_HEADERS)).toBe(true);
    expect(DEFAULT_SECURITY_HEADERS).toEqual({
      'Content-Security-Policy':
        "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; img-src 'self' data: blob:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'",
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
  });
});

describe('buildSecurityHeaders', () => {
  it('matches DEFAULT_SECURITY_HEADERS when called with no options', () => {
    expect(buildSecurityHeaders()).toEqual(DEFAULT_SECURITY_HEADERS);
  });

  it('allows tightening CSP with nonces and custom directives', () => {
    const headers = buildSecurityHeaders({
      scriptSrc: ["'self'", "'nonce-abc123'", "'strict-dynamic'"],
      styleSrc: ["'self'", "'nonce-abc123'"],
      connectSrc: ["'self'", 'https://api.example.test'],
      imgSrc: ["'self'", 'data:'],
      frameAncestors: "'self'",
    });

    expect(headers['Content-Security-Policy']).toBe(
      "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'; object-src 'none'; img-src 'self' data:; font-src 'self' data:; style-src 'self' 'nonce-abc123'; script-src 'self' 'nonce-abc123' 'strict-dynamic'; connect-src 'self' https://api.example.test",
    );
  });

  it('enables default HSTS for an HTTPS public URL', () => {
    expect(buildSecurityHeaders({ publicUrl: 'https://app.example.test' })['Strict-Transport-Security'])
      .toBe('max-age=31536000; includeSubDomains');
  });

  it('does not enable HSTS for an HTTP public URL', () => {
    expect(buildSecurityHeaders({ publicUrl: 'http://app.example.test' })['Strict-Transport-Security'])
      .toBeUndefined();
  });

  it('allows disabling inferred HSTS explicitly', () => {
    expect(buildSecurityHeaders({ publicUrl: 'https://app.example.test', hsts: false })['Strict-Transport-Security'])
      .toBeUndefined();
  });

  it('does not enable HSTS without a public URL', () => {
    expect(buildSecurityHeaders({})['Strict-Transport-Security']).toBeUndefined();
  });

  it('preserves custom HSTS and max-age with a public URL', () => {
    expect(buildSecurityHeaders({ publicUrl: 'https://app.example.test', hsts: 'max-age=42' })['Strict-Transport-Security'])
      .toBe('max-age=42');
    expect(buildSecurityHeaders({ publicUrl: 'https://app.example.test', hstsMaxAgeSeconds: 42 })['Strict-Transport-Security'])
      .toBe('max-age=42; includeSubDomains');
    expect(buildSecurityHeaders({ publicUrl: 'https://app.example.test', hsts: '' })['Strict-Transport-Security'])
      .toBeUndefined();
  });

  it('allows extra form-action sources without changing other directives', () => {
    const headers = buildSecurityHeaders({ formAction: ["'self'", 'https://login.example.test'] });
    expect(headers['Content-Security-Policy']).toBe(
      DEFAULT_SECURITY_HEADERS['Content-Security-Policy']!.replace(
        "form-action 'self'", "form-action 'self' https://login.example.test",
      ),
    );
    expect(buildSecurityHeaders({ formAction: [] })).toEqual(DEFAULT_SECURITY_HEADERS);
    expect(buildSecurityHeaders({ formAction: ['https://login.example.test'], csp: "default-src 'none'" })['Content-Security-Policy'])
      .toBe("default-src 'none'");
  });

  it('supports full csp override and optional HSTS', () => {
    const withHsts = buildSecurityHeaders({
      csp: "default-src 'none'",
      hsts: true,
      hstsMaxAgeSeconds: 63_072_000,
    });
    expect(withHsts['Content-Security-Policy']).toBe("default-src 'none'");
    expect(withHsts['Strict-Transport-Security']).toBe('max-age=63072000; includeSubDomains');

    const withCustomHsts = buildSecurityHeaders({ hsts: 'max-age=86400' });
    expect(withCustomHsts['Strict-Transport-Security']).toBe('max-age=86400');

    const withoutHsts = buildSecurityHeaders({ hsts: false, hstsMaxAgeSeconds: 86400 });
    expect(withoutHsts['Strict-Transport-Security']).toBeUndefined();
  });

  it('supports custom Referrer-Policy option', () => {
    const headers = buildSecurityHeaders({ referrerPolicy: 'strict-origin-when-cross-origin' });
    expect(headers['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
    expect(headers['Content-Security-Policy']).toBe(DEFAULT_SECURITY_HEADERS['Content-Security-Policy']);
  });

  it('supports per-path overrides for CSP and Referrer-Policy while keeping defaults for other paths', () => {
    const oauthCsp = "default-src 'self'; form-action 'self' https://client.example.test; frame-ancestors 'none'";
    const options = {
      publicUrl: 'https://keys.example.test',
      pathOverrides: {
        '/oauth/authorize': {
          csp: oauthCsp,
          referrerPolicy: 'strict-origin-when-cross-origin',
        },
      },
    };

    const authorizeHeaders = buildSecurityHeaders({ ...options, pathname: '/oauth/authorize' });
    expect(authorizeHeaders['Content-Security-Policy']).toBe(oauthCsp);
    expect(authorizeHeaders['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
    expect(authorizeHeaders['X-Frame-Options']).toBe('DENY');
    expect(authorizeHeaders['X-Content-Type-Options']).toBe('nosniff');
    expect(authorizeHeaders['Strict-Transport-Security']).toBe('max-age=31536000; includeSubDomains');

    const otherHeaders = buildSecurityHeaders({ ...options, pathname: '/api/keys' });
    expect(otherHeaders['Content-Security-Policy']).toBe(DEFAULT_SECURITY_HEADERS['Content-Security-Policy']);
    expect(otherHeaders['Referrer-Policy']).toBe('no-referrer');
    expect(otherHeaders['Strict-Transport-Security']).toBe('max-age=31536000; includeSubDomains');

    const noPathHeaders = buildSecurityHeaders(options);
    expect(noPathHeaders['Content-Security-Policy']).toBe(DEFAULT_SECURITY_HEADERS['Content-Security-Policy']);
    expect(noPathHeaders['Referrer-Policy']).toBe('no-referrer');
  });

  it('normalizes query strings, trailing slashes, and URLs and supports wildcard pathOverrides', () => {
    const options = {
      pathOverrides: {
        '/oauth/*': {
          referrerPolicy: 'same-origin',
        },
        '/oauth/authorize': {
          formAction: ["'self'", 'https://app.example.test'],
          referrerPolicy: 'strict-origin-when-cross-origin',
        },
      },
    };

    const exact = buildSecurityHeaders({ ...options, pathname: 'https://keys.example.test/oauth/authorize/?client_id=1' });
    expect(exact['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
    expect(exact['Content-Security-Policy']).toContain("form-action 'self' https://app.example.test");

    const wildcard = buildSecurityHeaders({ ...options, pathname: '/oauth/token' });
    expect(wildcard['Referrer-Policy']).toBe('same-origin');
    expect(wildcard['Content-Security-Policy']).toBe(DEFAULT_SECURITY_HEADERS['Content-Security-Policy']);
  });

  it('omits Content-Security-Policy and Referrer-Policy when csp or referrerPolicy is null', () => {
    const pathHeaders = buildSecurityHeaders({
      pathname: '/oauth/authorize',
      pathOverrides: {
        '/oauth/authorize': { csp: null, referrerPolicy: null },
      },
    });
    expect(pathHeaders['Content-Security-Policy']).toBeUndefined();
    expect('Content-Security-Policy' in pathHeaders).toBe(false);
    expect(pathHeaders['Referrer-Policy']).toBeUndefined();
    expect('Referrer-Policy' in pathHeaders).toBe(false);
    expect(pathHeaders['X-Frame-Options']).toBe('DENY');
    expect(pathHeaders['X-Content-Type-Options']).toBe('nosniff');

    const directHeaders = buildSecurityHeaders({ csp: null, referrerPolicy: null });
    expect('Content-Security-Policy' in directHeaders).toBe(false);
    expect('Referrer-Policy' in directHeaders).toBe(false);
    expect(directHeaders['X-Frame-Options']).toBe('DENY');
    expect(directHeaders['X-Content-Type-Options']).toBe('nosniff');
  });
});

describe('applySecurityHeaders', () => {
  it('applies per-path overrides onto a Response for matching paths and defaults otherwise', () => {
    const oauthCsp = "default-src 'self'; form-action 'self' https://client.example.test";
    const pathOverrides = {
      '/oauth/authorize': {
        csp: oauthCsp,
        referrerPolicy: 'strict-origin-when-cross-origin',
      },
    };

    const authorizeRes = applySecurityHeaders(new Response('ok'), {
      pathname: '/oauth/authorize',
      pathOverrides,
    });
    expect(authorizeRes.headers.get('content-security-policy')).toBe(oauthCsp);
    expect(authorizeRes.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');

    const defaultRes = applySecurityHeaders(new Response('ok'), {
      pathname: '/dashboard',
      pathOverrides,
    });
    expect(defaultRes.headers.get('content-security-policy')).toBe(
      DEFAULT_SECURITY_HEADERS['Content-Security-Policy'],
    );
    expect(defaultRes.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('preserves route Content-Security-Policy and Referrer-Policy when pathOverrides sets them to null', () => {
    const routeCsp = "default-src 'self'; form-action 'self' https://client.example.test";
    const routeReferrer = 'origin-when-cross-origin';
    const pathOverrides = {
      '/oauth/authorize': {
        csp: null,
        referrerPolicy: null,
      },
    };

    const authorizeRes = applySecurityHeaders(
      new Response('ok', {
        headers: {
          'content-security-policy': routeCsp,
          'referrer-policy': routeReferrer,
        },
      }),
      {
        pathname: '/oauth/authorize',
        pathOverrides,
      },
    );
    expect(authorizeRes.headers.get('content-security-policy')).toBe(routeCsp);
    expect(authorizeRes.headers.get('referrer-policy')).toBe(routeReferrer);
    expect(authorizeRes.headers.get('x-frame-options')).toBe('DENY');
    expect(authorizeRes.headers.get('x-content-type-options')).toBe('nosniff');

    const otherRes = applySecurityHeaders(
      new Response('ok', {
        headers: {
          'content-security-policy': routeCsp,
          'referrer-policy': routeReferrer,
        },
      }),
      {
        pathname: '/dashboard',
        pathOverrides,
      },
    );
    expect(otherRes.headers.get('content-security-policy')).toBe(
      DEFAULT_SECURITY_HEADERS['Content-Security-Policy'],
    );
    expect(otherRes.headers.get('referrer-policy')).toBe('no-referrer');
  });
  it('applies headers onto a mutable Response while preserving existing headers', async () => {
    const response = new Response(JSON.stringify({ ok: true }), {
      status: 201,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-request-id': 'req-42',
      },
    });

    const secured = applySecurityHeaders(response, { hsts: true });
    expect(secured).toBe(response);
    expect(secured.status).toBe(201);
    expect(secured.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(secured.headers.get('x-request-id')).toBe('req-42');
    expect(secured.headers.get('x-frame-options')).toBe('DENY');
    expect(secured.headers.get('x-content-type-options')).toBe('nosniff');
    expect(secured.headers.get('referrer-policy')).toBe('no-referrer');
    expect(secured.headers.get('content-security-policy')).toBe(DEFAULT_SECURITY_HEADERS['Content-Security-Policy']);
    expect(secured.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    await expect(secured.json()).resolves.toEqual({ ok: true });
  });

  it('safely clones immutable Response objects (such as Response.redirect)', () => {
    const immutable = Response.redirect('https://app.example.test/next', 302);
    expect(() => immutable.headers.set('x-probe', '1')).toThrow();

    const secured = applySecurityHeaders(immutable);
    expect(secured).not.toBe(immutable);
    expect(secured.status).toBe(302);
    expect(secured.headers.get('location')).toBe('https://app.example.test/next');
    expect(secured.headers.get('x-frame-options')).toBe('DENY');
    expect(secured.headers.get('x-content-type-options')).toBe('nosniff');
    expect(secured.headers.get('referrer-policy')).toBe('no-referrer');
    expect(secured.headers.get('content-security-policy')).toBe(DEFAULT_SECURITY_HEADERS['Content-Security-Policy']);
  });

  it('handles an immutable Response with a body stream', async () => {
    const original = new Response('hello world', {
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
    const immutableHeaders = new Headers(original.headers);
    immutableHeaders.set = () => {
      throw new TypeError('Headers are immutable');
    };
    Object.defineProperty(original, 'headers', { value: immutableHeaders });

    const secured = applySecurityHeaders(original);
    expect(secured).not.toBe(original);
    expect(secured.status).toBe(200);
    expect(secured.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(secured.headers.get('x-frame-options')).toBe('DENY');
    await expect(secured.text()).resolves.toBe('hello world');
  });
});
