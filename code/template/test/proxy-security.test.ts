import { afterEach, describe, expect, it, vi } from 'vitest';
import nextConfig from '../next.config.mjs';
import { proxy } from '../src/proxy';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('template security headers and UI_ENABLED gate', () => {
  it('exposes security headers in next.config.mjs', async () => {
    const entries = await nextConfig.headers?.();
    expect(entries).toBeDefined();
    expect(entries?.[0]?.source).toBe('/:path*');
    const names = new Set((entries?.[0]?.headers ?? []).map((h) => h.key));
    expect(names.has('Content-Security-Policy')).toBe(true);
    expect(names.has('X-Frame-Options')).toBe(true);
    expect(names.has('X-Content-Type-Options')).toBe(true);
    expect(names.has('Referrer-Policy')).toBe(true);
  });

  it('applies baseline security headers to both HTML and API requests in proxy', () => {
    for (const url of ['http://localhost:3000/', 'http://localhost:3000/api/capabilities']) {
      const response = proxy(new Request(url));
      expect(response.status).toBe(200);
      expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    }
  });

  it('adds HSTS in production mode', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const response = proxy(new Request('http://localhost:3000/api/health'));
    expect(response.headers.get('strict-transport-security')).toContain('max-age=31536000');
  });

  it('blocks UI routes with 404 when UI_ENABLED=false while passing API and well-known routes', async () => {
    vi.stubEnv('UI_ENABLED', 'false');

    for (const uiPath of ['/', '/assistant', '/settings', '/login']) {
      const res = proxy(new Request(`http://localhost:3000${uiPath}`));
      expect(res.status).toBe(404);
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      const body = (await res.json()) as { error?: string };
      expect(body.error).toBe('ui_disabled');
    }

    for (const apiPath of [
      '/api/health',
      '/api/ready',
      '/api/capabilities',
      '/api/openapi.json',
      '/api/mcp',
      '/api/auth/login',
      '/.well-known/oauth-protected-resource',
    ]) {
      const res = proxy(new Request(`http://localhost:3000${apiPath}`));
      expect(res.status).not.toBe(404);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });
});
