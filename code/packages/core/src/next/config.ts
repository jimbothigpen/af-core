import type { NextConfig } from 'next/dist/server/config-shared.js';
import { readCoreEnv } from '../contract/index.js';
import { buildSecurityHeaders, type SecurityHeadersOptions } from '../ops/index.js';

export interface ServiceNextConfigOptions {
  /** Packages kept out of the server bundle, added to `better-sqlite3` and `pg`. */
  serverExternalPackages?: readonly string[];
  /** Next.js `images` settings. */
  images?: NextConfig['images'];
  /** Passed to `buildSecurityHeaders`; a field set here replaces the default read from the environment. */
  securityHeaders?: SecurityHeadersOptions;
  /** Extra header rules, placed after the security headers, so for the same path and key they win. */
  headers?: NextConfig['headers'];
  /**
   * Any other `NextConfig` settings; they replace the service defaults, except that
   * `serverExternalPackages` and `headers` are added to them.
   */
  overrides?: NextConfig;
}

/**
 * The `next.config.mjs` shared by `af-*` services: standalone output, strict mode, no
 * `X-Powered-By`, external database drivers, and security headers on every path.
 */
export function serviceNextConfig(options: ServiceNextConfigOptions = {}): NextConfig {
  const { serverExternalPackages = [], images, securityHeaders, headers, overrides = {} } = options;

  return {
    // Services run behind a reverse proxy; keep host headers intact.
    output: 'standalone',
    reactStrictMode: true,
    poweredByHeader: false,
    ...overrides,
    ...(images === undefined ? {} : { images }),
    // `@agent-fabric/core/db` lazily loads `better-sqlite3` only in standalone SQLite mode.
    // Its native binding loader cannot be statically traced, so keep it external
    // to the server bundle (never shipped to the edge/client).
    serverExternalPackages: [
      ...new Set([
        'better-sqlite3',
        'pg',
        ...(overrides.serverExternalPackages ?? []),
        ...serverExternalPackages,
      ]),
    ],
    async headers() {
      const built = buildSecurityHeaders({
        publicUrl: readCoreEnv('PUBLIC_URL'),
        hsts: readCoreEnv('NODE_ENV') === 'production' ? true : undefined,
        ...securityHeaders,
      });
      return [
        {
          source: '/:path*',
          headers: Object.entries(built).map(([key, value]) => ({ key, value })),
        },
        ...((await overrides.headers?.()) ?? []),
        ...((await headers?.()) ?? []),
      ];
    },
  };
}
