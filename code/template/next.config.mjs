import { buildSecurityHeaders } from '@agent-fabric/core/ops';

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Services run behind a reverse proxy; keep host headers intact.
  output: 'standalone',
  reactStrictMode: true,
  poweredByHeader: false,
  // `@agent-fabric/core/db` lazily loads `better-sqlite3` only in standalone SQLite mode.
  // Its native binding loader cannot be statically traced, so keep it external
  // to the server bundle (never shipped to the edge/client).
  serverExternalPackages: ['better-sqlite3', 'pg'],
  async headers() {
    const securityHeaders = buildSecurityHeaders({
      publicUrl: process.env.PUBLIC_URL,
      hsts: process.env.NODE_ENV === 'production' ? true : undefined,
    });
    return [
      {
        source: '/:path*',
        headers: Object.entries(securityHeaders).map(([key, value]) => ({ key, value })),
      },
    ];
  },
};

export default nextConfig;
