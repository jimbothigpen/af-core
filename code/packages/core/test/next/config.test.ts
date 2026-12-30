import type { NextConfig } from 'next/dist/server/config-shared.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serviceNextConfig } from '../../src/next/config.js';
import { buildSecurityHeaders } from '../../src/ops/index.js';

async function headerRules(config: NextConfig) {
  return (await config.headers?.()) ?? [];
}

function asEntries(headers: Record<string, string>) {
  return Object.entries(headers).map(([key, value]) => ({ key, value }));
}

describe('serviceNextConfig', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns the service defaults', () => {
    const config = serviceNextConfig();
    expect(config.output).toBe('standalone');
    expect(config.reactStrictMode).toBe(true);
    expect(config.poweredByHeader).toBe(false);
    expect(config.serverExternalPackages).toEqual(['better-sqlite3', 'pg']);
    expect(config.images).toBeUndefined();
  });

  it('sends the security headers on every path', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PUBLIC_URL', '');
    expect(await headerRules(serviceNextConfig())).toEqual([
      { source: '/:path*', headers: asEntries(buildSecurityHeaders()) },
    ]);
  });

  it.each([
    { nodeEnv: 'production', publicUrl: '' },
    { nodeEnv: 'test', publicUrl: 'https://service.example' },
  ])('enables HSTS for NODE_ENV=$nodeEnv PUBLIC_URL=$publicUrl', async ({ nodeEnv, publicUrl }) => {
    const config = serviceNextConfig();
    // The environment is read when Next calls headers(), not when the config is built.
    vi.stubEnv('NODE_ENV', nodeEnv);
    vi.stubEnv('PUBLIC_URL', publicUrl);
    const [rule] = await headerRules(config);
    expect(rule?.headers).toContainEqual({
      key: 'Strict-Transport-Security',
      value: 'max-age=31536000; includeSubDomains',
    });
  });

  it('adds serverExternalPackages to the defaults without duplicates', () => {
    const config = serviceNextConfig({
      serverExternalPackages: ['sharp', 'pg'],
      overrides: { serverExternalPackages: ['canvas'] },
    });
    expect(config.serverExternalPackages).toEqual(['better-sqlite3', 'pg', 'canvas', 'sharp']);
  });

  it('passes images through', () => {
    const images = { remotePatterns: [{ protocol: 'https' as const, hostname: 'img.example' }] };
    expect(serviceNextConfig({ images }).images).toEqual(images);
  });

  it('passes securityHeaders to the header builder', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const [rule] = await headerRules(
      serviceNextConfig({ securityHeaders: { frameAncestors: "'self'", hsts: false } }),
    );
    const keys = rule?.headers.map((header) => header.key);
    expect(keys).not.toContain('Strict-Transport-Security');
    const csp = rule?.headers.find((header) => header.key === 'Content-Security-Policy');
    expect(csp?.value).toContain("frame-ancestors 'self'");
  });

  it('applies NextConfig overrides', () => {
    const config = serviceNextConfig({ overrides: { output: 'export', basePath: '/app' } });
    expect(config.output).toBe('export');
    expect(config.basePath).toBe('/app');
    expect(config.poweredByHeader).toBe(false);
  });

  it('appends extra header rules after the security headers', async () => {
    const fromOverrides = { source: '/a', headers: [{ key: 'X-A', value: '1' }] };
    const fromOption = { source: '/b', headers: [{ key: 'X-B', value: '2' }] };
    const rules = await headerRules(
      serviceNextConfig({
        overrides: { headers: async () => [fromOverrides] },
        headers: async () => [fromOption],
      }),
    );
    expect(rules.map((rule) => rule.source)).toEqual(['/:path*', '/a', '/b']);
  });
});
