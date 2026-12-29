import { describe, expect, it } from 'vitest';
import { resolvePublicUrl } from '../../src/auth/index.js';

describe('resolvePublicUrl', () => {
  it('prefers explicit publicUrl or PUBLIC_URL env and strips trailing slashes', () => {
    expect(
      resolvePublicUrl({
        publicUrl: 'https://explicit.example.test/app///',
        env: { PUBLIC_URL: 'https://env.example.test' },
      }),
    ).toBe('https://explicit.example.test/app');

    expect(
      resolvePublicUrl({
        env: { PUBLIC_URL: 'https://env.example.test/' },
        request: new Request('http://internal:3000/api', {
          headers: {
            host: 'spoofed.example.test',
            'x-forwarded-host': 'proxy.example.test',
            'x-forwarded-proto': 'http',
          },
        }),
        trustProxy: 1,
      }),
    ).toBe('https://env.example.test');
  });

  it('fails closed (throws) on malformed or non-http(s) PUBLIC_URL or invalid TRUST_PROXY', () => {
    expect(() => resolvePublicUrl({ env: { PUBLIC_URL: 'not-a-url' } })).toThrow(/PUBLIC_URL/i);
    expect(() => resolvePublicUrl({ env: { PUBLIC_URL: 'javascript:alert(1)' } })).toThrow(/PUBLIC_URL/i);
    expect(() => resolvePublicUrl({ env: { PUBLIC_URL: 'https://user:pass@example.test' } })).toThrow(/PUBLIC_URL/i);
    expect(() => resolvePublicUrl({ env: { TRUST_PROXY: 'not-an-ip' } })).toThrow(/TRUST_PROXY/i);
  });

  it('fails closed (ignores proxy and Host headers) when TRUST_PROXY is unset or 0', () => {
    const req = new Request('http://localhost:3000/api/auth/oidc/login', {
      headers: {
        host: 'evil.example.test',
        'x-forwarded-host': 'evil-proxy.example.test',
        'x-forwarded-proto': 'https',
      },
    });

    expect(resolvePublicUrl({ request: req, env: {} })).toBeUndefined();
    expect(resolvePublicUrl({ request: req, env: { TRUST_PROXY: '0' } })).toBeUndefined();
    expect(resolvePublicUrl({ request: req, trustProxy: false })).toBeUndefined();
    expect(
      resolvePublicUrl({
        request: req,
        env: { TRUST_PROXY: '0' },
        fallback: 'http://localhost:3000/',
      }),
    ).toBe('http://localhost:3000');
  });

  it('resolves from X-Forwarded-Host and X-Forwarded-Proto when TRUST_PROXY hop count >= 1', () => {
    const req = new Request('http://127.0.0.1:3000/api/auth/oidc/login', {
      headers: {
        host: 'internal:3000',
        'x-forwarded-host': 'app.example.test, internal-proxy:8080',
        'x-forwarded-proto': 'https, http',
      },
    });

    expect(resolvePublicUrl({ request: req, env: { TRUST_PROXY: '1' } })).toBe('https://app.example.test');
    expect(resolvePublicUrl({ request: req, trustProxy: true })).toBe('https://app.example.test');
  });

  it('honours TRUST_PROXY IP/CIDR list only when socketAddress is in the trusted range', () => {
    const req = new Request('http://127.0.0.1:3000/callback', {
      headers: {
        'x-forwarded-host': 'trusted.example.test',
        'x-forwarded-proto': 'https',
      },
    });

    // Trusted proxy IP
    expect(
      resolvePublicUrl({
        request: req,
        env: { TRUST_PROXY: '192.0.2.0/24' },
        socketAddress: '192.0.2.10',
      }),
    ).toBe('https://trusted.example.test');

    // Untrusted peer IP -> fail closed
    expect(
      resolvePublicUrl({
        request: req,
        env: { TRUST_PROXY: '192.0.2.0/24' },
        socketAddress: '198.51.100.42',
      }),
    ).toBeUndefined();

    // Missing socketAddress with IP/CIDR list -> fail closed
    expect(
      resolvePublicUrl({
        request: req,
        env: { TRUST_PROXY: '192.0.2.0/24' },
      }),
    ).toBeUndefined();
  });

  it('falls back to Host header when proxy is trusted and X-Forwarded-Host is absent', () => {
    const req = new Request('http://127.0.0.1:3000/login', {
      headers: {
        host: 'service.example.test:8443',
        'x-forwarded-proto': 'https',
      },
    });

    expect(resolvePublicUrl({ request: req, trustProxy: 1 })).toBe('https://service.example.test:8443');
  });

  it('fails closed on malformed forwarded host or invalid forwarded proto even when proxy is trusted', () => {
    const badHost = new Request('http://127.0.0.1:3000/login', {
      headers: {
        'x-forwarded-host': 'evil.test/path?x=1',
        'x-forwarded-proto': 'https',
      },
    });
    expect(resolvePublicUrl({ request: badHost, trustProxy: 1 })).toBeUndefined();

    const badProto = new Request('http://127.0.0.1:3000/login', {
      headers: {
        'x-forwarded-host': 'app.example.test',
        'x-forwarded-proto': 'javascript',
      },
    });
    expect(resolvePublicUrl({ request: badProto, trustProxy: 1 })).toBeUndefined();

    const userinfoHost = new Request('http://127.0.0.1:3000/login', {
      headers: {
        'x-forwarded-host': 'user@evil.example.test',
        'x-forwarded-proto': 'https',
      },
    });
    expect(resolvePublicUrl({ request: userinfoHost, trustProxy: 1 })).toBeUndefined();
  });
});
